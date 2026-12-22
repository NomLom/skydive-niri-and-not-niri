#pragma once
#include <string_view>

// Only distinctions needed for scheduling, task selection and reporting.
// The executor decodes the specific input/drawing operation from the wire name.
enum class CommandKind {
  Action,
  Confirm,
  CancelReview,
  Release,
  ListCanvases,
  ClearAnnotations,
  Hangup,
  Finish,
  ActivateTask,
  FinishTask,
  DismissTask
};

constexpr CommandKind commandKind(std::string_view name) {
  using enum CommandKind;
  if (name == "confirm")
    return Confirm;
  if (name == "confirm.cancel")
    return CancelReview;
  if (name == "release")
    return Release;
  if (name == "canvas.list")
    return ListCanvases;
  if (name == "annotations.clear")
    return ClearAnnotations;
  if (name == "hangup")
    return Hangup;
  if (name == "stop" || name == "finish")
    return Finish;
  if (name == "task.activate")
    return ActivateTask;
  if (name == "task.finish")
    return FinishTask;
  if (name == "task.dismiss")
    return DismissTask;
  return Action;
}
constexpr bool targetsTask(CommandKind kind) {
  using enum CommandKind;
  return kind == ActivateTask || kind == FinishTask || kind == DismissTask;
}
