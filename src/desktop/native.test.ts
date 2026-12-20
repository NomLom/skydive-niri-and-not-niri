import { test, expect } from "bun:test";
import { join } from "node:path";
import { ControlPolicy, category } from "./control";
import { NativeClient, FrameReader, backendFactory, checkOptions, splitAnnexBNalus } from "./native";
import { choices, parseBackends, selectBackends } from "./selector";
import type { VideoFrame } from "./desktop";

const shared = { ...choices, input: ["notify", "uinput", "libei"] };
const mock = (mode = "normal") => [process.execPath, join(import.meta.dir, "../../testing/mock-native.ts"), mode];

test("prefer isolated seats, then physical monitoring, metadata and finally basic control", () => {
  expect(selectBackends(choices, {})).toMatchObject({ input: "multi-seat", activity: "none" });
  expect(selectBackends(shared, {})).toEqual({ input: "libei", activity: "evdev", capture: "pipewire", overlay: "wayland" });
  expect(selectBackends(shared, { activity: "cursor" }).capture).toBe("pipewire");
  expect(selectBackends({ ...shared, activity: ["none", "cursor"], overlay: ["gnome", "x11"] }, {}))
    .toMatchObject({ activity: "cursor", overlay: "gnome" });
  expect(selectBackends({ ...shared, capture: ["pipewire"], overlay: ["x11"] }, {}))
    .toMatchObject({ capture: "pipewire", input: "libei", overlay: "x11" });
  expect(selectBackends({ ...shared, capture: ["drm", "wlr-screencopy"], activity: ["none"] }, {}))
    .toMatchObject({ capture: "wlr-screencopy", input: "uinput", activity: "none" });
  expect(selectBackends({ ...shared, capture: ["drm"] }, {})).toMatchObject({ capture: "drm", input: "uinput" });
  expect(selectBackends({ ...choices, capture: ["x11"], input: ["xtest"], overlay: ["x11"] }, {}))
    .toMatchObject({ capture: "x11", input: "xtest", overlay: "x11" });
  expect(() => selectBackends(choices, { input: "notify", capture: "x11" })).toThrow("Incompatible");
  expect(() => selectBackends(shared, { input: "multi-seat" })).toThrow("--input multi-seat");
});

test("the parser keeps prompts and rejects unknown and duplicate backend names", () => {
  expect(parseBackends(["--input=libei", "--capture", "pipewire", "--repl", "--", "--overlay"]))
    .toEqual({ options: { input: "libei", capture: "pipewire" }, rest: ["--repl", "--", "--overlay"] });
  expect(() => parseBackends(["--overlay"])).toThrow();
  expect(() => parseBackends(["--input", "libei", "--input=notify"])).toThrow();
  expect(() => parseBackends(["--capture", "fake"])).toThrow();
});

test("99 / 100 / 101 ms, independent action classes and simultaneous holds", () => {
  const p = new ControlPolicy(2);
  p.observe({ kind: "pointer", at: 100 });
  expect([99, 100, 101].map(t => p.permits("click", t))).toEqual([false, false, true]);
  expect(p.permits("keyboard", 99)).toBeTrue();
  expect(p.permits("pointer", 99)).toBeTrue();
  p.observe({ kind: "keyboard", at: 110, held: true });
  expect(p.permits("keyboard", 111)).toBeFalse();
  expect(p.permits("click", 111)).toBeFalse();
  expect(p.permits("pointer", 99)).toBeTrue();
  p.observe({ kind: "click", at: 120, held: true });
  expect(p.permits("pointer", 130)).toBeFalse();
  p.observe({ kind: "keyboard", at: 112, held: false });
  p.observe({ kind: "click", at: 125, held: false });
  p.observe({ kind: "keyboard", at: 111, held: true });
  for (const kind of ["keyboard", "pointer", "click"] as const) {
    expect(p.permits(kind, 125)).toBeFalse();
    expect(p.permits(kind, 126)).toBeTrue();
  }
  expect(category("move", true)).toBe("click");
});

test("loss and revocation override even independent seats, cursor interference blocks all classes", () => {
  for (const level of [0, 1, 2, 3] as const) {
    const p = new ControlPolicy(level);
    p.observe({ kind: "pointer", at: 11 });
    expect(p.permits("keyboard", 10)).toBe(level !== 1);
    p.observe({ kind: "lost", at: 15 });
    p.observe({ kind: "restored", at: 14 });
    expect(p.paused).toBeTrue();
    expect(p.permits("keyboard", 20)).toBeFalse();
    p.observe({ kind: "restored", at: 20 });
    expect(p.permits("keyboard", 20)).toBeFalse();
    expect(p.permits("keyboard", 21)).toBeTrue();
    p.observe({ kind: "revoked", at: 21 });
    p.observe({ kind: "restored", at: 22 });
    expect(p.permits("click", 30)).toBeFalse();
  }
});

test("unsupported automatic input can fall back, explicit choices and permission denials cannot", async () => {
  const sig = new AbortController().signal;
  await expect(checkOptions({ input: "xtest" }, mock())).rejects.toThrow("--input xtest");
  await expect(backendFactory({ input: "libei" }, mock("unsupported"))(sig)).rejects.toThrow("No EIS");
  await expect(backendFactory({}, mock("denied"))(sig)).rejects.toThrow("Portal cancelled");
  const b = await backendFactory({}, mock("unsupported"))(sig);
  try { expect((await b.capture.open(sig)).name).toBe("notify"); }
  finally { await b.capture.close(); }
});

test("partial frame on fd3 does not block a release, old generation frames are discarded", async () => {
  const client = new NativeClient(mock(), 5);
  try {
    await client.request("probe");
    await client.request("open");
    expect((await client.request<{held: boolean}>("input", { action: { type: "down" } })).held).toBeTrue();
    const event = Promise.withResolvers<string>();
    client.observe(e => event.resolve(e.kind));
    const pending = client.request<VideoFrame>("capture");
    expect(await event.promise).toBe("pointer");
    expect((await client.request<{held: boolean}>("release")).held).toBeFalse();
    const frame = await pending;
    expect(frame.monotonic).toBe(99);
    expect(frame.nalus).toEqual([Buffer.from([0x65, 0x80])]);
  } finally { await client.close(); }
});

test("Annex B splitting preserves a trailing payload byte of 1", () => {
  const bytes = Buffer.from([0, 0, 0, 1, 0x67, 1, 0, 0, 1, 0x65, 1]);
  expect(splitAnnexBNalus(bytes)).toEqual([Buffer.from([0x67, 1]), Buffer.from([0x65, 1])]);
});

test("disconnect rejects outstanding requests, revokes and rejects subsequent input", async () => {
  const client = new NativeClient(mock());
  const kinds: string[] = [];
  client.observe(e => kinds.push(e.kind));
  await expect(client.request("die")).rejects.toThrow();
  await expect(client.request("input")).rejects.toThrow("closed");
  expect(kinds).toEqual(["revoked"]);
  await client.close();
  expect(() => new FrameReader(() => {}).push(Buffer.alloc(32))).toThrow("Invalid native video packet");
});
