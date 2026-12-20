#include "sdn.h"
#include <linux/uinput.h>
#include <fcntl.h>
#include <math.h>

static int keyboard = -1, pointer = -1;
static bool down[KEY_CNT];
static bool (*send_input)(int, int, int, int);

static bool emit(int fd, int type, int code, int value) {
  struct input_event e = {.type = type, .code = code, .value = value};
  return write(fd, &e, sizeof e) == sizeof e;
}
static bool uinput(int type, int code, int a, int b) {
  int fd = type == KEY ? keyboard : pointer;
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
static bool create_device(int *slot, bool keys) {
  int fd = *slot = open("/dev/uinput", O_WRONLY | O_NONBLOCK | O_CLOEXEC);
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
      struct uinput_abs_setup s = {.code = i, .absinfo.maximum = (i ? app.h : app.w) - 1};
      if (ioctl(fd, UI_SET_ABSBIT, i) || ioctl(fd, UI_ABS_SETUP, &s))
        return false;
    }
  }
  struct uinput_setup s = {.id.bustype = BUS_VIRTUAL};
  snprintf(s.name, sizeof s.name, "sdn-controls %s", keys ? "keyboard" : "pointer");
  return !ioctl(fd, UI_DEV_SETUP, &s) && !ioctl(fd, UI_DEV_CREATE);
}
bool input_open(void) {
  if (eq(app.input, "xtest")) {
    send_input = x_input;
    return x_open_input();
  }
  if (eq(app.input, "multi-seat")) {
    send_input = wl_input;
    return wl_open_input();
  }
  if (eq(app.input, "uinput")) {
    if (app.x || app.y || !app.single || !create_device(&keyboard, true) || !create_device(&pointer, false))
      UNSUPPORTED("input", "uinput requires a single mapped display and writable virtual devices");
    send_input = uinput;
    g_usleep(250000);
    return true;
  }
  if ((eq(app.input, "notify") || eq(app.input, "libei")) && eq(app.capture, "pipewire")) {
    send_input = portal_input;
    return true;
  }
  FAIL("Unsupported input");
}
void input_close(void) {
  if (keyboard >= 0)
    close(keyboard);
  if (pointer >= 0)
    close(pointer);
}
bool button_held(void) { return down[BTN_LEFT] || down[BTN_MIDDLE] || down[BTN_RIGHT]; }
static bool set_key(int code, bool press) {
  if (down[code] == press)
    return true;
  if (press)
    down[code] = true;
  if (!send_input(code >= BTN_MISC ? BUTTON : KEY, code, press, 0)) {
    // EIS releases its state on device removal. Do not send a key-up to a
    // replacement device after resume.
    if (!press && app.input_lost && eq(app.input, "libei")) {
      down[code] = false;
      return true;
    }
    return false;
  }
  down[code] = press;
  return true;
}
void release_all(void) {
  for (int i = KEY_CNT - 1; i > 0; i--)
    if (down[i] && !set_key(i, false))
      revoke_access("Input disconnected during release");
}
static bool move(Json *p) {
  if (!p)
    return true;
  int x = num(p, "x"), y = num(p, "y");
  if (!get(p, "x") || !get(p, "y") || x < 0 || y < 0 || x >= app.w || y >= app.h)
    return false;
  // PipeWire can report the new position before the input call returns.
  cursor_expect(x, y);
  if (!send_input(MOVE, 0, x, y)) {
    cursor_cancel_expectation();
    return false;
  }
  app.px = x;
  app.py = y;
  return true;
}
static bool chord(Json *keys, bool hold) {
  if (!json_object_is_type(keys, json_type_array))
    return false;
  size_t n = json_object_array_length(keys);
  if (!n || n > 16 || (hold && n != 1))
    return false;
  int added[16], used = 0;
  for (size_t i = 0; i < n; i++) {
    int key = json_object_get_int(json_object_array_get_idx(keys, i));
    if (key < 1 || key > KEY_LEFTMETA)
      return false;
    if (down[key])
      continue;
    if (!set_key(key, true))
      return false;
    added[used++] = key;
  }
  if (!hold)
    while (used)
      if (!set_key(added[--used], false))
        return false;
  return true;
}
static bool valid(int kind, double at) {
  while (g_main_context_iteration(NULL, FALSE)) {
  }
  monitor_check();
  portal_check();
  wl_check();
  cursor_update();
  availability();
  return !app.quit && !app.paused && !app.held[CLICK] && !(app.held[KEYBOARD] && kind != MOTION) &&
         at > app.after[kind] && now_ms() - at <= 5000;
}
static bool action(Json *a, const char *type, double at) {
  if (eq(type, "text"))
    return app.utf8 &&
           (eq(app.input, "multi-seat") ? wl_text(str(a, "text")) : portal_text(str(a, "text")));
  if (eq(type, "press") || eq(type, "hold") || eq(type, "hotkey"))
    return chord(get(a, "keys"), eq(type, "hold"));
  if (eq(type, "scroll")) {
    double x = json_object_get_double(get(a, "dx")), y = json_object_get_double(get(a, "dy"));
    if (!isfinite(x) || !isfinite(y) || fabs(x) > 10000 || fabs(y) > 10000)
      return false;
    return send_input(SCROLL, 0, lround(x), lround(y));
  }
  if (eq(type, "move"))
    return move(get(a, "at"));
  if (!eq(type, "click") && !eq(type, "down") && !eq(type, "drag"))
    return false;
  const char *btn = str(a, "button");
  int code = eq(btn, "right") ? BTN_RIGHT : eq(btn, "middle") ? BTN_MIDDLE : BTN_LEFT;
  bool drag = eq(type, "drag");
  if (button_held() || !move(get(a, drag ? "from" : "at")))
    return false;
  for (int i = 0; i < (num(a, "double") ? 2 : 1); i++) {
    if (!valid(CLICK, at) || !set_key(code, true))
      return false;
    if (eq(type, "down"))
      return true;
    if (drag && (!valid(CLICK, at) || !move(get(a, "at"))))
      return false;
    if (!set_key(code, false))
      return false;
  }
  return true;
}
bool perform(Json *msg) {
  Json *a = get(msg, "action");
  const char *type = str(a, "type");
  int kind = eq(type, "move")     ? (button_held() || eq(str(msg, "kindOfInput"), "drag") ? CLICK : MOTION)
             : eq(type, "scroll") ? MOTION
             : eq(type, "click") || eq(type, "down") || eq(type, "drag") ? CLICK
                                                                         : KEYBOARD;
  double at;
  if (!capture_proof(num(msg, "frame"), &at) || !valid(kind, at))
    FAIL("Stale frame or user busy");
  if (!action(a, type, at))
    FAIL("Input interrupted or unsupported");
  return true;
}
