#include "controls.hpp"
#include "command_kind.hpp"
#include <sstream>
#include <format>
using namespace std::chrono_literals;
void Frames::invalidate() {
  if (!recent.empty())
    retired = recent.back().sent;
  recent.clear();
  ++generation;
}
void Frames::sent(int epoch, int64_t ntp, double acquired, int64_t end, double at) {
  if (epoch != generation || ntp > end || end - ntp > 5000)
    return;
  while (!recent.empty() && (recent.size() >= 64 || at - recent.front().at > 5000))
    recent.pop_front();
  recent.push_back({ntp, end, at, acquired});
}
std::optional<double> Frames::match(FrameRef stamp, double now) const {
  if (recent.empty() || now - recent.back().at > 5000)
    return {};
  if (!stamp)
    return retired ? std::nullopt : std::optional(recent.back().acquired);
  double n = *stamp;
  if (n <= retired || n > 9007199254740991.)
    return {};
  double distance = 51;
  std::optional<double> at;
  for (auto &s : recent) {
    double d = std::max({s.capture - n, n - s.sent, 0.});
    if (now - s.at <= 5000 && d < distance) {
      at = s.acquired;
      distance = d;
    }
  }
  return at;
}
int CommandExecutor::category(string_view t) const {
  if (one(t, {"click", "left_click", "right_click", "double_click", "drag", "down", "mouse_down"}) ||
      (t == "move" && desktop.buttonHeld()))
    return CLICK;
  if (one(t, {"type", "text", "press", "key", "hold", "hotkey", "spotlight"}))
    return KEYBOARD;
  return one(t, {"move", "scroll"}) ? MOTION : -1;
}
bool CommandExecutor::allows(string_view type, FrameRef stamp) const {
  int k = category(type);
  if (k < 0)
    return true;
  auto ref = frames.match(stamp);
  return ref && desktop.permits(k, *ref);
}
string confirmation(string s) {
  check(g_utf8_validate(s.c_str(), s.size(), nullptr) && s.find_first_of("\r\n") == s.npos &&
        g_utf8_strlen(s.c_str(), -1) <= 32 && !s.empty());
  g_autoptr(GRegex) trim = g_regex_new("^[\\t\\p{Zs}\\x{200b}]+|[\\t\\p{Zs}\\x{200b}]+$",
                                       GRegexCompileFlags(0), GRegexMatchFlags(0), nullptr);
  g_autofree char *clean =
      g_regex_replace_literal(trim, s.c_str(), -1, 0, "", GRegexMatchFlags(0), nullptr);
  return g_regex_match_simple("^\\p{L}[\\p{L}\\p{M} '’-]*$", clean, GRegexCompileFlags(0),
                              GRegexMatchFlags(0))
             ? clean
             : "continue";
}
static Position coords(const DesktopState &app, const Json &value, std::optional<Position> prev = {}) {
  bool pair = value.is_array();
  if (pair)
    check(value.as_array().size() == 2);
  auto axis = [&](const char *k, size_t i, int logical, int picture) {
    auto &v = pair ? value.at(i) : value.at(k);
    if (v.is_object()) {
      auto &r = get(v, "relative");
      auto &a = get(v, "absolute");
      check(r.is_null() != a.is_null());
      if (!r.is_null()) {
        check(prev.has_value());
        return int(
            number((i ? prev->y : prev->x) + floor(number(r, -65536, 65536) * logical / picture + .5), 0,
                   logical - 1));
      }
    }
    return std::min(logical - 1, int(round(number(v.is_object() ? v.at("absolute") : v, 0, picture) *
                                           logical / picture)));
  };
  return {axis("x", 0, app.w, app.video_w), axis("y", 1, app.h, app.video_h)};
}
static const std::map<string, int> keys = {
    {"escape", 1},  {"esc", 1},       {"1", 2},      {"2", 3},          {"3", 4},          {"4", 5},
    {"5", 6},       {"6", 7},         {"7", 8},      {"8", 9},          {"9", 10},         {"0", 11},
    {"minus", 12},  {"-", 12},        {"equal", 13}, {"=", 13},         {"backspace", 14}, {"tab", 15},
    {"q", 16},      {"w", 17},        {"e", 18},     {"r", 19},         {"t", 20},         {"y", 21},
    {"u", 22},      {"i", 23},        {"o", 24},     {"p", 25},         {"[", 26},         {"]", 27},
    {"enter", 28},  {"return", 28},   {"ctrl", 29},  {"control", 29},   {"a", 30},         {"s", 31},
    {"d", 32},      {"f", 33},        {"g", 34},     {"h", 35},         {"j", 36},         {"k", 37},
    {"l", 38},      {";", 39},        {"'", 40},     {"`", 41},         {"shift", 42},     {"\\", 43},
    {"z", 44},      {"x", 45},        {"c", 46},     {"v", 47},         {"b", 48},         {"n", 49},
    {"m", 50},      {",", 51},        {".", 52},     {"/", 53},         {"option", 56},    {"alt", 56},
    {"space", 57},  {"capslock", 58}, {"f1", 59},    {"f2", 60},        {"f3", 61},        {"f4", 62},
    {"f5", 63},     {"f6", 64},       {"f7", 65},    {"f8", 66},        {"f9", 67},        {"f10", 68},
    {"f11", 87},    {"f12", 88},      {"home", 102}, {"up", 103},       {"pageup", 104},   {"left", 105},
    {"right", 106}, {"end", 107},     {"down", 108}, {"pagedown", 109}, {"insert", 110},   {"delete", 111},
    {"cmd", 125},   {"command", 125}, {"meta", 125}, {"super", 125},
};
Array CommandExecutor::modifiers() const {
  Array result;
  for (auto &[k, name] : app.held_keys)
    if (k == 29 || k == 42 || k == 56 || k == 125)
      result.emplace_back(name);
  return result;
}
static std::vector<InputAction> typing(const DesktopState &app, string text) {
  check(!text.empty() && text.find('\0') == text.npos &&
        g_utf8_validate(text.data(), text.size(), nullptr));
  std::vector<InputAction> out;
  if (app.utf8) {
    for (const char *p = text.c_str(); *p;) {
      auto begin = p;
      for (int i = 0; i < 16 && *p; i++)
        p = g_utf8_next_char(p);
      out.emplace_back(string(begin, p));
    }
  } else {
    const string shifted = "~!@#$%^&*()_+{}:\"<>?|", plain = "`1234567890-=[];',./\\";
    for (unsigned char ch : text) {
      auto pos = shifted.find(ch);
      std::vector<int> codes;
      if (pos != shifted.npos || g_ascii_isupper(ch))
        codes.emplace_back(42);
      string k = ch == ' '    ? "space"
                 : ch == '\t' ? "tab"
                 : ch == '\n' || ch == '\r'
                     ? "enter"
                     : string(1, pos == shifted.npos ? g_ascii_tolower(ch) : plain[pos]);
      codes.emplace_back(keys.at(k));
      out.emplace_back(KeyChord{std::move(codes)});
    }
  }
  return out;
}
void DrawingState::commit(Rendering &rendered) {
  drawings = std::move(rendered.next);
  // A commit replaces the entire visible scene, even when a different
  // command still has an unfinished draft.
  visiblePreview.reset();
  if (rendered.clear)
    clearPreview();
}
void DrawingState::clearPreview() {
  if (previewId.empty())
    return;
  previewId.clear();
  draft.clear();
  visiblePreview.reset();
}
std::optional<Render> DrawingState::discard(Overlay &ui, TimePoint now) {
  if (previewId.empty())
    return {};
  clearPreview();
  return Render{ui.render(drawings.scene()), now + 2500ms};
}
std::optional<Render> DrawingState::preview(string id, const Object &u, Overlay &ui, TimePoint now) {
  if (get(u, "op") == "begin") {
    auto p = fallback(get(u, "preview"), Object{}).as_object();
    auto t = commandType(field(u, "command_type", field(p, "type", p.contains("at") ? "label" : "")));
    if (!one(t, {"label", "ink"}) || (!previewId.empty() && previewId != id))
      return {};
    previewId = id;
    draft = p;
    draft["type"] = t;
  }
  if (previewId != id)
    return {};
  auto &a = get(u, "append");
  if (a.is_string())
    draft["text"] = field(draft, "text") + str(a);
  if (a.is_array()) {
    auto pts = list(get(draft, "points"));
    append(pts, a.as_array());
    check(pts.size() <= 8192);
    draft["points"] = pts;
  }
  auto type = field(draft, "type");
  if (field(draft, "text").empty() && (type != "ink" || list(get(draft, "points")).empty()))
    return {};
  auto next = drawings;
  next.edit(type, draft);
  visiblePreview = next.scene();
  return Render{ui.render(*visiblePreview), now + 2500ms};
}

