#include "protocol.hpp"
void retry(const Object &error, int mode, const Object &offer) {
  if (get(error, "code") != "invalid_session")
    return;
  auto m = field(error, "message");
  if (mode == 0 && m == "Unsupported field in session.state_snapshot." &&
      !get(get(offer, "state_snapshot"), "deferred_tasks").is_null())
    throw Retry{1};
  if (mode < 2 && m == "Unsupported field in session.history." &&
      !get(get(offer, "history"), "last_item_sequence").is_null())
    throw Retry{2};
}
void verify(const Object &s, string id, const Json &history, int64_t revision) {
  check(!id.empty() && field(s, "id") == id, "Session ID mismatch");
  check(get(s, "state_revision") == revision, "Restored revision mismatch");
  if (history.is_null()) {
    check(get(s, "history").is_null());
    return;
  }
  for (string_view k :
       {"id", "number", "resume", "retention_days", "remaining_items", "last_item_sequence"}) {
    auto &v = get(history, k);
    check((!v.is_null() || k == "last_item_sequence") && get(s.at("history"), k) == v,
          "Restored history mismatch");
  }
}
string offerBody(Object session, string sdp) {
  if (session.contains("state_snapshot"))
    wireBytes(session.at("state_snapshot"), 7 << 20);
  wireBytes(session, 8 << 20);
  return encode(
      Object{{"session", session}, {"transport", Object{{"type", "webrtc"}, {"dcid", 0}, {"sdp", sdp}}}},
      10 << 20);
}
bool Protocol::waiting() const {
  return std::ranges::any_of(inputs, [](auto &pair) { return pair.second.kind != "commandResult"; });
}
void Protocol::invalidate() {
  scheduler.invalidate();
  frameDue = 0;
}
void Protocol::activity(const Activity &e) {
  if (e.kind == "revoked") {
    stop();
    return;
  }
  if (one(e.kind, {"lost", "restored"}))
    invalidate();
  else
    scheduler.activity(e);
  frameDue = 0;
}

void Protocol::title() {
  if (control.ui.bus || control.ui.gtk)
    control.ui.task(str(tasks.title()));
}
std::expected<void, PromptError> Protocol::submit(string text) {
  if (auto valid = validatePrompt(text); !valid)
    return valid;
  check(active(), "Session not ready");
  auto m = message("input.text.append", {{"source", "typed"}, {"text", text}});
  auto sub = field(m, "event_id");
  m["submission_id"] = sub;
  transmit(m);
  ++turn.value;
  inputs[sub] = {"user", turn};
  invalidate();
  turnPhase = TurnPhase::Submitted;

  tasks.submit(id, text, sub);
  title();
  return {};
}
void Protocol::receive(const Object &m, TimePoint now) {
  auto t = field(m, "type");
  check(!t.empty(), "Missing event type");
  if (t == "session.closed") {
    stop();
    phase = SessionPhase::Closed;
    return;
  }
  if (t == "error") {
    auto &e = m.at("error").as_object();
    if (!ready()) {
      retry(e, mode, sync.restore);
      throw std::runtime_error(field(e, "message", "Session rejected"));
    }
    std::cerr << "[server] " << field(e, "message") << '\n';
    if (!get(e, "client_event_id").is_null()) {
      auto sub = field(e, "client_event_id");
      auto node = inputs.extract(sub);
      if (!node)
        return;
      auto input = node.mapped();
      if (input.kind == "user") {
        if (!tasks.reject(sub))
          return;
        invalidate();
        title();
      } else if (input.turn != turn)
        return;
      else if (input.kind == "reviewResult")
        invalidate();
    }
    turnPhase = TurnPhase::Completed;
    return;
  }
  if (t == "session.created") {
    check(phase == SessionPhase::Negotiating);
    auto &s = m.at("session").as_object();
    verify(s, id, sync.restore.at("history"), sync.revision());
    sync.confirm();
    phase = SessionPhase::Starting;
    db.log(id, t, s);
    tasks.refresh(sync, true);
    title();
    return;
  }
  check(ready(), "Event before session.created");
  if (t.starts_with("memory.")) {
    auto rev = sync.revision();
    archive(sync.handle(m));
    if (sync.revision() != rev) {
      tasks.refresh(sync, false);
      title();
    }
    return;
  }
  if (t == "computer.commands") {
    check(!sync.incomplete(), "Command inside incomplete edit");
    scheduler.enqueue(m, turn, waiting(), tasks.snapshot(), now);
    return;
  }
  if (t == "annotations.clear") {
    scheduler.clear(now);
    return;
  }
  if (t == "input.accepted") {
    auto sub = ident(m.at("client_event_id"));
    auto it = inputs.find(sub);
    bool user = it != inputs.end() ? it->second.kind == "user" : accepted.contains(sub);
    check((it != inputs.end() || user) && get(m, "delivery") == "inference_transport" &&
              (user ? field(m, "submission_id") == sub : get(m, "submission_id").is_null()),
          "Invalid input receipt");
    if (it == inputs.end())
      return;
    auto kind = it->second.kind;
    if (user && it->second.turn == turn && turnPhase == TurnPhase::Submitted)
      turnPhase = TurnPhase::Running;
    inputs.erase(it);
    if (user) {
      accepted.insert(sub);
      scheduler.invalidate(true);
      requestFrame();
      sync.touch();
    }
    db.log(id, t,
           Object{{"kind", kind}, {"submission_id", get(m, "submission_id")}, {"client_event_id", sub}},
           db.local(get(m, "submission_id")));
  } else if (one(t, {"computer.safety.started", "computer.safety.finished"})) {
    auto k = ident(m.at("check_id"));
    if (t == "computer.safety.started")
      scheduler.safetyStarted(k);
    else
      scheduler.safetyFinished(k, get(m, "outcome") == "allowed");
    db.log(id, t, m);
  } else if (t == "tool.call")
    transmit(message("tool.result.submit", {{"call_id", ident(m.at("call_id"))},
                                            {"status", "failed"},
                                            {"output", "Tool not declared by Skydive."}}));
  else if (t == "computer.label.updated") {
    db.log(id, "label", get(m, "title"));
    std::cout << "[STATUS] " << field(m, "title") << '\n';
  } else if (one(t, {"response.done", "turn.completed", "session.completed"}))
    turnPhase = TurnPhase::Completed;
  else if (get(m, "delta").is_string())
    std::cout << field(m, "delta") << std::flush;
  else if (get(m, "text").is_string())
    std::cout << field(m, "text") << '\n';
}

