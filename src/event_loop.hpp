#pragma once
#include "protocol.hpp"

enum class StopRequest { Disconnect, NewHistory, Exit };
inline std::optional<StopRequest> stopRequest(string_view line) {
  if (line == "/disconnect")
    return StopRequest::Disconnect;
  if (line == "/new")
    return StopRequest::NewHistory;
  if (line == "exit" || line == "quit")
    return StopRequest::Exit;
  return {};
}

inline void pumpEvents(bool idle) {
  while (g_main_context_iteration(g_main_context_get_thread_default(), false)) {
  }
  check(!interrupted, "Interrupted");
  if (idle)
    g_usleep(2000);
}

// One owner dispatches all events. Command effects never call back into the loop.
class EventLoop {
  Protocol &protocol;
  std::optional<TimePoint> deadline;

public:
  explicit EventLoop(Protocol &protocol) : protocol(protocol) {}
  void poll() const { pumpEvents(!protocol.canContinueTyping()); }
  void singleTurn(TimePoint until) { deadline = until; }
  bool active(TimePoint now = monotonicNow()) {
    if (interrupted || (deadline && (now >= *deadline || protocol.finished())))
      protocol.stop();
    return !protocol.closing();
  }
  bool advance(TimePoint now = monotonicNow()) {
    if (!active(now))
      return false;
    protocol.dispatch(now);
    return active(now);
  }
  void stop() { protocol.stop(); }
};

class CaptureJob {
  std::future<Frame> video;
  TimePoint started;
  bool first = true;

public:
  bool pending() const { return video.valid(); }
  void launch(std::function<Frame()> capture, TimePoint now = monotonicNow()) {
    check(!pending());
    started = now;
    video = std::async(std::launch::async, std::move(capture));
  }
  std::optional<Frame> take(TimePoint now = monotonicNow()) {
    if (!pending())
      return {};
    try {
      check(now - started < std::chrono::seconds(8), "Capture timeout");
      if (video.wait_for(std::chrono::seconds(0)) != std::future_status::ready)
        return {};
      Frame result = video.get();
      first = false;
      return result;
    } catch (const std::exception &e) {
      if (first)
        throw BackendError(e.what());
      throw std::runtime_error(e.what());
    }
  }
  ~CaptureJob() {
    if (pending())
      video.wait();
  }
};
