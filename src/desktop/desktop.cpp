#include "backends.hpp"
static_assert(std::atomic_bool::is_always_lock_free);
std::atomic_bool interrupted{};
void Desktop::Backends::revoke_access(const char *reason) {
  auto &app = state;
  if (app.quit)
    return;
  app.quit = true;
  desktop.events.push_back({"revoked", now_ms(), false, reason});
}
void Desktop::Backends::availability() {
  auto &app = state;
  bool paused = app.monitor_lost || app.input_lost;
  if (!app.open || paused == app.paused)
    return;
  app.paused = paused;
  desktop.release();
  double t = now_ms();
  if (!paused)
    app.restored_at = t;
  for (int i = 0; i < 3; i++) {
    app.after[i] = app.last_activity[i] = t;
    app.held[i] = false;
  }
  desktop.events.push_back(
      {paused ? "lost" : "restored", t, false, paused ? "Waiting for devices" : "Devices available"});
}
void Desktop::activity(int kind, double at, bool held) {
  auto &app = state_;
  if (app.paused || !app.open || app.quit || at < app.last_activity[kind])
    return;
  static const char *names[] = {"pointer", "keyboard", "click"};
  app.last_activity[kind] = at;
  app.held[kind] = held;
  for (int i = 0; i < 3; i++)
    if (kind == CLICK || i == CLICK || (i == KEYBOARD && kind == KEYBOARD) ||
        app.activity == ActivityBackend::Cursor)
      app.after[i] = MAX(app.after[i], at);
  // A pending move is still a drag even after we release the button here.
  events.push_back({names[kind], at, held, {}, buttonHeld()});
  if (kind != MOTION || buttonHeld() || app.activity == ActivityBackend::Cursor)
    release();
}

static constexpr std::pair<CaptureBackend, string_view> captureNames[] = {
    {CaptureBackend::PipeWire, "pipewire"},
    {CaptureBackend::ExtImageCopy, "ext-image-copy"},
    {CaptureBackend::WlrScreencopy, "wlr-screencopy"},
    {CaptureBackend::X11, "x11"},
    {CaptureBackend::Drm, "drm"}};
string_view backendName(CaptureBackend value) {
  for (auto [id, name] : captureNames)
    if (value == id)
      return name;
  throw BackendError("Invalid capture backend");
}
static constexpr std::pair<InputBackend, string_view> inputNames[] = {
    {InputBackend::MultiSeat, "multi-seat"},
    {InputBackend::LibEi, "libei"},
    {InputBackend::Notify, "notify"},
    {InputBackend::XTest, "xtest"},
    {InputBackend::UInput, "uinput"}};
string_view backendName(InputBackend value) {
  for (auto [id, name] : inputNames)
    if (value == id)
      return name;
  throw BackendError("Invalid input backend");
}
static constexpr std::pair<ActivityBackend, string_view> activityNames[] = {
    {ActivityBackend::Evdev, "evdev"},
    {ActivityBackend::Cursor, "cursor"},
    {ActivityBackend::Disabled, "none"}};
string_view backendName(ActivityBackend value) {
  for (auto [id, name] : activityNames)
    if (value == id)
      return name;
  throw BackendError("Invalid activity backend");
}
static constexpr std::pair<OverlayBackend, string_view> overlayNames[] = {
    {OverlayBackend::Wayland, "wayland"}, {OverlayBackend::Gnome, "gnome"}, {OverlayBackend::X11, "x11"}};
string_view backendName(OverlayBackend value) {
  for (auto [id, name] : overlayNames)
    if (value == id)
      return name;
  throw BackendError("Invalid overlay backend");
}

static auto backendFor(const auto &names, string_view value) {
  for (auto [id, name] : names)
    if (name == value)
      return id;
  throw BackendError("Unknown backend " + string(value));
}
static std::vector<string> backendNames(const auto &names) {
  std::vector<string> result;
  for (auto [id, name] : names)
    result.emplace_back(name);
  return result;
}
const Capabilities choices = {{"capture", backendNames(captureNames)},
                              {"input", backendNames(inputNames)},
                              {"activity", backendNames(activityNames)},
                              {"overlay", backendNames(overlayNames)}};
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
Desktop::Desktop(bool probe) : backends(std::make_unique<Backends>(*this)) {
  auto &b = *backends;
  b.wayland = b.makeWayland();
  b.x11 = b.makeXDisplay();
  b.kms = b.makeDrm();
  b.portal = b.makePortal();
  b.pipewire = b.makePipeWire();
  b.monitor = b.makeMonitor();
  b.input = b.makeInput();
  b.capture = b.makeCapture();
  if (!probe)
    return;
  offer(&caps, "activity", "none");
  if (getenv("WAYLAND_DISPLAY")) {
    backends->wayland->probe_wayland(&caps);
    backends->portal->probe_portal(&caps);
  }
  backends->x11->probe_x(&caps);
  backends->monitor->probe_devices(&caps);
  backends->kms->probe_drm(&caps);
}
void Desktop::open(const Options &selection, const Options &forced) {
  auto &app = state_;
  app.capture = backendFor(captureNames, selection.at("capture"));
  app.input = backendFor(inputNames, selection.at("input"));
  app.activity = backendFor(activityNames, selection.at("activity"));
  app.overlay = backendFor(overlayNames, selection.at("overlay"));
  app.auto_input = !forced.contains("input");
  app.auto_activity = !forced.contains("activity");
  if ((app.capture == CaptureBackend::Drm || app.input == InputBackend::UInput ||
       app.activity == ActivityBackend::Evdev) &&
      !backends->monitor->local_active())
    throw std::runtime_error("Direct access requires the active unlocked local session");
  if (!backends->capture->capture_open() || !backends->input->input_open() ||
      !backends->monitor->monitor_open() || app.quit)
    throw BackendError("Desktop initialization failed");
  app.open = true;
  for (int i = KEYBOARD; i <= CLICK; i++)
    if (app.held[i])
      activity(i, now_ms(), true);
}
void Desktop::tick() {
  auto &app = state_;
  if (!app.open || app.quit)
    return;
  backends->monitor->monitor_check();
  backends->portal->portal_check();
  backends->wayland->wl_check();
  backends->pipewire->cursor_update();
  backends->availability();
}
Desktop::~Desktop() {
  release();
}
void Desktop::release() {
  backends->input->release_all();
}
bool Desktop::buttonHeld() const {
  return backends->input->button_held();
}
bool Desktop::perform(const InputAction &action, double at) {
  return backends->input->perform(action, at);
}
void Desktop::stopCapture() {
  backends->captureStop.request_stop();
}
Frame Desktop::capture() {
  return backends->capture->capture();
}
bool Desktop::permits(int kind, double at) const {
  const auto &app = state_;
  return !interrupted && !app.quit && !app.paused && !app.held[CLICK] &&
         !(app.held[KEYBOARD] && kind != MOTION) && at > app.after[kind];
}