static string_view code(Reason reason) {
  switch (reason) {
  case Reason::Stale:
    return "stale_context";
  case Reason::SafetyBlocked:
    return "safety_blocked";
  case Reason::ReviewCancelled:
    return "review_cancelled";
  case Reason::Cancelled:
    return "cancelled";
  case Reason::ExecutionFailed:
    return "execution_failed";
  case Reason::TooManyCanvases:
    return "too_many_canvases";
  }
  std::unreachable();
}

static Object wireResult(const CommandResult &result, TimePoint completed) {
  return std::visit(
      [&](const auto &value) -> Object {
        using T = std::decay_t<decltype(value)>;
        if constexpr (std::is_same_v<T, Succeeded>) {
          Object msg{{"status", "succeeded"}, {"timestamp", completed.time_since_epoch().count() / 1000}};
          if (auto review = std::get_if<ReviewOutcome>(&value.output))
            msg["output"] = Object{{"review", review->decision}};
          if (auto list = std::get_if<CanvasList>(&value.output)) {
            Array out;
            for (auto &canvas : *list)
              out.emplace_back(
                  Object{{"canvas_id", canvas.id}, {"status", canvas.open ? "open" : "closed"}});
            msg["output"] = Object{{"canvases", std::move(out)}};
          }
          return msg;
        } else if constexpr (std::is_same_v<T, Cancelled>)
          throw std::logic_error("Withdrawn command has no wire result");
        else
          return {{"status", std::is_same_v<T, Failed>    ? "failed"
                             : std::is_same_v<T, Skipped> ? "skipped"
                                                          : "interrupted"},
                  {"code", code(value.reason)}};
      },
      result);
}

void Protocol::report(CommandScheduler::Report w) {
  auto &outcome = w.completion.result;
  auto success = std::get_if<Succeeded>(&outcome);
  auto local = tasks.local(w.snapshot, w.kind, w.completion.target);
  auto result = wireResult(outcome, w.completed);
  result["command_id"] = w.id.value;
  db.log(id, "command", w.completion.original, local);
  db.log(id, "command_result", result, local);
  if (std::holds_alternative<Failed>(outcome))
    transmit(message("client.error", {{"command_id", w.id.value},
                                      {"code", "command_failed"},
                                      {"message", "Command did not complete"},
                                      {"observed_at_ntp_ms", ntp_ms()}}));
  auto m = message("computer.command.results",
                   {{"results", Array{result}}, {"held_modifiers", control.modifiers()}});
  transmit(m);
  bool review = w.kind == CommandKind::Confirm;
  if (review || !success || !std::holds_alternative<std::monostate>(success->output))
    inputs[field(m, "event_id")] = {review ? "reviewResult" : "commandResult", w.turn};
  if (!success)
    return;
  if (w.kind == CommandKind::Hangup) {
    stop();
    return;
  }
  sync.touch();
  if (tasks.complete(w.snapshot, w.kind, w.completion.target, local))
    turnPhase = TurnPhase::Completed;
  if (targetsTask(w.kind) || w.kind == CommandKind::Finish)
    title();
}
void Protocol::dispatch(TimePoint now) {
  if (!active())
    return;
  if (auto result = scheduler.step(waiting(), now)) {
    report(std::move(*result));
    frameDue = now.time_since_epoch().count() + 120;
  }
}
void Protocol::stop() {
  if (closing())
    return;
  phase = SessionPhase::Closing;
  scheduler.stop();
}
