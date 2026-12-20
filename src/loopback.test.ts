import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { MediaStreamTrack, RTCPeerConnection, RTCRtpCodecParameters } from "werift";
import { gunzipSync } from "node:zlib";
import { HistorySync } from "./history-sync";
import { emptyUpdate } from "./history-sync.fixtures";
import { decode, encode, object, openChannel, requestClose, SessionState } from "./protocol";

// Both endpoints are local. No external signaling, STUN, account or desktop is used.
test("negotiated WebRTC channel carries text, binary history and close", async () => {
  const options = {
    iceServers: [],
    iceUseDefaultStunServer: false,
    iceUseIpv6: false,
    iceInterfaceAddresses: { udp4: "127.0.0.1" },
  };
  const codecs = () => ({
    audio: [new RTCRtpCodecParameters({ mimeType: "audio/opus", clockRate: 48000, channels: 2, payloadType: 111 })],
    video: [new RTCRtpCodecParameters({ mimeType: "video/H264", clockRate: 90000, payloadType: 120,
      parameters: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f" })],
  });
  const client = new RTCPeerConnection({ ...options, codecs: codecs() });
  const server = new RTCPeerConnection({ ...options, codecs: codecs() });
  const audio = client.addTransceiver(new MediaStreamTrack({ kind: "audio" }), { direction: "sendrecv" });
  const video = client.addTransceiver(new MediaStreamTrack({ kind: "video" }), { direction: "sendonly" });
  const db = new Database(":memory:");
  const initial = new HistorySync(db, "local");
  initial.confirm();
  const deferred = { id: "session1/window0/item000001", kind: "command", created: 1, revision: 1,
    expires_at: 4_000_000_000, task_ids: [], ciphertext: "x".repeat(7 * 1024 * 1024) };
  const update = { ...emptyUpdate, update_id: "seed", upsert_items: [deferred] };
  expect(decode([...initial.handle({ type: "memory.update", update })][0]!).outcome).toBe("committed");
  const sync = new HistorySync(db, "local");
  const state = new SessionState();
  const sent = openChannel(client);
  const received = openChannel(server);
  const done = Promise.withResolvers<void>();
  const timeout = setTimeout(() => done.reject(new Error(`Loopback timed out: ${client.connectionState}/${server.connectionState} ${sent.readyState}/${received.readyState} received ${statuses}`)), 6_000);
  const statuses: string[] = [];
  let closing: Promise<void> | undefined;
  try {
    received.stateChanged.subscribe(status => {
      if (status === "open")
        received.send(encode({ type: "session.created", session: { id: "local", state_revision: 1, history: sync.bootstrap().history } }));
    });
    sent.onMessage.subscribe(data => {
      try {
        const message = decode(data);
        if (message.type === "session.created") {
          state.created(object(message.session), object(sync.bootstrap().history), sync.revision);
          sync.confirm();
          state.submit("hello", request => sent.send(encode(request)));
        } else if (message.type === "input.accepted") {
          state.receipt(message);
        } else if (message.type === "session.closed") {
          state.closed();
          done.resolve();
        } else {
          for (const frame of sync.handle(message)) sent.send(frame);
        }
      } catch (error) { done.reject(error); }
    });
    received.onMessage.subscribe(data => {
      try {
        if (Buffer.isBuffer(data)) {
          expect(JSON.parse(gunzipSync(data.subarray(24)).toString())[0].id).toBe(deferred.id);
          statuses.push("binary");
          closing = requestClose(sent, state.closing()!);
          return;
        }
        const message = decode(data);
        statuses.push(message.type);
        if (message.type === "input.text.append") {
          received.send(encode({ type: "input.accepted", client_event_id: message.event_id,
            submission_id: message.submission_id, delivery: "inference_transport" }));
          received.send(Buffer.from(encode({ type: "memory.update", update: { ...emptyUpdate, base_revision: 1 } })));
        } else if (message.type === "memory.updated") {
          expect(message.outcome).toBe("committed");
          received.send(encode({ type: "memory.history.request", page_index: 0,
            origin_revision: 1, stream: "gzip-binary-v1" }));
        } else if (message.type === "session.close") {
          received.send(encode({ type: "session.closed", reason: "client_closed" }));
        }
      } catch (error) { done.reject(error); }
    });
    await client.setLocalDescription(await client.createOffer());
    expect(client.localDescription!.sdp.includes(" 127.0.0.1 ")).toBeTrue();
    await server.setRemoteDescription(client.localDescription!);
    await server.setLocalDescription(await server.createAnswer());
    expect(server.localDescription!.sdp.includes(" 127.0.0.1 ")).toBeTrue();
    const sdp = state.answer({ session: { id: "local" }, transport: { type: "webrtc", sdp: server.localDescription!.sdp } });
    await client.setRemoteDescription({ type: "answer", sdp });
    expect(audio.sender.codec?.payloadType).toBe(111);
    expect(video.sender.codec?.payloadType).toBe(120);
    await done.promise;
    await closing;
    expect(statuses).toEqual(["input.text.append", "memory.updated", "binary", "session.close"]);
    expect(state.ready).toBeFalse();
  } finally {
    clearTimeout(timeout);
    await Promise.all([client.close(), server.close()]);
    db.close();
  }
}, 10_000);
