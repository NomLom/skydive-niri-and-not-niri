#include "backends.hpp"
#include <linux/uinput.h>
#include <fcntl.h>
#include <math.h>

struct Desktop::Backends::InputImpl final : Input {
  Backends &owner;
  DesktopState &app;
  explicit InputImpl(Backends &owner) : owner(owner), app(owner.state) {}
  FileDescriptor keyboard, pointer;
  bool down[KEY_CNT]{};
  std::function<bool(int, int, int, int)> send_input;

  bool emit(int fd, uint16_t type, uint16_t code, int value) {
    struct input_event e = {.type = type, .code = code, .value = value};
    return write(fd, &e, sizeof e) == sizeof e;
  }
  bool uinput(int type, int code, int a, int b) {
    int fd = type == KEY ? keyboard.get() : pointer.get();
    bool ok = false;
    switch (type) {
    case MOVE:
      ok = emit(fd, EV_ABS, ABS_X, a) && emit(fd, EV_ABS, ABS_Y, b);
      break;
    case KEY:
    case BUTTON:
      ok = emit(fd, EV_KEY, code, a);
      break;
    case SCROLL:
      ok = emit(fd, EV_REL, REL_HWHEEL, a) && emit(fd, EV_REL, REL_WHEEL, b);
      break;
    }
    return ok && emit(fd, EV_SYN, SYN_REPORT, 0);
  }
  bool create_device(FileDescriptor &slot, bool keys) {
    slot = FileDescriptor(::open("/dev/uinput", O_WRONLY | O_NONBLOCK | O_CLOEXEC));
    int fd = slot.get();
    if (fd < 0 || ioctl(fd, UI_SET_EVBIT, EV_KEY) < 0)
      return false;
    if (keys) {
      for (int i = 1; i <= KEY_LEFTMETA; i++)
        if (ioctl(fd, UI_SET_KEYBIT, i) < 0)
          return false;
    } else {
      for (int i = BTN_LEFT; i <= BTN_MIDDLE; i++)
        if (ioctl(fd, UI_SET_KEYBIT, i) < 0)
          return false;
      if (ioctl(fd, UI_SET_EVBIT, EV_REL) || ioctl(fd, UI_SET_RELBIT, REL_WHEEL) ||
          ioctl(fd, UI_SET_RELBIT, REL_HWHEEL) || ioctl(fd, UI_SET_EVBIT, EV_ABS))
        return false;
      for (int i = 0; i < 2; i++) {
        struct uinput_abs_setup s{};
        s.code = i;
        s.absinfo.maximum = (i ? app.h : app.w) - 1;
        if (ioctl(fd, UI_SET_ABSBIT, i) || ioctl(fd, UI_ABS_SETUP, &s))
          return false;
      }
    }
    struct uinput_setup s{};
    s.id.bustype = BUS_VIRTUAL;
    snprintf(s.name, sizeof s.name, "sdn-controls %s", keys ? "keyboard" : "pointer");
    return !ioctl(fd, UI_DEV_SETUP, &s) && !ioctl(fd, UI_DEV_CREATE);
  }
  bool input_open(void) override {
    if (app.input == InputBackend::XTest) {
      send_input = [this](int kind, int code, int a, int b) {
        return owner.x11->x_input(kind, code, a, b);
      };
      return owner.x11->x_open_input();
    }
    if (app.input == InputBackend::MultiSeat) {
      send_input = [this](int kind, int code, int a, int b) {
        return owner.wayland->wl_input(kind, code, a, b);
      };
      return owner.wayland->wl_open_input();
    }
    if (app.input == InputBackend::UInput) {
      if (app.x || app.y || !app.single || !create_device(keyboard, true) || !create_device(pointer, false))
        throw UnsupportedBackend("input",
                                 "uinput requires a single mapped display and writable virtual devices");
      send_input = [this](int kind, int code, int a, int b) { return uinput(kind, code, a, b); };
      g_usleep(250000);
      return true;
    }
    if ((app.input == InputBackend::Notify || app.input == InputBackend::LibEi) &&
        app.capture == CaptureBackend::PipeWire) {
      send_input = [this](int kind, int code, int a, int b) {
        return owner.portal->portal_input(kind, code, a, b);
      };
      return true;
    }
    throw BackendError("Unsupported input");
  }
  bool button_held(void) override { return down[BTN_LEFT] || down[BTN_MIDDLE] || down[BTN_RIGHT]; }
  bool set_key(int code, bool press) {
    if (down[code] == press)
      return true;
    if (press)
      down[code] = true;
    if (!send_input(code >= BTN_MISC ? BUTTON : KEY, code, press, 0)) {
      // EIS releases its state on device removal. Do not send a key-up to a
      // replacement device after resume.
      if (!press && app.input_lost && app.input == InputBackend::LibEi) {
        down[code] = false;
        return true;
      }
      return false;
    }
    down[code] = press;
    return true;
  }
  void release_all(void) override {
    app.held_keys.clear();
    for (int i = KEY_CNT - 1; i > 0; i--)
      if (down[i] && !set_key(i, false))
        owner.revoke_access("Input disconnected during release");
  }
  bool move(const std::optional<Position> &p) {
    if (!p)
      return true;
    auto [x, y] = *p;
    if (x < 0 || y < 0 || x >= app.w || y >= app.h)
      return false;
    // PipeWire can report the new position before the input call returns.
    owner.pipewire->cursor_expect(x, y);
    if (!send_input(MOVE, 0, x, y)) {
      owner.pipewire->cursor_cancel_expectation();
      return false;
    }
    return true;
  }
  // Poll the desktop again immediately before injection. A user event can
  // arrive between the queue check and an individual step of a drag.
  bool valid(int kind, double at) {
    while (g_main_context_iteration(g_main_context_get_thread_default(), false)) {
    }
    owner.monitor->monitor_check();
    owner.portal->portal_check();
    owner.wayland->wl_check();
    owner.pipewire->cursor_update();
    owner.availability();
    return owner.desktop.permits(kind, at) && now_ms() - at <= 5000;
  }
  bool inject(const KeyChord &chord, double at) {
    const auto &keys = chord.codes;
    if (!valid(KEYBOARD, at) || keys.empty() || keys.size() > 16 ||
        (!chord.hold.empty() && keys.size() != 1))
      return false;
    int added[16], used = 0;
    for (int key : keys) {
      if (key < 1 || key > KEY_LEFTMETA)
        return false;
      if (down[key])
        continue;
      if (!set_key(key, true))
        return false;
      added[used++] = key;
    }
    if (!chord.hold.empty())
      app.held_keys[keys.front()] = chord.hold;
    else
      while (used)
        if (!set_key(added[--used], false))
          return false;
    return true;
  }
  bool inject(const string &text, double at) {
    return valid(KEYBOARD, at) && app.utf8 &&
           (app.input == InputBackend::MultiSeat ? owner.wayland->wl_text(text.c_str())
                                                 : owner.portal->portal_text(text.c_str()));
  }
  bool inject(const ScrollAction &scroll, double at) {
    return valid(MOTION, at) && send_input(SCROLL, 0, scroll.dx, scroll.dy);
  }
  bool inject(const PointerAction &a, double at) {
    if (a.kind == PointerAction::Move)
      return valid(button_held() ? CLICK : MOTION, at) && a.to && move(a.to);
    bool drag = a.kind == PointerAction::Drag;
    if (!valid(CLICK, at) || button_held() || !move(drag ? a.from : a.to))
      return false;
    int code = a.button == "right" ? BTN_RIGHT : a.button == "middle" ? BTN_MIDDLE : BTN_LEFT;
    for (int i = 0; i < (a.twice ? 2 : 1); ++i) {
      if (!valid(CLICK, at) || !set_key(code, true))
        return false;
      if (a.kind == PointerAction::Down)
        return true;
      if (drag && (!valid(CLICK, at) || !move(a.to)))
        return false;
      if (!set_key(code, false))
        return false;
    }
    return true;
  }
  bool perform(const InputAction &action, double at) override {
    return send_input && std::visit([this, at](const auto &input) { return inject(input, at); }, action);
  }
};
std::unique_ptr<Desktop::Backends::Input> Desktop::Backends::makeInput() {
  return std::make_unique<InputImpl>(*this);
}
