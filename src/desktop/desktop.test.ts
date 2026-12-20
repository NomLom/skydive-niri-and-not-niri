import { expect, test } from "bun:test";
import type { Activity } from "./control";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { CommandQueue, Desktop, FrameContext, controlLevel, ntpNow,
  type Action, type Backends, type CommandResult, type OverlayBackend } from "./desktop";
import { Drawings, type Scene } from "./drawing";
import { ProcessOverlay } from "./overlay";
import { SessionState, type Fields } from "../protocol";

const ready = (id: string, type: string, fields: Fields = {}) =>
  ({ op: "ready", command_id: id, command: { type: type.startsWith("computer.") ? type : "computer." + type, ...fields } });
const cancel = (id: string) => ({ op: "cancelled", command_id: id });
const reviewFields = { action: "Review", at: [32, 12], ms: 5000 };

async function fixture(physical = false) {
  const state = new SessionState();
  state.answer({ session: { id: "local" }, transport: { type: "webrtc", sdp: "local" } });
  state.created({ id: "local", state_revision: 0 }, undefined, 0);
  const reports: (CommandResult & { id: string })[] = [];
  const actions: Action[] = [], scenes: Scene[] = [];
  const display = { name: "fake", logical: { width: 1920, height: 1080 }, picture: { width: 1280, height: 720 } };
  let releases = 0, seq = 1;
  let notify: (event?: Activity) => void = () => {};
  const backends: Backends = {
    activity: physical ? {
      detection: "physical",
      async start(_, observer) { notify = observer; },
      stop() {},
    } : undefined,
    capture: {
      async open() { return display; }, close() {},
      async capture() { return { nalus: [Buffer.from("frame")], capturedAt: ntpNow(), monotonic: performance.now() }; },
    },
    input: { isolated: false, heldModifiers: [], async release() { releases++; },
      async perform(action) { actions.push(action); } },
    overlay: {
      drawing: true, confirmation: true, angle() {}, async start() {}, stop() {}, setMicState() {}, setTask() {},
      async render(scene) { scenes.push(structuredClone(scene)); },
      async confirm() { return "continued"; },
    },
  };
  const desktop = new Desktop(backends);
  const queue = new CommandQueue(state, desktop, () => (id, _, result) => reports.push({ ...result, id }), e => { throw e; });
  await desktop.open(new AbortController().signal, e => queue.interrupt(e));
  const enqueue = (...updates: Fields[]) => queue.enqueue({ batch_seq: seq++, updates });
  const frame = () => desktop.frame(() => {});
  return { state, queue, desktop, backends, reports, actions, scenes, enqueue, frame, notify, releases: () => releases };
}

test("physical input uses acquisition time and cancels a pending drag without cancelling typing", async () => {
  const f = await fixture(true);
  const stamp = ntpNow();
  const frame = (at: number) => f.desktop.frames.sent(f.desktop.frames.generation, stamp + at, stamp + at,
    performance.now(), { monotonic: at, id: at });
  frame(99);
  const stale = f.enqueue({ ...ready("one", "click"), input_video_capture_ntp_ms: stamp + 99 });
  f.notify({ kind: "pointer", at: 100 });
  await stale;
  expect(f.actions).toEqual([]);
  frame(100);
  await f.enqueue({ ...ready("two", "click"), input_video_capture_ntp_ms: stamp + 100 });
  expect(f.actions).toEqual([]);
  await f.enqueue(ready("three", "press", {key: "k"}));
  frame(101);
  await f.enqueue({ ...ready("four", "click"), input_video_capture_ntp_ms: stamp + 101 });
  expect(f.actions.map(a => a.type)).toEqual(["press", "click"]);
  Object.assign(f.backends.input, { buttonHeld: true });
  const pending = f.enqueue(ready("five", "move", {x: 20, y: 60}));
  f.notify({kind: "pointer", at: 102});
  await pending;
  expect(f.actions).toHaveLength(2);
  expect(f.reports.at(-1)?.code).toBe("stale_context");
});

test("monitor recovery discards in-flight frames and commands accepted while paused", async () => {
  const f = await fixture(true);
  const stamp = ntpNow();
  await f.frame();
  const captured = Promise.withResolvers<void>();
  f.backends.capture.capture = async () => {
    await captured.promise;
    return {id: 1, nalus: [Buffer.of(1)], capturedAt: stamp, monotonic: 99};
  };
  let sent = 0;
  const old = f.desktop.frame(() => sent++);
  f.notify({ kind: "lost", at: 100 });
  const stale = f.enqueue(ready("one", "press", {key: "k"}));
  f.notify({ kind: "restored", at: 101 });
  captured.resolve();
  await Promise.all([old, stale]);
  expect(sent).toBe(0);
  expect(f.actions).toEqual([]);
  expect(f.releases()).toBeGreaterThan(0);
  expect(f.desktop.policy.level).toBe(2);
  // A cached PipeWire frame can be returned again even on a new request.
  await f.desktop.frame(() => sent++);
  expect(sent).toBe(0);
  const next = ntpNow() + 100;
  f.desktop.frames.sent(f.desktop.frames.generation, next, next, performance.now(), {id: 2, monotonic: 102});
  await f.enqueue({ ...ready("two", "press", {key: "a"}), input_video_capture_ntp_ms: next });
  expect(f.actions).toHaveLength(1);
});

test("desktop backend capabilities and picture-to-logical scaling", async () => {
  const f = await fixture();
  expect(controlLevel(f.backends)).toBe(0);
  expect(f.desktop.features.timing.client_action_freshness).toBeTrue();
  expect(f.desktop.features.drawing.supported).toEqual(["canvas", "canvas.list", "ink", "annotations.clear"]);
  await f.frame();
  await f.enqueue(ready("m", "computer.move", { x: { absolute: 32 }, y: 12 }));
  expect(f.actions[0]).toMatchObject({ type: "move", at: { x: 48, y: 18 } });
  Object.assign(f.backends.overlay, { drawing: false, confirmation: false });
  expect(f.desktop.features.drawing.supported).toEqual([]);
  expect(f.desktop.features.command_extensions).toEqual(["hangup"]);
  for (const type of ["confirm", "ink", "drawing.box", "unknown"])
    await f.enqueue(ready(type, type, { text: "missing overlay" }));
  expect(f.reports.slice(1).every(r => r.status === "failed")).toBeTrue();
});

test("stale, future and invalidated contexts never reach input", async () => {
  const frames = new FrameContext();
  frames.sent(0, 12000, 12100, 10);
  expect(frames.current(11949, 20)).toBeFalse();
  expect(frames.current(11950, 20)).toBeTrue();
  expect(frames.current(12151, 20)).toBeFalse();
  expect(frames.current(12000, 20)).toBeTrue();
  expect(frames.current(13000, 20)).toBeFalse();
  expect(frames.current(undefined, 5011)).toBeFalse();
  frames.invalidate();
  frames.sent(0, 14000, 14100, 60);
  expect(frames.current(14000, 60)).toBeFalse();
  const f = await fixture();
  await f.enqueue(ready("a", "press", { key: "a" }));
  await f.frame();
  await f.enqueue({ command_id: "b", op: "begin", input_video_capture_ntp_ms: 1 });
  await f.enqueue(ready("b", "press", { key: "b" }), ready("c", "press", { key: "c" }));
  expect(f.reports.map(r => r.code)).toEqual(["stale_context", "stale_context", "stale_context"]);
  expect(f.actions).toHaveLength(0);
  f.queue.interrupt();
  await delay(3);
  await f.frame();
  await f.enqueue({ ...ready("d", "press", { key: "d" }), input_video_capture_ntp_ms: ntpNow() });
  expect(f.actions).toHaveLength(1);
});

