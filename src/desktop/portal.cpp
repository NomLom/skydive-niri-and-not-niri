#include "sdn.h"
#include <libei.h>
#include <libportal/portal.h>
static XdpSession *xdp;
#include <math.h>

#define DESKTOP "org.freedesktop.portal.Desktop"
#define PATH "/org/freedesktop/portal/desktop"
#define RD "org.freedesktop.portal.RemoteDesktop"
#define SC "org.freedesktop.portal.ScreenCast"
#define EMPTY g_variant_new_array(G_VARIANT_TYPE("{sv}"), NULL, 0)

static GDBusConnection *bus;
static char *session, *mapping;
static guint32 node, cursor_modes;
static guint watch, owner_watch;
static struct ei *sender;
static struct ei_device *dev[4], *text_device;
static struct ei_region *region;
static unsigned sequence;

static guint32 property(const char *iface, const char *key) {
  g_autoptr(GVariant) r = g_dbus_connection_call_sync(
      bus, DESKTOP, PATH, "org.freedesktop.DBus.Properties", "Get", g_variant_new("(ss)", iface, key),
      G_VARIANT_TYPE("(v)"), G_DBUS_CALL_FLAGS_NONE, 2000, NULL, NULL);
  if (!r)
    return 0;
  g_autoptr(GVariant) value = NULL;
  g_variant_get(r, "(v)", &value);
  return g_variant_is_of_type(value, G_VARIANT_TYPE_UINT32) ? g_variant_get_uint32(value) : 0;
}
void probe_portal(Capabilities *caps) {
  bus = g_bus_get_sync(G_BUS_TYPE_SESSION, NULL, NULL);
  if (!bus)
    return;
  g_autoptr(GVariant) ext = g_dbus_connection_call_sync(
      bus, "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "NameHasOwner",
      g_variant_new("(s)", "org.gnome.Shell.Extensions.SdnControls"), G_VARIANT_TYPE("(b)"),
      G_DBUS_CALL_FLAGS_NONE, 1000, NULL, NULL);
  gboolean enabled = false;
  if (ext)
    g_variant_get(ext, "(b)", &enabled);
  if (enabled)
    offer(caps, "overlay", "gnome");
  if (!(property(SC, "AvailableSourceTypes") & 1))
    return;
  offer(caps, "capture", "pipewire");
  cursor_modes = property(SC, "AvailableCursorModes");
  if (cursor_modes & 4)
    offer(caps, "activity", "cursor");
  if ((property(RD, "AvailableDeviceTypes") & 3) != 3)
    return;
  if (property(RD, "version") >= 2)
    offer(caps, "input", "libei");
  offer(caps, "input", "notify");
}

