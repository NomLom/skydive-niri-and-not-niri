#pragma once
#include "history.hpp"
#include "desktop/sdn.h"
#include <rtc/rtc.hpp>
#include <gst/gst.h>
#include <mutex>
using Pump = std::function<void()>;
struct Auth {
  string token, account;
  Auth();
};
struct Response {
  unsigned status;
  Object body;
  bool ok() const { return status >= 200 && status < 300; }
};
Response request(const Auth &, string path, const Pump &, string data = {});
struct Audio {
  Audio() = default;
  Audio(const Audio &) = delete;
  Audio &operator=(const Audio &) = delete;
  GstElement *mic{}, *sink{}, *play{}, *source{};
  string inputFactory = "pipewiresrc", target;
  unsigned packets{}, peak{};
  double last{}, retry{};
  bool enabled = false;
  uint32_t ts = g_random_int();
  ~Audio();
  void start(string name);
  void stop();
  void receive(const rtc::binary &data, int pt);
  void tick(rtc::Track &track);
  Object status();
};
struct Inbox {
  std::mutex lock;
  std::deque<string> messages;
  std::deque<rtc::binary> audio;
  bool failed{};
};
struct Peer {
  std::shared_ptr<Inbox> inbox = std::make_shared<Inbox>();
  std::shared_ptr<rtc::PeerConnection> pc;
  std::shared_ptr<rtc::DataChannel> dc;
  std::shared_ptr<rtc::Track> video, audio;
  uint32_t vs = g_random_int(), as = g_random_int(), base = g_random_int();
  int opus = -1;
  Audio sound;
  explicit Peer(bool local = false);
  ~Peer();
  string offer(const Pump &);
  void answer(string sdp);
  void send(const Packet &);
  void frame(Frame data);
  std::deque<string> poll(bool play);
  void shutdown();
};