test("split commands keep their first frame reference across back-to-back batches after interruption", async () => {
  const f = await fixture();
  const frames = f.desktop.frames;
  frames.sent(frames.generation, 1000, 1000);
  void f.enqueue({ op: "begin", command_id: "old", input_video_capture_ntp_ms: 1000 });
  f.queue.interrupt();
  frames.sent(frames.generation, 2000, 2000);
  void f.enqueue({ op: "begin", command_id: "a", input_video_capture_ntp_ms: 2000 },
    { op: "begin", command_id: "b" }, { op: "begin", command_id: "c", input_video_capture_ntp_ms: 1000 });
  void f.enqueue({ op: "delta", command_id: "b", input_video_capture_ntp_ms: 2000 });
  await f.enqueue(ready("a", "click"), ready("b", "click"));
  await f.enqueue({ ...ready("c", "click"), input_video_capture_ntp_ms: 2000 });
  await f.enqueue(ready("old", "click"));
  expect(f.actions).toHaveLength(2);
  expect(f.reports.map(r => [r.id, r.code])).toEqual([
    ["a", undefined], ["b", undefined], ["c", "stale_context"], ["old", "stale_context"],
  ]);
});

test("a later ready stamp cannot authorize an earlier unstamped preview", async () => {
  const f = await fixture();
  const frames = f.desktop.frames;
  frames.sent(frames.generation, 1000, 1000);
  f.queue.interrupt();
  frames.sent(frames.generation, 2000, 2000);
  void f.enqueue({ op: "begin", command_id: "a", command_type: "computer.label",
    preview: { at: [1, 1], text: "draft" } });
  await f.enqueue({ ...ready("a", "label", { at: [1, 1], text: "final" }), input_video_capture_ntp_ms: 2000 });
  expect(f.scenes.map(s => s.shapes[0]?.text)).toEqual(["final"]);
});

test("in-flight capture cannot revoke a user interruption", async () => {
  const f = await fixture();
  const pending = f.frame();
  f.queue.interrupt();
  await pending;
  expect(f.desktop.frames.current(undefined)).toBeFalse();
});

test("wait accepts result timestamps in monotonic seconds while sleep uses milliseconds", async () => {
  const f = await fixture();
  const before = performance.now() / 1000;
  await f.enqueue(ready("start", "release"));
  const start = f.reports[0]!.timestamp!;
  expect(start).toBeGreaterThanOrEqual(before);
  expect(start).toBeLessThanOrEqual(performance.now() / 1000);
  await f.enqueue(ready("wait", "wait", { timestamp: start + 0.03 }));
  const waited = f.reports[1]!.timestamp!;
  expect(waited - start).toBeGreaterThanOrEqual(0.025);
  await f.enqueue(ready("sleep", "sleep", { ms: 30 }));
  expect(f.reports[2]!.timestamp! - waited).toBeGreaterThanOrEqual(0.025);
  await f.enqueue(ready("past", "wait", { timestamp: start }));
  expect(f.reports.map(r => r.status)).toEqual(["succeeded", "succeeded", "succeeded", "succeeded"]);
}, 1000);

test("wait requires a timestamp and rejects deadlines over a minute away", async () => {
  const f = await fixture();
  await f.enqueue(ready("missing", "wait", { ms: 0 }));
  await f.enqueue(ready("future", "wait", { timestamp: performance.now() / 1000 + 120 }));
  expect(f.reports.map(r => r.status)).toEqual(["failed", "failed"]);
}, 1000);

test("cancelling a running sleep interrupts promptly and skips the rest of that batch", async () => {
  const f = await fixture();
  await f.frame();
  const batch = f.enqueue(ready("one", "sleep", { ms: 30000 }), ready("two", "click"));
  await delay(10);
  await f.enqueue(cancel("one"));
  await batch;
  expect(f.reports.map(r => r.status)).toEqual(["interrupted", "skipped"]);
  expect(f.actions).toHaveLength(0);
  expect(f.releases()).toBeGreaterThan(0);
}, 1000);

async function clickWithOverlappingChecks() {
  const f = await fixture();
  await f.frame();
  f.state.safety({ type: "computer.safety.started", check_id: "a" });
  const click = f.enqueue(ready("first", "click"));
  // Let the queue reach its execution-time permission check before b starts.
  await nextTurn();
  f.state.safety({ type: "computer.safety.started", check_id: "b" });
  const finish = (check_id: string, outcome: string) =>
    f.state.safety({ type: "computer.safety.finished", check_id, outcome });
  return { ...f, click, finish };
}

test("a click waits for a later overlapping safety check before executing", async () => {
  for (const outcome of ["allowed", "blocked"]) {
    const f = await clickWithOverlappingChecks();
    f.finish("a", "allowed");
    await nextTurn();
    expect(f.actions).toHaveLength(0);
    expect(f.reports).toHaveLength(0);
    f.finish("b", outcome);
    await f.click;
    if (outcome === "allowed") {
      expect(f.actions).toMatchObject([{ type: "click" }]);
      expect(f.reports).toMatchObject([{ status: "succeeded" }]);
    } else {
      expect(f.actions).toHaveLength(0);
      expect(f.reports).toMatchObject([{ status: "skipped", code: "safety_blocked" }]);
    }
  }
});

test("an overlapping denial skips the waiting click and leaves the other check pending", async () => {
  const f = await clickWithOverlappingChecks();
  f.finish("b", "blocked");
  await f.click;
  expect(f.reports).toMatchObject([{ id: "first", status: "skipped", code: "safety_blocked" }]);
  const next = f.enqueue(ready("second", "click"));
  await nextTurn();
  expect(f.actions).toHaveLength(0);
  expect(f.reports).toHaveLength(1);
  f.finish("a", "allowed");
  await next;
  expect(f.actions).toMatchObject([{ type: "click" }]);
  expect(f.reports[1]).toMatchObject({ id: "second", status: "succeeded" });
});

const safetyResult = (outcome: string) =>
  outcome === "allowed" ? { status: "succeeded" } : { status: "skipped", code: "safety_blocked" };

test.each(["begin", "delta"])("a split click keeps the safety decision between %s and ready", async op => {
  for (const outcome of ["allowed", "blocked"]) {
    const f = await fixture();
    await f.frame();
    f.state.safety({ type: "computer.safety.started", check_id: "a" });
    void f.enqueue({ op, command_id: "split", command_type: "computer.click" });
    f.state.safety({ type: "computer.safety.finished", check_id: "a", outcome });
    await f.enqueue(ready("split", "click"));
    expect(f.reports).toMatchObject([{ id: "split", ...safetyResult(outcome) }]);
    expect(f.actions).toHaveLength(outcome === "allowed" ? 1 : 0);
    await f.enqueue(ready("next", "click"));
    expect(f.reports[1]).toMatchObject({ id: "next", status: "succeeded" });
  }
});