// libportal sends Notify* without a reply. Retain the handle from this
// process's one CreateSession so input errors can still revoke control.
static void remember_session(GDBusConnection *, const char *, const char *, const char *, const char *,
                             GVariant *response, void *) {
  g_autoptr(GVariant) fields = g_variant_get_child_value(response, 1);
  if (!session)
    g_variant_lookup(fields, "session_handle", "s", &session);
}
static void owner_lost(GDBusConnection *, const char *, void *) {
  revoke_access("Portal service disconnected");
}
static void closed(XdpSession *, void *) {
  revoke_access("Portal session closed");
}
struct PortalCall {
  GAsyncResult *result{};
  ~PortalCall() { g_clear_object(&result); }
  static void done(GObject *, GAsyncResult *r, void *data) {
    auto p = static_cast<std::shared_ptr<PortalCall> *>(data);
    (*p)->result = G_ASYNC_RESULT(g_object_ref(r));
    delete p;
  }
  bool wait(GCancellable *cancel) {
    auto end = now_ms() + 90000;
    while (!result && !app.quit && !interrupted && now_ms() < end) {
      while (g_main_context_iteration(g_main_context_get_thread_default(), false)) {
      }
      g_usleep(5000);
    }
    if (result && !app.quit && !interrupted)
      return true;
    g_cancellable_cancel(cancel);
    return false;
  }
};
static bool complete(void) {
  return dev[MOVE] && dev[BUTTON] && dev[KEY] && dev[SCROLL] && region;
}
static void forget(struct ei_device *d) {
  if (text_device && text_device == d)
    text_device = ei_device_unref(text_device);
  for (int i = 0; i < 4; i++)
    if (dev[i] == d && d) {
      if (i == MOVE)
        region = ei_region_unref(region);
      dev[i] = ei_device_unref(d);
    }
}
static void resume(struct ei_device *d) {
  static const enum ei_device_capability cap[] = {EI_DEVICE_CAP_POINTER_ABSOLUTE, EI_DEVICE_CAP_KEYBOARD,
                                                  EI_DEVICE_CAP_BUTTON, EI_DEVICE_CAP_SCROLL};
  for (int i = 0; i < 4; i++) {
    if (dev[i] || !ei_device_has_capability(d, cap[i]))
      continue;
    if (i == MOVE) {
      struct ei_region *r;
      for (int j = 0; (r = ei_device_get_region(d, j)); j++) {
        const char *id = ei_region_get_mapping_id(r);
        if ((mapping && id) ? eq(mapping, id) : (!ei_device_get_region(d, 1) && app.single)) {
          region = ei_region_ref(r);
          break;
        }
      }
      if (!region)
        continue;
    }
    dev[i] = ei_device_ref(d);
  }
#ifdef HAVE_EI_TEXT
  if (!text_device && ei_device_has_capability(d, EI_DEVICE_CAP_TEXT))
    text_device = ei_device_ref(d);
#endif
  ei_device_start_emulating(d, ++sequence);
}
void portal_check(void) {
  if (session && g_dbus_connection_is_closed(bus))
    revoke_access("Portal disconnected");
  if (!sender)
    return;
  ei_dispatch(sender);
  struct ei_event *e;
  while ((e = ei_get_event(sender))) {
    switch (ei_event_get_type(e)) {
    case EI_EVENT_DISCONNECT:
      revoke_access("EIS disconnected");
      break;
    case EI_EVENT_SEAT_ADDED:
      ei_seat_bind_capabilities(ei_event_get_seat(e), EI_DEVICE_CAP_POINTER_ABSOLUTE,
                                EI_DEVICE_CAP_KEYBOARD, EI_DEVICE_CAP_BUTTON, EI_DEVICE_CAP_SCROLL,
#ifdef HAVE_EI_TEXT
                                EI_DEVICE_CAP_TEXT,
#endif
                                NULL);
      break;
    case EI_EVENT_DEVICE_RESUMED:
      resume(ei_event_get_device(e));
      break;
    case EI_EVENT_DEVICE_PAUSED:
    case EI_EVENT_DEVICE_REMOVED:
      // Unrelated devices do not change the selected control level.
      forget(ei_event_get_device(e));
      app.input_lost = !complete() || (app.utf8 && !text_device);
      availability();
      break;
    default:
      break;
    }
    ei_event_unref(e);
  }
  app.input_lost = !complete() || (app.utf8 && !text_device);
}
static bool eis_open(void) {
  g_autoptr(GError) err = nullptr;
  int fd = xdp_session_connect_to_eis(xdp, &err);
  g_autofree char *remote = err ? g_dbus_error_get_remote_error(err) : nullptr;
  bool unavailable = g_error_matches(err, G_IO_ERROR, G_IO_ERROR_NOT_SUPPORTED) ||
                     g_error_matches(err, G_DBUS_ERROR, G_DBUS_ERROR_UNKNOWN_METHOD) ||
                     g_error_matches(err, G_DBUS_ERROR, G_DBUS_ERROR_NOT_SUPPORTED) ||
                     g_strcmp0(remote, "org.freedesktop.portal.Error.NotSupported") == 0;
  if (fd < 0) {
    if (unavailable && app.auto_input) {
      strcpy(app.input, "notify");
      return true;
    }
    SDN_FAIL("ConnectToEIS unavailable or permission denied");
  }
  sender = ei_new_sender(NULL);
  if (!sender) {
    close(fd);
    SDN_FAIL("Cannot create EIS sender");
  }
  // ei_setup_backend_fd takes ownership of fd. Release it through the context.
  if (ei_setup_backend_fd(sender, fd) < 0) {
    sender = ei_unref(sender);
    SDN_FAIL("Cannot connect to EIS");
  }
  double until = now_ms() + 3000;
  while (!complete() && now_ms() < until && !app.quit) {
    while (g_main_context_iteration(g_main_context_get_thread_default(), FALSE)) {
    }
    portal_check();
    g_usleep(5000);
  }
  if (!complete() || app.quit)
    SDN_FAIL("EIS device mapping incomplete");
  app.utf8 = text_device != NULL;
  return true;
}
bool portal_open(void) {
  bool remote = eq(app.input, "libei") || eq(app.input, "notify");

  if (!bus)
    SDN_FAIL("No portal connection");
  g_autoptr(XdpPortal) portal = xdp_portal_new();
  g_autoptr(GCancellable) cancel = g_cancellable_new();
  g_autoptr(GError) err = nullptr;
  const auto cursor = eq(app.activity, "cursor")              ? XDP_CURSOR_MODE_METADATA
                      : (!cursor_modes || (cursor_modes & 1)) ? XDP_CURSOR_MODE_HIDDEN
                                                              : XDP_CURSOR_MODE_EMBEDDED;
  owner_watch = g_bus_watch_name_on_connection(bus, DESKTOP, G_BUS_NAME_WATCHER_FLAGS_NONE, nullptr,
                                               owner_lost, nullptr, nullptr);
  auto create = std::make_shared<PortalCall>();
  auto user = new std::shared_ptr(create);
  if (remote) {
    watch = g_dbus_connection_signal_subscribe(bus, DESKTOP, "org.freedesktop.portal.Request", "Response",
                                               nullptr, nullptr, G_DBUS_SIGNAL_FLAGS_NO_MATCH_RULE,
                                               remember_session, nullptr, nullptr);
    xdp_portal_create_remote_desktop_session_full(
        portal, XdpDeviceType(XDP_DEVICE_KEYBOARD | XDP_DEVICE_POINTER), XDP_OUTPUT_MONITOR,
        XDP_REMOTE_DESKTOP_FLAG_NONE, cursor, XDP_PERSIST_MODE_NONE, nullptr, cancel, PortalCall::done,
        user);
  } else
    xdp_portal_create_screencast_session(portal, XDP_OUTPUT_MONITOR, XDP_SCREENCAST_FLAG_NONE, cursor,
                                         XDP_PERSIST_MODE_NONE, nullptr, cancel, PortalCall::done, user);
  if (!create->wait(cancel))
    SDN_FAIL("Portal request cancelled");
  if (watch) {
    g_dbus_connection_signal_unsubscribe(bus, watch);
    watch = 0;
  }
  xdp = remote ? xdp_portal_create_remote_desktop_session_finish(portal, create->result, &err)
               : xdp_portal_create_screencast_session_finish(portal, create->result, &err);
  if (!xdp)
    SDN_FAIL("Portal denied: %s", err->message);
  g_signal_connect(xdp, "closed", G_CALLBACK(closed), nullptr);
  auto start = std::make_shared<PortalCall>();
  xdp_session_start(xdp, nullptr, cancel, PortalCall::done, new std::shared_ptr(start));
  if (!start->wait(cancel) || !xdp_session_start_finish(xdp, start->result, &err))
    SDN_FAIL("Portal Start denied or cancelled");
  if (remote && (xdp_session_get_devices(xdp) & 3) != 3)
    SDN_FAIL("Keyboard or pointer access not granted");
  auto streams = xdp_session_get_streams(xdp);
  g_autoptr(GVariant) info = nullptr;
  if (!streams || g_variant_n_children(streams) != 1)
    SDN_FAIL("Select exactly one monitor");
  g_variant_get_child(streams, 0, "(u@a{sv})", &node, &info);
  guint32 source = 0;
  if (g_variant_lookup(info, "source_type", "u", &source) && source != 1)
    SDN_FAIL("Monitor access required");
  g_variant_lookup(info, "mapping_id", "s", &mapping);
  bool size = g_variant_lookup(info, "size", "(ii)", &app.w, &app.h);
  bool pos = g_variant_lookup(info, "position", "(ii)", &app.x, &app.y);
  if (size && !pos)
    app.x = INT_MIN;
  const char *name = NULL;
  g_variant_lookup(info, "connector", "&s", &name);
  if (!size || !map_output(name)) {
    if (!size || !pos || eq(app.overlay, "wayland") || eq(app.input, "multi-seat"))
      SDN_FAIL("Cannot identify the selected Portal monitor");
    snprintf(app.name, sizeof app.name, "portal-%u", node);
  }
  if (getenv("SDN_OUTPUT") && !eq(getenv("SDN_OUTPUT"), app.name))
    SDN_FAIL("Shared monitor differs from SDN_OUTPUT");
  if (eq(app.input, "libei") && !eis_open())
    return false;
  if (eq(app.input, "notify") && (!session || !g_variant_is_object_path(session)))
    SDN_FAIL("Missing Portal session handle");
  int fd = xdp_session_open_pipewire_remote(xdp);
  if (fd < 0)
    SDN_FAIL("Cannot open approved PipeWire stream");
  return pw_open_capture(fd, node);
}
bool portal_text(const char *s) {
#ifdef HAVE_EI_TEXT
  if (text_device && g_utf8_validate(s, -1, NULL) && g_utf8_strlen(s, -1) <= 16) {
    ei_device_text_utf8(text_device, s);
    ei_device_frame(text_device, ei_now(sender));
    ei_dispatch(sender);
    return true;
  }
#endif
  return false;
}
bool portal_input(int type, int code, int a, int b) {
  if (sender) {
    struct ei_device *d = dev[type];
    if (!d)
      return false;
    if (type == MOVE)
      ei_device_pointer_motion_absolute(
          d, ei_region_get_x(region) + a * (double)ei_region_get_width(region) / app.w,
          ei_region_get_y(region) + b * (double)ei_region_get_height(region) / app.h);
    if (type == KEY)
      ei_device_keyboard_key(d, code, a);
    if (type == BUTTON)
      ei_device_button_button(d, code, a);
    if (type == SCROLL)
      ei_device_scroll_discrete(d, a * 120, -b * 120);
    ei_device_frame(d, ei_now(sender));
    ei_dispatch(sender);
    return true;
  }
  const char *methods[] = {"NotifyPointerMotionAbsolute", "NotifyKeyboardKeycode", "NotifyPointerButton",
                           "NotifyPointerAxis"};
  GVariant *args;
  if (type == MOVE)
    args = g_variant_new("(o@a{sv}udd)", session, EMPTY, node, (double)a, (double)b);
  else if (type == SCROLL)
    args = g_variant_new("(o@a{sv}dd)", session, EMPTY, a * 10., b * -10.);
  else
    args = g_variant_new("(o@a{sv}iu)", session, EMPTY, code, (guint32)a);
  g_autoptr(GVariant) r = g_dbus_connection_call_sync(bus, DESKTOP, PATH, RD, methods[type], args, NULL,
                                                      G_DBUS_CALL_FLAGS_NONE, 1000, NULL, NULL);
  if (!r)
    revoke_access("RemoteDesktop input failed");
  return r != NULL;
}
void portal_close(void) {
  if (sender) {
    for (int i = 0; i < 4; i++)
      forget(dev[i]);
    forget(text_device);
    ei_unref(sender);
  }
  if (owner_watch)
    g_bus_unwatch_name(owner_watch);
  if (watch)
    g_dbus_connection_signal_unsubscribe(bus, watch);
  if (xdp) {
    g_signal_handlers_disconnect_by_func(xdp, (gpointer)closed, nullptr);
    xdp_session_close(xdp);
    g_clear_object(&xdp);
  }
  g_clear_pointer(&mapping, g_free);
  g_clear_pointer(&session, g_free);
  g_clear_object(&bus);
  sender = nullptr;
  watch = owner_watch = cursor_modes = node = 0;
}
