#include "protocol.hpp"

void CommandScheduler::invalidate() {
  control.invalidate();
  interrupt("stale_context");
  cleanupPending = true;
}
void CommandScheduler::interrupt(string why, int64_t from, const Activity *activity) {
  for (auto &[_, ptr] : pending) {
    auto &c = *ptr;
    if (activity) {
      int k = activity->dragging && c.type == "move" ? CLICK : control.category(c.type);
      if (k < 0 || (!control.cursorMonitor() && k != CLICK && activity->kind != "click" &&
                    !(activity->kind == "keyboard" && k == KEYBOARD)))
        continue;
    }
    if (!c.receiving() && (c.order() < from || cleanup(c.type)))
      continue;
    c.handle(CancelRequested{why});
  }
}
void CommandScheduler::enqueue(const Object &m, TurnId turn, bool waiting, TaskStore::Snapshot snapshot,
                               TimePoint now) {
  check(integer(m.at("batch_seq"), 1) == batch.value + 1, "Batch sequence mismatch");
  auto &updates = m.at("updates").as_array();
  check(pending.size() + updates.size() <= 4096 && queue.size() + updates.size() <= 4096,
        "Desktop queue full");
  auto stamp = get(m, "input_video_capture_ntp_ms");
  if (!stamp.is_null())
    integer(stamp);
  // Later edits can change the active task while an earlier batch waits for review.
  auto group = std::make_shared<Batch>(Batch{std::move(snapshot)});

  int64_t from = INT64_MAX;
  auto cancelReview = [&](Command &c) {
    if (c.type == "confirm") {
      if (c.order())
        from = std::min(from, c.order());
      c.handle(CancelRequested{"review_cancelled"});
    }
  };
  for (auto &v : updates) {
    auto &u = v.as_object();
    CommandId key{ident(u.at("command_id"))};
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
        c.handle(CancelRequested{"cancelled"});
        pending.erase(it);
      }
      terminal.insert(key);
      queue.push_back({key, u, nullptr, group, now, false, nullptr, Op::Cancel});
      continue;
    }
    if (terminal.contains(key))
      continue;
    auto &ptr = pending[key];
    if (!ptr)
      ptr = std::make_shared<Command>(t, turn, safety.generation());
    auto &c = *ptr;
    if (c.order())
      continue;
    c.reference(capture);
    if (!t.empty())
      c.type = t;
    if (final) {
      c.handle(CommandReady{++serial, targetsTask(t) ? TaskId::tryParse(get(u.at("command"), "task_id"))
                                                     : std::nullopt});
      if (t == "confirm.cancel")
        for (auto &[_, p] : pending)
          cancelReview(*p);
    }
    queue.push_back({key, u, ptr, group, now, waiting || (final && !control.allows(t, c.stamp())),
                     c.stamp(), final ? Op::Execute : Op::Preview});
  }
  ++batch.value;
  if (from != INT64_MAX)
    interrupt("review_cancelled", from);
}

void CommandScheduler::clear(TimePoint now) {
  check(queue.size() < 4096, "Desktop queue full");
  auto command = std::make_shared<Command>("annotations.clear", TurnId{}, safety.generation());
  command->handle(CommandReady{++serial});
  queue.push_back(
      {{}, Object{{"command", Object{}}}, command, std::make_shared<Batch>(), now, false, nil, Op::Clear});
}