async function queueBehindRelease() {
  const f = await fixture();
  await f.frame();
  const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  f.backends.input.release = () => { started.resolve(); return resume.promise; };
  void f.enqueue(ready("first", "release"));
  await started.promise;
  return { ...f, resume: resume.resolve };
}

test("a denial during queue wait suppresses the queued preview and click but not a later batch", async () => {
  for (const stillChecking of [false, true]) {
    const f = await queueBehindRelease();
    const queued = f.enqueue({ op: "begin", command_id: "draft", command_type: "computer.label",
      preview: { at: [1, 2], text: "draft" } }, ready("queued", "click"));
    for (const check_id of ["a", "b"]) f.state.safety({ type: "computer.safety.started", check_id });
    const allowA = () => f.state.safety({ type: "computer.safety.finished", check_id: "a", outcome: "allowed" });
    f.state.safety({ type: "computer.safety.finished", check_id: "b", outcome: "blocked" });
    if (!stillChecking) allowA();
    f.resume();
    await queued;
    expect(f.actions).toHaveLength(0);
    expect(f.scenes).toHaveLength(0);
    expect(f.reports).toMatchObject([
      { id: "first", status: "succeeded" }, { id: "queued", status: "skipped", code: "safety_blocked" },
    ]);
    const next = f.enqueue(ready("next", "click"));
    if (stillChecking) {
      await nextTurn();
      expect(f.actions).toHaveLength(0);
      allowA();
    }
    await next;
    expect(f.actions).toMatchObject([{ type: "click" }]);
    expect(f.reports.at(-1)).toMatchObject({ id: "next", status: "succeeded" });
  }
});

function expectCanvasResults(f: Awaited<ReturnType<typeof fixture>>, start: number, outcome: string) {
  const expected = safetyResult(outcome);
  expect(f.reports.slice(start)).toMatchObject([{ id: "list", ...expected }, { id: "clear", ...expected }]);
  expect(f.scenes).toHaveLength(outcome === "allowed" ? 1 : 0);
}

test("a safety-blocked review stops dependent clicks but later canvas commands wait for their own checks", async () => {
  for (const outcome of ["allowed", "blocked"]) {
    const f = await queueBehindRelease();
    let reviews = 0;
    f.backends.overlay.confirm = async () => { reviews++; return "continued"; };
    void f.enqueue(ready("review", "confirm", reviewFields));
    void f.enqueue(ready("early", "canvas.list"));
    for (const check_id of ["a", "b"]) f.state.safety({ type: "computer.safety.started", check_id });
    f.state.safety({ type: "computer.safety.finished", check_id: "b", outcome: "blocked" });
    const click = f.enqueue(ready("click", "click"));
    void f.enqueue(ready("list", "canvas.list"));
    const clear = f.enqueue(ready("clear", "annotations.clear"));
    f.resume();
    await click;
    await nextTurn();
    expect(reviews).toBe(0);
    expect(f.actions).toEqual([]);
    expect(f.scenes).toEqual([]);
    expect(f.reports.map(r => [r.id, r.status, r.code])).toEqual([
      ["first", "succeeded", undefined], ["review", "skipped", "safety_blocked"],
      ["early", "skipped", "safety_blocked"], ["click", "skipped", "safety_blocked"],
    ]);
    f.state.safety({ type: "computer.safety.finished", check_id: "a", outcome });
    await clear;
    expectCanvasResults(f, 4, outcome);
  }
});

async function splitAcrossBlockedReview(...updates: Fields[]) {
  const f = await fixture();
  await f.frame();
  for (const check_id of ["a", "b"]) f.state.safety({ type: "computer.safety.started", check_id });
  const review = f.enqueue(ready("review", "confirm", reviewFields));
  f.state.safety({ type: "computer.safety.finished", check_id: "b", outcome: "blocked" });
  void f.enqueue(...updates);
  await review;
  expect(f.reports).toMatchObject([{ id: "review", status: "skipped", code: "safety_blocked" }]);
  return f;
}

test.each(["before", "after"])("split canvas commands honor a check that finishes %s ready", async when => {
  for (const outcome of ["allowed", "blocked"]) {
    const f = await splitAcrossBlockedReview(
      { op: "begin", command_id: "list", command_type: "computer.canvas.list" },
      { op: "begin", command_id: "clear", preview: { at: [1, 2], text: "draft" } },
      { op: "delta", command_id: "clear", append: "!" });
    const finish = () => f.state.safety({ type: "computer.safety.finished", check_id: "a", outcome });
    if (when === "before") finish();
    void f.enqueue(ready("list", "canvas.list"));
    const clear = f.enqueue(ready("clear", "annotations.clear"));
    if (when === "after") {
      await nextTurn();
      expect(f.reports).toHaveLength(1);
      finish();
    }
    await clear;
    expectCanvasResults(f, 1, outcome);
  }
});

test("a split click stays blocked and skips a list in the same batch", async () => {
  const f = await splitAcrossBlockedReview({ op: "begin", command_id: "click", command_type: "computer.canvas.list" });
  f.state.safety({ type: "computer.safety.finished", check_id: "a", outcome: "allowed" });
  await f.enqueue(ready("click", "click"), ready("list", "canvas.list"));
  expect(f.actions).toEqual([]);
  expect(f.reports.slice(1)).toMatchObject([
    { id: "click", status: "skipped", code: "safety_blocked" },
    { id: "list", status: "skipped", code: "safety_blocked" },
  ]);
});

test("interruption and cancellation still stop split canvas commands after a blocked review", async () => {
  const f = await splitAcrossBlockedReview({ op: "begin", command_id: "list" }, { op: "begin", command_id: "clear" });
  void f.enqueue(cancel("list"));
  f.queue.interrupt();
  f.state.safety({ type: "computer.safety.finished", check_id: "a", outcome: "allowed" });
  await f.enqueue(ready("list", "canvas.list"), ready("clear", "annotations.clear"));
  expect(f.reports.slice(1)).toMatchObject([{ id: "clear", status: "skipped", code: "stale_context" }]);
  expect(f.scenes).toEqual([]);
});

test("a click waits for a new check started before it resumes from an allowed check", async () => {
  const f = await fixture();
  await f.frame();
  f.state.safety({ type: "computer.safety.started", check_id: "a" });
  const click = f.enqueue(ready("click", "click"));
  await nextTurn();
  f.state.safety({ type: "computer.safety.finished", check_id: "a", outcome: "allowed" });
  f.state.safety({ type: "computer.safety.started", check_id: "b" });
  await nextTurn();
  expect(f.reports).toHaveLength(0);
  f.state.safety({ type: "computer.safety.finished", check_id: "b", outcome: "blocked" });
  await click;
  expect(f.actions).toHaveLength(0);
  expect(f.reports).toMatchObject([{ status: "skipped", code: "safety_blocked" }]);
});

test("cancel and disconnect unblock pending safety checks or backend work", async () => {
  const f = await clickWithOverlappingChecks();
  await f.enqueue(cancel("first"));
  expect(f.actions).toHaveLength(0);
  f.finish("b", "blocked");
  f.finish("a", "allowed");
  const started = Promise.withResolvers<void>();
  f.backends.input.perform = async (_, __, signal) => {
    started.resolve();
    await delay(30000, undefined, { signal });
  };
  void f.enqueue(ready("hold", "hold", { key: "shift" }));
  await started.promise;
  f.state.closed();
  f.desktop.stop();
  await f.queue.drain();
  expect(f.releases()).toBeGreaterThan(0);
  expect(f.reports.some(r => r.id === "hold")).toBeFalse();
}, 1000);

