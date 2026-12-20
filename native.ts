import { existsSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { join } from "node:path";
import type { Readable } from "node:stream";
import type { Activity } from "./control";
import type { Action, Backends, BackendFactory, Display, FrameProof, InputBackend, VideoFrame } from "./desktop";
import { LINUX_KEYCODES, ProcessOverlay, splitAnnexBNalus } from "./niri";
import { BackendError, choices, selectBackends, type Capabilities, type Options, type Role, type Selection } from "./selector";

export class FrameReader {
  private bytes = Buffer.alloc(0);
  constructor(private complete: (request: number, generation: number, frame: VideoFrame) => void) {}
  push(chunk: Buffer) {
    this.bytes = Buffer.concat([this.bytes, chunk]);
    while (this.bytes.length >= 32) {
      const b = this.bytes, length = b.readUInt32LE(8);
      if (b.toString("ascii", 0, 4) !== "SDN1" || length < 4 || length > 16 * 1024 * 1024)
        throw new BackendError("Invalid native video packet");
      if (b.length < 32 + length) return;
      const id = b.readUInt32LE(4), generation = b.readUInt32LE(12);
      const monotonic = b.readDoubleLE(16), capturedAt = b.readDoubleLE(24);
      if (!Number.isFinite(monotonic) || !Number.isSafeInteger(capturedAt)) throw new BackendError("Invalid capture clock");
      const nalus = splitAnnexBNalus(b.subarray(32, 32 + length));
      this.bytes = b.subarray(32 + length);
      this.complete(id, generation, { id, nalus, monotonic, capturedAt });
    }
  }
}
type Response = { utf8?: boolean; caps: Capabilities; display: Display; selected: Selection; error?: string; unsupported?: Role };
type Pending = { finish: (error?: Error, value?: unknown) => void; video: boolean };
class Unsupported extends BackendError {
  constructor(readonly role: Role, message: string) { super(message); }
}

export class NativeClient {
  private proc: ChildProcess;
  private pending = new Map<number, Pending>();
  private serial = 0;
  private closed = false;
  private buffered = new Map<string, Activity>();
  private exited = Promise.withResolvers<void>();
  private onActivity?: (event: Activity) => void;
  readonly generation: number;
  constructor(cmd = [join(import.meta.dir, "native/sdn-native")], generation = 1) {
    if (cmd[0]!.startsWith("/") && !existsSync(cmd[0]!))
      throw new BackendError("Missing native helper. Run bun run build:native");
    this.generation = generation;
    this.proc = spawn(cmd[0]!, cmd.slice(1), { stdio: ["pipe", "pipe", "inherit", "pipe"] });
    const die = (err: Error) => this.fail(new BackendError("Native helper: " + err.message));
    this.proc.once("error", die);
    if (!this.proc.stdin || !this.proc.stdout || !this.proc.stdio[3]) {
      this.fail(new BackendError("Missing native helper pipes"));
      throw new BackendError("Could not start native helper. Run bun run build:native");
    }
    this.proc.once("exit", () => {
      this.exited.resolve();
      this.fail(new BackendError("Native helper exited"));
    });
    this.proc.stdin!.on("error", die);
    const video = this.proc.stdio[3] as Readable;
    const reader = new FrameReader((id, epoch, frame) => {
      const pending = this.pending.get(id);
      if (epoch === generation && pending?.video) pending.finish(undefined, frame);
    });
    video.on("error", die);
    video.on("data", chunk => {
      try { reader.push(chunk); } catch (e) { die(e as Error); }
    });
    const lines = createInterface({ input: this.proc.stdout! });
    lines.on("error", die);
    lines.on("line", line => {
      try {
        const message = JSON.parse(line);
        if (message.generation !== this.generation) return;
        if (message.kind) {
          const e: Activity = message;
          if (!this.onActivity) {
            this.buffered.delete(e.kind);
            this.buffered.set(e.kind, e);
          }
          this.onActivity?.(e);
          return;
        }
        const pending = this.pending.get(message.id);
        if (message.error) {
          pending?.finish(message.unsupported ? new Unsupported(message.unsupported, message.error)
            : new BackendError(message.error));
        } else if (pending && !pending.video) pending.finish(undefined, message);
      } catch (err) { die(err as Error); }
    });
  }
  observe(fn?: (event: Activity) => void) {
    this.onActivity = fn;
    if (fn) {
      for (const e of this.buffered.values()) fn(e);
      this.buffered.clear();
    }
  }
  private fail(error: Error) {
    if (this.closed) return;
    this.closed = true;
    for (const request of this.pending.values()) request.finish(error);
    if (this.proc.exitCode == null && this.proc.signalCode == null) {
      this.proc.kill();
      const force = setTimeout(() => this.proc.kill("SIGKILL"), 1500);
      force.unref();
      void this.exited.promise.then(() => clearTimeout(force));
    }
    const event = { kind: "revoked", at: performance.now(), reason: error.message } as const;
    if (this.onActivity) this.onActivity(event);
    else this.buffered.set(event.kind, event);
  }
  request<T = Response>(op: string, fields: object = {}, signal?: AbortSignal): Promise<T> {
    if (this.closed) return Promise.reject(new BackendError("Native helper closed"));
    signal?.throwIfAborted();
    const id = ++this.serial;
    return new Promise<T>((resolve, reject) => {
      const abort = () => {
        this.proc.stdin!.write(JSON.stringify({ op: "cancel", id, generation: this.generation }) + "\n");
        finish(new DOMException("Interrupted", "AbortError"));
      };
      const finish = (error?: Error, value?: unknown) => {
        if (!this.pending.delete(id)) return;
        signal?.removeEventListener("abort", abort);
        clearTimeout(timer);
        if (error) reject(error); else resolve(value as T);
      };
      const timer = setTimeout(() => this.fail(new BackendError(op + " timed out")), op === "open" ? 120_000 : 8000);
      this.pending.set(id, { finish, video: op === "capture" });
      signal?.addEventListener("abort", abort, { once: true });
      this.proc.stdin!.write(JSON.stringify({ op, id, generation: this.generation, ...fields }) + "\n");
    });
  }
  async close() {
    this.observe();
    if (this.closed) return;
    const timeout = setTimeout(() => {
      this.fail(new BackendError("Helper did not stop"));
      this.proc.kill("SIGKILL");
    }, 2500);
    try { await this.request("close"); } catch { /* already disconnected */ }
    finally {
      this.proc.stdin?.end();
      await this.exited.promise;
      clearTimeout(timeout);
      this.closed = true;
    }
  }
}

// Only map printable US characters when the device lacks a UTF-8 text channel.
const shifted = '~!@#$%^&*()_+{}:"<>?|';
const unshifted = "\x601234567890-=[];',./\\";
function textKeys(ch: string) {
  const index = shifted.indexOf(ch);
  const name = ch === " " ? "space" : ch === "\t" ? "tab" : ch === "\n" || ch === "\r" ? "enter" :
    index >= 0 ? unshifted[index]! : ch.toLowerCase();
  const code = LINUX_KEYCODES[name];
  if (!code || !/^[\x20-\x7e\n\r\t]$/.test(ch)) throw new Error("Backend requires US keyboard text");
  return index >= 0 || /[A-Z]/.test(ch) ? [42, code] : [code];
}

class NativeInput implements InputBackend {
  private held = new Set<string>();
  buttonHeld = false;
  get heldModifiers() {
    return [...this.held].filter(key => [29,42,56,125].includes(LINUX_KEYCODES[key]!));
  }
  isKeyHeld(name?: string) {
    return name == null ? this.held.size > 0 : [...this.held].some(k => LINUX_KEYCODES[k] === LINUX_KEYCODES[name.toLowerCase()]);
  }
  constructor(private client: NativeClient, readonly isolated: boolean, private utf8: boolean) {}
  reset() { this.held.clear(); this.buttonHeld = false; }
  async release() {
    try { await this.client.request("release"); } finally { this.reset(); }
  }
  async perform(a: Action, _display: Display, signal: AbortSignal, frame?: FrameProof) {
    if (a.type === "text") {
      const characters = Array.from(a.text);
      const chords = this.utf8 ? undefined : characters.map(textKeys);
      for (let i = 0; i < characters.length; i += this.utf8 ? 16 : 1) {
        const action = chords ? { type: "hotkey", keys: chords[i] } :
          { type: "text", text: characters.slice(i, i + 16).join("") };
        await this.client.request("input", { action, frame: frame?.id }, signal);
      }
      return;
    }
    const names = "keys" in a ? a.keys.map(k => k.toLowerCase() === "spotlight" ? "super" : k.toLowerCase()) : [];
    const keys = names.map(k => LINUX_KEYCODES[k]);
    if (keys.length > 16 || keys.includes(undefined)) throw new Error("Unsupported key");
    const kind = a.type === "move" && this.buttonHeld ? "drag" : a.type;
    await this.client.request("input", { action: { ...a, keys }, kindOfInput: kind, frame: frame?.id }, signal);
    if (a.type === "hold") this.held.add(names[0]!);
    if (a.type === "down") this.buttonHeld = true;
  }
}

class SelectedOverlay extends ProcessOverlay {
  constructor(private selected: Selection, private candidates: readonly Selection["overlay"][]) {
    super(selected.overlay);
  }
  override async start(d: Display, signal: AbortSignal) {
    const errors: string[] = [];
    for (const candidate of this.candidates) {
      signal.throwIfAborted();
      this.backend = candidate;
      try {
        await super.start(d, signal);
        console.log("[desktop]", { ...this.selected, overlay: candidate });
        return;
      } catch (error) {
        this.stop();
        errors.push(candidate + " " + String(error));
      }
    }
    throw new BackendError("Cannot start overlay " + errors.join(", "));
  }
}

let generation = 0;
export async function checkOptions(options: Options, executable?: string[]) {
  const client = new NativeClient(executable, ++generation);
  try {
    const { caps } = await client.request("probe");
    selectBackends(caps, options);
  } finally { await client.close(); }
}
export function backendFactory(options: Options, executable?: string[]): BackendFactory {
  return async signal => {
    const skip = new Set<string>();
    for (;;) {
      const client = new NativeClient(executable, ++generation);
      let selected: Selection | undefined;
      try {
        const { caps } = await client.request("probe", {}, signal);
        const available = Object.fromEntries(Object.entries(caps).map(([role, values]) =>
          [role, values.filter((v: string) => !skip.has(role + ":" + v))])) as unknown as Capabilities;
        selected = selectBackends(available, options);
        const opened = await client.request("open", { ...selected, autoInput: !options.input,
          autoActivity: !options.activity }, signal);
        const chosen = opened.selected;
        for (const [role, value] of Object.entries(options))
          if (chosen[role as Role] !== value) throw new BackendError("--" + role + " " + value + " unavailable");
        const input = new NativeInput(client, chosen.input === "multi-seat", !!opened.utf8);
        const overlay = new SelectedOverlay(chosen, options.overlay ? [chosen.overlay] :
          choices.overlay.filter(v => caps.overlay.includes(v)));
        const display = opened.display;
        const native: Backends = {
          input, overlay,
          capture: {
            async open() { return display; },
            capture(_, s) { return client.request<VideoFrame>("capture", {}, s); },
            close: () => client.close(),
          },
          activity: {
            detection: chosen.activity === "evdev" ? "physical" : chosen.activity,
            async start(_, interrupt) {
              client.observe(event => {
                interrupt(event);
                if (event.kind === "lost" || event.kind === "revoked" || event.kind === "click" ||
                    event.kind === "keyboard" || (event.kind === "pointer" &&
                    (chosen.activity === "cursor" || input.buttonHeld))) input.reset();
              });
            },
            stop() { client.observe(); },
          },
        };
        return native;
      } catch (e) {
        await client.close();
        if (e instanceof Unsupported && selected && !options[e.role] && !signal.aborted) {
          console.warn("[desktop]", e.message);
          skip.add(e.role + ":" + selected[e.role]);
          continue;
        }
        throw new BackendError((selected ? JSON.stringify(selected) + " " : "") + String(e));
      }
    }
  };
}
