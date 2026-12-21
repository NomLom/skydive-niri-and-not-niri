#include "sdn.h"
#include <signal.h>
#include <errno.h>

Session app;
char error_text[256];
const char *unsupported;

void offer(Capabilities *caps, const char *role, const char *name) {
  (*caps)[role].emplace_back(name);
}
static_assert(std::atomic_bool::is_always_lock_free);
std::atomic_bool interrupted{};
static Desktop *current;
static void event(const char *kind, double at, bool held, const char *reason) {
  current->events.push_back({kind, at, held, reason ? reason : ""});
}
void revoke_access(const char *reason) {
  if (app.quit)
    return;
  app.quit = true;
  event("revoked", now_ms(), false, reason);
}
void availability(void) {
  bool paused = app.monitor_lost || app.input_lost;
  if (!app.open || paused == app.paused)
    return;
  app.paused = paused;
  release_all();
  double t = now_ms();
  if (!paused)
    app.restored_at = t;
  for (int i = 0; i < 3; i++) {
    app.after[i] = app.last_activity[i] = t;
    app.held[i] = false;
  }
  event(paused ? "lost" : "restored", t, false, paused ? "Waiting for devices" : "Devices available");
}
void activity(int kind, double at, bool held) {
  if (app.paused || !app.open || app.quit || at < app.last_activity[kind])
    return;
  static const char *names[] = {"pointer", "keyboard", "click"};
  app.last_activity[kind] = at;
  app.held[kind] = held;
  for (int i = 0; i < 3; i++)
    if (kind == CLICK || i == CLICK || (i == KEYBOARD && kind == KEYBOARD) || eq(app.activity, "cursor"))
      app.after[i] = MAX(app.after[i], at);
  // A pending move is still a drag even after we release the button here.
  current->events.push_back({names[kind], at, held, {}, button_held()});
  if (kind != MOTION || button_held() || eq(app.activity, "cursor"))
    release_all();
}

const Capabilities choices{{"capture", {"pipewire", "ext-image-copy", "wlr-screencopy", "x11", "drm"}},
                           {"input", {"multi-seat", "libei", "notify", "xtest", "uinput"}},
                           {"activity", {"evdev", "cursor", "none"}},
                           {"overlay", {"wayland", "gnome", "x11"}}};
Options select_backends(const Capabilities &caps, const Options &forced) {
  auto candidates = choices;
  for (auto &[role, values] : candidates) {
    std::erase_if(values, [&](auto &v) {
      return (forced.contains(role) && forced.at(role) != v) || !caps.contains(role) ||
             !std::ranges::contains(caps.at(role), v);
    });
    check(!values.empty(), "--" + role + " unavailable");
  }
  Options selected;
  int best = -1;
  for (auto &c : candidates["capture"])
    for (auto &i : candidates["input"])
      for (auto &a : candidates["activity"]) {
        if ((one(i, {"libei", "notify"}) || a == "cursor") && c != "pipewire")
          continue;
        if (i == "xtest" && !one(c, {"drm", "x11"}))
          continue;
        if (i == "multi-seat" && (a != "none" || c == "x11"))
          continue;
        int score = (c == "drm" ? 0 : 4) + (i == "multi-seat" ? 3
                                            : a == "evdev"    ? 2
                                            : a == "cursor"   ? 1
                                                              : 0);
        if (score > best) {
          best = score;
          selected = {
              {"capture", c}, {"input", i}, {"activity", a}, {"overlay", candidates["overlay"].front()}};
        }
      }
  check(best >= 0, "Incompatible backends");
  return selected;
}
Desktop::Desktop() {
  check(!current, "Desktop already active");
  current = this;
  app = {};
  unsupported = nullptr;
  error_text[0] = 0;
  offer(&caps, "activity", "none");
  if (getenv("WAYLAND_DISPLAY")) {
    probe_wayland(&caps);
    probe_portal(&caps);
  }
  probe_x(&caps);
  probe_devices(&caps);
  probe_drm(&caps);
}
void Desktop::open(const Options &selection, const Options &forced) {
  auto option = [&](auto &dest, const char *name) {
    g_strlcpy(dest, selection.at(name).c_str(), sizeof dest);
  };
  option(app.capture, "capture");
  option(app.input, "input");
  option(app.activity, "activity");
  option(app.overlay, "overlay");
  app.auto_input = !forced.contains("input");
  app.auto_activity = !forced.contains("activity");
  if ((eq(app.capture, "drm") || eq(app.input, "uinput") || eq(app.activity, "evdev")) && !local_active())
    throw std::runtime_error("Direct access requires the active unlocked local session");
  if (!capture_open() || !input_open() || !monitor_open() || app.quit)
    throw std::runtime_error(error_text);
  app.open = true;
  for (int i = KEYBOARD; i <= CLICK; i++)
    if (app.held[i])
      activity(i, now_ms(), true);
}
void Desktop::tick() {
  if (!app.open || app.quit)
    return;
  monitor_check();
  portal_check();
  wl_check();
  cursor_update();
  availability();
}
Desktop::~Desktop() {
  release_all();
  monitor_close();
  input_close();
  capture_close();
  portal_close();
  wl_finish();
  x_finish();
  current = nullptr;
}
