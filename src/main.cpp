#include "media.hpp"
#include "protocol.hpp"
#include <future>
#include <readline/readline.h>
#include <readline/history.h>
#include <sys/stat.h>
#include <utility>
struct Settings {
  Options options;
  string effort = "xlow", target, prompt;
  bool mic{}, fresh{}, diagnostic{}, repl{}, demo{};
  double timeout = 25;
};
static Settings parse(int argc, char **argv) {
  Settings s;
  bool literal = false;
  for (int i = 1; i < argc; i++) {
    string arg = argv[i];
    auto value = [&] {
      check(++i < argc, "Missing value for " + arg);
      return string(argv[i]);
    };
    if (!literal && arg.starts_with("--")) {
      if (arg == "--")
        literal = true;
      else if (arg == "--overlay-demo")
        s.demo = true;
      else if (arg == "--mic")
        s.mic = true;
      else if (arg == "--repl")
        s.repl = true;
      else if (arg == "--new")
        s.fresh = true;
      else if (arg == "--check-session")
        s.diagnostic = true;
      else if (arg == "--mic-target") {
        s.target = value();
        s.mic = true;
      } else if (arg == "--timeout") {
        s.timeout = std::stod(value());
        check(std::isfinite(s.timeout) && s.timeout > 0);
      } else if (arg == "--effort")
        s.effort = value();
      else if (arg == "--help") {
        std::cout << "skydive-linux [--mic] [--mic-target NAME] [--repl] [--new] [--effort LEVEL]\n"
                     "             [--timeout SECONDS] [--check-session] [--overlay-demo] [--] [PROMPT]\n"
                     "  By default, open the overlay and connect immediately with the microphone off.\n"
                     "  Screen sharing starts once connected.\n"
                     "  PROMPT             Send one prompt and exit after the reply or timeout.\n"
                     "  --repl             Start the terminal REPL. Mic flags connect immediately.\n"
                     "  --mic              Connect with the microphone on.\n"
                     "  --mic-target NAME  Enable the microphone using the specified source.\n";
        for (auto &[role, names] : choices) {
          std::cout << "  --" << role;
          for (auto &n : names)
            std::cout << " " << n;
          std::cout << '\n';
        }
        std::exit(0);
      } else {
        auto pos = arg.find('=');
        auto role = arg.substr(2, pos - 2);
        check(choices.contains(role) && !s.options.contains(role), "Unknown or duplicate option " + arg);
        auto v = pos == string::npos ? value() : arg.substr(pos + 1);
        check(std::ranges::contains(choices.at(role), v), "Invalid " + role + " " + v);
        s.options[role] = v;
      }
    } else {
      if (!s.prompt.empty())
        s.prompt += " ";
      s.prompt += arg;
    }
  }
  return s;
}
static void step() {
  while (g_main_context_iteration(g_main_context_get_thread_default(), false)) {
  }
  check(!interrupted, "Interrupted");
  g_usleep(2000);
}
static string connectRtc(const Auth &auth, Peer &peer, Object session, const Pump &pump, int mode) {
  for (string name : {"wham/usage", "tbo/primary"}) {
    try {
      auto r = request(auth, "/backend-api/" + name, pump);
      std::cerr << "[preflight] " << name << " " << r.status << '\n';
      auto &sel = get(r.body, "selection");
      if (name == "tbo/primary" && r.ok() && get(sel, "available") == true)
        session["dot_id"] = ident(fallback(get(sel, "aeon_id"), get(sel, "aeonId")));
    } catch (const std::exception &e) {
      std::cerr << e.what() << '\n';
      pump();
    }
  }
  auto res = request(auth, "/realtime/sd", pump, offerBody(session, peer.offer(pump)));
  if (!res.ok()) {
    retry(get(res.body, "error").is_object() ? res.body.at("error").as_object() : res.body, mode, session);
    throw std::runtime_error("Session request failed HTTP " + std::to_string(res.status));
  }
  auto &tr = res.body.at("transport");
  check(get(tr, "type") == "webrtc" && !field(tr, "sdp").empty(), "Invalid WebRTC answer");
  string id = ident(res.body.at("session").at("id"));
  peer.answer(field(tr, "sdp"));
  return id;
}
static void diagnose() {
  Auth auth;
  Peer peer;
  auto id =
      connectRtc(auth, peer, {{"type", "skydive"}, {"computer", Object{{"platform", "macos"}}}}, step, 2);
  auto end = now_ms() + 15000;
  while (now_ms() < end) {
    step();
    for (auto &bytes : peer.poll(false)) {
      auto m = js::parse(bytes);
      check(get(m, "type") == "session.created", "Expected session.created");
      verify(m.at("session").as_object(), id, nil, 0);
      std::cout << "Session ID verified\n";
      peer.shutdown();
      return;
    }
  }
  throw std::runtime_error("Session timeout");
}
struct BackendError : std::runtime_error {
  using std::runtime_error::runtime_error;
};
struct Connection {
  Settings &settings;
  Database &db;
  Auth auth;
  History history;
  std::unique_ptr<Desktop> desktop;
  std::unique_ptr<Controls> controls;
  std::unique_ptr<Protocol> protocol;
  Peer peer;
  std::deque<Replies> archive;
  std::optional<std::ranges::iterator_t<Replies>> chunk;
  bool starting = true;
  double blocked{}, periodic{}, started{};
  int epoch{};
  std::future<Frame> video;
  Connection(Settings &s, Database &d, int mode)
      : settings(s), db(d), history(db, auth.account.empty() ? uuid() : auth.account, s.fresh, mode) {}
  ~Connection() {
    if (controls)
      controls->release();
    if (protocol && protocol->ready && !protocol->remoteClosed)
      try {
        peer.shutdown();
      } catch (...) {
      }
    if (video.valid())
      video.wait();
  }
  void choose() {
    std::map<string, std::set<string>> skip;
    for (;;) {
      desktop = std::make_unique<Desktop>();
      for (auto &[k, v] : skip)
        std::erase_if(desktop->caps[k], [&](auto &n) { return v.contains(n); });
      auto selected = select_backends(desktop->caps, settings.options);
      try {
        desktop->open(selected, settings.options);
      } catch (...) {
        if (!unsupported || settings.options.contains(unsupported) || interrupted || app.quit)
          throw;
        skip[unsupported].insert(selected.at(unsupported));
        desktop.reset();
        continue;
      }
      auto &list = desktop->caps["overlay"];
      for (auto &name : choices.at("overlay")) {
        if (!std::ranges::contains(list, name) ||
            (settings.options.contains("overlay") && name != selected["overlay"]))
          continue;
        controls = std::make_unique<Controls>();
        try {
          controls->ui.start(name, step);
        } catch (const std::exception &e) {
          std::cerr << "[overlay] " << name << " " << e.what() << '\n';
          controls.reset();
          continue;
        }
        std::cerr << "[desktop] " << app.name << " " << app.w << "x" << app.h << " " << app.capture << " "
                  << app.input << " " << app.activity << " " << name << " Level "
                  << (eq(app.input, "multi-seat")  ? 3
                      : eq(app.activity, "evdev")  ? 2
                      : eq(app.activity, "cursor") ? 1
                                                   : 0)
                  << '\n';
        return;
      }
      throw std::runtime_error("No usable overlay");
    }
  }
  void local() {
    step();
    desktop->tick();
    controls->ui.poll();
    if (controls->ui.lost)
      interrupted = 1;
    while (!desktop->events.empty()) {
      if (!desktop->events.front().reason.empty())
        std::cerr << "[desktop] " << desktop->events.front().reason << "\n";
      protocol->activity(desktop->events.front());
      desktop->events.pop_front();
    }
    check(!interrupted && !app.quit, "Desktop disconnected");
  }
  void start(int mode, bool mic) {
    try {
      choose();
    } catch (const std::exception &e) {
      throw BackendError(e.what());
    }
    protocol =
        std::make_unique<Protocol>(Protocol{db, history, *controls, [this](Packet p) { peer.send(p); },
                                            [this](Replies replies) {
                                              check(archive.size() < 4096, "History queue full");
                                              archive.push_back(std::move(replies));
                                            }});
    protocol->mode = mode;
    controls->ui.microphone(mic);
    Object session = history.restore;
    Object computer{
        {"platform", "macos"},
        {"command_extensions", Array{"confirm", "hangup"}},
        {"drawing", Object{{"supported", Array{"canvas", "canvas.list", "ink", "annotations.clear"}}}},
        {"previews", Array{"label_text"}},
        {"timing", Object{{"sleep_mode", "elapsed_credit"},
                          {"client_monotonic", true},
                          {"client_action_freshness", true}}}};
    if (settings.effort != "default")
      computer["reasoning_effort"] = settings.effort;
    session["type"] = "skydive";
    session["model"] = "sd-fast";
    session["computer"] = computer;
    protocol->id = connectRtc(auth, peer, session, [this] { local(); }, mode);
    auto end = now_ms() + 15000;
    while (!protocol->ready || !peer.video->isOpen()) {
      check(!protocol->closing && now_ms() < end, "Timed out waiting for session.created or video");
      pump();
    }
    settings.fresh = false;
    while (controls->frames.recent.empty() && !app.paused) {
      check(!protocol->closing && now_ms() < end, "First frame unavailable");
      pump();
    }
    starting = false;
    for (auto &event : controls->ui.events)
      if (auto on = std::get_if<bool>(&event))
        mic = *on;
    std::erase_if(controls->ui.events, [](auto &event) { return std::holds_alternative<bool>(event); });
    if (mic)
      microphone(true);
  }
  void microphone(bool enable) {
    if (enable && peer.opus < 0) {
      std::cerr << "[mic] Opus unavailable\n";
      enable = false;
    }
    if (enable != peer.sound.enabled)
      protocol->invalidate();
    if (peer.sound.enabled)
      peer.send({encode(Object{{"type", "audio_clear"}})});
    if (enable)
      peer.sound.start(settings.target);
    else
      peer.sound.stop();
    controls->ui.microphone(enable);
  }
  void pump() {
    local();
    auto &p = *protocol;
    for (auto &s : peer.poll(p.ready)) {
      p.receive(js::parse(s).as_object());
      if (p.closing)
        return;
    }
    if (!p.ready || p.closing)
      return;
    if (!starting) {
      for (auto &e : controls->ui.events) {
        if (auto on = std::get_if<bool>(&e))
          microphone(*on);
        else if (auto &text = std::get<string>(e); !text.empty())
          p.submit(text);
      }
      controls->ui.events.clear();
    }
    if (history.incomplete() && now_ms() >= history.deadline)
      archive.push_back(singleReply(history.expire()));
    // Limit work per iteration so large restores cannot starve local activity.
    for (int sent = 0; !archive.empty() && sent < 8; ++sent) {
      if (peer.dc->bufferedAmount() > 524288) {
        if (!blocked)
          blocked = now_ms();
        check(now_ms() - blocked < 15000, "History send timed out");
        break;
      }
      if (chunk)
        ++*chunk;
      else
        chunk.emplace(archive.front().begin());
      if (*chunk == archive.front().end()) {
        chunk.reset();
        archive.pop_front();
      } else
        peer.send(**chunk);
      blocked = 0;
    }
    if (video.valid()) {
      check(now_ms() - started < 8000, "Capture timeout");
      if (video.wait_for(std::chrono::seconds(0)) == std::future_status::ready) {
        auto f = video.get();
        if (!app.paused && f.at > app.restored_at && epoch == controls->frames.generation) {
          auto at = f.at;
          auto ntp = f.ntp;
          peer.frame(std::move(f));
          controls->frames.sent(epoch, ntp, at);
        }
      }
    }
    if (!video.valid() && peer.video->isOpen() && !app.paused &&
        (now_ms() >= p.frameDue || now_ms() >= periodic)) {
      epoch = controls->frames.generation;
      started = now_ms();
      periodic = started + 1000;
      p.frameDue = INFINITY;
      video = std::async(std::launch::async, capture);
    }
  }
  bool tick() {
    pump();
    protocol->dispatch([this] { pump(); });
    return !protocol->closing;
  }
};
static std::deque<string> lines;
static bool eof = false;
static void lineReady(char *line) {
  if (!line) {
    eof = true;
    return;
  }
  g_strstrip(line);
  lines.emplace_back(line);
  g_free(line);
}
static int run(Settings s) {
  if (s.demo) {
    check(!s.options.contains("overlay") || s.options.at("overlay") != "gnome",
          "The GTK preview supports --overlay wayland or x11");
    ui::GtkControls demo;
    bool x11 =
        s.options.contains("overlay") ? s.options.at("overlay") == "x11" : !getenv("WAYLAND_DISPLAY");
    auto ready = demo.open({x11 ? 800 : 1920, x11 ? 600 : 1080, 0, 0, 0, x11, true});
    check(ready.wait_for(std::chrono::seconds(3)) == std::future_status::ready && ready.get(),
          "Overlay unavailable");
    std::deque<ui::Event> events;
    while (!interrupted && demo.poll(events))
      g_usleep(30000);
    return 0;
  }
  if (s.diagnostic) {
    diagnose();
    return 0;
  }
  if (!s.options.empty()) {
    Desktop probe;
    select_backends(probe.caps, s.options);
  }
  Database db(string(g_get_home_dir()) + "/.skydive-linux.sqlite3");
  std::unique_ptr<Connection> client;
  auto connect = [&](bool mic) {
    if (client)
      return;
    int mode = 0;
    while (true) {
      auto attempt = std::make_unique<Connection>(s, db, mode);
      try {
        attempt->start(mode, mic);
        client = std::move(attempt);
        return;
      } catch (Retry retry) {
        mode = retry.mode;
        std::cerr << "[history] Retrying reduced offer\n";
      }
    }
  };
  if (!s.repl) {
    connect(s.mic);
    if (s.prompt.empty()) {
      while (client->tick()) {
      }
    } else {
      client->protocol->submit(s.prompt);
      auto end = now_ms() + s.timeout * 1000;
      while (now_ms() < end && !client->protocol->finished && client->tick()) {
      }
    }
    return 0;
  }
  bool tty = isatty(0);
  rl_catch_signals = 0;
  rl_callback_handler_install(tty ? "skydive> " : "", lineReady);
  struct Cleanup {
    ~Cleanup() { rl_callback_handler_remove(); }
  } cleanup;
  bool startMic = s.mic;
  while (!interrupted && !eof) {
    try {
      if (std::exchange(startMic, false))
        connect(true);
      if (client && !client->tick())
        client.reset();
      pollfd fd{0, POLLIN, 0};
      if (poll(&fd, 1, client ? 0 : 50) > 0)
        rl_callback_read_char();
      if (lines.empty())
        continue;
      auto line = std::move(lines.front());
      lines.pop_front();
      if (line.empty())
        continue;
      if (line == "exit" || line == "quit")
        break;
      if (line == "/new" || line == "/disconnect") {
        client.reset();
        if (line == "/new") {
          s.fresh = true;
          std::cout << "[history] Next connection will start a new history.\n";
        }
        continue;
      }
      if (line == "/mic-list") {
        g_autofree char *out = nullptr;
        g_spawn_command_line_sync("pactl list short sources", &out, nullptr, nullptr, nullptr);
        std::cout << (out ? out : "No sources found\n");
        continue;
      }
      if (line == "/mic-status") {
        std::cout << (client ? js::serialize(client->peer.sound.status()) : "Microphone inactive") << '\n';
        continue;
      }
      if (line == "/mic" || line.starts_with("/mic ")) {
        if (line.size() > 5)
          s.target = line.substr(5);
        if (client)
          client->microphone(line.size() > 5 || !client->peer.sound.enabled);
        else
          connect(true);
        continue;
      }
      if (line == "/frame") {
        if (client)
          client->protocol->frameDue = 0;
        continue;
      }
      if (line == "/sync") {
        if (client)
          std::cout << js::serialize(Object{{"revision", client->history.revision()},
                                            {"incomplete", client->history.incomplete()},
                                            {"tasks", client->history.snapshot.at("tasks")}})
                    << '\n';
        else
          std::cout << "No active history\n";
        continue;
      }
      if (line == "/tasks" || line == "/history") {
        auto rows = db.query(line == "/tasks"
                                 ? "SELECT id,request,state,source FROM tasks ORDER BY id DESC LIMIT 10"
                                 : "SELECT created_at,kind,substr(payload,1,120) AS payload FROM "
                                   "history_items ORDER BY id DESC LIMIT 10");
        for (auto &row : rows | std::views::reverse)
          std::cout << js::serialize(row) << '\n';
        continue;
      }
      if (line.starts_with("/effort ")) {
        s.effort = line.substr(8);
        std::cout << "[effort] " << s.effort << " on next connection\n";
        continue;
      }
      connect(s.mic);
      client->protocol->submit(line);
    } catch (const BackendError &) {
      throw;
    } catch (const std::exception &e) {
      client.reset();
      if (!interrupted)
        std::cerr << e.what() << '\n';
    }
  }
  return 0;
}
int main(int argc, char **argv) {
  umask(0077);
  signal(SIGPIPE, SIG_IGN);
  signal(SIGINT, [](int) { interrupted = 1; });
  signal(SIGTERM, [](int) { interrupted = 1; });
  try {
    auto s = parse(argc, argv);
    return ui::run([&] {
      gst_init(nullptr, nullptr);
      return run(std::move(s));
    });
  } catch (const std::exception &e) {
    if (interrupted)
      return 0;
    std::cerr << "Fatal: " << e.what() << '\n';
    return 1;
  }
}
