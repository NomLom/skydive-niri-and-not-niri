#pragma once
#include "desktop/sdn.h"
#include "drawing.hpp"
#include "overlay/gtk-overlay.hpp"
using Pump = std::function<void()>;
struct Overlay {
  Overlay() = default;
  Overlay(const Overlay &) = delete;
  Overlay &operator=(const Overlay &) = delete;
  std::unique_ptr<ui::GtkControls> gtk;
  GDBusConnection *bus{};
  guint sub{}, watch{};
  std::deque<string> lines;
  std::deque<ui::Event> events;
  int serial{};
  bool lost{};
  void start(string backend, const Pump &pump);
  void microphone(bool on);
  void pointer(int x, int y, bool click);
  void angle(double degrees);
  void poll();
  void render(const Object &, const Pump &);
  void task(string text);
  string confirm(int x, int y, int ms, string text, const Pump &);
  ~Overlay();

private:
  void gnomeCommand(string line);
  string gnomeReply(string prefix, int timeout, const Pump &);
  template <class T> T await(std::future<T> result, int timeout, const Pump &pump);
};
struct Frames {
  struct Stamp {
    int64_t capture, sent;
    double at, acquired;
  };
  std::deque<Stamp> recent;
  int64_t retired{};
  int generation{};
  void invalidate();
  void sent(int epoch, int64_t ntp, double acquired, int64_t end = ntp_ms(), double at = now_ms());
  std::optional<double> match(const Json &stamp, double now = now_ms()) const;
};
int category(string_view type);
string confirmation(string);
struct Controls {
  Overlay ui;
  Frames frames;
  Drawings drawings{app.video_w, app.video_h};
  std::optional<Position> cursor = Position{(app.w + 1) / 2, (app.h + 1) / 2};
  string previewId;
  Object draft;
  Array modifiers() const;
  bool allows(string type, const Json &stamp) const;
  void invalidate() {
    frames.invalidate();
    cursor.reset();
  }
  void release() { release_all(); }
  void discard(const Pump &);
  void preview(string id, const Object &, const Pump &);
  Object execute(string type, const Object &cmd, const Json &stamp, double received, const Pump &);
};
