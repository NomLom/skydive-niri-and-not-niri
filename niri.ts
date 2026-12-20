import { existsSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { type Action, type Backends, type Display, type InputBackend, type OverlayBackend, type CaptureBackend,
  MAX_CONFIRMATION_SCALARS, ntpNow } from "./desktop";
import { type Point, type Scene } from "./drawing";
import { check } from "./protocol";

interface NiriOutput {
  name: string;
  logical: {
    x: number;
    y: number;
    width: number;
    height: number;
    scale: number;
  };
}

// Linux input-event-codes.h keycodes for `ydotool key <code:1> <code:0>`
export const LINUX_KEYCODES: Record<string, number> = {
  escape: 1, esc: 1,
  "1": 2, "2": 3, "3": 4, "4": 5, "5": 6, "6": 7, "7": 8, "8": 9, "9": 10, "0": 11,
  minus: 12, "-": 12, equal: 13, "=": 13, backspace: 14, tab: 15,
  q: 16, w: 17, e: 18, r: 19, t: 20, y: 21, u: 22, i: 23, o: 24, p: 25,
  "[": 26, "]": 27, enter: 28, return: 28, ctrl: 29, control: 29,
  a: 30, s: 31, d: 32, f: 33, g: 34, h: 35, j: 36, k: 37, l: 38,
  ";": 39, "'": 40, "`": 41, shift: 42, "\\": 43,
  z: 44, x: 45, c: 46, v: 47, b: 48, n: 49, m: 50,
  ",": 51, ".": 52, "/": 53,
  option: 56, alt: 56, space: 57, capslock: 58,
  f1: 59, f2: 60, f3: 61, f4: 62, f5: 63, f6: 64, f7: 65, f8: 66, f9: 67, f10: 68,
  f11: 87, f12: 88,
  home: 102, up: 103, pageup: 104, left: 105, right: 106, end: 107, down: 108, pagedown: 109,
  insert: 110, delete: 111,
  cmd: 125, command: 125, meta: 125, super: 125,
};

const CAPTURE_WIDTH = 1280;
function detectYdotoolEnv(): NodeJS.ProcessEnv {
  if (process.env.YDOTOOL_SOCKET && existsSync(process.env.YDOTOOL_SOCKET)) {
    return process.env;
  }
  const uid = userInfo().uid;
  const candidates = [
    "/run/ydotoold/socket",
    `/run/user/${uid}/.ydotool_socket`,
    "/tmp/.ydotool_socket",
  ];
  for (const sock of candidates) {
    if (existsSync(sock)) {
      return { ...process.env, YDOTOOL_SOCKET: sock };
    }
  }
  return process.env;
}

export function splitAnnexBNalus(buf: Buffer): Buffer[] {
  const nalus: Buffer[] = [];
  let i = 0;
  let start = -1;
  // The separator belongs to the next NAL. A payload may itself end in 0x01.
  while (i + 3 <= buf.length) {
    if (buf[i] !== 0 || buf[i + 1] !== 0 || buf[i + 2] !== 1) { i++; continue; }
    let end = i;
    while (end > start && buf[end - 1] === 0) end--;
    if (start >= 0 && end > start) nalus.push(buf.subarray(start, end));
    start = i += 3;
  }
  if (start >= 0 && start < buf.length) nalus.push(buf.subarray(start));
  return nalus;
}


async function run(program: string, args: string[], signal?: AbortSignal, input?: Buffer) {
  signal?.throwIfAborted();
  const proc = Bun.spawn([program, ...args], {
    stdin: input ?? "ignore", stdout: "pipe", stderr: "ignore",
    env: program === "ydotool" ? detectYdotoolEnv() : process.env,
  });
  const kill = () => proc.kill("SIGKILL");
  const timeout = setTimeout(kill, 8000);
  signal?.addEventListener("abort", kill, { once: true });
  try {
    const [code, bytes] = await Promise.all([proc.exited, new Response(proc.stdout).arrayBuffer()]);
    signal?.throwIfAborted();
    check(code === 0, `${program} failed (${code})`);
    return Buffer.from(bytes);
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", kill);
  }
}

class NiriCapture implements CaptureBackend {
  async open(signal: AbortSignal) {
    const data = await run("niri", ["msg", "-j", "focused-output"], signal);
    const { name, logical } = JSON.parse(data.toString()) as NiriOutput;
    check(name && logical.width > 0 && logical.height > 0, "No focused display");
    return { name, logical, picture: { width: CAPTURE_WIDTH,
      height: Math.round(logical.height * CAPTURE_WIDTH / logical.width / 2) * 2 } };
  }
  async capture(display: Display, signal: AbortSignal) {
    const current = await this.open(signal);
    check(current.name === display.name && JSON.stringify(current.logical) === JSON.stringify(display.logical),
      "Display changed");
    const capturedAt = ntpNow(), monotonic = performance.now();
    const png = await run("grim", ["-o", display.name, "-"], signal);
    const data = await run("ffmpeg", ["-loglevel", "error", "-i", "pipe:0",
      "-vf", `scale=${display.picture.width}:${display.picture.height}`, "-c:v", "libx264",
      "-preset", "ultrafast", "-tune", "zerolatency", "-crf", "28", "-profile:v", "baseline",
      "-level", "3.1", "-pix_fmt", "yuv420p", "-frames:v", "1", "-f", "h264", "pipe:1"], signal, png);
    return { nalus: splitAnnexBNalus(data), capturedAt, monotonic };
  }
  close() {}
}

export class ProcessOverlay implements OverlayBackend {
  constructor(protected backend: "wayland" | "gnome" | "x11" = "wayland", private legacy = false) {}
  private proc?: ChildProcess;
  private serial = 0;
  private pending = new Map<string, (line?: string) => void>();
  private keyboard = false;
  drawing = false;
  get confirmation() { return this.drawing; }
  onUiMic?: (on: boolean) => void;
  onUiText?: (text: string) => void;
  onUiClose?: () => void;
  cursor: Point = { x: 0, y: 0 };

  private send(line: string) {
    check(this.proc?.stdin?.writable, "Overlay unavailable");
    this.proc.stdin.write(line + "\n");
  }
  private request(key: string, line: string, timeout: number, signal?: AbortSignal): Promise<string | undefined> {
    signal?.throwIfAborted();
    check(!this.pending.has(key), "Overlapping overlay calls");
    return new Promise((resolve, reject) => {
      const abort = () => finish();
      const timer = setTimeout(abort, timeout);
      const finish = (reply?: string) => {
        clearTimeout(timer);
        this.pending.delete(key);
        signal?.removeEventListener("abort", abort);
        resolve(reply);
      };
      this.pending.set(key, finish);
      signal?.addEventListener("abort", abort, { once: true });
      try { if (line) this.send(line); }
      catch (e) { reject(e); finish(); }
    });
  }

  async start(display: Display, signal: AbortSignal) {
    const { width, height } = display.logical;
    this.cursor = { x: Math.round(width / 2), y: Math.round(height / 2) };
    const ui = join(import.meta.dir, "ui", "skydive-ui");
    const unified = !this.legacy || existsSync(ui);
    const bin = this.backend === "gnome" ? "gjs" : unified ? ui : join(import.meta.dir, "overlay", "skydive-pointer-overlay");
    if (bin !== "gjs" && !existsSync(bin)) {
      if (this.legacy) return;
      throw Error("Overlay executable missing. Run bun run build:ui");
    }
    const args = [String(width), String(height), ...unified ? ["--live"] : []];
    if (!this.legacy) args.push("--native", String(display.output ?? 0), String(display.seat ?? 0));
    if (this.backend === "x11") args.push("--x11", String(display.x ?? 0), String(display.y ?? 0));
    if (this.backend === "gnome") {
      args.push(String(display.x ?? 0), String(display.y ?? 0));
      args.unshift("-m", join(import.meta.dir, "gnome", "bridge.js"));
    }
    const proc = this.proc = spawn(bin, args, { stdio: ["pipe", "pipe", "inherit"] });
    const lost = () => { if (this.proc === proc) { const active = this.drawing; this.stop(); if (active) this.onUiClose?.(); } };
    proc.once("error", lost);
    proc.once("exit", lost);
    proc.stdin.on("error", lost);
    createInterface({ input: proc.stdout }).on("line", line => {
      if (this.proc !== proc) return;
      const [what, id] = line.split(" ");
      if (what === "ui_text") {
        const text = Buffer.from(id ?? "", "hex").toString("utf8").trim();
        if (text) this.onUiText?.(text);
      } else if (what === "ui_mic") this.onUiMic?.(id === "1");
      else if (what === "ui_close") this.onUiClose?.();
      else if (what?.startsWith("ui_confirm_")) this.pending.get("confirm")?.(line);
      else this.pending.get(what === "scene" ? `scene ${id}` : what!)?.(line);
    });
    if (unified) {
      const hello = await this.request("ui_ready", "", 2000, signal);
      this.drawing = !!hello?.startsWith("ui_ready 1 ");
      this.keyboard = hello === "ui_ready 1 1";
      if (!this.legacy && !this.drawing) { this.stop(); throw Error(this.backend + " overlay failed to initialize"); }
    }
  }
  async render(scene: Scene) {
    const key = `scene ${++this.serial}`;
    const answer = await this.request(key, `${key} ${JSON.stringify(scene)}`, 2500);
    check(answer === `${key} ok`, "Drawing UI rejected scene");
  }
  async confirm(x: number, y: number, ms: number, action: string, signal: AbortSignal) {
    const hex = Buffer.from(action).toString("hex");
    check(hex.length <= MAX_CONFIRMATION_SCALARS * 4 * 2, "Confirmation too long for UI");
    const duration = Math.max(1, Math.round(ms));
    const reply = await this.request("confirm", `confirm_hex ${x} ${y} ${duration} ${hex}`, duration + 1000, signal);
    if (reply === "ui_confirm_ok" || reply === "ui_confirm_elapsed") {
      signal.throwIfAborted();
      // The UI moves the pointer during review. Keep its fallback position
      // for implicit clicks after the relative movement context is reset.
      this.cursor = { x, y };
      return reply === "ui_confirm_ok" ? "continued" as const : "elapsed" as const;
    }
    if (!reply && this.proc) this.send("confirm_cancel");
    return "cancelled" as const;
  }
  async typeText(value: string, signal: AbortSignal) {
    if (!this.keyboard) return false;
    const chars = Array.from(value);
    for (let i = 0; i < chars.length; i += 16) {
      signal.throwIfAborted();
      const hex = Buffer.from(chars.slice(i, i + 16).join("")).toString("hex");
      // Wait for this small batch to finish before accepting another keyboard call.
      const reply = await this.request("typed", `type_hex ${hex}`, 2000);
      if (!reply) this.stop();
      check(reply === "typed ok", "Virtual keyboard failed");
    }
    return true;
  }
  async position(signal: AbortSignal) {
    if (!this.proc) return;
    const response = await this.request("pos", "get_pos", 80, signal);
    const pos = response?.match(/^pos (\d+) (\d+)$/);
    if (pos) return { x: Number(pos[1]), y: Number(pos[2]) };
  }
  angle(degrees: number) {
    this.send(`angle ${degrees}`);
  }
  move(p: Point, click = false) {
    this.send(`${click ? "click" : "move"} ${p.x} ${p.y}`);
    this.cursor = p;
  }
  setTask(title: string | null) {
    if (this.drawing) this.send(title ? `task_hex ${Buffer.from(title.slice(0, 250)).toString("hex")}` : "task_clear");
  }
  setMicState(on: boolean) { if (this.drawing) this.send(`mic_state ${Number(on)}`); }
  stop() {
    const proc = this.proc;
    this.proc = undefined;
    this.drawing = this.keyboard = false;
    for (const finish of this.pending.values()) finish();
    proc?.kill();
  }
}

class NiriInput implements InputBackend {
  readonly isolated = false;
  readonly rendersPointer = true;
  private held = new Map<number, string>();
  private button?: number;
  get buttonHeld() { return this.button != null; }
  isKeyHeld(name?: string) {
    if (name == null) return this.held.size > 0;
    const code = LINUX_KEYCODES[name.toLowerCase()];
    return code != null && this.held.has(code);
  }
  get heldModifiers() {
    return [...this.held].filter(([code]) => [29, 42, 56, 125].includes(code)).map(([, name]) => name);
  }
  constructor(private ui: ProcessOverlay, private scale: number) {}

  async release() {
    const release = [];
    if (this.held.size) {
      const keys = [...this.held.keys()].reverse();
      release.push(run("ydotool", ["key", ...keys.map(c => `${c}:0`)]).then(() => this.held.clear()));
    }
    if (this.button != null) {
      release.push(run("ydotool", ["click", `0x8${this.button}`]).then(() => { this.button = undefined; }));
    }
    await Promise.all(release);
  }
  async perform(action: Action, display: Display, signal: AbortSignal) {
    signal.throwIfAborted();
    const ydo = (...args: string[]) => run("ydotool", args, signal);
    switch (action.type) {
      case "scroll":
        await ydo("mousemove", "--wheel", "--", String(Math.round(action.dx)), String(Math.round(action.dy)));
        return;
      case "text":
        if (!await this.ui.typeText(action.text, signal)) await ydo("type", "--", action.text);
        return;
      case "press": case "hold": case "hotkey": {
        const names = action.keys.map(k => k.toLowerCase());
        if (action.type === "hotkey" && names.length === 1 && names[0] === "spotlight") {
          await run("niri", ["msg", "action", "toggle-overview"], signal);
          return;
        }
        if (action.type === "press" && !this.held.size && Array.from(action.keys[0]!).length === 1 &&
            await this.ui.typeText(action.keys[0]!, signal)) return;
        check(names.length && names.length <= 16, "Invalid key combination");
        const codes = names.map(key => {
          const code = LINUX_KEYCODES[key];
          check(typeof code === "number", "Unknown key");
          return code;
        });
        const added = codes.filter(c => !this.held.has(c));
        for (const code of added) this.held.set(code, names[codes.indexOf(code)]!);
        if (added.length) {
          const args = added.map(c => `${c}:1`);
          if (action.type !== "hold") args.push(...[...added].reverse().map(c => `${c}:0`));
          await ydo("key", ...args);
          if (action.type !== "hold") for (const c of added) this.held.delete(c);
        }
        return;
      }
      default: {
        const { width, height } = display.logical;
        const move = async (p: Point, from?: Point) => {
          // Recalibrating at the corner while a button is held would drag via that corner.
          if (!from) await ydo("mousemove", "--", "5000", "5000");
          const delta = (target: number, origin: number) =>
            String(Math.round(target * this.scale) - Math.round(origin * this.scale));
          await ydo("mousemove", "--", delta(p.x, from?.x ?? width), delta(p.y, from?.y ?? height));
        };
        const start = (action.type === "drag" ? action.from : action.at) ?? this.ui.cursor;
        if (action.type === "move") {
          const previous = this.ui.cursor;
          this.ui.move(start);
          if (this.button != null) await move(start, previous);
          return;
        }
        const button = ["left", "right", "middle"].indexOf(action.button === "double" ? "left" : action.button ?? "left");
        check(button >= 0 && this.button == null, "Invalid pointer button");
        this.ui.move(start, true);
        const original = await this.ui.position(signal);
        await move(start);
        for (let i = 0; i < (action.double ? 2 : 1); i++) {
          this.button = button;
          await ydo("click", `0x4${button}`);
          if (action.type === "down") return;
          if (action.type === "drag") {
            signal.throwIfAborted();
            this.ui.move(action.at!);
            await move(action.at!, start);
          }
          await ydo("click", `0x8${button}`);
          this.button = undefined;
        }
        if (original) await move(original);
      }
    }
  }
}

export function niriBackends(scale = 0.5): Backends {
  const overlay = new ProcessOverlay("wayland", true);
  return { capture: new NiriCapture(), overlay, input: new NiriInput(overlay, scale) };
}