bool Render::ready(TimePoint now) {
  if (response.wait_for(0s) != std::future_status::ready) {
    check(now < deadline, "Render timeout");
    return false;
  }
  check(response.get(), "Scene rejected");
  return true;
}

CommandPayload CommandExecutor::decode(string type, const Object &c, TimePoint received,
                                       TimePoint now) const {
  if (one(type, {"release", "up", "mouse_up", "stop", "finish", "hangup"}))
    return Release{};
  if (targetsTask(commandKind(type)))
    return Release{};
  if (type == "confirm.cancel")
    return CancelReview{};
  if (type == "sleep" || type == "wait") {
    auto target =
        type == "wait"
            ? TimePoint{Milliseconds{number(c.at("timestamp"), 0, 9007199254740991.) * 1000}}
            : received + Milliseconds{number(fallback(get(c, "ms"), fallback(get(c, "duration_ms"), 500)),
                                             0, 60000)};
    check(target <= now + 60s);
    return Sleeping{target};
  }
  if (type == "angle")
    return Angle{number(c.at("degrees"), -360, 360)};
  if (drawing(type))
    return DrawingCommand{type, c};
  if (type == "confirm") {
    check(app.held_keys.empty() && !desktop.buttonHeld() && c.at("at").is_array());
    auto ms = number(c.at("ms"), 0, 10000);
    check(ms > 0);
    return Confirm{coords(app, c.at("at")), std::max(1, int(round(ms))),
                   confirmation(ident(c.at("action")))};
  }
  if (type == "text" || type == "type") {
    check(app.held_keys.empty());
    return Typing{typing(app, str(fallback(get(c, "text"), get(c, "character"))))};
  }
  if (type == "scroll")
    return InputAction{ScrollAction{
        int(round(number(fallback(get(c, "dx"), fallback(get(c, "delta_x"), 0)), -10000, 10000))),
        int(round(number(fallback(get(c, "dy"), fallback(get(c, "delta_y"), 0)), -10000, 10000)))}};
  if (category(type) == KEYBOARD) {
    Array names;
    std::vector<int> codes;
    bool hot = one(type, {"hotkey", "spotlight"});
    if (type == "spotlight")
      names.emplace_back("super");
    else if (!hot)
      names.push_back(fallback(get(c, "key"), get(c, "character")));
    else if (get(c, "keys").is_array())
      names = c.at("keys").as_array();
    else {
      std::istringstream stream(ident(fallback(get(c, "hotkey"), get(c, "name"))));
      string k;
      while (std::getline(stream, k, '+'))
        names.emplace_back(k);
    }
    check(!names.empty() && names.size() <= 16);
    if (hot && names.size() == 1)
      check(app.held_keys.empty() && !desktop.buttonHeld());
    string name;
    for (auto &k : names) {
      name = ident(k);
      std::ranges::transform(name, name.begin(), g_ascii_tolower);
      if (name == "spotlight")
        name = "super";
      codes.emplace_back(keys.at(name));
    }
    if (!hot && type != "hold")
      check(!app.held_keys.contains(codes.front()));
    return InputAction{KeyChord{std::move(codes), type == "hold" ? name : ""}};
  }
  check(category(type) >= 0);
  auto dest = fallback(get(c, "to"), get(c, "at"));
  if (dest.is_null() && (c.contains("x") || c.contains("y")))
    dest = c;
  bool drag = type == "drag", move = type == "move";
  if (drag && dest.is_null()) {
    check(get(c, "from").is_null());
    ident(c.at("button"));
    type = "down";
    drag = false;
  }
  check(!move || !dest.is_null());
  auto p = dest.is_null() ? cursor : std::optional(coords(app, dest, move ? cursor : std::nullopt));
  PointerAction action{move                     ? PointerAction::Move
                       : drag                   ? PointerAction::Drag
                       : type.ends_with("down") ? PointerAction::Down
                                                : PointerAction::Click,
                       p};
  action.twice = type == "double_click" || get(c, "button") == "double";
  action.button = type == "right_click" ? "right" : field(c, "button", "left");
  if (drag)
    action.from = get(c, "from").is_null() ? cursor : std::optional(coords(app, c.at("from")));

  return InputAction{action};
}

