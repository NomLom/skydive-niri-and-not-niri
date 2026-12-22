#include "command.hpp"

std::optional<Reason> CommandCompletion::failure() const {
  return std::visit(
      [](const auto &value) -> std::optional<Reason> {
        if constexpr (std::is_same_v<std::decay_t<decltype(value)>, Succeeded>)
          return {};
        else
          return value.reason;
      },
      result);
}

Command::Command(ClearOverlay, CommandExecutor &executor, const SafetyGate &gate, TimePoint now)
    : state(Ready{}), name("annotations.clear"), executor(executor), safety(gate),
      generation(gate.generation()), received(now), id{}, turn{} {
}

bool Command::cleanup() const {
  return kind() == CommandKind::Release || kind() == CommandKind::CancelReview;
}
bool Command::independent() const {
  return cleanup() || kind() == CommandKind::ClearAnnotations || kind() == CommandKind::ListCanvases;
}

FrameRef Command::update(string type, FrameRef frame, bool suppressed) {
  check(receiving());
  if (!type.empty())
    name = std::move(type);
  if (!capture)
    capture = frame;
  std::get<Receiving>(state).suppressed = suppressed;
  return capture;
}

void Command::ready(Object original, int64_t order, TimePoint now, bool waiting) {
  check(receiving() && order > 0);
  name = commandType(ident(original.at("type")));
  if (targetsTask(kind()))
    target = TaskId::tryParse(get(original, "task_id"));
  fields = std::move(original);
  sequence = order;
  received = now;
  stale = waiting || !executor.allows(name, capture);
  if (cleanup() || (interruption == Reason::SafetyBlocked && independent()))
    interruption.reset();
  state = Ready{};
}

void Command::acknowledgeInput() {
  // Suppressed previews are never executed. The subsequent ready update must
  // independently supply a fresh reference after frame invalidation.
  if (auto p = std::get_if<Receiving>(&state); p && p->suppressed) {
    capture.reset();
    return;
  }
  interrupt(Reason::Stale);
}

void Command::interrupt(Reason reason) {
  if (finished() || withdrawn || interruption)
    return;
  if (!receiving() && (cleanup() || (reason == Reason::SafetyBlocked && independent())))
    return;
  interruption = reason;
}

bool Command::withdraw() {
  if (finished() || withdrawn)
    return false;
  withdrawn = true;
  if (!interruption)
    interruption = kind() == CommandKind::Confirm ? Reason::ReviewCancelled : Reason::Cancelled;
  return true;
}

Command::Preview Command::preview(const DispatchContext &ctx, bool suppressed) const {
  if (finished() || withdrawn || interruption || ctx.batchFailure || generation != safety.generation())
    return Preview::Ignore;
  if (safety.pending())
    return Preview::Wait;
  return suppressed || ctx.waiting ? Preview::Discard : Preview::Show;
}

CommandCompletion Command::finish(CommandResult result) {
  state = Finished{};
  return {std::move(result), std::move(fields), target};
}

std::optional<CommandCompletion> Command::run(TimePoint now) {
  auto &execution = std::get<Running>(state).execution;
  CommandResult outcome;
  if (interruption)
    outcome = Interrupted{*interruption};
  else {
    auto next = executor.advance(execution, capture, now);
    if (std::holds_alternative<InProgress>(next))
      return {};
    if (auto success = std::get_if<Succeeded>(&next))
      return finish(std::move(*success));
    if (auto interrupted = std::get_if<Interrupted>(&next))
      return finish(*interrupted);
    outcome = std::get<Failed>(next);
  }
  if (auto rollback = executor.rollback(execution, now)) {
    state = RollingBack{std::move(*rollback), std::move(outcome)};
    return {};
  }
  return finish(std::move(outcome));
}

std::optional<CommandCompletion> Command::step(const DispatchContext &ctx) {
  if (finished() || receiving())
    return {};
  if (auto rollback = std::get_if<RollingBack>(&state)) {
    if (!rollback->render.ready(ctx.now))
      return {};
    return finish(std::move(rollback->outcome));
  }
  if (std::holds_alternative<Running>(state))
    return run(ctx.now);

  if (auto discard = std::get_if<Discarding>(&state)) {
    if (!discard->render.ready(ctx.now))
      return {};
    state = WaitingForSafety{};
  } else if (!std::holds_alternative<WaitingForSafety>(state)) {
    auto &scene = executor.drawingState;
    if (!id.value.empty() && scene.previewId == id.value) {
      state = Discarding{std::move(*scene.discard(executor.ui, ctx.now))};
      return {};
    }
    state = WaitingForSafety{};
  }
  if (withdrawn)
    return finish(Cancelled{});
  if (ctx.batchFailure && !cleanup())
    return finish(Skipped{*ctx.batchFailure});
  if (interruption)
    return finish(Skipped{*interruption});
  // A bare annotations.clear is a local overlay operation, outside a batch.
  if (!id.value.empty()) {
    if (generation != safety.generation())
      return finish(Skipped{Reason::SafetyBlocked});
    if (safety.pending())
      return {};
    if ((stale || ctx.waiting) && !independent())
      return finish(Skipped{Reason::Stale});
    if ((kind() == CommandKind::Confirm || kind() == CommandKind::Hangup ||
         (drawing(name) && !independent())) &&
        !executor.frames.match(capture))
      return finish(Skipped{Reason::Stale});
    if (!executor.allows(name, capture))
      return finish(Skipped{Reason::Stale});
  }
  if (executor.inputPending())
    return {};
  if (targetsTask(kind()) && !target)
    return finish(Failed{Reason::ExecutionFailed});
  auto &waiting = std::get<WaitingForSafety>(state);
  // Decoding text has no side effects. Keep it behind the gate until the
  // iteration that actually sends the first input action.
  if (waiting.prepared) {
    auto prepared = std::move(*waiting.prepared);
    state = Running{std::move(prepared)};
    return run(ctx.now);
  }
  try {
    auto progress = executor.start(name, fields, capture, received, ctx.now);
    if (auto success = std::get_if<Succeeded>(&progress))
      return finish(std::move(*success));
    auto execution = std::get<Execution>(std::move(progress));
    if (auto typing = std::get_if<Typing>(&execution))
      waiting.prepared = std::move(*typing);
    else
      state = Running{std::move(execution)};
    return {};
  } catch (const TooManyCanvases &) {
    return finish(Failed{Reason::TooManyCanvases});
  } catch (const std::exception &) {
    return finish(Failed{Reason::ExecutionFailed});
  }
}
