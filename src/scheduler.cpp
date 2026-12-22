#include "protocol.hpp"

void CommandScheduler::invalidate(bool acknowledged) {
  control.invalidate();
  for (auto &[_, command] : pending) {
    if (acknowledged)
      command->acknowledgeInput();
    else
      command->interrupt(Reason::Stale);
  }
  cleanupPending = true;
}

void CommandScheduler::interrupt(Reason reason, int64_t from, const Activity *activity) {
  for (auto &[_, command] : pending) {
    if (command->order() && command->order() < from)
      continue;
    if (activity) {
      auto type = command->type();
      int k = activity->dragging && type == "move" ? CLICK : control.category(type);
      if (k < 0 || (!control.cursorMonitor() && k != CLICK && activity->kind != "click" &&
                    !(activity->kind == "keyboard" && k == KEYBOARD)))
        continue;
    }
    command->interrupt(reason);
  }
}

void CommandScheduler::enqueue(const Object &m, TurnId turn, bool waiting, TaskStore::Snapshot snapshot,
                               TimePoint now) {
  check(integer(m.at("batch_seq"), 1) == batch + 1, "Batch sequence mismatch");
  auto &updates = m.at("updates").as_array();
  check(pending.size() + updates.size() <= 4096 && queue.size() + updates.size() <= 4096,
        "Desktop queue full");
  auto &stamp = get(m, "input_video_capture_ntp_ms");
  if (!stamp.is_null())
    integer(stamp);
  auto group = std::make_shared<Batch>(Batch{std::move(snapshot)});
  int64_t from = INT64_MAX;
  auto cancelReview = [&](Command &command) {
    if (command.kind() != CommandKind::Confirm)
      return;
    if (command.order())
      from = std::min(from, command.order());
    command.interrupt(Reason::ReviewCancelled);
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
    auto capture = fallback(get(u, "input_video_capture_ntp_ms"), stamp);
    FrameRef ref;
    if (!capture.is_null())
      ref = integer(capture);
    if (terminal.contains(key))
      continue;
    if (op == "cancelled") {
      auto it = pending.find(key);
      if (it == pending.end()) {
        terminal.insert(key);
        continue;
      }
      auto &command = *it->second;
      if (!command.withdraw())
        continue;
      cancelReview(command);
      // A ready command already has exactly one slot in its original batch.
      if (!command.order())
        queue.push_back({it->second, group});
      continue;
    }
    auto &ptr = pending[key];
    if (!ptr)
      ptr = std::make_shared<Command>(key, turn, control, safety);
    if (!ptr->receiving())
      continue;
    auto frame = ptr->update(commandType(str(kind)), ref, waiting);
    if (!final) {
      queue.push_back({ptr, group, PreviewUpdate{u, frame, waiting}});
      continue;
    }
    ptr->ready(u.at("command").as_object(), ++serial, now, waiting);
    if (ptr->kind() == CommandKind::CancelReview)
      for (auto &[_, command] : pending)
        cancelReview(*command);
    queue.push_back({ptr, group});
  }
  ++batch;
  if (from != INT64_MAX)
    interrupt(Reason::ReviewCancelled, from);
}

void CommandScheduler::clear(TimePoint now) {
  check(queue.size() < 4096, "Desktop queue full");
  auto command = std::make_shared<Command>(Command::ClearOverlay{}, control, safety, now);
  queue.push_back({command, std::make_shared<Batch>()});
}

bool CommandScheduler::processPreview(Work &work, const DispatchContext &ctx) {
  auto &u = *work.preview;
  auto &scene = control.drawingState;
  auto &id = work.command->id.value;
  auto action = work.command->preview(ctx, u.suppressed);
  if (action == Command::Preview::Wait)
    return false;
  if (action == Command::Preview::Ignore)
    return true;
  if (action == Command::Preview::Show && control.frames.match(u.stamp)) {
    try {
      previewRender = scene.preview(id, u.fields, control.ui, ctx.now);
      return true;
    } catch (const std::exception &) {
      // Remove the partial draft before processing subsequent updates.
    }
  }
  if (scene.previewId == id)
    previewRender = scene.discard(control.ui, ctx.now);
  return true;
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
  auto &work = queue.front();
  DispatchContext ctx{waiting, work.batch->failure, now};
  if (work.preview) {
    if (processPreview(work, ctx))
      queue.pop_front();
    return {};
  }
  auto &command = *work.command;
  auto completion = command.step(ctx);
  if (!completion)
    return {};
  auto done = std::move(work);
  queue.pop_front();
  if (command.id.value.empty())
    return {};
  pending.erase(command.id);
  terminal.insert(command.id);
  if (!command.order())
    return {}; // Preview-only withdrawal has no dependent effects.
  if (auto failure = completion->failure()) {
    control.release();
    if (!done.batch->failure)
      done.batch->failure = failure;
    if (command.kind() == CommandKind::Confirm)
      interrupt(*failure);
  }
  if (!completion->reportable())
    return {};
  return Report{command.id,           command.kind(),         command.turn,
                done.batch->snapshot, std::move(*completion), now};
}

void CommandScheduler::stop() {
  control.release();
  control.ui.cancel();
  queue.clear();
  pending.clear();
  previewRender.reset();
}