test("confirm requires an action, a coordinate pair, and a duration of at most ten seconds", async () => {
  const f = await fixture();
  await f.frame();
  let reviews = 0;
  f.backends.overlay.confirm = async () => { reviews++; return "continued"; };
  const invalid = [
    { action: undefined, title: "Title", message: "Message" }, { action: "" }, { action: 1 },
    { action: "Review\r" }, { action: "\nReview" }, { action: "a\nb" }, { action: "a\0b" },
    { action: "\ud800" }, { action: "𐐀".repeat(33) }, { action: "a".repeat(32) + " " },
    { action: "e\u0301".repeat(16) + "a" },
    { at: undefined }, { at: { x: 1, y: 2 } }, { at: [1] }, { at: [1, 2, 3] },
    { at: [-1, 0] }, { at: [0, NaN] }, { at: ["1", 1] },
    { ms: undefined }, { ms: 0 }, { ms: -1 }, { ms: 10_001 }, { ms: "5000" },
  ];
  for (const [i, fields] of invalid.entries())
    await f.enqueue(ready(String(i), "confirm", { ...reviewFields, ...fields }));
  expect(reviews).toBe(0);
  expect(f.reports).toHaveLength(invalid.length);
  expect(f.reports.every(r => r.status === "failed")).toBeTrue();
});

test("confirmation labels trim Foundation whitespaces and fall back to continue for unsupported text", async () => {
  const f = await fixture();
  await f.frame();
  const labels: string[] = [];
  f.backends.overlay.confirm = async (_, __, ___, action) => { labels.push(action); return "continued"; };
  const cases = [
    ["A", "A"], ["\t 送信　", "送信"], ["Re-open l’e\u0301cran", "Re-open l’e\u0301cran"],
    ["\u200b\u00a0Send\u2009\u200b", "Send"], ["a\u200bb", "continue"],
    ["\vSend", "continue"], ["Send\f", "continue"], ["\ufeffSend", "continue"],
    ["\u2028Send", "continue"], ["Send\u2029", "continue"],
    ["C'est bon", "C'est bon"], ["e\u0301".repeat(16), "e\u0301".repeat(16)],
    ["  ", "continue"], ["\u0301Send", "continue"], ["-Send", "continue"], ["Send 1", "continue"],
    ["Go!", "continue"], ["Approve✅", "continue"], ["a\tb", "continue"], ["a\u202eb", "continue"],
  ] as const;
  for (const [i, [action]] of cases.entries())
    await f.enqueue(ready(String(i), "confirm", { ...reviewFields, action }));
  expect(labels).toEqual(cases.map(([, label]) => label));
  expect(f.reports.every(r => r.status === "succeeded")).toBeTrue();
});

test("a 32-scalar label can fill all 128 UTF-8 bytes of the Wayland confirmation", async () => {
  const f = await fixture();
  await f.frame();
  const lines: string[] = [];
  f.backends.overlay = new ProcessOverlay("wayland");
  Object.assign(f.backends.overlay, {
    drawing: true,
    async request(_key: string, line: string) { lines.push(line); return "ui_confirm_ok"; },
  });
  const action = "𐐀".repeat(32);
  await f.enqueue(ready("review", "confirm", { ...reviewFields, action }));
  expect(f.reports[0]?.status).toBe("succeeded");
  await expect(f.backends.overlay.confirm(48, 18, 5000, action + "A", new AbortController().signal))
    .rejects.toThrow("Confirmation too long for UI");
  expect(lines).toEqual([`confirm_hex 48 18 5000 ${Buffer.from(action).toString("hex")}`]);
});

test("continued and elapsed reviews set the origin for implicit clicks, drags and relative moves", async () => {
  for (const review of ["continued", "elapsed"] as const) {
    const f = await fixture();
    await f.frame();
    const ms = review === "continued" ? 10_000 : 0.5;
    const point = { x: 48, y: 18 };
    const seen: unknown[] = [];
    f.backends.overlay.confirm = async (x, y, ms, action) => {
      seen.push({ x, y, ms, action });
      return review;
    };
    await f.enqueue(ready("start", "move", { at: [100, 200] }));
    await f.enqueue(ready("review", "confirm", { ...reviewFields, ms }));
    await f.enqueue(ready("click", "click"), ready("down", "drag", { button: "left" }), ready("up", "release"),
      ready("drag", "drag", { to: [10, 20] }));
    await f.enqueue(ready("again", "confirm", { ...reviewFields, ms }));
    await f.enqueue(ready("relative", "move", { x: { relative: 4 }, y: { relative: -2 } }));
    expect(seen).toEqual(Array(2).fill({ ...point, ms, action: "Review" }));
    expect(f.reports[1]?.output).toEqual({ review });
    expect(f.actions).toMatchObject([
      { type: "move", at: { x: 150, y: 300 } }, { type: "click", at: point }, { type: "down", at: point },
      { type: "drag", from: point, at: { x: 15, y: 30 } }, { type: "move", at: { x: 54, y: 15 } },
    ]);
  }
});

test("a cancelled review or a late UI approval cannot replace the last cursor", async () => {
  for (const late of [false, true]) {
    const f = await fixture();
    await f.frame();
    await f.enqueue(ready("start", "move", { at: [100, 200] }));
    f.backends.overlay.confirm = async () => {
      if (!late) return "cancelled";
      void f.enqueue(cancel("review"));
      return "continued";
    };
    await f.enqueue(ready("review", "confirm", reviewFields), ready("pending", "click"));
    await f.enqueue(ready("next", "move", { x: { relative: 4 }, y: { relative: -2 } }));
    expect(f.actions).toMatchObject([
      { type: "move", at: { x: 150, y: 300 } }, { type: "move", at: { x: 156, y: 297 } },
    ]);
    expect(f.reports[1]).toMatchObject({ status: "interrupted", code: "review_cancelled" });
  }
});

test("the overlay distinguishes a completed review from cancellation, timeout and late approval", async () => {
  const overlay: OverlayBackend = new ProcessOverlay("wayland");
  let reply: string | undefined;
  Object.assign(overlay, { async request() { return reply; } });
  const controller = new AbortController();
  const confirm = () => overlay.confirm(10, 8, 5000, "Review", controller.signal);
  reply = "ui_confirm_ok";
  expect(await confirm()).toBe("continued");
  reply = "ui_confirm_elapsed";
  expect(await confirm()).toBe("elapsed");
  reply = "ui_confirm_cancel";
  expect(await confirm()).toBe("cancelled");
  reply = undefined;
  expect(await confirm()).toBe("cancelled");
  reply = "ui_confirm_ok";
  controller.abort();
  await expect(confirm()).rejects.toThrow();
});

