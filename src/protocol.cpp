#include "protocol.hpp"
static bool cleanup(string_view t) {
  return one(t, {"release", "confirm.cancel"});
}
static bool independent(string_view t) {
  return cleanup(t) || one(t, {"canvas.list", "annotations.clear"});
}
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
    encode(session.at("state_snapshot"), 7 << 20);
  encode(session, 8 << 20);
  return encode(
      Object{{"session", session}, {"transport", Object{{"type", "webrtc"}, {"dcid", 0}, {"sdp", sdp}}}},
      10 << 20);
}
bool Protocol::waiting() const {
  return std::ranges::any_of(inputs, [](auto &pair) { return pair.second.kind != "commandResult"; });
}
void Protocol::invalidate() {
  control.invalidate();
  interrupt("stale_context");
  cleanupPending = true;
  frameDue = 0;
}
void Protocol::interrupt(string why, int64_t from, const Activity *activity) {
  for (auto &[_, ptr] : pending) {
    auto &c = *ptr;
    if (activity) {
      int k = activity->dragging && c.type == "move" ? CLICK : category(c.type);
      if (k < 0 || (!eq(app.activity, "cursor") && k != CLICK && activity->kind != "click" &&
                    !(activity->kind == "keyboard" && k == KEYBOARD)))
        continue;
    }
    if (c.order && c.order < from)
      continue;
    if (why == "safety_blocked" && !c.order) {
      c.blocked = true;
      continue;
    }
    if (c.order && (why == "safety_blocked" ? independent(c.type) : cleanup(c.type)))
      continue;
    c.stamp = nullptr;
    if (c.cancel.empty())
      c.cancel = why;
  }
}
void Protocol::activity(const Activity &e) {
  if (e.kind == "revoked") {
    closing = true;
    return;
  }
  if (one(e.kind, {"lost", "restored"}))
    invalidate();
  else
    interrupt("stale_context", 0, &e);
  frameDue = 0;
}
void Protocol::enqueue(const Object &m) {
  check(ready && !sync.incomplete(), "Command inside incomplete edit");
  check(integer(m.at("batch_seq"), 1) == batch + 1, "Batch sequence mismatch");
  auto &updates = m.at("updates").as_array();
  check(pending.size() + updates.size() <= 4096 && queue.size() + updates.size() <= 4096,
        "Desktop queue full");
  auto stamp = get(m, "input_video_capture_ntp_ms");
  if (!stamp.is_null())
    integer(stamp);
  // Later edits can change the active task while an earlier batch waits for review.
  auto group = std::make_shared<Batch>(Batch{tasks, selection});
  double received = now_ms();
  int64_t from = INT64_MAX;
  auto cancelReview = [&](Command &c) {
    if (c.type == "confirm") {
      if (c.order)
        from = std::min(from, c.order);
      if (c.cancel.empty())
        c.cancel = "review_cancelled";
    }
  };
  for (auto &v : updates) {
    auto &u = v.as_object();
    auto key = ident(u.at("command_id"));
    auto op = field(u, "op");
    check(one(op, {"ready", "begin", "delta", "cancelled"}));
    bool final = op == "ready";
    auto &kind = final ? u.at("command").at("type") : get(u, "command_type");
    if (final || !kind.is_null())
      check(ident(kind).starts_with("computer."), "Invalid command prefix");
    auto t = commandType(str(kind));
    auto capture = fallback(get(u, "input_video_capture_ntp_ms"), stamp);
    if (!capture.is_null())
      integer(capture);
    if (op == "cancelled") {
      if (auto it = pending.find(key); it != pending.end()) {
        auto &c = *it->second;
        cancelReview(c);
        if (c.cancel.empty())
          c.cancel = "cancelled";
        pending.erase(it);
      }
      terminal.insert(key);
      queue.push_back({key, u, nullptr, group, received, false, nullptr});
      continue;
    }
    if (terminal.contains(key))
      continue;
    auto &ptr = pending[key];
    if (!ptr)
      ptr = std::make_shared<Command>(Command{t, {}, turn, denied});
    auto &c = *ptr;
    if (c.order)
      continue;
    if (c.stamp.is_null())
      c.stamp = capture;
    if (!t.empty())
      c.type = t;
    if (final) {
      c.order = ++serial;
      if (c.blocked && !independent(t) && c.cancel.empty())
        c.cancel = "safety_blocked";
      if (cleanup(t))
        c.cancel.clear();
      if (t == "confirm.cancel")
        for (auto &[_, p] : pending)
          cancelReview(*p);
    }
    queue.push_back(
        {key, u, ptr, group, received, waiting() || (final && !control.allows(t, c.stamp)), c.stamp});
  }
  ++batch;
  if (from != INT64_MAX)
    interrupt("review_cancelled", from);
}
Protocol::Selection Protocol::selected(const Selection &s, const Tasks &table) const {
  if (!s.task)
    return s;
  auto it = table.find(key(s.task->row.at("id")));
  if (it != table.end() && it->second.since == s.task->since)
    return {s.local, it->second};
  return {};
}
void Protocol::title() {
  auto s = selected(*selection, *tasks);
  string label;
  if (s.task)
    label = field(s.task->row, "title", field(s.task->row, "request"));
  if (control.ui.bus || control.ui.gtk)
    control.ui.task(label);
}
void Protocol::refresh(bool initial) {
  auto table = std::make_shared<Tasks>();
  std::optional<Remote> activated;
  for (auto &row : sync.snapshot.at("tasks").as_array()) {
    auto k = key(row.at("id"));
    auto it = tasks->find(k);
    bool same = it != tasks->end() && get(row, "state") == get(it->second.row, "state") &&
                get(row, "submission_id") == get(it->second.row, "submission_id");
    Remote r{row, same ? it->second.since : sync.revision()};
    (*table)[k] = r;
    if (!activated && get(row, "state") == "active" && (initial || !same))
      activated = r;
  }
  tasks = table;
  if (initial || activated)
    selection = std::make_shared<Selection>(
        Selection{activated ? db.local(get(activated->row, "submission_id")) : nil, activated});
  title();
}
void Protocol::submit(string text) {
  check(ready && !text.empty() && text.size() <= 8192, "Input must be 1–8192 UTF-8 bytes");
  auto m = message("input.text.append", {{"source", "typed"}, {"text", text}});
  auto sub = field(m, "event_id");
  m["submission_id"] = sub;
  transmit(m);
  inputs[sub] = {"user", ++turn};
  invalidate();
  finished = false;
  double now = g_get_real_time() / 1e6;
  db.query("INSERT INTO tasks(session_id,request,submission_id,source,state,created,activated) "
           "VALUES(?,?,?,'text','active',?,?)",
           {id, text, sub, now, now});
  selection = std::make_shared<Selection>(Selection{db.local(Json(sub)), {}});
  title();
  db.log(id, "input.text.append", Object{{"submission_id", sub}}, selection->local);
}
void Protocol::receive(const Object &m) {
  auto t = field(m, "type");
  check(!t.empty(), "Missing event type");
  if (t == "session.closed") {
    closing = remoteClosed = true;
    return;
  }
  if (t == "error") {
    auto &e = m.at("error").as_object();
    if (!ready) {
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
        auto local = db.local(Json(sub));
        if (local.is_null())
          return;
        db.query("UPDATE tasks SET state='dismissed',deactivated=? WHERE id=?",
                 {g_get_real_time() / 1e6, local});
        if (local != selected(*selection, *tasks).local)
          return;
        invalidate();
        selection = std::make_shared<Selection>();
        title();
      } else if (input.turn != turn)
        return;
      else if (input.kind == "reviewResult")
        invalidate();
    }
    finished = true;
    return;
  }
  if (t == "session.created") {
    check(!ready && !closing);
    auto &s = m.at("session").as_object();
    verify(s, id, sync.restore.at("history"), sync.revision());
    sync.confirm();
    ready = true;
    db.log(id, t, s);
    refresh(true);
    return;
  }
  check(ready, "Event before session.created");
  if (t.starts_with("memory.")) {
    auto rev = sync.revision();
    archive(sync.handle(m));
    if (sync.revision() != rev)
      refresh(false);
    return;
  }
  if (t == "computer.commands") {
    enqueue(m);
    return;
  }
  if (t == "annotations.clear") {
    queue.push_back({{}, m});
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
    inputs.erase(it);
    if (user) {
      accepted.insert(sub);
      invalidate();
      sync.touch();
    }
    db.log(id, t,
           Object{{"kind", kind}, {"submission_id", get(m, "submission_id")}, {"client_event_id", sub}},
           db.local(get(m, "submission_id")));
  } else if (one(t, {"computer.safety.started", "computer.safety.finished"})) {
    auto k = ident(m.at("check_id"));
    if (t == "computer.safety.started")
      check(checks.insert(k).second, "Duplicate safety check");
    else {
      check(checks.erase(k) == 1, "Unknown safety check");
      if (get(m, "outcome") != "allowed")
        ++denied;
    }
    db.log(id, t, m);
  } else if (t == "tool.call")
    transmit(message("tool.result.submit", {{"call_id", ident(m.at("call_id"))},
                                            {"status", "failed"},
                                            {"output", "Tool not declared by Skydive."}}));
  else if (t == "computer.label.updated") {
    db.log(id, "label", get(m, "title"));
    std::cout << "[STATUS] " << field(m, "title") << '\n';
  } else if (one(t, {"response.done", "turn.completed", "session.completed"}))
    finished = true;
  else if (get(m, "delta").is_string())
    std::cout << field(m, "delta") << std::flush;
  else if (get(m, "text").is_string())
    std::cout << field(m, "text") << '\n';
}
void Protocol::report(const Work &w, Object result) {
  auto &c = *w.command;
  auto &cmd = w.update.at("command");
  auto &b = *w.batch;
  auto sel = selected(*b.selection, *b.tasks);
  bool targeted = one(c.type, {"task.activate", "task.finish", "task.dismiss"});
  auto it = targeted && get(cmd, "task_id").is_number() ? b.tasks->find(js::serialize(cmd.at("task_id")))
                                                        : b.tasks->end();
  auto local =
      targeted ? (it == b.tasks->end() ? nil : db.local(get(it->second.row, "submission_id"))) : sel.local;
  result["command_id"] = w.id;
  db.log(id, "command", cmd, local);
  db.log(id, "command_result", result, local);
  if (get(result, "status") == "failed")
    transmit(message("client.error", {{"command_id", w.id},
                                      {"code", "command_failed"},
                                      {"message", "Command did not complete"},
                                      {"observed_at_ntp_ms", ntp_ms()}}));
  auto m = message("computer.command.results",
                   {{"results", Array{result}}, {"held_modifiers", control.modifiers()}});
  transmit(m);
  bool review = c.type == "confirm", success = get(result, "status") == "succeeded";
  if (review || !success || result.contains("output"))
    inputs[field(m, "event_id")] = {review ? "reviewResult" : "commandResult", c.turn};
  if (!success)
    return;
  if (c.type == "hangup") {
    closing = true;
    return;
  }
  sync.touch();
  if (c.type == "task.activate") {
    if (it == b.tasks->end())
      return;
    db.query("UPDATE tasks SET state='active',activated=?,deactivated=NULL WHERE id=?",
             {g_get_real_time() / 1e6, local});
    *b.selection = {local, it->second};
  } else if (targeted || one(c.type, {"finish", "stop"})) {
    db.query("UPDATE tasks SET state=?,deactivated=? WHERE id=?",
             {c.type == "task.dismiss" ? "dismissed" : "done", g_get_real_time() / 1e6, local});
    if (targeted && (!sel.task || get(cmd, "task_id") != get(sel.task->row, "id")) &&
        (local.is_null() || sel.local != local))
      return;
    *b.selection = {};
    if (b.selection == selection)
      finished = true;
  } else
    return;
  if (b.selection == selection)
    title();
}
void Protocol::dispatch(const Pump &pump) {
  if (!ready || closing)
    return;
  if (cleanupPending) {
    cleanupPending = false;
    control.release();
    control.discard(pump);
  }
  if (closing || queue.empty())
    return;
  auto ptr = queue.front().command;
  if (ptr && ptr->cancel.empty() && ptr->denied == denied && !checks.empty() &&
      queue.front().batch->skip.empty())
    return;
  Work w = std::move(queue.front());
  queue.pop_front();
  if (w.id.empty()) {
    control.execute("annotations.clear", {}, nil, now_ms(), pump);
    return;
  }
  auto discard = [&] {
    if (control.previewId == w.id)
      control.discard(pump);
  };
  if (!ptr) {
    discard();
    control.release();
    return;
  }
  auto &c = *ptr;
  auto &t = c.type;
  auto &skip = w.batch->skip;
  std::exception_ptr fatal;
  auto advance = [&] {
    try {
      pump();
    } catch (...) {
      fatal = std::current_exception();
      throw;
    }
  };
  if (get(w.update, "op") != "ready") {
    if (!pending.contains(w.id) || c.blocked || !c.cancel.empty() || !skip.empty() || denied != c.denied)
      return;
    if (w.stale || waiting() || !control.frames.match(w.stamp)) {
      discard();
      return;
    }
    try {
      control.preview(w.id, w.update, advance);
    } catch (const std::exception &) {
      if (fatal)
        std::rethrow_exception(fatal);
      discard();
    }
    return;
  }
  if (!pending.contains(w.id) || !terminal.insert(w.id).second)
    return;
  discard();
  Object r;
  auto fail = [&](string reason, string status = "skipped") { r = {{"status", status}, {"code", reason}}; };
  if (!skip.empty() && !cleanup(t))
    fail(skip);
  else if (!c.cancel.empty())
    fail(c.cancel);
  else if (c.denied != denied)
    fail("safety_blocked");
  else if ((w.stale || waiting()) && !independent(t))
    fail("stale_context");
  else {
    auto step = [&] {
      advance();
      check(!closing && c.cancel.empty(), "Command cancelled");
    };
    try {
      r = control.execute(t, w.update.at("command").as_object(), w.stamp, w.received, step);
    } catch (const std::exception &e) {
      if (fatal)
        std::rethrow_exception(fatal);
      if (!c.cancel.empty())
        fail(c.cancel, "interrupted");
      else
        fail(string_view(e.what()) == "too_many_canvases" ? "too_many_canvases" : "execution_failed",
             "failed");
    }
  }
  pending.erase(w.id);
  if (get(r, "status") != "succeeded") {
    control.release();
    if (skip.empty())
      skip = field(r, "code", "cancelled");
    if (t == "confirm")
      interrupt(skip);
  }
  if (!closing)
    report(w, r);
  frameDue = now_ms() + 120;
}