std::optional<CommandResult> CommandScheduler::advance(Work &work, bool waiting, TimePoint now) {
  auto &command = *work.command;
  auto &type = command.type;
  auto &scene = control.drawingState;
  if (auto rollback = command.as<RollingBack>()) {
    if (!rollback->render.ready(now))
      return {};
    if (command.cancelled())
      return Interrupted{command.cancelReason()};
    return Failed{"execution_failed"};
  }
  if (auto running = command.as<Running>()) {
    auto &execution = running->execution;
    if (!command.cancelled()) {
      try {
        auto result = control.advance(execution, work.stamp, now);
        if (!result)
          return Interrupted{"review_cancelled"};
        if (!*result)
          return {};
        return Succeeded{std::move((*result)->output)};
      } catch (const std::exception &) {
        // A rejected frame must be rolled back before another command can render.
      }
    }
    if (auto render = control.rollback(execution, now)) {
      command.handle(RollingBack{std::move(*render)});
      return {};
    }
    if (command.cancelled())
      return Interrupted{command.cancelReason()};
    return Failed{"execution_failed"};
  }
  if (command.as<Ready>()) {
    if (!work.id.value.empty() && scene.previewId == work.id.value) {
      auto render = scene.discard(control.ui, now);
      command.handle(DiscardingPreview{std::move(*render)});
      return {};
    }
    command.handle(PreviewDiscarded{});
  }
  if (auto discard = command.as<DiscardingPreview>()) {
    if (!discard->render.ready(now))
      return {};
    command.handle(PreviewDiscarded{});
  }
  // All asynchronous preparation has finished. No event dispatch between this
  // decision and the first effect. Keep the head in place while checks are open.
  if (work.op != Op::Clear) {
    if (!pending.contains(work.id))
      return Cancelled{};
    if (!work.batch->skip.empty() && !cleanup(type))
      return Skipped{work.batch->skip};
    if (command.cancelled())
      return Skipped{command.cancelReason()};
    if (command.generation != safety.generation())
      return Skipped{"safety_blocked"};
    if (safety.pending())
      return {};
    if ((work.stale || waiting) && !independent(type))
      return Skipped{"stale_context"};
    if ((type == "confirm" || type == "hangup" || (drawing(type) && !independent(type))) &&
        !control.frames.match(work.stamp))
      return Skipped{"stale_context"};
    if (!control.allows(type, work.stamp))
      return Skipped{"stale_context"};
  }
  check(command.handle(ExecutionPermitted{}) == CommandEffect::Start);
  try {
    if (targetsTask(type) && !command.task())
      return Failed{"execution_failed"};
    auto progress =
        control.start(type, work.update.at("command").as_object(), work.stamp, work.received, now);
    if (auto success = std::get_if<Success>(&progress))
      return Succeeded{std::move(success->output)};
    command.handle(ExecutionStarted{std::get<Execution>(std::move(progress))});
    return {};
  } catch (const TooManyCanvases &) {
    return Failed{"too_many_canvases"};
  } catch (const std::exception &) {
    return Failed{"execution_failed"};
  }
}

std::optional<CommandScheduler::Report> CommandScheduler::step(bool waiting, TimePoint now) {
  auto &scene = control.drawingState;
  if (previewRender) {
    try {
      if (!previewRender->ready(now))
        return {};
      previewRender.reset();
    } catch (const std::exception &) {
      previewRender.reset();
      if (scene.previewId.empty())
        throw;
      previewRender = scene.discard(control.ui, now);
      return {};
    }
  }
  if (cleanupPending) {
    cleanupPending = false;
    control.release();
    previewRender = scene.discard(control.ui, now);
    if (previewRender)
      return {};
  }
  if (queue.empty())
    return {};
  auto &w = queue.front();
  if (w.op == Op::Cancel || w.op == Op::Preview) {
    auto discard = [&] {
      if (scene.previewId == w.id.value)
        previewRender = scene.discard(control.ui, now);
    };
    if (w.op == Op::Cancel) {
      discard();
      control.release();
    } else if (pending.contains(w.id) && !w.command->cancelled() && w.batch->skip.empty() &&
               w.command->generation == safety.generation()) {
      if (safety.pending())
        return {};
      if (w.stale || waiting || !control.frames.match(w.stamp))
        discard();
      else
        try {
          previewRender = scene.preview(w.id.value, w.update, control.ui, now);
        } catch (const std::exception &) {
          discard();
        }
    }
    queue.pop_front();
    return {};
  }
  auto outcome = advance(w, waiting, now);
  if (!outcome)
    return {};
  auto &c = *w.command;
  check(c.handle(CommandCompleted{std::move(*outcome)}) == CommandEffect::Report);
  auto &result = *c.as<CommandResult>();
  if (w.op == Op::Clear || std::holds_alternative<Cancelled>(result)) {
    queue.pop_front();
    return {};
  }
  auto message = encodeResult(result, now);
  pending.erase(w.id);
  terminal.insert(w.id);
  if (!std::holds_alternative<Succeeded>(result)) {
    control.release();
    if (w.batch->skip.empty())
      w.batch->skip = field(message, "code", "cancelled");
    if (c.type == "confirm")
      interrupt(w.batch->skip);
  }
  Report report{
      w.id.value,        c.type, c.turn, c.task(), w.batch->snapshot, w.update.at("command").as_object(),
      std::move(message)};
  queue.pop_front();
  return report;
}

void CommandScheduler::stop() {
  control.release();
  control.ui.cancel();
  queue.clear();
  pending.clear();
  previewRender.reset();
}
