import { setTimeout as delay } from "node:timers/promises";
import { CanvasLimitError, Drawings, drawingTypes, number, point, type Point, type Renderer, type Size } from "./drawing";
import { check, identifier, integer, object, SessionState, type Fields } from "./protocol";

export type Display = { name: string; logical: Size; picture: Size };
export type VideoFrame = { nalus: Buffer[]; capturedAt: number; monotonic: number };
export interface CaptureBackend {
  open(signal: AbortSignal): Promise<Display>;
  capture(display: Display, signal: AbortSignal): Promise<VideoFrame>;
  close(): void;
}
export interface OverlayBackend extends Renderer {
  readonly confirmation: boolean;
  angle(degrees: number): void;
  start(display: Display, signal: AbortSignal): Promise<void>;
  stop(): void;
  setMicState(on: boolean): void;
  setTask(title: string | null): void;
  confirm(x: number, y: number, ms: number, action: string, signal: AbortSignal):
    Promise<"continued" | "elapsed" | "cancelled">;
  onUiText?: (text: string) => void;
  onUiMic?: (on: boolean) => void;
  onUiClose?: () => void;
}

export type PointerAction = { type: "move" | "click" | "drag" | "down"; at?: Point;
  from?: Point; button?: string; double?: boolean };
export type Action = PointerAction | { type: "scroll"; dx: number; dy: number } |
  { type: "press" | "hold" | "hotkey"; keys: string[] } | { type: "text"; text: string };
export interface InputBackend {
  readonly isolated: boolean;
  readonly heldModifiers: string[];
  readonly buttonHeld?: boolean;
  // Without a name, include held non-modifier keys too.
  isKeyHeld?(name?: string): boolean;
  perform(action: Action, display: Display, signal: AbortSignal): Promise<void>;
  release(): Promise<void>;
}
export interface ActivityMonitor {
  readonly detection: "cursor" | "physical";
  start(display: Display, interrupt: () => void, signal: AbortSignal): Promise<void>;
  stop(): void;
}
export interface Backends {
  capture: CaptureBackend;
  input: InputBackend;
  overlay: OverlayBackend;
  activity?: ActivityMonitor;
}
export function controlLevel(backends: Backends): 0 | 1 | 2 | 3 {
  if (backends.input.isolated) return 3;
  return backends.activity?.detection === "physical" ? 2 : backends.activity ? 1 : 0;
}

export function commandType(cmd: Fields) {
  return String(cmd.type ?? cmd.kind ?? cmd.action ?? "").replace(/^(computer|drawing)\./, "");
}

