#pragma once
#include <gio/gio.h>
#include "common.hpp"
#include <variant>
#include <vector>
#include <deque>
#include <map>
#include <set>
#include <optional>
#include <memory>
#include <cmath>
#include <atomic>
#include <csignal>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <poll.h>

#include <time.h>
#include <libavutil/pixfmt.h>

using Capabilities = std::map<string, std::vector<string>>;
inline bool eq(const char *a, const char *b) {
  return !strcmp(a, b);
}
struct Frame {
  std::vector<std::byte> bytes;
  double at;
  int64_t ntp;
};
Frame capture();
struct Activity {
  string kind;
  double at;
  bool held;
  string reason;
  bool dragging{};
};
using Options = std::map<string, string>;
Options select_backends(const Capabilities &caps, const Options &forced);
struct Desktop {
  Desktop();
  ~Desktop();
  Desktop(const Desktop &) = delete;
  Capabilities caps;
  std::deque<Activity> events;
  void open(const Options &selected, const Options &forced);
  void tick();
};
extern std::atomic_bool interrupted;
enum { MOTION, KEYBOARD, CLICK };
typedef struct {
  int w, h, x, y, video_w, video_h;
  uint32_t output, seat;
  char name[160], capture[32], input[32], activity[32], overlay[32];
  bool auto_input, auto_activity;
  bool utf8, single, open, quit, monitor_lost, input_lost, paused;
  double after[3], last_activity[3], restored_at;
  bool held[3];
  std::map<int, string> held_keys;
} Session;
extern Session app;
extern char error_text[256];
extern const char *unsupported;
#define SDN_FAIL(...)                                                                                      \
  do {                                                                                                     \
    snprintf(error_text, sizeof error_text, __VA_ARGS__);                                                  \
    return false;                                                                                          \
  } while (0)
#define UNSUPPORTED(role, ...)                                                                             \
  do {                                                                                                     \
    unsupported = role;                                                                                    \
    SDN_FAIL(__VA_ARGS__);                                                                                 \
  } while (0)
typedef struct {
  uint8_t *pixels;
  int w, h, stride;
  enum AVPixelFormat format;
  double at;
} Image;
void offer(Capabilities *caps, const char *role, const char *name);
void activity(int kind, double at, bool held);
void availability(void);
void revoke_access(const char *reason);
bool capture_open(void);
void capture_close(void);
void probe_x(Capabilities *caps);
void probe_drm(Capabilities *caps);
void probe_wayland(Capabilities *caps);
bool map_output(const char *name);
bool wl_open_capture(void);
bool wl_grab(Image *im);
bool wl_open_input(void);
bool wl_text(const char *s);
bool wl_input(int type, int code, int a, int b);
void wl_check(void);
void wl_finish(void);
bool x_open_capture(void);
bool x_grab(Image *im);
bool x_open_input(void);
bool x_input(int type, int code, int a, int b);
void x_finish(void);
bool kms_open(void);
bool kms_grab(Image *im);
void kms_close(void);
bool pw_open_capture(int fd, uint32_t node);
bool pw_grab(Image *im);
void pw_finish(void);
void cursor_update(void);
void cursor_expect(int x, int y);
void cursor_cancel_expectation(void);
void probe_portal(Capabilities *caps);
bool portal_open(void);
bool portal_text(const char *s);
bool portal_input(int type, int code, int a, int b);
void portal_check(void);
void portal_close(void);
void probe_devices(Capabilities *caps);
bool local_active(void);
bool monitor_open(void);
void monitor_check(void);
void monitor_close(void);
bool input_open(void);
struct Position {
  int x, y;
};
struct PointerAction {
  enum Kind { Move, Click, Down, Drag } kind;
  std::optional<Position> to, from;
  string button = "left";
  bool twice{};
};
struct ScrollAction {
  int dx, dy;
};
struct KeyChord {
  std::vector<int> codes;
  string hold;
};
using InputAction = std::variant<PointerAction, ScrollAction, KeyChord, string>;
bool permits(int kind, double acquired);
bool perform(const InputAction &action, double acquired);
void release_all(void);
void input_close(void);
bool button_held(void);
enum { MOVE, KEY, BUTTON, SCROLL };
extern const Capabilities choices;
