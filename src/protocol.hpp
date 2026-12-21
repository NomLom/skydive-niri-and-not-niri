#pragma once
#include "history.hpp"
#include "controls.hpp"
struct Retry {
  int mode;
};
void retry(const Object &error, int mode, const Object &offer);
void verify(const Object &session, string id, const Json &history, int64_t revision);
string offerBody(Object session, string sdp);
struct Protocol {
  Database &db;
  History &sync;
  Controls &control;
  std::function<void(Packet)> send;
  std::function<void(Replies)> archive;
  string id;
  bool ready{}, closing{}, finished{}, remoteClosed{};
  int mode{};
  int64_t batch = 0, turn = 0, serial = 0, denied = 0;
  double frameDue = 0;
  struct Input {
    string kind;
    int64_t turn;
  };
  std::map<string, Input> inputs;
  std::set<string> accepted, checks, terminal;
  struct Remote {
    Json row;
    int64_t since;
  };
  using Tasks = std::map<string, Remote>;
  struct Selection {
    Json local;
    std::optional<Remote> task;
  };
  std::shared_ptr<Tasks> tasks = std::make_shared<Tasks>();
  std::shared_ptr<Selection> selection = std::make_shared<Selection>();
  struct Command {
    string type, cancel;
    int64_t turn, denied, order{};
    Json stamp;
    bool blocked{};
  };
  struct Batch {
    std::shared_ptr<Tasks> tasks;
    std::shared_ptr<Selection> selection;
    string skip;
  };
  struct Work {
    string id;
    Object update;
    std::shared_ptr<Command> command;
    std::shared_ptr<Batch> batch;
    double received;
    bool stale;
    Json stamp;
  };
  std::map<string, std::shared_ptr<Command>> pending;
  std::deque<Work> queue;
  bool cleanupPending{};
  void receive(const Object &);
  void submit(string text);
  void dispatch(const Pump &);
  void interrupt(string why, int64_t from = 0, const Activity *activity = nullptr);
  void invalidate();
  void enqueue(const Object &);
  bool waiting() const;
  void activity(const Activity &);
  void refresh(bool initial);
  Selection selected(const Selection &, const Tasks &) const;
  void title();
  void report(const Work &, Object);
  void transmit(Object m) { send({encode(m)}); }
};