test("confirm.cancel bypasses the blocked review and never approves its next click", async () => {
  const f = await fixture();
  await f.frame();
  const started = Promise.withResolvers<void>();
  f.backends.overlay.confirm = async (_, __, ___, ____, signal) => {
    started.resolve();
    await delay(30_000, undefined, { signal });
    return "continued";
  };
  void f.enqueue(ready("a", "computer.confirm", reviewFields), ready("b", "click"));
  await started.promise;
  await f.enqueue(ready("c", "computer.confirm.cancel"));
  expect(f.reports.map(r => r.status)).toEqual(["interrupted", "skipped", "succeeded"]);
  expect(f.reports[0]!.code).toBe("review_cancelled");
  expect(f.actions).toHaveLength(0);
}, 1000);

test("all drawing kinds, scoped replacement, canvas list and clear", async () => {
  const f = await fixture();
  await f.frame();
  const { enqueue, scenes, reports } = f;
  await enqueue(ready("create", "computer.canvas", { origin: [10, 10], size: [500, 300], canvas_id: "panel" }));
  expect(reports[0]!.output).toBeUndefined();
  let eventId: unknown;
  f.state.result("create", reports[0]!, false, [], message => { eventId = message.event_id; });
  expect(() => f.state.receipt({ client_event_id: eventId, delivery: "inference_transport" })).toThrow();
  await enqueue(ready("list", "canvas.list"));
  expect(reports.at(-1)?.output?.canvases).toEqual([{ canvas_id: "panel", status: "open" }]);
  for (const type of ["box", "fill", "rect", "platter", "line", "arc", "circle", "polyline", "label"]) {
    await enqueue(ready(type, "computer." + type, {
      canvas_id: "panel", drawing_id: type, from: [5, 8], to: [100, 80], at: [5, 12],
      center: { x: 20, y: 28 }, radius: 22, start_degrees: 10, end_degrees: 115,
      points: [[0, 2], [50, 80]], text: "日本語", style: { color: "#038", width: 3 },
    }));
  }
  await enqueue(ready("replace", "label", {
    drawing_id: "label", canvas_id: "panel", at: [1, 1], text: "abc", style: { text_style: "headline" },
  }));
  let angle = 0;
  f.backends.overlay.angle = degrees => { angle = degrees; };
  await enqueue(ready("rotate", "angle", { degrees: 45 }));
  expect(angle).toBe(45);
  expect(reports.every(r => r.status === "succeeded")).toBeTrue();
  expect(scenes.at(-1)?.shapes).toHaveLength(9);
  expect(scenes.at(-1)?.shapes.at(-1)).toMatchObject({ text: "abc", size: 17 });
  await enqueue(ready("clear", "annotations.clear"));
  expect(scenes.at(-1)).toMatchObject({ shapes: [], canvases: [] });
  await enqueue(ready("list2", "canvas.list"));
  expect(reports.at(-1)?.output?.canvases).toEqual([{ canvas_id: "panel", status: "closed" }]);
});

test("platter text has a separate foreground when style.color sets the background", async () => {
  const f = await fixture();
  await f.frame();
  for (const [i, style] of [{ color: "#038" }, { color: "white" }, { color: "blue", stroke: "yellow" }].entries())
    await f.enqueue(ready(String(i), "platter", { at: [10, 10], text: "Hi", style }));
  expect(f.scenes.at(-1)?.shapes).toMatchObject([
    { fill: "#003388", stroke: "#ffffff" },
    { fill: "#ffffff", stroke: "#000000" },
    { fill: "#0a84ff", stroke: "#ffd60a" },
  ]);
});

test("preview changes are reversible and final commands render once", async () => {
  const f = await fixture();
  await f.frame();
  await f.enqueue({ op: "begin", command_id: "a", command_type: "computer.label", preview: { at: [1, 2] } });
  await f.enqueue({ op: "delta", command_id: "a", append: "one" });
  expect(f.scenes.at(-1)?.shapes[0]?.text).toBe("one");
  await f.enqueue(cancel("a"));
  expect(f.scenes.at(-1)?.shapes).toEqual([]);
  await f.enqueue({ op: "begin", command_id: "b", command_type: "computer.ink", preview: { tool: "pen7" } });
  await f.enqueue({ op: "delta", command_id: "b", field: "points", append: ["5,8", "+2,-4"] });
  expect(f.scenes.at(-1)?.shapes[0]?.points.at(-1)).toEqual({ x: 7, y: 4 });
  await f.enqueue(ready("b", "computer.ink", { tool: "pen7", points: ["5,8", "9,3"] }));
  expect(f.scenes.at(-1)?.shapes).toHaveLength(1);
  expect(f.scenes.at(-1)?.shapes[0]?.points.at(-1)).toEqual({ x: 9, y: 3 });
});

test("only a committed clear discards the drawing preview", async () => {
  for (const failure of ["before", "during", "renderer"]) {
    const controller = new AbortController();
    const scenes: Scene[] = [];
    let failClear = true;
    const drawings = new Drawings({ drawing: true, async render(scene) {
      if (failClear && !scene.shapes.length) {
        if (failure === "renderer") throw new Error("clear rejected");
        controller.abort();
      }
      scenes.push(scene);
    } }, { width: 100, height: 100 });
    await drawings.update("draft", { op: "begin", preview: { at: [2, 3], text: "one" } });
    if (failure === "before") controller.abort();
    await expect(drawings.execute("annotations.clear", {}, controller.signal)).rejects.toThrow();
    expect(scenes.at(-1)?.shapes[0]?.text).toBe("one");
    await drawings.update("draft", { op: "delta", append: " two" });
    expect(scenes.at(-1)?.shapes[0]?.text).toBe("one two");
    failClear = false;
    await drawings.execute("annotations.clear", {}, new AbortController().signal);
    await drawings.update("draft", { op: "delta", append: " three" });
    expect(scenes.at(-1)?.shapes).toEqual([]);
  }
});

test("the renderer receives one selection path and no editing state within the scene byte limit", async () => {
  const scenes: Scene[] = [];
  const drawings = new Drawings({ drawing: true, async render(scene) { scenes.push(scene); } },
    { width: 100, height: 100 });
  const signal = new AbortController().signal;
  const points = Array(8192).fill([1.2345678901234567, 2.345678901234567]);
  const select = () => drawings.execute("ink", { tool: "selection", gesture: "hold", points }, signal);
  await drawings.execute("ink", { tool: "pen", points }, signal);
  await select();
  const scene = scenes.at(-1)!;
  expect(Buffer.byteLength(JSON.stringify(scene))).toBeLessThanOrEqual(1024 * 1024);
  expect(scene).not.toHaveProperty("selection");
  expect(scene).not.toHaveProperty("cursors");
  expect(scene.shapes.at(-1)?.points).toHaveLength(8192);
  await drawings.execute("ink", { tool: "selection", gesture: "lift" }, signal);
  await drawings.execute("ink", { tool: "pen2", points }, signal);
  await expect(select()).rejects.toThrow("Drawing capacity exceeded");
  expect(scenes).toHaveLength(4);
});

test("selection guides count toward the renderer's 1024 shape limit", async () => {
  let count = 0;
  const drawings = new Drawings({ drawing: true, async render(scene) { count = scene.shapes.length; } },
    { width: 100, height: 100 });
  const signal = new AbortController().signal;
  for (let i = 0; i < 1024; i++) await drawings.execute("label", { at: [1, 1], text: "a" }, signal);
  await expect(drawings.execute("ink", { tool: "selection", gesture: "hold", points: ["0,0"] }, signal))
    .rejects.toThrow("Drawing capacity exceeded");
  expect(count).toBe(1024);
});

