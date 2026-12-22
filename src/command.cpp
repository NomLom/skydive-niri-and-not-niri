#include "command.hpp"

CommandEffect Command::handle(CommandEvent event) {
  if (as<CommandResult>())
    return CommandEffect::None;
  return std::visit(
      [&](auto &e) -> CommandEffect {
        using T = std::decay_t<decltype(e)>;
        if constexpr (std::is_same_v<T, CommandReady>) {
          check(receiving());
          sequence = e.order;
          target = e.target;
          if (cleanup(type))
            cancellation.clear();
          state = Ready{};
        } else if constexpr (std::is_same_v<T, CancelRequested>) {
          if (!cancelled())
            cancellation = std::move(e.reason);
        } else if constexpr (std::is_same_v<T, DiscardingPreview>) {
          check(as<Ready>());
          state = std::move(e);
        } else if constexpr (std::is_same_v<T, PreviewDiscarded>) {
          check(as<Ready>() || as<DiscardingPreview>());
          state = WaitingForSafety{};
        } else if constexpr (std::is_same_v<T, ExecutionPermitted>) {
          check(as<WaitingForSafety>() && !cancelled());
          state = StartingExecution{};
          return CommandEffect::Start;
        } else if constexpr (std::is_same_v<T, ExecutionStarted>) {
          check(as<StartingExecution>());
          state = Running{std::move(e.execution)};
        } else if constexpr (std::is_same_v<T, RollingBack>) {
          check(as<Running>());
          state = std::move(e);
        } else if constexpr (std::is_same_v<T, CommandCompleted>) {
          if (std::holds_alternative<Succeeded>(e.result))
            check(as<StartingExecution>() || as<Running>());
          state = std::move(e.result);
          return CommandEffect::Report;
        }
        return CommandEffect::None;
      },
      event);
}
Object encodeResult(const CommandResult &result, TimePoint now) {
  return std::visit(
      [&](const auto &item) -> Object {
        using T = std::decay_t<decltype(item)>;
        if constexpr (std::is_same_v<T, Succeeded>) {
          Object message{{"status", "succeeded"}, {"timestamp", now.time_since_epoch().count() / 1000}};
          if (!item.output.is_null())
            message["output"] = item.output;
          return message;
        } else if constexpr (std::is_same_v<T, Cancelled>)
          return {};
        else
          return {{"status", std::is_same_v<T, Failed>    ? "failed"
                             : std::is_same_v<T, Skipped> ? "skipped"
                                                          : "interrupted"},
                  {"code", item.reason}};
      },
      result);
}
