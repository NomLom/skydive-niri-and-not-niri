// One child per explicit start. Only fixed status codes leave this process.
import { SkydiveSession } from "../src/main";
import { Desktop } from "../src/desktop/desktop";
import { backendFactory } from "../src/desktop/native";
import { createInterface } from "node:readline";

type Voice = Pick<SkydiveSession, "connected" | "startFresh" | "connect" | "getMicStatus" | "toggleMic" | "close">;

export function control(session: Voice, report: (status: string) => void, finish: (code: number) => void) {
  let stopping = false, ready = false;
  const stop = async (code = 0) => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    report("closing");
    try { await session.close("tray disconnect"); }
    catch { code = 1; }
    finish(code);
  };
  function status() {
    if (stopping || !ready) return;
    if (!session.connected) return void stop();
    const mic = session.getMicStatus();
    report(!mic.active ? "muted" : mic.packets && mic.lastPacketAgoMs < 2000 ? "streaming" : "waiting");
  }
  const timer = setInterval(status, 500);
  return {
    async start() {
      try {
        await session.startFresh();
        if (stopping) return;
        await session.connect(true);
        ready = true;
        status();
      } catch { await stop(1); }
    },
    mic() {
      if (!ready || stopping || !session.connected) return;
      session.toggleMic();
      status();
    },
    stop,
  };
}

if (import.meta.main) {
  // Keep model text and console output out of the tray status stream.
  const status = process.stdout.write.bind(process.stdout);
  process.stdout.write = () => true;
  console.log = console.error;
  const desktop = new Desktop(backendFactory({capture: "pipewire", input: "libei", overlay: "wayland"}));
  const voice = control(new SkydiveSession(desktop, ":memory:"), s => status(s + "\n"), code => process.exit(code));
  const input = createInterface({input: process.stdin});
  let started = false;
  input.on("line", line => {
    if (line === "start" && !started) {
      started = true;
      void voice.start();
    } else if (line === "mic") voice.mic();
    else if (line === "stop") void voice.stop();
  });
  input.on("close", () => void voice.stop());
  process.on("SIGTERM", () => void voice.stop());
  process.on("SIGINT", () => void voice.stop());
  process.stdout.on("error", () => void voice.stop());
}