test("ink hold and lift, text background, selection, eraser and malformed points", async () => {
  const f = await fixture();
  await f.frame();
  let id = 0;
  const ink = (tool: string, gesture: string, fields: Fields = {}) =>
    f.enqueue(ready(String(++id), "ink", { tool, gesture, ...fields }));
  await ink("pen", "hold", { points: ["1,2", "+4,+8"] });
  await ink("pen", "lift", { points: ["+1,+1"] });
  expect(f.scenes.at(-1)?.shapes[0]?.points).toHaveLength(3);
  await ink("selection", "stroke", { points: ["0,0", "20,20"] });
  await ink("selection", "cut");
  expect(f.scenes.at(-1)?.shapes).toHaveLength(0);
  await ink("selection", "paste", { points: ["60,40"] });
  await ink("bg", "on", { points: [], color: "blue" });
  await ink("text1", "stroke", { text: "Hello", points: ["20,10"] });
  await ink("bg", "off", { points: [] });
  await ink("text1", "stroke", { text: "World", points: ["20,40"] });
  expect(f.scenes.at(-1)?.shapes.slice(-2).map(s => s.fill)).toEqual(["#0a84ff", "#00000000"]);
  await ink("eraser", "stroke", { points: ["1,1", "25,25"] });
  expect(f.scenes.at(-1)?.shapes.at(-1)?.kind).toBe("eraser");
  expect(f.reports.every(r => r.status === "succeeded")).toBeTrue();
  await ink("pen2", "stroke", { points: ["+3,+2"] });
  expect(f.reports.at(-1)?.status).toBe("failed");
});

const marker = (id: string, gesture: string, points: string[] = [], fields: Fields = {}) =>
  ready(id, "ink", { tool: "bg", gesture, points, ...fields });

test("bg draws from down through move and stops at lift across batches", async () => {
  const f = await fixture();
  await f.frame();
  await f.enqueue(marker("a", "move", ["100,96"]), marker("b", "down", [], { color: "yellow", size: 18 }));
  expect(f.scenes[0]?.shapes).toEqual([]);
  await f.enqueue(marker("c", "move", ["360,96"]), marker("d", "lift"));
  const lifted = f.scenes.at(-1)?.shapes;
  expect(lifted).toMatchObject([{
    kind: "polyline", stroke: "#ffd60a", width: 18, points: [{ x: 100, y: 96 }, { x: 360, y: 96 }],
  }]);
  await f.enqueue(marker("e", "move", ["+10,+0", "+0,+4"]));
  expect(f.scenes.at(-1)?.shapes).toEqual(lifted);
  await f.enqueue(marker("f", "down"), marker("g", "move", ["+5,-5", "400,+1"]), marker("h", "lift"));
  expect(f.scenes.at(-1)?.shapes.map(s => s.points)).toEqual([
    [{ x: 100, y: 96 }, { x: 360, y: 96 }],
    [{ x: 370, y: 100 }, { x: 375, y: 95 }, { x: 400, y: 96 }],
  ]);
  expect(f.reports.map(r => r.status)).toEqual(Array(8).fill("succeeded"));
});

test("bg tracks active strokes per canvas and rolls back preview moves", async () => {
  const f = await fixture();
  await f.frame();
  const panel = { canvas_id: "panel" }, line = { drawing_id: "line" };
  await f.enqueue(ready("a", "canvas", { ...panel, origin: [5, 5], size: [100, 100] }),
    marker("b", "move", ["20,10"]), marker("c", "down", [], line),
    marker("d", "move", ["5,8"], panel), marker("e", "down", [], panel));
  await f.enqueue({ op: "begin", command_id: "draft", command_type: "computer.ink", preview: { tool: "bg", gesture: "move" } },
    { op: "delta", command_id: "draft", field: "points", append: ["+8,+0"] });
  expect(f.scenes.at(-1)?.shapes[0]?.points.at(-1)).toEqual({ x: 28, y: 10 });
  await f.enqueue(cancel("draft"));
  expect(f.scenes.at(-1)?.shapes[0]?.points).toEqual([{ x: 20, y: 10 }]);
  const before = f.scenes.length;
  await f.enqueue(marker("f", "move", ["+10,+0"], { ...line, speed: 10000 }));
  expect(f.scenes.length).toBeGreaterThan(before + 1);
  await f.enqueue(marker("g", "move", ["+1,+2"], panel), marker("h", "lift"), marker("i", "lift", [], panel));
  expect(f.reports.at(-1)?.status).toBe("succeeded");
  expect(f.scenes.at(-1)?.shapes).toMatchObject([
    { id: "line", points: [{ x: 20, y: 10 }, { x: 30, y: 10 }] },
    { canvas: "panel", points: [{ x: 5, y: 8 }, { x: 6, y: 10 }] },
  ]);
});

test("bg rejects malformed gestures without changing the active stroke and resets on clear", async () => {
  const f = await fixture();
  await f.frame();
  await f.enqueue(marker("start", "move", ["10,10"]));
  await f.enqueue(marker("bad-down", "down", ["20,20"]));
  expect(f.reports.at(-1)?.status).toBe("failed");
  await f.enqueue(marker("down", "down"));
  for (const command of [
    marker("hold", "hold", ["20,20"]), marker("stroke", "stroke", ["20,20"]), marker("up", "up"),
    marker("repeat", "down"), marker("tuple", "move", [], { points: [[20, 20]] }),
    marker("empty", "move"), marker("oversized", "move", Array(2049).fill("20,20")),
    marker("color", "move", ["20,20"], { color: "red" }), marker("size", "move", ["20,20"], { size: 2 }),
    marker("speed", "move", ["20,20"], { speed: 10001 }), marker("bad-lift", "lift", ["30,30"]),
    marker("fast-lift", "lift", [], { speed: 2 }), marker("bad-on", "on", ["5,5"]),
    marker("thick", "on", [], { size: 2 }), marker("bad-off", "off", [], { color: "red" }),
    ready("missing", "ink", { tool: "bg", gesture: "on" }),
  ]) {
    await f.enqueue(command);
    expect(f.reports.at(-1)).toMatchObject({ id: command.command_id, status: "failed" });
  }
  await f.enqueue(marker("next", "move", ["+1,+1"]));
  expect(f.scenes.at(-1)?.shapes[0]?.points).toEqual([{ x: 10, y: 10 }, { x: 11, y: 11 }]);
  await f.enqueue(marker("on", "on"), ready("clear", "annotations.clear"), marker("again", "down"));
  expect(f.reports.at(-1)?.status).toBe("failed");
  expect(f.scenes.at(-1)?.shapes).toEqual([]);
  await f.enqueue(ready("text", "ink", { tool: "text1", points: ["10,10"], text: "After clear" }));
  expect(f.scenes.at(-1)?.shapes[0]?.fill).toBe("#00000000");
});

