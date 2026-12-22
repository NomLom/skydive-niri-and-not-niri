#pragma once
#include "controls.hpp"
#include "command_kind.hpp"

struct CommandId {
  string value;
  auto operator<=>(const CommandId &) const = default;
};
struct TurnId {
  int64_t value{};
  auto operator<=>(const TurnId &) const = default;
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

struct Skipped {
  Reason reason;
};
struct Cancelled {
  Reason reason = Reason::Cancelled;
};
using CommandResult = std::variant<Succeeded, Failed, Skipped, Interrupted, Cancelled>;

struct DispatchContext {
  bool waiting;
  std::optional<Reason> batchFailure;
  TimePoint now;
};

struct CommandCompletion {
  CommandResult result;
  Object original;
  std::optional<TaskId> target;
  std::optional<Reason> failure() const;
  bool reportable() const { return !std::holds_alternative<Cancelled>(result); }
};

// Only step() can start effects or produce a terminal completion. Incoming
// updates request cancellation without reentering an in-flight effect.
class Command {
  struct Receiving {
    bool suppressed{};
  };
  struct Ready {};
  struct Discarding {
    Render render;
  };
  struct WaitingForSafety {
    std::optional<Typing> prepared;
  };
  struct Running {
    Execution execution;
  };
  struct RollingBack {
    Render render;
    CommandResult outcome;
  };
  struct Finished {};
  using State =
      std::variant<Receiving, Ready, Discarding, WaitingForSafety, Running, RollingBack, Finished>;
  State state = Receiving{};
  string name;
  FrameRef capture;
  CommandExecutor &executor;
  const SafetyGate &safety;
  const int64_t generation;
  std::optional<Reason> interruption;
  bool withdrawn{};
  int64_t sequence{};
  Object fields;
  std::optional<TaskId> target;
  TimePoint received{};
  bool stale{};

  bool cleanup() const;
  bool independent() const;
  CommandCompletion finish(CommandResult result);
  std::optional<CommandCompletion> run(TimePoint);

public:
  const CommandId id;
  const TurnId turn;
  Command(CommandId id, TurnId turn, CommandExecutor &executor, const SafetyGate &gate)
      : executor(executor), safety(gate), generation(gate.generation()), id(std::move(id)), turn(turn) {
    check(!this->id.value.empty());
  }
  struct ClearOverlay {};
  Command(ClearOverlay, CommandExecutor &executor, const SafetyGate &gate, TimePoint now);
  Command(const Command &) = delete;
  Command &operator=(const Command &) = delete;
  CommandKind kind() const { return commandKind(name); }
  string_view type() const { return name; }
  int64_t order() const { return sequence; }
  bool receiving() const { return std::holds_alternative<Receiving>(state) && !withdrawn; }
  bool finished() const { return std::holds_alternative<Finished>(state); }
  FrameRef update(string type, FrameRef frame, bool suppressed);
  void ready(Object original, int64_t order, TimePoint now, bool waiting);
  void interrupt(Reason);
  void acknowledgeInput();
  bool withdraw();
  enum class Preview { Wait, Ignore, Discard, Show };
  Preview preview(const DispatchContext &, bool stale) const;
  std::optional<CommandCompletion> step(const DispatchContext &);
};