void CommandExecutor::send(const InputAction &action, FrameRef stamp) {
  auto ref = frames.match(stamp);
  check(ref && desktop.perform(action, *ref), "Input interrupted or unsupported");
}

void CommandExecutor::render(Rendering &r, TimePoint now) {
  auto partial = r.speed ? r.next.animationFrame(drawingState.drawings, r.speed, (now - r.began).count())
                         : std::nullopt;
  r.finalFrame = !partial;
  r.frame.emplace(ui.render(partial ? std::move(*partial) : r.next.scene()), now + 2500ms);
  r.due = now + 33ms;
}

Progress CommandExecutor::start(string type, const Object &cmd, FrameRef stamp, TimePoint received,
                                TimePoint now) {
  auto payload = decode(type, cmd, received, now);
  return std::visit(
      [&](auto &item) -> Progress {
        using T = std::decay_t<decltype(item)>;
        if constexpr (std::is_same_v<T, Release>) {
          release();
          if (desktop.inputPending())
            return Execution{Sending{}};
        } else if constexpr (std::is_same_v<T, Angle>)
          ui.angle(item.degrees);
        else if constexpr (std::is_same_v<T, Sleeping>) {
          if (now < item.until)
            return Execution{item};
        } else if constexpr (std::is_same_v<T, Typing>)
          return Execution{std::move(item)};
        else if constexpr (std::is_same_v<T, Confirm>) {
          auto [x, y] = item.point;
          return Execution{Reviewing{item.point, now + Milliseconds{item.ms + 1000},
                                     ui.confirm(x, y, item.ms, item.label)}};
        } else if constexpr (std::is_same_v<T, DrawingCommand>) {
          if (item.type == "canvas.list")
            return Succeeded{drawingState.drawings.canvases()};
          auto next = drawingState.drawings;
          next.edit(item.type, item.fields);
          auto speed = item.type == "ink" && !get(item.fields, "speed").is_null() &&
                               get(item.fields, "tool") != "selection"
                           ? number(item.fields.at("speed"), 1, 10000)
                           : 0;
          Rendering r{std::move(next), item.type == "annotations.clear", speed, now, now};
          render(r, now);
          return Execution{std::move(r)};
        } else if constexpr (std::is_same_v<T, InputAction>) {
          auto pointer = std::get_if<PointerAction>(&item);
          if (pointer && pointer->to)
            ui.pointer(pointer->to->x, pointer->to->y, pointer->kind != PointerAction::Move);
          send(item, stamp);
          if (pointer)
            cursor = pointer->to;
          if (desktop.inputPending())
            return Execution{Sending{}};
        }
        return Succeeded{};
      },
      payload);
}