test("a cancelled review invalidates already queued follow-ups in later batches", async () => {
  const f = await fixture();
  await f.frame();
  const started = Promise.withResolvers<void>();
  const approve = Promise.withResolvers<"cancelled">();
  f.backends.overlay.confirm = () => { started.resolve(); return approve.promise; };
  void f.enqueue(ready("a", "confirm", reviewFields));
  await started.promise;
  void f.enqueue(ready("list", "canvas.list"));
  const next = f.enqueue(ready("b", "click"), ready("c", "release"));
  approve.resolve("cancelled");
  await next;
  expect(f.actions).toHaveLength(0);
  expect(f.reports.map(r => r.status)).toEqual(["interrupted", "skipped", "skipped", "succeeded"]);
  await f.enqueue(ready("d", "move", { x: 13, y: 49 }));
  expect(f.actions).toHaveLength(1);
});

test("clock window rejects references to unsent frames and retired pictures", () => {
  const frames = new FrameContext();
  frames.sent(0, 1000, 1100, 5);
  frames.sent(0, 2000, 2100, 1005);
  expect(frames.current(1500, 1006)).toBeFalse();
  frames.invalidate();
  frames.sent(1, 2101, 2104, 1009);
  expect(frames.current(2100, 1010)).toBeFalse();
  expect(frames.current(undefined, 1010)).toBeFalse();
  expect(frames.current(2104, 1010)).toBeTrue();
});

test("a failed draw does not mutate the scene and a stale preview never paints", async () => {
  const f = await fixture();
  await f.frame();
  const draw = f.backends.overlay.render;
  f.backends.overlay.render = async () => { throw new Error("fake renderer gone"); };
  await f.enqueue(ready("a", "label", { at: [1, 2], text: "first" }));
  expect(f.reports.at(-1)?.status).toBe("failed");
  f.backends.overlay.render = draw;
  await f.enqueue({ op: "begin", command_id: "b", command_type: "computer.label", input_video_capture_ntp_ms: 1,
    preview: { at: [0, 0] } }, { op: "delta", command_id: "b", field: "text", append: "old" });
  await f.enqueue(ready("b", "label", { at: [0, 0], text: "old" }));
  expect(f.reports.at(-1)?.code).toBe("stale_context");
  expect(f.scenes).toHaveLength(0);
  await f.enqueue(ready("c", "label", { at: [2, 3], text: "latest" }));
  expect(f.scenes.at(-1)?.shapes.map(s => s.text)).toEqual(["latest"]);
});

test("relative pointer movement uses the last model cursor and rejects ambiguous axes", async () => {
  const f = await fixture();
  await f.frame();
  await f.enqueue(ready("a", "move", { x: 100, y: 60 }),
    ready("b", "move", { x: { relative: 20 }, y: { relative: -10 } }),
    ready("c", "move", { x: { relative: 2, absolute: 3 }, y: 1 }));
  expect(f.actions).toHaveLength(2);
  expect(f.actions[1]).toMatchObject({ at: { x: 180, y: 75 } });
  expect(f.reports[2]?.status).toEqual("failed");
});

test("a bad drawing or unsupported angle cannot alter the displayed scene", async () => {
  const f = await fixture();
  await f.frame();
  await f.enqueue(ready("a", "line", { from: [10, 10], to: [10, 10] }));
  await f.enqueue(ready("b", "circle", { center: [10, 10], radius: -1 }));
  await f.enqueue(ready("c", "box", { from: [10, 10], to: [20, 2000] }));
  await f.enqueue(ready("d", "angle", { degrees: 361 }));
  expect(f.scenes).toHaveLength(0);
  expect(f.reports.every(r => r.status === "failed")).toBeTrue();
});

test("canvas creation requires a whitespace-free ID and integer origin and size pairs before rendering", async () => {
  const f = await fixture();
  await f.frame();
  const valid = { canvas_id: "panel", origin: [1, 2], size: [300, 200] };
  await f.enqueue(ready("create", "canvas", valid));
  const invalid = [
    { canvas_id: undefined }, { canvas_id: 7 }, { canvas_id: "" }, { canvas_id: "bad id" }, { canvas_id: "a\u3000b" },
    { origin: undefined, at: [3, 4] }, { origin: [1] }, { origin: { x: 1, y: 2 } }, { origin: [1, 2.5] },
    { size: undefined, to: [20, 20] }, { size: [20, 20, 1] }, { size: { width: 20, height: 20 } },
    { size: [10.5, 20] }, { size: ["20", 20] }, { size: [0, 1] },
  ];
  for (const [i, fields] of invalid.entries())
    await f.enqueue(ready(String(i), "canvas", { ...valid, ...fields }));
  expect(f.reports[0]?.status).toBe("succeeded");
  expect(f.reports.slice(1).every(r => r.status === "failed")).toBeTrue();
  expect(f.scenes).toHaveLength(1);
  await f.enqueue(ready("list", "canvas.list"));
  expect(f.reports.at(-1)?.output?.canvases).toEqual([{ canvas_id: "panel", status: "open" }]);
});

test("canvas.list enforces its output limit without dropping open canvases", async () => {
  const f = await fixture();
  await f.frame();
  for (let i = 0; i < 33; i++) {
    await f.enqueue(ready(String(i), "canvas", { origin: [1, 2], size: [300, 300], canvas_id: String(i) }));
  }
  expect(f.reports.every(r => r.status === "succeeded" && r.output == null)).toBeTrue();
  for (const id of ["list", "retry"]) {
    await f.enqueue(ready(id, "canvas.list"));
    expect(f.reports.at(-1)).toMatchObject({ status: "failed", code: "too_many_canvases" });
    expect(f.scenes.at(-1)?.canvases).toHaveLength(33);
  }
  await f.enqueue(ready("clear", "annotations.clear"), ready("closed", "canvas.list"));
  expect(f.reports.at(-1)?.output?.canvases).toEqual(
    Array.from({ length: 32 }, (_, i) => ({ canvas_id: String(i + 1), status: "closed" })));
  await f.enqueue(ready("new", "canvas", { origin: [1, 2], size: [300, 300], canvas_id: "new" }),
    ready("mixed", "canvas.list"));
  expect(f.reports.at(-1)).toMatchObject({ status: "failed", code: "too_many_canvases" });
  expect(f.scenes.at(-1)?.canvases).toHaveLength(1);
});

test("cancellation restores the committed scene while an ink path is being drawn", async () => {
  const f = await fixture();
  await f.frame();
  await f.enqueue(ready("label", "label", { at: [10, 20], text: "keep" }));
  const painted = Promise.withResolvers<void>();
  const draw = f.backends.overlay.render;
  f.backends.overlay.render = async scene => { await draw(scene); painted.resolve(); };
  void f.enqueue(ready("path", "ink", { tool: "pen", points: ["1,2", "300,100"], speed: 10 }));
  await painted.promise;
  await f.enqueue(cancel("path"));
  expect(f.reports.at(-1)?.status).toBe("interrupted");
  expect(f.scenes.at(-1)?.shapes.map(s => s.text)).toEqual(["keep"]);
}, 1000);

test("cancelling a queued review also stops already queued later batches", async () => {
  const f = await fixture();
  await f.frame();
  let reviews = 0;
  f.backends.overlay.confirm = async () => { reviews++; return "continued"; };
  void f.enqueue(ready("wait", "sleep", { ms: 20 }));
  void f.enqueue(ready("a", "confirm", reviewFields));
  void f.enqueue(ready("list", "canvas.list"));
  void f.enqueue(ready("b", "click"), ready("release", "release"));
  await f.enqueue(cancel("a"));
  expect(reviews).toBe(0);
  expect(f.actions).toEqual([]);
  expect(f.reports.map(r => [r.id, r.status])).toEqual([
    ["wait", "succeeded"], ["list", "skipped"], ["b", "skipped"], ["release", "succeeded"],
  ]);
});

