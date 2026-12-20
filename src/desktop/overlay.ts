import { existsSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { MAX_CONFIRMATION_SCALARS, type Display, type OverlayBackend } from "./desktop";
import type { Point, Scene } from "./drawing";
import { check } from "../protocol";
import type { Selection } from "./selector";

export class ProcessOverlay implements OverlayBackend {
  constructor(protected backend: Selection["overlay"]) {}
  private proc?: ChildProcess;
  private serial = 0;
  private pending = new Map<string, (line?: string) => void>();
  drawing = false;
  get confirmation() { return this.drawing; }
  onUiMic?: (on: boolean) => void;
  onUiText?: (text: string) => void;
  onUiClose?: () => void;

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
    const bin = this.backend === "gnome" ? "gjs" : join(import.meta.dir, "../../native/overlay/skydive-ui");
    if (bin !== "gjs" && !existsSync(bin)) throw Error("Overlay executable missing. Run bun run build:ui");
    const args = [String(width), String(height)];
    if (this.backend === "wayland") {
      args.push("--live", "--native", String(display.output ?? 0), String(display.seat ?? 0));
    } else {
      if (this.backend === "x11") args.push("--live", "--x11");
      else args.unshift("-m", join(import.meta.dir, "../../gnome/bridge.js"));
      args.push(String(display.x ?? 0), String(display.y ?? 0));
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
    const ready = await this.request("ui_ready", "", 2000, signal);
    this.drawing = ready?.split(" ")[1] === "1";
    if (!this.drawing) {
      this.stop();
      throw Error(this.backend + " overlay failed to initialize");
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
      return reply === "ui_confirm_ok" ? "continued" as const : "elapsed" as const;
    }
    if (!reply && this.proc) this.send("confirm_cancel");
    return "cancelled" as const;
  }
  angle(degrees: number) {
    this.send(`angle ${degrees}`);
  }
  move(p: Point, click = false) {
    this.send(`${click ? "click" : "move"} ${p.x} ${p.y}`);
  }
  setTask(title: string | null) {
    if (this.drawing) this.send(title ? `task_hex ${Buffer.from(title.slice(0, 250)).toString("hex")}` : "task_clear");
  }
  setMicState(on: boolean) { if (this.drawing) this.send(`mic_state ${Number(on)}`); }
  stop() {
    const proc = this.proc;
    this.proc = undefined;
    this.drawing = false;
    for (const finish of this.pending.values()) finish();
    proc?.kill();
  }
}