export const MAX_CONFIRMATION_SCALARS = 32;
function confirmationLabel(value: unknown) {
  const action = identifier(value);
  // Check the raw scalar count before trimming the text for display.
  check(!/[\r\n]/.test(action) && action.isWellFormed() && [...action].length <= MAX_CONFIRMATION_SCALARS,
    "Invalid confirmation action");
  // Match Foundation's CharacterSet.whitespaces, including zero-width space.
  const label = action.replace(/^[\t\p{Zs}\u200b]+|[\t\p{Zs}\u200b]+$/gu, "");
  return /^\p{L}[\p{L}\p{M} '’-]*$/u.test(label) ? label : "continue";
}

export const ntpNow = () => Date.now() + 2_208_988_800_000;
export class FrameContext {
  private recent: { capture: number; sent: number; at: number }[] = [];
  private retired?: number;
  private epoch = 0;
  private readonly tolerance = 50;
  private readonly lifetime = 5000;

  reset() {
    this.invalidate();
    this.retired = undefined;
  }
  invalidate() {
    const newest = this.recent.at(-1);
    if (newest) this.retired = newest.sent;
    this.recent = [];
    this.epoch++;
  }
  get generation() { return this.epoch; }
  sent(generation: number, capture: number, sent = ntpNow(), now = performance.now()) {
    if (generation !== this.epoch || capture > sent || sent - capture > this.lifetime) return;
    this.recent = this.recent.filter(frame => now - frame.at <= this.lifetime).slice(-63);
    this.recent.push({ capture, sent, at: now });
  }
  // The sender's clock is anchored when werift sends RTP. Treat the interval
  // between grabbing and handing off a picture as the possible reference range.
  current(stamp: unknown, now = performance.now()) {
    const latest = this.recent.at(-1);
    if (!latest || now - latest.at > this.lifetime) return false;
    if (stamp == null) return this.retired == null;
    if (typeof stamp !== "number" || !Number.isSafeInteger(stamp) || stamp < 1) return false;
    if (this.retired != null && stamp <= this.retired) return false;
    return this.recent.some(frame => now - frame.at <= this.lifetime &&
      stamp >= frame.capture - this.tolerance && stamp <= frame.sent + this.tolerance);
  }
}

function coords(value: unknown, display: Display, previous?: Point): Point {
  const pair = Array.isArray(value) ? point(value) : object(value);
  function scale(v: unknown, picture: number, logical: number, base?: number) {
    if (typeof v === "object") {
      const axis = object(v);
      check((axis.relative != null) !== (axis.absolute != null), "Ambiguous pointer coordinate");
      if (axis.relative != null) {
        check(base != null, "Relative movement requires a cursor");
        return number(base + Math.round(number(axis.relative) * logical / picture), 0, logical - 1);
      }
      v = axis.absolute;
    }
    return Math.min(logical - 1, Math.round(number(v, 0, picture) * logical / picture));
  }
  return { x: scale(pair.x, display.picture.width, display.logical.width, previous?.x),
    y: scale(pair.y, display.picture.height, display.logical.height, previous?.y) };
}
function asInput(type: string, cmd: Fields, display: Display, cursor?: Point): Action {
  switch (type) {
    case "move": case "click": case "left_click": case "right_click": case "double_click":
    case "drag": case "down": case "mouse_down": {
      const at = cmd.to ?? cmd.at ?? (cmd.x != null || cmd.y != null ? cmd : undefined);
      if (type === "drag" && at == null) {
        check(cmd.from == null, "Incomplete drag");
        return { type: "down", at: cursor, button: identifier(cmd.button) };
      }
      if (type === "move") check(at != null, "Missing pointer destination");
      return {
        type: type === "move" || type === "drag" ? type : type.endsWith("down") ? "down" : "click",
        at: at == null ? cursor : coords(at, display, type === "move" ? cursor : undefined),
        from: cmd.from != null ? coords(cmd.from, display) : type === "drag" ? cursor : undefined,
        double: type === "double_click" || cmd.button === "double",
        button: type === "right_click" ? "right" : String(cmd.button ?? "left"),
      };
    }
    case "scroll": return { type, dx: number(cmd.dx ?? cmd.delta_x ?? 0), dy: number(cmd.dy ?? cmd.delta_y ?? 0) };
    case "type": case "text": {
      const text = cmd.text ?? cmd.character;
      check(typeof text === "string" && text.length && !text.includes("\0"), "Invalid text");
      return { type: "text", text };
    }
    case "press": case "key": case "hold":
      return { type: type === "hold" ? "hold" : "press", keys: [identifier(cmd.key ?? cmd.character)] };
    case "hotkey": case "spotlight":
      return { type: "hotkey", keys: type === "spotlight" ? [type] :
        Array.isArray(cmd.keys) ? cmd.keys.map(identifier) : identifier(cmd.hotkey ?? cmd.name).split("+") };
    default: throw new Error("Unsupported command");
  }
}

export type CommandResult = {
  status: "succeeded" | "skipped" | "failed" | "interrupted";
  output?: Fields; code?: string; timestamp?: number;
};
export class Desktop {
  readonly frames = new FrameContext();
  private display?: Display;
  private drawings?: Drawings;
  private cursor?: Point;
  private lifetime = new AbortController();
  constructor(readonly backends: Backends) {}
  get overlay() { return this.backends.overlay; }
  get input() { return this.backends.input; }
  private keyHeld(name?: string) {
    return this.input.isKeyHeld?.(name) ??
      this.input.heldModifiers.some(key => name == null || key.toLowerCase() === name.toLowerCase());
  }
  get features() {
    return {
      command_extensions: this.overlay.confirmation ? ["confirm", "hangup"] : ["hangup"],
      drawing: { supported: this.overlay.drawing ? ["canvas", "canvas.list", "ink", "annotations.clear"] : [] },
      previews: this.overlay.drawing ? ["label_text"] : [],
      timing: { sleep_mode: "elapsed_credit", client_monotonic: true, client_action_freshness: true },
    };
  }
  async open(signal: AbortSignal, interrupt: () => void) {
    this.lifetime = new AbortController();
    const lifetime = AbortSignal.any([signal, this.lifetime.signal]);
    const display = await this.backends.capture.open(lifetime);
    lifetime.throwIfAborted();
    this.display = display;
    this.cursor = { x: Math.round(display.logical.width / 2), y: Math.round(display.logical.height / 2) };
    await this.overlay.start(display, lifetime);
    lifetime.throwIfAborted();
    this.drawings = new Drawings(this.overlay, display.picture);
    await this.backends.activity?.start(display, interrupt, lifetime);
    lifetime.throwIfAborted();
    return display;
  }
  async frame(send: (frame: VideoFrame) => void) {
    const generation = this.frames.generation;
    const display = this.display;
    if (!display) return;
    const frame = await this.backends.capture.capture(display, this.lifetime.signal);
    if (display !== this.display || generation !== this.frames.generation) return;
    check(frame.nalus.length > 0, "No video data");
    send(frame);
    this.frames.sent(generation, frame.capturedAt);
  }
  stop() {
    this.frames.reset();
    this.lifetime.abort();
    this.backends.activity?.stop();
    this.backends.capture.close();
    this.display = this.drawings = undefined;
    this.overlay.stop();
  }
  invalidate() {
    this.frames.invalidate();
    this.cursor = undefined;
  }
  async discardPreview() { return this.drawings?.discardAll(); }
  async preview(id: string, update?: Fields) {
    if (!update) return this.drawings?.discard(id);
    if (this.overlay.drawing) await this.drawings?.update(id, update);
  }
  async execute(cmd: Fields, signal: AbortSignal, stamp?: unknown, received = performance.now()): Promise<CommandResult> {
    const type = commandType(cmd);
    const display = this.display;
    check(display && this.drawings, "Desktop closed");
    signal.throwIfAborted();
    let output: Fields | undefined;
    if (type === "release" || type === "mouse_up" || type === "up") await this.input.release();
    else if (type === "sleep" || type === "wait") {
      const now = performance.now();
      // The protocol carries monotonic timestamps in seconds and durations in milliseconds.
      const target = type === "wait" ? number(cmd.timestamp, 0, Number.MAX_SAFE_INTEGER) * 1000
        : received + number(cmd.ms ?? cmd.duration_ms ?? 500, 0, 60_000);
      check(target <= now + 60_000, "Invalid wait timestamp");
      if (target > now) await delay(target - now, undefined, { signal });
    } else if (["task.activate", "task.dismiss", "task.finish"].includes(type)) {
      integer(cmd.task_id, 1);
      await this.input.release();
    } else if (["stop", "hangup", "finish"].includes(type)) {
      if (type === "hangup" && !this.frames.current(stamp)) return { status: "skipped", code: "stale_context" };
      await this.input.release();
    } else if (type === "angle") {
      this.overlay.angle(number(cmd.degrees, -360, 360));
    } else if (type === "confirm.cancel") {
      // SessionState already interrupted pending reviews on receipt.
    } else if (drawingTypes.has(type)) {
      if (!["annotations.clear", "canvas.list"].includes(type) && !this.frames.current(stamp))
        return { status: "skipped", code: "stale_context" };
      output = await this.drawings.execute(type, cmd, signal);
    } else {
      if (!this.frames.current(stamp)) return { status: "skipped", code: "stale_context" };
      if (type === "confirm") {
        check(this.overlay.confirmation, "Confirmation UI unavailable");
        check(!this.keyHeld() && !this.input.buttonHeld, "Cannot confirm while holding keys or buttons");
        check(Array.isArray(cmd.at) && cmd.at.length === 2, "Invalid confirmation point");
        const at = coords(cmd.at, display);
        const action = confirmationLabel(cmd.action);
        check(typeof cmd.ms === "number" && cmd.ms > 0 && cmd.ms <= 10_000, "Invalid confirmation duration");
        const review = await this.overlay.confirm(at.x, at.y, cmd.ms, action, signal);
        signal.throwIfAborted();
        if (review === "cancelled") return { status: "interrupted", code: "review_cancelled" };
        this.cursor = at;
        output = { review };
      } else {
        const action = asInput(type, cmd, display, this.cursor);
        if (action.type === "text") check(!this.keyHeld(), "Cannot type while holding keys");
        if (action.type === "press") check(!this.keyHeld(action.keys[0]), "Key already held");
        if (action.type === "hotkey" && action.keys.length === 1)
          check(!this.keyHeld() && !this.input.buttonHeld, "Cannot invoke a shortcut while holding keys or buttons");
        await this.input.perform(action, display, signal);
        if ("at" in action && action.at && !signal.aborted) this.cursor = action.at;
      }
    }
    signal.throwIfAborted();
    return { status: "succeeded", output, timestamp: performance.now() / 1000 };
  }
}

async function waitForSafety(signal: AbortSignal, gate: Promise<boolean>) {
  if (signal.aborted) return false;
  const stop = Promise.withResolvers<boolean>();
  const abort = () => stop.resolve(false);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([stop.promise, gate]);
  } finally { signal.removeEventListener("abort", abort); }
}