test("review cancellation follows first ready order regardless of previews and duplicates", async () => {
  const f = await fixture();
  await f.frame();
  const review = ready("review", "confirm", reviewFields);
  await f.enqueue({ op: "begin", command_id: "after", command_type: "computer.click" },
    { op: "begin", command_id: "review", command_type: "computer.confirm" });
  void f.enqueue(ready("before", "sleep", { ms: 10 }));
  void f.enqueue(review);
  void f.enqueue(ready("after", "click"), ready("release", "release"));
  void f.enqueue(review, ready("after", "release"), { op: "delta", command_id: "review", command_type: "computer.move" });
  await f.enqueue(cancel("review"));
  expect(f.actions).toEqual([]);
  expect(f.reports.map(r => [r.id, r.status, r.code])).toEqual([
    ["before", "succeeded", undefined], ["after", "skipped", "review_cancelled"], ["release", "succeeded", undefined],
  ]);
});

test("a pending preview cannot hide a ready review from confirm.cancel", async () => {
  const f = await fixture();
  await f.frame();
  await f.enqueue({ op: "begin", command_id: "draft", command_type: "computer.confirm" });
  void f.enqueue(ready("before", "move", { x: 1, y: 2 }));
  void f.enqueue(ready("review", "confirm", reviewFields));
  void f.enqueue(ready("after", "click"));
  await f.enqueue(ready("cancel", "confirm.cancel"));
  expect(f.actions.map(a => a.type)).toEqual(["move"]);
  expect(f.reports.map(r => r.status)).toEqual(["succeeded", "skipped", "skipped", "succeeded"]);
  expect(f.state.signal("draft")?.aborted).toBeTrue();
});

test("cancelling an unready review leaves already ready actions intact", async () => {
  const f = await fixture();
  await f.frame();
  await f.enqueue({ op: "begin", command_id: "draft", command_type: "computer.confirm" });
  void f.enqueue(ready("before", "move", { x: 1, y: 2 }));
  await f.enqueue(cancel("draft"), ready("draft", "confirm", reviewFields));
  expect(f.actions.map(a => a.type)).toEqual(["move"]);
  expect(f.reports.map(r => r.id)).toEqual(["before"]);
});

test("cancelling a ready review covers unfinished commands except explicit release", async () => {
  const f = await fixture();
  await f.frame();
  await f.enqueue({ op: "begin", command_id: "draft" }, { op: "begin", command_id: "cleanup" });
  void f.enqueue(ready("review", "confirm", reviewFields));
  await f.enqueue(cancel("review"));
  await f.enqueue(ready("draft", "click"), ready("cleanup", "release"));
  expect(f.actions).toEqual([]);
  expect(f.reports.map(r => r.status)).toEqual(["skipped", "succeeded"]);
});

test("direct cancellation interrupts a running review and skips same-batch follow-ups", async () => {
  const f = await fixture();
  await f.frame();
  const started = Promise.withResolvers<void>();
  f.backends.overlay.confirm = async (_, __, ___, ____, signal) => {
    started.resolve();
    await delay(30_000, undefined, { signal });
    return "continued";
  };
  void f.enqueue(ready("review", "confirm", reviewFields));
  await started.promise;
  await f.enqueue(cancel("review"), ready("after", "click"), ready("cleanup", "confirm.cancel"));
  expect(f.actions).toEqual([]);
  expect(f.reports.map(r => [r.status, r.code])).toEqual([
    ["interrupted", "review_cancelled"], ["skipped", "review_cancelled"], ["succeeded", undefined],
  ]);
}, 1000);

test("unstamped drawings and previews cannot reuse an invalidated context", async () => {
  const f = await fixture();
  await f.frame();
  f.queue.interrupt();
  await f.frame();
  await f.enqueue({ op: "begin", command_id: "a", command_type: "computer.label",
    preview: { at: [1, 2], text: "draft" } });
  await f.enqueue(ready("a", "label", { at: [1, 2], text: "final" }));
  expect(f.scenes).toHaveLength(0);
  expect(f.reports[0]?.code).toBe("stale_context");
  await f.enqueue(ready("b", "canvas.list"));
  expect(f.reports[1]?.status).toBe("succeeded");
});

test("button-only drag holds through moves until release", async () => {
  const f = await fixture();
  await f.frame();
  await f.enqueue(ready("a", "drag", { button: "left" }),
    ready("b", "move", { x: { absolute: 10 }, y: { absolute: 12 } }), ready("c", "release"));
  expect(f.actions).toMatchObject([{ type: "down", button: "left" }, { type: "move", at: { x: 15, y: 18 } }]);
  expect(f.releases()).toBe(1);
  expect(f.reports.map(r => r.status)).toEqual(["succeeded", "succeeded", "succeeded"]);
});

test("held keys and buttons block incompatible input before dispatch or review", async () => {
  const f = await fixture();
  await f.frame();
  let reviews = 0;
  f.backends.overlay.confirm = async () => { reviews++; return "continued"; };
  for (const held of ["key", "modifier", "button"]) {
    const key = held === "key" ? "a" : "ctrl";
    Object.assign(f.backends.input, {
      heldModifiers: held === "modifier" ? [key] : [],
      isKeyHeld: held === "key" ? (name?: string) => name == null || name === key : undefined,
      buttonHeld: held === "button",
    });
    if (held !== "button") {
      await f.enqueue(ready(held + "-text", "text", { text: "abc" }));
      await f.enqueue(ready(held + "-press", "press", { key }));
    }
    await f.enqueue(ready(held + "-shortcut", "hotkey", { hotkey: "spotlight" }));
    await f.enqueue(ready(held + "-spotlight", "spotlight"));
    await f.enqueue(ready(held + "-review", "confirm", reviewFields));
  }
  expect(f.actions).toEqual([]);
  expect(reviews).toBe(0);
  expect(f.reports).toHaveLength(13);
  expect(f.reports.every(r => r.status === "failed")).toBeTrue();
});

test("a held modifier permits other key presses and explicit chords", async () => {
  const f = await fixture();
  await f.frame();
  f.backends.input.heldModifiers.push("ctrl");
  await f.enqueue(ready("key", "press", { key: "c" }), ready("chord", "hotkey", { keys: ["ctrl", "v"] }));
  expect(f.actions).toEqual([{ type: "press", keys: ["c"] }, { type: "hotkey", keys: ["ctrl", "v"] }]);
  expect(f.releases()).toBe(0);
});

test("actions enqueued before a user or review receipt remain stale", async () => {
  const f = await fixture();
  await f.frame();
  for (const review of [false, true]) {
    let id: unknown;
    if (review) f.state.result("c", { status: "succeeded" }, true, [], m => { id = m.event_id; });
    else id = f.state.submit("go", () => {});
    const pending = f.enqueue(ready(String(id), "click"));
    f.state.receipt({ client_event_id: id, submission_id: review ? undefined : id, delivery: "inference_transport" });
    await pending;
    expect(f.reports.at(-1)?.code).toBe("stale_context");
  }
  expect(f.actions).toHaveLength(0);
});
