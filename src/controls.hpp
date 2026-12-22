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
  struct Inbox {
    std::deque<string> lines;
    bool failed{};
    unsigned pendingCancels{};
  };
  std::shared_ptr<Inbox> inbox = std::make_shared<Inbox>();
  std::optional<std::promise<string>> review;
  std::deque<ui::Event> events;
  int serial{};
  bool lost{};
  void start(const DesktopState &app, string backend, const Pump &pump);
  void microphone(bool on);
  void pointer(int x, int y, bool click);
  void angle(double degrees);
  void poll();
  virtual std::future<bool> render(Object scene);
  void task(string text);
  virtual std::future<string> confirm(int x, int y, int ms, string text);
  virtual void cancel();
  virtual ~Overlay();

private:
  void gnomeCommand(string line, std::function<void(string)> done = {});
  string gnomeReply(string prefix, int timeout, const Pump &);
  template <class T> T await(std::future<T> result, int timeout, const Pump &pump);
};
using FrameRef = std::optional<int64_t>;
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
  std::optional<double> match(FrameRef stamp, double now = now_ms()) const;
};

string confirmation(string);
using Milliseconds = std::chrono::duration<double, std::milli>;
using TimePoint = std::chrono::time_point<std::chrono::steady_clock, Milliseconds>;
inline TimePoint monotonicNow() {
  return TimePoint{Milliseconds{now_ms()}};
}

struct Sleeping {
  TimePoint until;
};
struct Typing {
  std::vector<InputAction> actions;
  size_t next{};
};
struct Confirm {
  Position point;
  int ms;
  string label;
};
enum class Reason { Stale, SafetyBlocked, ReviewCancelled, Cancelled, ExecutionFailed, TooManyCanvases };
struct ReviewOutcome {
  string decision;
};
struct Succeeded {
  std::variant<std::monostate, ReviewOutcome, CanvasList> output;
};
struct Failed {
  Reason reason;
};
struct Interrupted {
  Reason reason;
};
struct InProgress {};
using ExecutionResult = std::variant<InProgress, Succeeded, Failed, Interrupted>;
struct Reviewing {
  Position point;
  TimePoint deadline;
  std::future<string> response;
};
struct Render {
  std::future<bool> response;
  TimePoint deadline;
  bool ready(TimePoint now);
};
struct Rendering {
  Drawings next;
  bool clear;
  double speed;
  TimePoint began, due;
  std::optional<Render> frame;
  bool finalFrame{};
};

struct Angle {
  double degrees;
};
struct Release {};
struct CancelReview {};
struct DrawingCommand {
  string type;
  Object fields;
};
using CommandPayload =
    std::variant<Sleeping, Typing, Confirm, Angle, Release, CancelReview, DrawingCommand, InputAction>;
struct Sending {};
using Execution = std::variant<Sleeping, Typing, Reviewing, Rendering, Sending>;
using Progress = std::variant<Succeeded, Execution>;

struct DrawingState {
  Drawings drawings;
  string previewId;
  Object draft;
  std::optional<Object> visiblePreview;
  Object visibleScene() const { return visiblePreview ? *visiblePreview : drawings.scene(); }
  void commit(Rendering &rendered);
  void clearPreview();
  std::optional<Render> discard(Overlay &, TimePoint);
  std::optional<Render> preview(string id, const Object &, Overlay &, TimePoint);
};

class CommandExecutor {
  Desktop &desktop;
  const DesktopState &app;
  std::optional<Position> cursor;
  void send(const InputAction &, FrameRef stamp);
  CommandPayload decode(string type, const Object &, TimePoint received, TimePoint now) const;
  void render(Rendering &, TimePoint);

public:
  explicit CommandExecutor(Desktop &desktop, Overlay &ui)
      : desktop(desktop), app(desktop.state()), cursor(Position{(app.w + 1) / 2, (app.h + 1) / 2}), ui(ui),
        drawingState{Drawings{app.video_w, app.video_h}} {}
  Overlay &ui;
  Frames frames;
  DrawingState drawingState;
  Array modifiers() const;
  bool allows(string_view type, FrameRef stamp) const;
  int category(string_view type) const;
  bool cursorMonitor() const { return app.activity == ActivityBackend::Cursor; }
  void invalidate() {
    frames.invalidate();
    cursor.reset();
  }
  bool inputPending() const { return desktop.inputPending(); }
  void release() { desktop.release(); }

private:
  friend class Command;
  Progress start(string type, const Object &cmd, FrameRef stamp, TimePoint received, TimePoint now);
  ExecutionResult advance(Execution &, FrameRef stamp, TimePoint now);
  std::optional<Render> rollback(Execution &, TimePoint now);
};
