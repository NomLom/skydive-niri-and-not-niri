import {test, expect} from "bun:test";
import {control} from "./voice";

function fixture() {
  const events: string[] = [];
  const mic = {active: true, packets: 0, lastPacketAgoMs: 0, peakPct: 0};
  const session = {
    connected: false,
    async startFresh() { events.push("fresh"); },
    async connect(on = false) { events.push("connect " + on); this.connected = true; },
    getMicStatus() { return mic; },
    toggleMic() { mic.active = !mic.active; },
    async close() { events.push("close"); this.connected = false; },
  };
  const worker = control(session, s => events.push(s), n => events.push("exit " + n));
  return {session, worker, events, mic};
}

test("fresh start, packet-based status, mute and idempotent stop", async () => {
  const {worker, events, mic} = fixture();
  await worker.start();
  worker.mic();
  mic.packets = 1;
  worker.mic();
  await worker.stop();
  await worker.stop();
  worker.mic();
  expect(events).toEqual(["fresh", "connect true", "waiting", "muted", "streaming", "closing", "close", "exit 0"]);
});

test("startup failure closes without retry", async () => {
  const {session, worker, events} = fixture();
  session.connect = async () => { throw Error("offline"); };
  await worker.start();
  expect(events).toEqual(["fresh", "closing", "close", "exit 1"]);
});

test("stop during opening cannot revive the session", async () => {
  const {session, worker, events} = fixture();
  const gate = Promise.withResolvers<void>();
  session.connect = () => gate.promise;
  const start = worker.start();
  await Promise.resolve();
  await worker.stop();
  gate.resolve();
  await start;
  expect(events).toEqual(["fresh", "closing", "close", "exit 0"]);
});

test("disconnection closes the worker", async () => {
  const {session, worker, events} = fixture();
  await worker.start();
  session.connected = false;
  await Bun.sleep(650);
  expect(events.slice(-3)).toEqual(["closing", "close", "exit 0"]);
});