// All effects are serialized, but cancellation bypasses the queue. Each batch
// retains the safety checks and elapsed-time credit it had on receipt.
export class CommandQueue {
  private queue = Promise.resolve();
  private stamps = new Map<string, unknown>();
  constructor(private state: SessionState, private desktop: Desktop,
    private batchReporter: () => (id: string, cmd: Fields, result: CommandResult) => void,
    private failed: (error: unknown) => void) {}

  enqueue(message: Fields, incomplete = false) {
    const updates = this.state.batch(message, incomplete);
    const waiting = this.state.awaitingContext;
    const received = performance.now();
    const denials = this.state.safetyDenials;
    const report = this.batchReporter();
    this.queue = this.queue.then(async () => {
      let skipReason: string | undefined;
      for (const u of updates) {
        if (!this.state.ready) break;
        const id = identifier(u.command_id);
        const signal = this.state.signal(id);
        if (u.op === "cancelled") {
          this.stamps.delete(id);
          await this.desktop.preview(id);
          await this.desktop.input.release();
          continue;
        }
        if (!signal) continue;
        const stamp = u.input_video_capture_ntp_ms ?? message.input_video_capture_ntp_ms;
        if (stamp != null && !this.stamps.has(id)) this.stamps.set(id, stamp);
        const capture = this.stamps.get(id);
        const cmd = u.op === "ready" ? object(u.command) : undefined;
        if (cmd) {
          if (!this.state.claim(id)) continue;
          this.stamps.delete(id);
          await this.desktop.preview(id);
        }
        const skip = skipReason && (!cmd || !["confirm.cancel", "release"].includes(commandType(cmd)));
        // A check can start and finish entirely behind another command, or
        // a new one can start before the queue resumes from the last gate.
        let allowed = denials === this.state.safetyDenials;
        while (!skip && !signal.aborted && allowed && this.state.safetyPending) {
          allowed = await waitForSafety(signal, this.state.permission()) && denials === this.state.safetyDenials;
        }
        if (!cmd) {
          if (!skip && allowed && !signal.aborted) {
            if (waiting || this.state.awaitingContext || !this.desktop.frames.current(capture)) {
              await this.desktop.preview(id);
              continue;
            }
            try { await this.desktop.preview(id, u); }
            catch { await this.desktop.preview(id); }
          }
          continue;
        }
        let result: CommandResult;
        let started = false;
        try {
          if (skip) {
            result = { status: "skipped", code: skipReason };
          } else {
            signal.throwIfAborted();
            if (!allowed) result = { status: "skipped", code: "safety_blocked" };
            else if ((waiting || this.state.awaitingContext) &&
                     !["release", "confirm.cancel", "annotations.clear", "canvas.list"].includes(commandType(cmd)))
              result = { status: "skipped", code: "stale_context" };
            else {
              started = true;
              result = await this.desktop.execute(cmd, signal, capture, received);
            }
          }
        } catch (error) {
          result = signal.aborted ? { status: started ? "interrupted" : "skipped", code: String(signal.reason) }
            : { status: "failed", code: error instanceof CanvasLimitError ? "too_many_canvases" : "execution_failed" };
        } finally { this.state.finish(id); }
        if (result.status !== "succeeded") {
          await this.desktop.input.release();
          skipReason ??= result.code ?? "cancelled";
          // Pending follow-up actions may have arrived in later batches
          // while a review was on screen.
          if (commandType(cmd) === "confirm") this.state.interrupt(skipReason);
        }
        if (this.state.ready) report(id, cmd, result);
      }
    }).catch(this.failed);
    return this.queue;
  }
  interrupt() {
    this.desktop.invalidate();
    this.state.interrupt("stale_context");
    this.queue = this.queue.then(async () => {
      await this.desktop.discardPreview();
      this.stamps.clear();
      await this.desktop.input.release();
    }).catch(this.failed);
  }
  clear() {
    this.queue = this.queue.then(async () => {
      if (this.state.ready) await this.desktop.execute({ type: "annotations.clear" }, new AbortController().signal);
    }).catch(this.failed);
    return this.queue;
  }
  async drain() {
    await this.queue;
    await this.desktop.input.release();
  }
}
