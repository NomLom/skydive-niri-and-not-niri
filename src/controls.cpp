#include "controls.hpp"
#include <sstream>
#include <format>
static string hex(string_view data) {
  string s;
  for (unsigned char c : data)
    s += std::format("{:02x}", c);
  return s;
}
static string unhex(string_view data) {
  check(data.size() % 2 == 0);
  string s;
  for (size_t i = 0; i + 1 < data.size(); i += 2) {
    int a = g_ascii_xdigit_value(data[i]), b = g_ascii_xdigit_value(data[i + 1]);
    check(a >= 0 && b >= 0);
    s += char(16 * a + b);
  }
  check(g_utf8_validate(s.c_str(), s.size(), nullptr));
  return s;
}
static constexpr auto service = "org.gnome.Shell.Extensions.SdnControls";
static constexpr auto path = "/org/gnome/Shell/Extensions/SdnControls";
Overlay::~Overlay() {
  if (bus) {
    if (sub)
      g_dbus_connection_signal_unsubscribe(bus, sub);
    if (watch)
      g_bus_unwatch_name(watch);
    g_dbus_connection_close_sync(bus, nullptr, nullptr);
    g_clear_object(&bus);
  }
}
template <class T> T Overlay::await(std::future<T> result, int timeout, const Pump &pump) {
  auto end = now_ms() + timeout;
  while (result.wait_for(std::chrono::milliseconds(0)) != std::future_status::ready) {
    poll();
    check(!lost, "Overlay closed");
    check(now_ms() < end, "Overlay timed out");
    pump();
  }
  return result.get();
}
void Overlay::start(string backend, const Pump &pump) {
  if (backend != "gnome") {
    gtk = std::make_unique<ui::GtkControls>();
    check(await(gtk->open({app.w, app.h, app.x, app.y, app.seat, backend == "x11"}), 2000, pump),
          "Overlay unavailable");
    return;
  }
  g_autofree auto address = g_dbus_address_get_for_bus_sync(G_BUS_TYPE_SESSION, nullptr, nullptr);
  check(address, "No session bus");
  bus = g_dbus_connection_new_for_address_sync(
      address,
      GDBusConnectionFlags(G_DBUS_CONNECTION_FLAGS_AUTHENTICATION_CLIENT |
                           G_DBUS_CONNECTION_FLAGS_MESSAGE_BUS_CONNECTION),
      nullptr, nullptr, nullptr);
  check(bus, "No GNOME connection");
  sub = g_dbus_connection_signal_subscribe(
      bus, service, service, "Event", path, nullptr, G_DBUS_SIGNAL_FLAGS_NONE,
      [](auto *, auto, auto, auto, auto, GVariant *data, void *user) {
        const char *line;
        g_variant_get(data, "(&s)", &line);
        static_cast<Overlay *>(user)->lines.emplace_back(line);
      },
      this, nullptr);
  watch = g_bus_watch_name_on_connection(
      bus, service, G_BUS_NAME_WATCHER_FLAGS_NONE, nullptr,
      [](auto *, auto, void *p) { static_cast<Overlay *>(p)->lost = true; }, this, nullptr);
  gnomeCommand(std::format("open {} {} {} {}", app.w, app.h, app.x, app.y));
  check(gnomeReply("ui_ready", 2000, pump) == "ui_ready 1", "GNOME overlay unavailable");
}
void Overlay::gnomeCommand(string line) {
  check(bus, "No overlay");
  g_autoptr(GVariant) reply = g_dbus_connection_call_sync(
      bus, service, path, service, "Command", g_variant_new("(s)", line.c_str()), G_VARIANT_TYPE("(s)"),
      G_DBUS_CALL_FLAGS_NONE, 1500, nullptr, nullptr);
  check(reply, "GNOME command failed");
  const char *result;
  g_variant_get(reply, "(&s)", &result);
  if (*result)
    lines.emplace_back(result);
}
void Overlay::poll() {
  if (gtk) {
    lost = !gtk->poll(events);
    return;
  }
  std::erase_if(lines, [&](const auto &s) {
    if (s.starts_with("ui_text ")) {
      string value = unhex(s.substr(8));
      g_strstrip(value.data());
      events.emplace_back(string(value.c_str()));
    } else if (s.starts_with("ui_mic "))
      events.emplace_back(s == "ui_mic 1");
    else if (s == "ui_close")
      lost = true;
    else
      return false;
    return true;
  });
}
string Overlay::gnomeReply(string prefix, int timeout, const Pump &pump) {
  auto end = now_ms() + timeout;
  do {
    poll();
    check(!lost, "Overlay closed");
    for (auto it = lines.begin(); it != lines.end(); ++it)
      if (it->starts_with(prefix)) {
        auto r = *it;
        lines.erase(it);
        return r;
      }
    pump();
  } while (now_ms() < end);
  return {};
}
void Overlay::task(string s) {
  if (g_utf8_strlen(s.c_str(), -1) > 250)
    s.resize(g_utf8_offset_to_pointer(s.c_str(), 250) - s.c_str());
  if (gtk)
    gtk->task(std::move(s));
  else
    gnomeCommand(s.empty() ? "task_clear" : "task_hex " + hex(s));
}
void Overlay::microphone(bool on) {
  if (gtk)
    gtk->microphone(on);
  else
    gnomeCommand(on ? "mic_state 1" : "mic_state 0");
}
void Overlay::pointer(int x, int y, bool click) {
  if (gtk)
    gtk->pointer(x, y, click);
  else
    gnomeCommand(std::format("{} {} {}", click ? "click" : "move", x, y));
}
void Overlay::angle(double degrees) {
  if (gtk)
    gtk->angle(degrees);
  else
    gnomeCommand(std::format("angle {}", degrees));
}
void Overlay::render(const Object &scene, const Pump &pump) {
  if (gtk) {
    check(await(gtk->render(scene), 2500, pump), "Scene rejected");
    return;
  }
  auto key = std::format("scene {} ", ++serial);
  gnomeCommand(key + encode(scene, 1 << 20));
  check(gnomeReply(key, 2500, pump) == key + "ok", "Scene rejected");
}
string Overlay::confirm(int x, int y, int ms, string text, const Pump &pump) {
  if (gtk) {
    try {
      return await(gtk->confirm(x, y, ms, std::move(text)), ms + 1000, pump);
    } catch (...) {
      gtk->cancel();
      throw;
    }
  }
  poll();
  std::erase_if(lines, [](auto &s) { return s.starts_with("ui_confirm_"); });
  gnomeCommand(std::format("confirm_hex {} {} {} {}", x, y, ms, hex(text)));
  string reply;
  try {
    reply = gnomeReply("ui_confirm_", ms + 1000, pump);
  } catch (...) {
    gnomeCommand("confirm_cancel");
    throw;
  }
  if (reply.empty())
    gnomeCommand("confirm_cancel");
  return reply == "ui_confirm_ok" ? "continued" : reply == "ui_confirm_elapsed" ? "elapsed" : "cancelled";
}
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
std::optional<double> Frames::match(const Json &stamp, double now) const {
  if (recent.empty() || now - recent.back().at > 5000)
    return {};
  if (stamp.is_null())
    return retired ? std::nullopt : std::optional(recent.back().acquired);
  if (!stamp.is_number())
    return {};
  auto n = number(stamp);
  if (n <= retired || n != trunc(n) || n > 9007199254740991.)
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
int category(string_view t) {
  if (one(t, {"click", "left_click", "right_click", "double_click", "drag", "down", "mouse_down"}) ||
      (t == "move" && button_held()))
    return CLICK;
  if (one(t, {"type", "text", "press", "key", "hold", "hotkey", "spotlight"}))
    return KEYBOARD;
  return one(t, {"move", "scroll"}) ? MOTION : -1;
}
bool Controls::allows(string type, const Json &stamp) const {
  int k = category(type);
  if (k < 0)
    return true;
  auto ref = frames.match(stamp);
  return ref && permits(k, *ref);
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
static Position coords(const Json &value, std::optional<Position> prev = {}) {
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
Array Controls::modifiers() const {
  Array result;
  for (auto &[k, name] : app.held_keys)
    if (k == 29 || k == 42 || k == 56 || k == 125)
      result.emplace_back(name);
  return result;
}
static std::vector<InputAction> typing(string text) {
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
void Controls::discard(const Pump &pump) {
  if (previewId.empty())
    return;
  previewId.clear();
  draft.clear();
  ui.render(drawings.scene(), pump);
}
void Controls::preview(string id, const Object &u, const Pump &pump) {
  if (get(u, "op") == "begin") {
    auto p = fallback(get(u, "preview"), Object{}).as_object();
    auto t = commandType(field(u, "command_type", field(p, "type", p.contains("at") ? "label" : "")));
    if (!one(t, {"label", "ink"}) || (!previewId.empty() && previewId != id))
      return;
    previewId = id;
    draft = p;
    draft["type"] = t;
  }
  if (previewId != id)
    return;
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
    return;
  auto next = drawings;
  next.edit(type, draft);
  ui.render(next.scene(), pump);
}
Object Controls::execute(string type, const Object &c, const Json &stamp, double received,
                         const Pump &pump) {
  auto delay = [&](int ms) {
    auto until = now_ms() + ms;
    do {
      pump();
    } while (now_ms() < until);
  };
  Json output;
  auto stale = []() -> Object { return {{"status", "skipped"}, {"code", "stale_context"}}; };
  if (one(type, {"release", "up", "mouse_up", "stop", "finish", "hangup", "task.activate", "task.dismiss",
                 "task.finish"})) {
    if (type == "hangup" && !frames.match(stamp))
      return stale();
    if (type.starts_with("task."))
      integer(c.at("task_id"), 1);
    release();
  } else if (type == "sleep" || type == "wait") {
    double target =
        type == "wait"
            ? number(c.at("timestamp"), 0, 9007199254740991.) * 1000
            : received + number(fallback(get(c, "ms"), fallback(get(c, "duration_ms"), 500)), 0, 60000);
    check(target <= now_ms() + 60000);
    while (now_ms() < target)
      pump();
  } else if (type == "angle")
    ui.angle(number(c.at("degrees"), -360, 360));
  else if (type != "confirm.cancel") {
    if (!one(type, {"canvas.list", "annotations.clear"}) && !frames.match(stamp))
      return stale();
    if (drawing(type)) {
      auto next = drawings;
      output = next.edit(type, c);
      if (type != "canvas.list") {
        try {
          if (type == "ink" && !get(c, "speed").is_null() && get(c, "tool") != "selection")
            next.animate(
                drawings, number(c.at("speed"), 1, 10000), [&](auto &scene) { ui.render(scene, pump); },
                delay);
          ui.render(next.scene(), pump);
          pump();
        } catch (...) {
          ui.render(drawings.scene(), [] { g_usleep(1000); });
          throw;
        }
        drawings = std::move(next);
        if (type == "annotations.clear") {
          draft.clear();
          previewId.clear();
        }
      }
    } else if (type == "confirm") {
      check(app.held_keys.empty() && !button_held() && c.at("at").is_array());
      auto p = coords(c.at("at"));
      auto ms = number(c.at("ms"), 0, 10000);
      check(ms > 0);
      auto review =
          ui.confirm(p.x, p.y, std::max(1, int(round(ms))), confirmation(ident(c.at("action"))), pump);
      if (review == "cancelled")
        return {{"status", "interrupted"}, {"code", "review_cancelled"}};
      cursor = p;
      output = Object{{"review", review}};
    } else {
      if (!allows(type, stamp))
        return stale();
      auto send = [&](const InputAction &action) {
        auto ref = frames.match(stamp);
        check(ref && perform(action, *ref), "Input interrupted or unsupported");
      };
      if (type == "type" || type == "text") {
        check(app.held_keys.empty());
        for (auto &action : typing(str(fallback(get(c, "text"), get(c, "character"))))) {
          pump();
          send(action);
        }
      } else if (type == "scroll")
        send(ScrollAction{
            int(round(number(fallback(get(c, "dx"), fallback(get(c, "delta_x"), 0)), -10000, 10000))),
            int(round(number(fallback(get(c, "dy"), fallback(get(c, "delta_y"), 0)), -10000, 10000)))});
      else if (category(type) == KEYBOARD) {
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
          check(app.held_keys.empty() && !button_held());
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
        send(KeyChord{std::move(codes), type == "hold" ? name : ""});
      } else {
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
        auto p = dest.is_null() ? cursor : std::optional(coords(dest, move ? cursor : std::nullopt));
        PointerAction action{move                     ? PointerAction::Move
                             : drag                   ? PointerAction::Drag
                             : type.ends_with("down") ? PointerAction::Down
                                                      : PointerAction::Click,
                             p};
        action.twice = type == "double_click" || get(c, "button") == "double";
        action.button = type == "right_click" ? "right" : field(c, "button", "left");
        if (drag)
          action.from = get(c, "from").is_null() ? cursor : std::optional(coords(c.at("from")));
        if (p)
          ui.pointer(p->x, p->y, !move);
        send(action);
        cursor = p;
      }
    }
  }
  Object result{{"status", "succeeded"}, {"timestamp", now_ms() / 1000}};
  if (!output.is_null())
    result["output"] = output;
  return result;
}
