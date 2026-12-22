#pragma once
#include "tasks.hpp"
#include "command.hpp"
struct Retry {
  int mode;
};
void retry(const Object &error, int mode, const Object &offer);
void verify(const Object &session, string id, const Json &history, int64_t revision);
string offerBody(Object session, string sdp);

class CommandScheduler {
  struct Batch {
    TaskStore::Snapshot snapshot;
    string skip;
  };
  enum class Op { Preview, Execute, Cancel, Clear };
  struct Work {
    CommandId id;
    Object update;
    std::shared_ptr<Command> command;
    std::shared_ptr<Batch> batch;
    TimePoint received;
    bool stale;
    Json stamp;
    Op op;
  };
  CommandExecutor &control;
  SafetyGate safety;
  BatchId batch;
  int64_t serial{};
  std::map<CommandId, std::shared_ptr<Command>> pending;
  std::set<CommandId> terminal;
  std::deque<Work> queue;
  std::optional<Render> previewRender;
  bool cleanupPending{};
  void interrupt(string why, int64_t from = 0, const Activity *activity = nullptr);
  std::optional<CommandResult> advance(Work &, bool waiting, TimePoint now);

public:
  explicit CommandScheduler(CommandExecutor &control) : control(control) {}
  void enqueue(const Object &, TurnId, bool, TaskStore::Snapshot, TimePoint);
  void clear(TimePoint);
  void invalidate();
  void activity(const Activity &e) { interrupt("stale_context", 0, &e); }
  void safetyStarted(string id) { safety.start(id); }
  void safetyFinished(string id, bool allowed) { safety.finish(id, allowed); }
  struct Report {
    string id, type;
    TurnId turn;
    std::optional<TaskId> target;
    TaskStore::Snapshot snapshot;
    Object command, result;
  };
  std::optional<Report> step(bool waiting, TimePoint now);
  void stop();
};

enum class SessionPhase { Opening, Negotiating, Starting, Active, Closing, Closed };
enum class TurnPhase { Idle, Submitted, Running, Completed };
class Protocol {
  Database &db;
  History &sync;
  CommandExecutor &control;
  TaskStore tasks;
  CommandScheduler scheduler;
  std::function<void(Packet)> send;
  std::function<void(Replies)> archive;
  string id;
  SessionPhase phase;
  TurnPhase turnPhase = TurnPhase::Idle;
  int mode;
  TurnId turn;
  double frameDue{};
  struct Input {
    string kind;
    TurnId turn;
  };
  std::map<string, Input> inputs;
  std::set<string> accepted;
  void title();
  void report(CommandScheduler::Report);
  void transmit(Object m) { send({encode(m)}); }

public:
  Protocol(Database &db, History &sync, CommandExecutor &control, std::function<void(Packet)> send,
           std::function<void(Replies)> archive, string id = {}, int mode = 0)
      : db(db), sync(sync), control(control), tasks(db), scheduler(control), send(std::move(send)),
        archive(std::move(archive)), id(std::move(id)),
        phase(this->id.empty() ? SessionPhase::Opening : SessionPhase::Negotiating), mode(mode) {}
  void answer(string sessionId) {
    check(phase == SessionPhase::Opening && !sessionId.empty());
    id = std::move(sessionId);
    phase = SessionPhase::Negotiating;
  }
  bool active() const { return phase == SessionPhase::Active; }
  bool ready() const { return phase == SessionPhase::Starting || phase == SessionPhase::Active; }
  bool closing() const { return phase == SessionPhase::Closing || phase == SessionPhase::Closed; }
  bool remoteClosed() const { return phase == SessionPhase::Closed; }
  bool finished() const { return turnPhase == TurnPhase::Completed; }
  void started() {
    check(phase == SessionPhase::Starting);
    phase = SessionPhase::Active;
  }
  void requestFrame() { frameDue = 0; }
  bool needsFrame() const { return now_ms() >= frameDue; }
  void capturing() { frameDue = INFINITY; }
  Json taskTitle() const { return tasks.title(); }
  void receive(const Object &, TimePoint now = monotonicNow());
  std::expected<void, PromptError> submit(string text);
  void dispatch(TimePoint now = monotonicNow());
  void invalidate();
  void stop();
  bool waiting() const;
  void activity(const Activity &);
};
