// Only run inside our own throwaway X server. Never inherit the user's display.
import { strict as assert } from "node:assert";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { NativeClient, backendFactory } from "../native";
import { Desktop } from "../desktop";
import type { VideoFrame } from "../desktop";

const xvfb = spawn(process.env.XVFB || "Xvfb",
  ["-displayfd", "1", "-screen", "0", "800x600x24", "-nolisten", "tcp",
    ...(process.argv.includes("--no-shm") ? ["-extension", "MIT-SHM"] : [])],
  { stdio: ["ignore", "pipe", "inherit"] });
try {
  const number = await Promise.race([
    once(xvfb.stdout, "data").then(([bytes]) => bytes.toString().trim()),
    once(xvfb, "exit").then(() => { throw Error("Xvfb failed to start"); }),
  ]);
  assert.match(number, /^\d+$/);
  delete process.env.WAYLAND_DISPLAY;
  delete process.env.XAUTHORITY;
  delete process.env.SDN_OUTPUT;
  process.env.XDG_SESSION_TYPE = "x11";
  process.env.DISPLAY = ":" + number;
  for (const arg of ["--repl", "test prompt"]) {
    const cli = spawnSync(process.execPath, ["skydive-niri.ts", "--input", "libei", arg],
      { encoding: "utf8", timeout: 5000, env: { ...process.env, HOME: "/nonexistent" } });
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /--input libei unavailable/);
  }
  const options = { capture: "x11", input: "xtest", activity: "none", overlay: "x11" } as const;
  const native = new NativeClient();
  try {
    const { caps } = await native.request("probe");
    assert(caps.capture.includes("x11"), JSON.stringify(caps));
    const { display } = await native.request("open", options);
    assert.deepEqual(display.logical, { width: 800, height: 600 });
    const action = { type: "move", at: { x: 123, y: 234 } };
    await assert.rejects(native.request("input", { frame: 99, action }), /Stale/);
    const frame = await native.request<VideoFrame>("capture");
    assert(frame.nalus.some(n => (n[0]! & 31) === 5));
    await native.request("input", { frame: frame.id, action });
    assert.match(execFileSync("xdotool", ["getmouselocation"], {encoding:"utf8"}), /x:123 y:234/);
  } finally { await native.close(); }
  const desktop = new Desktop(backendFactory(options));
  const signal = new AbortController().signal;
  try {
    await desktop.open(signal, () => {});
    await desktop.frame(() => {});
    assert.equal((await desktop.execute({ type: "down", x: 320, y: 500 }, signal)).status, "succeeded");
    await desktop.input.release();
    await desktop.overlay.render({ width: 1280, height: 960, shapes: [], canvases: [] });
    assert.equal(await desktop.overlay.confirm(300, 300, 200, "continue", signal), "elapsed");
    await desktop.frame(() => {});
  } finally { await desktop.stop(); }
  console.log("X11 input, overlay, H.264 and frame validation passed");
} finally { xvfb.kill(); }
