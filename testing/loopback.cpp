#include "media.hpp"
#include "protocol.hpp"
#include <gtest/gtest.h>
#include <gst/base/gstbasesink.h>
#include <future>

static void waitUntil(std::function<bool()> done) {
  auto end = now_ms() + 5000;
  while (!done()) {
    check(now_ms() < end, "WebRTC loopback timed out");
    g_usleep(2000);
  }
}
TEST(Media, LocalPeer) {
  gst_init(nullptr, nullptr);
  Peer client(true, "missing-skydive-test-sink");
  rtc::Configuration cfg;
  cfg.disableAutoNegotiation = true;
  rtc::PeerConnection server(cfg);
  rtc::DataChannelInit init;
  init.id = 0;
  init.negotiated = true;
  auto dc = server.createDataChannel("", init);
  auto offer = client.offer([] { g_usleep(2000); });
  ASSERT_TRUE(offer.contains("profile-level-id=42e01f"));
  ASSERT_TRUE(offer.contains("a=sendonly"));
  std::promise<rtc::binary> frame;
  std::promise<int> audio;
  std::atomic<bool> gotAudio{};
  std::vector<std::shared_ptr<rtc::Track>> receivers;
  server.onTrack([&](std::shared_ptr<rtc::Track> track) {
    receivers.push_back(track);
    if (track->mid() == "video") {
      track->setMediaHandler(std::make_shared<rtc::H264RtpDepacketizer>());
      track->onFrame([&](rtc::binary data, rtc::FrameInfo) { frame.set_value(std::move(data)); });
    } else {
      track->setMediaHandler(std::make_shared<rtc::OpusRtpDepacketizer>());
      track->onFrame([&](rtc::binary data, rtc::FrameInfo) {
        if (!gotAudio.exchange(true))
          audio.set_value(data.size());
      });
    }
  });
  server.setRemoteDescription(rtc::Description(offer, "offer"));
  server.setLocalDescription(rtc::Description::Type::Answer);
  waitUntil([&] { return server.gatheringState() == rtc::PeerConnection::GatheringState::Complete; });
  string answer = string(server.localDescription().value());
  client.answer(answer);
  waitUntil([&] {
    return client.dc->isOpen() && dc->isOpen() && client.video->isOpen() && client.audio->isOpen();
  });
  ASSERT_EQ(client.opus, 111);
  Frame video{};
  video.at = now_ms();
  video.bytes.resize(4096, std::byte{42});
  std::fill_n(video.bytes.begin(), 3, std::byte{});
  video.bytes[3] = std::byte{1};
  video.bytes[4] = std::byte{0x65};
  client.frame(video);
  auto future = frame.get_future();
  ASSERT_EQ(future.wait_for(std::chrono::seconds(3)), std::future_status::ready);
  auto result = future.get();
  ASSERT_GE(result.size(), 4095u);
  EXPECT_EQ(result.back(), std::byte{42});
  client.sound.inputFactory = "audiotestsrc";
  client.sound.start("");
  // Polling incoming events must leave samples queued until local mutes are applied.
  waitUntil([&] {
    g_autoptr(GstStructure) stats = gst_base_sink_get_stats(GST_BASE_SINK(client.sound.sink));
    guint64 rendered{};
    return gst_structure_get_uint64(stats, "rendered", &rendered) && rendered > 0;
  });
  client.poll(true);
  EXPECT_EQ(client.sound.packets, 0u);
  auto packet = audio.get_future();
  waitUntil([&] {
    client.sound.tick(*client.audio);
    return packet.wait_for(std::chrono::seconds(0)) == std::future_status::ready;
  });
  EXPECT_GT(packet.get(), 0);
  client.sound.stop();
  Database db(":memory:");
  History history(db, "test");
  Desktop desktop(false);
  Overlay ui;
  CommandExecutor control(desktop, ui);
  Protocol protocol{db,
                    history,
                    control,
                    [&](Packet p) { client.send(p); },
                    [&](Replies replies) {
                      for (auto &&p : replies)
                        client.send(p);
                    },
                    "local"};
  auto send = [&](Object m) {
    dc->send(encode(m));
    waitUntil([&] {
      auto events = client.poll(false);
      for (auto &data : events)
        protocol.receive(parseJson(data).as_object());
      return !events.empty();
    });
  };
  send({{"type", "session.created"},
        {"session",
         Object{{"id", "local"}, {"state_revision", 0}, {"history", history.restore.at("history")}}}});
  protocol.started();
  // Deliver a packet on the callback queue with no playback sink installed.
  {
    std::lock_guard guard(client.inbox->lock);
    client.inbox->audio.emplace_back(12);
  }
  EXPECT_TRUE(client.poll(true).empty());
  ASSERT_TRUE(client.player.unavailable());
  // The same peer must still carry text, synchronized history and shutdown.
  auto receive = [&]() {
    std::optional<rtc::message_variant> data;
    waitUntil([&] {
      data = dc->receive();
      return data.has_value();
    });
    return *data;
  };
  ASSERT_TRUE(protocol.submit("hello"));
  auto m = parseJson(std::get<string>(receive()));
  send({{"type", "input.accepted"},
        {"delivery", "inference_transport"},
        {"client_event_id", m.at("event_id")},
        {"submission_id", m.at("submission_id")}});
  EXPECT_FALSE(protocol.waiting());
  send({{"type", "memory.update"},
        {"update", Object{{"update_id", "u"},
                          {"base_revision", 0},
                          {"next_task_id", 1},
                          {"upsert_tasks", Array{}},
                          {"delete_task_ids", Array{}},
                          {"upsert_files", Array{}},
                          {"delete_file_ids", Array{}}}}});
  EXPECT_EQ(parseJson(std::get<string>(receive())).at("outcome"), "committed");
  history.pages.push_back(Array{"history"});
  send({{"type", "memory.history.request"},
        {"page_index", 0},
        {"origin_revision", 0},
        {"stream", "gzip-binary-v1"}});
  auto data = std::get<rtc::binary>(receive());
  ASSERT_GT(data.size(), 26u);
  EXPECT_EQ(data[24], std::byte{31});
  auto done = std::async(std::launch::async, [&] { client.shutdown(); });
  EXPECT_EQ(parseJson(std::get<string>(receive())).at("type"), "session.close");
  dc->send(encode(message("session.closed")));
  EXPECT_EQ(done.wait_for(std::chrono::milliseconds(750)), std::future_status::ready);
  done.get();
  server.close();
}