ExecutionResult CommandExecutor::advance(Execution &execution, FrameRef stamp, TimePoint now) try {
  return std::visit(
      [&](auto &item) -> ExecutionResult {
        using T = std::decay_t<decltype(item)>;
        if constexpr (std::is_same_v<T, Sending>) {
          if (!desktop.advanceInput())
            return Failed{Reason::ExecutionFailed};
          if (desktop.inputPending())
            return InProgress{};
        } else if constexpr (std::is_same_v<T, Sleeping>) {
          if (now < item.until)
            return InProgress{};
        } else if constexpr (std::is_same_v<T, Typing>) {
          if (!desktop.advanceInput())
            return Failed{Reason::ExecutionFailed};
          if (desktop.inputPending())
            return InProgress{};
          if (item.next < item.actions.size())
            send(item.actions.at(item.next++), stamp);
          if (item.next < item.actions.size() || desktop.inputPending())
            return InProgress{};
        } else if constexpr (std::is_same_v<T, Reviewing>) {
          if (item.response.wait_for(0s) != std::future_status::ready) {
            check(now < item.deadline, "Review timeout");
            return InProgress{};
          }
          auto outcome = item.response.get();
          if (outcome == "cancelled")
            return Interrupted{Reason::ReviewCancelled};
          cursor = item.point;
          return Succeeded{ReviewOutcome{std::move(outcome)}};
        } else if constexpr (std::is_same_v<T, Rendering>) {
          if (item.frame) {
            if (!item.frame->ready(now))
              return InProgress{};
            item.frame.reset();
            if (item.finalFrame) {
              drawingState.commit(item);
              return Succeeded{};
            }
          }
          if (now >= item.due)
            render(item, now);
          return InProgress{};
        }
        return Succeeded{};
      },
      execution);
} catch (const std::exception &) {
  return Failed{Reason::ExecutionFailed};
}
std::optional<Render> CommandExecutor::rollback(Execution &execution, TimePoint now) {
  if (std::holds_alternative<Reviewing>(execution))
    ui.cancel();
  if (std::holds_alternative<Rendering>(execution))
    return Render{ui.render(drawingState.visibleScene()), now + 2500ms};
  return {};
}
