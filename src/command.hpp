#pragma once
#include "controls.hpp"

struct CommandId {
  string value;
  auto operator<=>(const CommandId &) const = default;
};
struct TurnId {
  int64_t value{};
  auto operator<=>(const TurnId &) const = default;
};
struct BatchId {
  int64_t value{};
};
struct FrameTimestamp {
  int64_t value;
};

class SafetyGate {
  std::set<string> checks;
  int64_t denials{};

public:
  void start(string id) { check(checks.insert(id).second, "Duplicate safety check"); }
  void finish(string id, bool allowed) {
    check(checks.erase(id) == 1, "Unknown safety check");
    if (!allowed)
      ++denials;
  }
  bool pending() const { return !checks.empty(); }
  int64_t generation() const { return denials; }
};

struct Receiving {};
struct Ready {};
struct StartingExecution {};
struct DiscardingPreview {
  Render render;
};
struct WaitingForSafety {};
struct Running {
  Execution execution;
};
struct RollingBack {
  Render render;
};
struct Succeeded {
  Json output;
};
struct Failed {
  string reason;
};
struct Skipped {
  string reason;
};
struct Interrupted {
  string reason;
};
struct Cancelled {};
using CommandResult = std::variant<Succeeded, Failed, Skipped, Interrupted, Cancelled>;
Object encodeResult(const CommandResult &, TimePoint);

struct CommandReady {
  int64_t order;
  std::optional<TaskId> target;
};
struct CancelRequested {
  string reason;
};
struct PreviewDiscarded {};
struct ExecutionPermitted {};
struct ExecutionStarted {
  Execution execution;
};
struct CommandCompleted {
  CommandResult result;
};
using CommandEvent = std::variant<CommandReady, CancelRequested, DiscardingPreview, PreviewDiscarded,
                                  ExecutionPermitted, ExecutionStarted, RollingBack, CommandCompleted>;
enum class CommandEffect { None, Start, Report };

class Command {
  using State = std::variant<Receiving, Ready, DiscardingPreview, WaitingForSafety, StartingExecution,
                             Running, RollingBack, CommandResult>;
  State state;
  string cancellation;
  int64_t sequence{};
  std::optional<FrameTimestamp> capture;
  std::optional<TaskId> target;

public:
  string type;
  const TurnId turn;
  const int64_t generation;
  Command(string type, TurnId turn, int64_t generation)
      : type(std::move(type)), turn(turn), generation(generation) {}
  void reference(const Json &value) {
    if (!capture && !value.is_null())
      capture = FrameTimestamp{integer(value)};
  }
  Json stamp() const { return capture ? Json(capture->value) : nil; }
  std::optional<TaskId> task() const { return target; }
  int64_t order() const { return sequence; }
  const string &cancelReason() const { return cancellation; }
  bool cancelled() const { return !cancellation.empty(); }
  template <class T> T *as() { return std::get_if<T>(&state); }
  bool receiving() const { return std::holds_alternative<Receiving>(state); }
  CommandEffect handle(CommandEvent event);
};

inline bool cleanup(string_view t) {
  return one(t, {"release", "confirm.cancel"});
}
inline bool independent(string_view t) {
  return cleanup(t) || one(t, {"canvas.list", "annotations.clear"});
}
