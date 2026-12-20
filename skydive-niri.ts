import { readFileSync, writeFileSync, unlinkSync, existsSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { spawnSync, spawn, type ChildProcess } from "node:child_process";
import { createSocket, type Socket } from "node:dgram";
import * as readline from "node:readline/promises";
import { Database } from "bun:sqlite";
import {
  RTCPeerConnection,
  RTCRtpCodecParameters,
  MediaStreamTrack,
  RtpPacket,
  RtpHeader,
  type RTCDataChannel,
} from "werift";

interface CodexAuth {
  tokens?: {
    access_token?: string;
    account_id?: string;
  };
}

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
const LINUX_KEYCODES: Record<string, number> = {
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
let MOUSE_ABS_SCALE = 0.5; // ydotool 1.0.4 uses EV_REL with libinput acceleration (~2x)
const heldKeyCodes = new Set<number>();

class PointerOverlay {
  private proc: ChildProcess | null = null;
  private lastX = 0;
  private lastY = 0;
  private lastRealPos: { x: number; y: number } | null = null;
  private posWaiter: ((pos: { x: number; y: number } | null) => void) | null = null;
  private typeWaiter: ((ok: boolean) => void) | null = null;
  private confirmWaiter: ((outcome: "continued" | "elapsed" | "cancelled") => void) | null = null;
  private isUnifiedUi = false;
  public onUiMic: ((on: boolean) => void) | null = null;
  public onUiText: ((text: string) => void) | null = null;
  public onUiClose: (() => void) | null = null;

  start(width: number, height: number) {
    if (this.proc) return;
    const uiBin = join(import.meta.dir, "ui", "skydive-ui");
    const fallbackBin = join(import.meta.dir, "overlay", "skydive-pointer-overlay");
    let bin = "";
    let args: string[] = [String(width), String(height)];
    if (existsSync(uiBin)) {
      bin = uiBin;
      args = [String(width), String(height), "--live"];
      this.isUnifiedUi = true;
    } else if (existsSync(fallbackBin)) {
      bin = fallbackBin;
      this.isUnifiedUi = false;
    } else {
      return;
    }
    this.proc = spawn(bin, args, {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc.stdout?.on("data", (d) => {
      for (const line of d.toString().split(/\r?\n/)) {
        const m = line.match(/^pos (-?\d+) (-?\d+)$/);
        if (m) {
          const x = Number(m[1]), y = Number(m[2]);
          const pos = x >= 0 && y >= 0 ? { x, y } : null;
          if (pos) this.lastRealPos = pos;
          if (this.posWaiter) {
            const w = this.posWaiter;
            this.posWaiter = null;
            w(pos);
          }
        } else if (line === "typed ok" || line === "typed err") {
          if (this.typeWaiter) {
            const w = this.typeWaiter;
            this.typeWaiter = null;
            w(line === "typed ok");
          }
        } else if (line === "ui_confirm_ok" || line === "ui_confirm_elapsed" || line === "ui_confirm_cancel") {
          if (this.confirmWaiter) {
            const w = this.confirmWaiter;
            this.confirmWaiter = null;
            w(line === "ui_confirm_ok" ? "continued" : line === "ui_confirm_elapsed" ? "elapsed" : "cancelled");
          }
        } else if (line.startsWith("ui_mic ")) {
          const on = line.slice(7).trim() === "1";
          this.onUiMic?.(on);
        } else if (line.startsWith("ui_text ")) {
          const hex = line.slice(8).trim();
          if (hex) {
            const txt = Buffer.from(hex, "hex").toString("utf8").trim();
            if (txt) this.onUiText?.(txt);
          }
        } else if (line === "ui_close") {
          this.onUiClose?.();
        }
      }
    });
    this.proc.stderr?.on("data", (d) => {
      const s = d.toString().trim();
      if (s) console.error(`[overlay] ${s}`);
    });
    this.proc.on("exit", () => {
      this.proc = null;
    });
    this.lastX = Math.round(width / 2);
    this.lastY = Math.round(height / 2);
  }

  getLastPos() {
    return { x: this.lastX, y: this.lastY };
  }

  probeRealPosSync(): { x: number; y: number } | null {
    if (!this.proc?.stdin) return this.lastRealPos;
    this.lastRealPos = null;
    try {
      this.proc.stdin.write("get_pos\n");
    } catch {
      return null;
    }
    // Pump briefly for stdout event (Wayland roundtrip is <5ms)
    const start = Date.now();
    while (!this.lastRealPos && Date.now() - start < 40) {
      Bun.sleepSync(5);
    }
    return this.lastRealPos;
  }

  probeRealPos(): Promise<{ x: number; y: number } | null> {
    if (!this.proc?.stdin) return Promise.resolve(null);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.posWaiter = null;
        resolve(this.lastRealPos);
      }, 80);
      this.posWaiter = (pos) => {
        clearTimeout(timer);
        resolve(pos);
      };
      try {
        this.proc!.stdin!.write("get_pos\n");
      } catch {
        clearTimeout(timer);
        this.posWaiter = null;
        resolve(null);
      }
    });
  }

  typeText(text: string): Promise<boolean> {
    if (!this.proc?.stdin || !text) return Promise.resolve(false);
    const hex = Buffer.from(text, "utf8").toString("hex");
    if (hex.length > 7800) return Promise.resolve(false);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.typeWaiter = null;
        resolve(false);
      }, 8000);
      this.typeWaiter = (ok) => {
        clearTimeout(timer);
        resolve(ok);
      };
      try {
        this.proc!.stdin!.write(`type_hex ${hex}\n`);
      } catch {
        clearTimeout(timer);
        this.typeWaiter = null;
        resolve(false);
      }
    });
  }

  move(x: number, y: number) {
    this.lastX = x;
    this.lastY = y;
    try {
      this.proc?.stdin?.write(`move ${x} ${y}\n`);
    } catch {}
  }

  click(x?: number, y?: number) {
    const cx = x ?? this.lastX;
    const cy = y ?? this.lastY;
    this.lastX = cx;
    this.lastY = cy;
    try {
      this.proc?.stdin?.write(`click ${cx} ${cy}\n`);
    } catch {}
  }

  inkBg(on: boolean) {
    try {
      this.proc?.stdin?.write(`ink_bg ${on ? "on" : "off"}\n`);
    } catch {}
  }

  private jaFontPath: string | null | undefined = undefined;

  private getJaFontPath(): string | null {
    if (this.jaFontPath !== undefined) return this.jaFontPath;
    const res = spawnSync("fc-match", [":lang=ja", "-f", "%{file}"], { encoding: "utf8" });
    this.jaFontPath = res.status === 0 && res.stdout.trim() ? res.stdout.trim() : null;
    return this.jaFontPath;
  }

  setTask(title: string | null) {
    if (!this.isUnifiedUi || !this.proc?.stdin) return;
    try {
      if (title && title.trim()) {
        const hex = Buffer.from(title.trim(), "utf8").toString("hex");
        this.proc.stdin.write(`task_hex ${hex}\n`);
      } else {
        this.proc.stdin.write("task_clear\n");
      }
    } catch {}
  }

  setMicState(on: boolean) {
    if (!this.isUnifiedUi || !this.proc?.stdin) return;
    try {
      this.proc.stdin.write(`mic_state ${on ? 1 : 0}\n`);
    } catch {}
  }

  confirm(x: number, y: number, ms: number, action: string): Promise<"continued" | "elapsed" | "cancelled"> {
    if (!this.isUnifiedUi || !this.proc?.stdin) {
      return Bun.sleep(Math.min(ms, 1500)).then(() => "continued" as const);
    }
    const hex = Buffer.from(action, "utf8").toString("hex");
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.confirmWaiter = null;
        resolve("elapsed");
      }, Math.max(ms, 1000) + 1000);
      this.confirmWaiter = (outcome) => {
        clearTimeout(timer);
        resolve(outcome);
      };
      try {
        this.proc!.stdin!.write(`confirm_hex ${Math.round(x)} ${Math.round(y)} ${Math.round(ms)} ${hex}\n`);
      } catch {
        clearTimeout(timer);
        this.confirmWaiter = null;
        resolve("continued");
      }
    });
  }

  confirmCancel() {
    if (this.confirmWaiter) {
      const w = this.confirmWaiter;
      this.confirmWaiter = null;
      w("cancelled");
    }
    if (!this.isUnifiedUi || !this.proc?.stdin) return;
    try {
      this.proc.stdin.write("confirm_cancel\n");
    } catch {}
  }

  inkText(x: number, y: number, text: string) {
    const clean = text.replace(/\r?\n/g, " ").trim();
    if (!clean) return;
    if (this.isUnifiedUi && this.proc?.stdin) {
      try {
        const hex = Buffer.from(clean, "utf8").toString("hex");
        this.proc.stdin.write(`ink_hex ${x} ${y} ${hex}\n`);
        return;
      } catch {}
    }
    const font = this.getJaFontPath();
    if (font) {
      const txtFile = join(tmpdir(), `skydive-ink-${process.pid}-${Date.now()}.txt`);
      const rawFile = join(tmpdir(), `skydive-ink-${process.pid}-${Date.now()}.bgra`);
      // Estimate width: ~28px per wide char, ~15px per ASCII char + padding
      let estW = 40;
      for (const ch of clean) estW += ch.charCodeAt(0) > 127 ? 30 : 16;
      const w = Math.min(Math.max(estW, 120), 1600);
      const h = 52;
      try {
        writeFileSync(txtFile, clean, "utf8");
        const ff = spawnSync(
          "ffmpeg",
          [
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            `color=c=0x111827@0.88:s=${w}x${h}:d=1,format=bgra`,
            "-vf",
            `drawtext=fontfile='${font}':textfile='${txtFile}':fontcolor=white:fontsize=26:x=18:y=(h-text_h)/2`,
            "-frames:v",
            "1",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "bgra",
            rawFile,
          ],
          { encoding: "utf8" }
        );
        try { unlinkSync(txtFile); } catch {}
        if (ff.status === 0 && existsSync(rawFile)) {
          this.proc?.stdin?.write(`ink_img ${x} ${y} ${w} ${h} ${rawFile}\n`);
          return;
        }
        try { unlinkSync(rawFile); } catch {}
      } catch {}
    }
    try {
      this.proc?.stdin?.write(`ink_text ${x} ${y} ${clean}\n`);
    } catch {}
  }

  inkClear() {
    try {
      this.proc?.stdin?.write(`ink_clear\n`);
    } catch {}
  }

  stop() {
    if (!this.proc) return;
    try {
      this.proc.stdin?.write("quit\n");
      this.proc.kill();
    } catch {}
    this.proc = null;
  }
}

const pointerOverlay = new PointerOverlay();

function releaseAllHeldKeys() {
  if (heldKeyCodes.size === 0) return;
  const args = ["key", ...[...heldKeyCodes].map((c) => `${c}:0`)];
  heldKeyCodes.clear();
  runYdotool(args);
}

function moveRealMouseAbs(x: number, y: number, screenW = 1920, screenH = 1200) {
  // Avoid `ydotool mousemove --absolute`, which slams to (0, 0) and triggers niri's top-left overview hot corner.
  // Instead, anchor at bottom-right (screenW, screenH) and move relatively to (x, y).
  runYdotool(["mousemove", "--", "5000", "5000"]);
  const dx = Math.round((x - screenW) * MOUSE_ABS_SCALE);
  const dy = Math.round((y - screenH) * MOUSE_ABS_SCALE);
  runYdotool(["mousemove", "--", String(dx), String(dy)]);
}

async function withRestoredCursor(
  targetX: number | undefined,
  targetY: number | undefined,
  screenW: number,
  screenH: number,
  action: () => void
) {
  const orig = await pointerOverlay.probeRealPos();
  const tx = targetX ?? pointerOverlay.getLastPos().x;
  const ty = targetY ?? pointerOverlay.getLastPos().y;
  moveRealMouseAbs(tx, ty, screenW, screenH);
  action();
  if (orig) {
    moveRealMouseAbs(orig.x, orig.y, screenW, screenH);
  }
}

// Auto-detect ydotool socket so mouse/keyboard actions work without manual env setup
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

function runYdotool(args: string[]) {
  const res = spawnSync("ydotool", args, { env: detectYdotoolEnv(), encoding: "utf8" });
  if (res.status !== 0 && res.stderr) {
    console.error(`[ydotool] error (${args.join(" ")}): ${res.stderr.trim()}`);
  }
}

class HistoryStore {
  private db: Database;

  constructor(dbPath = join(homedir(), ".skydive-niri.sqlite3")) {
    this.db = new Database(dbPath);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        request TEXT NOT NULL,
        source TEXT NOT NULL,
        state TEXT NOT NULL,
        created REAL NOT NULL,
        activated REAL,
        deactivated REAL
      )
    `);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS history_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        task_id INTEGER,
        created_at INTEGER NOT NULL,
        kind TEXT NOT NULL,
        payload TEXT NOT NULL
      )
    `);
  }

  createTask(sessionId: string, request: string, source: "text" | "spoken_summary" = "text"): number {
    const now = Date.now() / 1000;
    const res = this.db
      .query(
        "INSERT INTO tasks (session_id, request, source, state, created, activated) VALUES (?, ?, ?, 'active', ?, ?)"
      )
      .run(sessionId, request, source, now, now);
    return Number(res.lastInsertRowid);
  }

  finishTask(taskId: number, state: "done" | "dismissed" = "done") {
    const now = Date.now() / 1000;
    this.db
      .query("UPDATE tasks SET state = ?, deactivated = ? WHERE id = ?")
      .run(state, now, taskId);
  }

  listTasks(limit = 10): Array<{ id: number; request: string; source: string; state: string; created: number }> {
    return this.db
      .query("SELECT id, request, source, state, created FROM tasks ORDER BY id DESC LIMIT ?")
      .all(limit) as any;
  }

  append(sessionId: string, kind: string, payload: unknown, taskId?: number | null) {
    try {
      this.db
        .query("INSERT INTO history_items (session_id, task_id, created_at, kind, payload) VALUES (?, ?, ?, ?, ?)")
        .run(
          sessionId,
          taskId ?? null,
          Date.now(),
          kind,
          typeof payload === "string" ? payload : JSON.stringify(payload)
        );
    } catch {}
  }

  recent(limit = 10): Array<{ session_id: string; created_at: number; kind: string; payload: string }> {
    return this.db
      .query("SELECT session_id, created_at, kind, payload FROM history_items ORDER BY id DESC LIMIT ?")
      .all(limit) as any;
  }
}

function loadCodexAuth() {
  const authPath = join(homedir(), ".codex", "auth.json");
  const raw = JSON.parse(readFileSync(authPath, "utf8")) as CodexAuth;
  const accessToken = raw.tokens?.access_token;
  const accountId = raw.tokens?.account_id;
  if (!accessToken) {
    throw new Error(`No tokens.access_token found in ${authPath}`);
  }
  return { accessToken, accountId };
}

function getFocusedNiriOutput(): NiriOutput {
  const res = spawnSync("niri", ["msg", "-j", "focused-output"], {
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(`niri msg -j focused-output failed: ${res.stderr}`);
  }
  return JSON.parse(res.stdout) as NiriOutput;
}

async function captureNiriFrameH264(outputName: string): Promise<Buffer[]> {
  const tmpPng = join(tmpdir(), `skydive-niri-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1000)}.png`);
  try {
    const shot = Bun.spawn(["grim", "-o", outputName, tmpPng], {
      stdout: "ignore",
      stderr: "pipe",
    });
    const shotCode = await shot.exited;
    if (shotCode !== 0 || !existsSync(tmpPng)) {
      const err = await new Response(shot.stderr).text();
      throw new Error(`grim -o ${outputName} failed: ${err.trim()}`);
    }

    const ff = Bun.spawn(
      [
        "ffmpeg",
        "-loglevel",
        "error",
        "-y",
        "-i",
        tmpPng,
        "-vf",
        `scale=${CAPTURE_WIDTH}:-2`,
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-tune",
        "zerolatency",
        "-crf",
        "28",
        "-profile:v",
        "baseline",
        "-level",
        "3.1",
        "-pix_fmt",
        "yuv420p",
        "-frames:v",
        "1",
        "-f",
        "h264",
        "pipe:1",
      ],
      { stdout: "pipe", stderr: "pipe" }
    );
    const [outBuf, errText, ffCode] = await Promise.all([
      new Response(ff.stdout).arrayBuffer(),
      new Response(ff.stderr).text(),
      ff.exited,
    ]);
    if (ffCode !== 0 || outBuf.byteLength === 0) {
      throw new Error(`ffmpeg h264 encode failed: ${errText.trim()}`);
    }
    return splitAnnexBNalus(Buffer.from(outBuf));
  } finally {
    try {
      unlinkSync(tmpPng);
    } catch {}
  }
}

function splitAnnexBNalus(buf: Buffer): Buffer[] {
  const nalus: Buffer[] = [];
  let i = 0;
  const starts: number[] = [];
  while (i < buf.length - 3) {
    if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) {
      starts.push(i + 3);
      i += 3;
    } else if (
      i < buf.length - 4 &&
      buf[i] === 0 &&
      buf[i + 1] === 0 &&
      buf[i + 2] === 0 &&
      buf[i + 3] === 1
    ) {
      starts.push(i + 4);
      i += 4;
    } else {
      i++;
    }
  }
  for (let idx = 0; idx < starts.length; idx++) {
    const start = starts[idx]!;
    let end = idx + 1 < starts.length ? starts[idx + 1]! : buf.length;
    while (end > start && buf[end - 1] === 0) end--;
    if (end > start && buf[end - 1] === 1) {
      end--;
      while (end > start && buf[end - 1] === 0) end--;
    }
    if (end > start) {
      nalus.push(buf.subarray(start, end));
    }
  }
  return nalus;
}

class H264RtpSender {
  private seq = Math.floor(Math.random() * 65535);
  private ts = Math.floor(Math.random() * 0xffffffff);

  constructor(
    private readonly track: MediaStreamTrack,
    private readonly ssrc: number,
    private readonly payloadType = 97
  ) {}

  sendNalus(nalus: Buffer[], mtu = 1150) {
    this.ts = (this.ts + 90000) >>> 0;
    for (let nIdx = 0; nIdx < nalus.length; nIdx++) {
      const nalu = nalus[nIdx]!;
      const isLastNalu = nIdx === nalus.length - 1;
      if (nalu.length <= mtu) {
        const pkt = new RtpPacket(
          new RtpHeader({
            payloadType: this.payloadType,
            sequenceNumber: this.seq++ & 0xffff,
            timestamp: this.ts,
            ssrc: this.ssrc,
            marker: isLastNalu,
          }),
          nalu
        );
        this.track.writeRtp(pkt);
      } else {
        const naluHeader = nalu[0]!;
        const fNri = naluHeader & 0xe0;
        const naluType = naluHeader & 0x1f;
        const fuIndicator = fNri | 28;
        let offset = 1;
        while (offset < nalu.length) {
          const end = Math.min(offset + mtu - 2, nalu.length);
          const isStart = offset === 1;
          const isEnd = end === nalu.length;
          const fuHeader =
            (isStart ? 0x80 : 0) | (isEnd ? 0x40 : 0) | naluType;
          const payload = Buffer.allocUnsafe(2 + (end - offset));
          payload[0] = fuIndicator;
          payload[1] = fuHeader;
          nalu.copy(payload, 2, offset, end);

          const pkt = new RtpPacket(
            new RtpHeader({
              payloadType: this.payloadType,
              sequenceNumber: this.seq++ & 0xffff,
              timestamp: this.ts,
              ssrc: this.ssrc,
              marker: isLastNalu && isEnd,
            }),
            payload
          );
          this.track.writeRtp(pkt);
          offset = end;
        }
      }
    }
  }
}

/**
 * Decodes incoming Opus RTP packets via ffmpeg and plays them through PipeWire (`pw-play`).
 */
class AudioPlayer {
  private udp: Socket | null = null;
  private ff: ChildProcess | null = null;
  private pw: ChildProcess | null = null;
  private sdpPath: string | null = null;
  private port = 0;

  start(payloadType = 96) {
    if (this.udp) return;
    this.port = 40000 + Math.floor(Math.random() * 10000);
    this.sdpPath = join(tmpdir(), `skydive-audio-in-${process.pid}-${this.port}.sdp`);
    const sdp = [
      "v=0",
      "o=- 0 0 IN IP4 127.0.0.1",
      "s=SkydiveAudio",
      "c=IN IP4 127.0.0.1",
      "t=0 0",
      `m=audio ${this.port} RTP/AVP ${payloadType}`,
      `a=rtpmap:${payloadType} opus/48000/2`,
      "",
    ].join("\r\n");
    writeFileSync(this.sdpPath, sdp);

    this.ff = spawn(
      "ffmpeg",
      [
        "-loglevel",
        "warning",
        "-protocol_whitelist",
        "file,udp,rtp",
        "-i",
        this.sdpPath,
        "-f",
        "s16le",
        "-ar",
        "48000",
        "-ac",
        "2",
        "pipe:1",
      ],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    this.ff.stderr?.on("data", (d) => {
      const s = d.toString().trim();
      if (s) console.error(`[audio:ffmpeg] ${s}`);
    });
    this.ff.on("exit", (code, sig) => {
      console.log(`[audio:ffmpeg] exited code=${code} sig=${sig}`);
    });
    this.ff.on("error", (err) => {
      console.error(`[audio:ffmpeg] spawn error:`, err);
    });

    this.pw = spawn(
      "pw-play",
      ["--raw", "--rate", "48000", "--channels", "2", "--format", "s16", "-"],
      { stdio: ["pipe", "ignore", "pipe"] }
    );
    this.pw.stderr?.on("data", (d) => {
      const s = d.toString().trim();
      if (s) console.error(`[audio:pw-play] ${s}`);
    });
    this.pw.on("exit", (code, sig) => {
      console.log(`[audio:pw-play] exited code=${code} sig=${sig}`);
    });
    this.pw.on("error", (err) => {
      console.error(`[audio:pw-play] spawn error:`, err);
    });

    if (this.ff.stdout && this.pw.stdin) {
      this.ff.stdout.pipe(this.pw.stdin);
    }
    this.udp = createSocket("udp4");
    console.log(`[audio] AudioPlayer started (udp://127.0.0.1:${this.port}, pt=${payloadType} -> pw-play)`);
  }

  writeRtp(pkt: RtpPacket) {
    if (!this.udp || !this.port) return;
    try {
      const raw = pkt.serialize();
      this.udp.send(raw, this.port, "127.0.0.1");
    } catch {}
  }

  stop() {
    try { this.udp?.close(); } catch {}
    try { this.ff?.kill(); } catch {}
    try { this.pw?.kill(); } catch {}
    if (this.sdpPath) {
      try { unlinkSync(this.sdpPath); } catch {}
    }
    this.udp = null;
    this.ff = null;
    this.pw = null;
    this.sdpPath = null;
  }
}

/**
 * Captures microphone audio via `pw-record` -> `ffmpeg` (Opus RTP) -> WebRTC Audio Track.
 */
class MicStreamer {
  private udp: Socket | null = null;
  private pw: ChildProcess | null = null;
  private ff: ChildProcess | null = null;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPacketAt = 0;
  private packetCount = 0;
  private rtpSeq = Math.floor(Math.random() * 0x8000);
  private rtpTs = Math.floor(Math.random() * 0x7fffffff);
  private recentPeak = 0;
  private lastStartArgs: {
    track: MediaStreamTrack;
    ssrc: number;
    payloadType: number;
    pcmFile?: string;
    target?: string;
  } | null = null;
  public active = false;

  start(track: MediaStreamTrack, ssrc: number, payloadType = 96, pcmFile?: string, target?: string) {
    if (this.active) return;
    this.active = true;
    this.lastPacketAt = Date.now();
    this.packetCount = 0;
    this.lastStartArgs = { track, ssrc, payloadType, pcmFile, target };
    const udp = createSocket("udp4");
    this.udp = udp;

    udp.on("message", (msg) => {
      try {
        const pkt = RtpPacket.deSerialize(msg);
        pkt.header.ssrc = ssrc;
        pkt.header.payloadType = payloadType;
        pkt.header.sequenceNumber = this.rtpSeq++ & 0xffff;
        pkt.header.timestamp = (this.rtpTs = (this.rtpTs + 960) >>> 0);
        track.writeRtp(pkt);
        this.lastPacketAt = Date.now();
        this.packetCount++;
        if (this.packetCount === 1) {
          console.log(`[mic] Opus RTP streaming active (ssrc=${ssrc}, pt=${payloadType})`);
        }
      } catch {}
    });

    const scheduleRestart = (reason: string) => {
      if (!this.active || pcmFile || this.restartTimer) return;
      console.warn(`[mic] ${reason} — restarting microphone stream in 500ms...`);
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        if (!this.active || !this.lastStartArgs) return;
        const a = this.lastStartArgs;
        this.stop();
        this.start(a.track, a.ssrc, a.payloadType, a.pcmFile, a.target);
      }, 500);
    };

    udp.bind(0, "127.0.0.1", () => {
      const addr = udp.address();
      if (typeof addr === "string") return;
      const port = addr.port;
      if (pcmFile) {
        this.ff = spawn(
          "ffmpeg",
          [
            "-loglevel",
            "quiet",
            "-re",
            "-f",
            "s16le",
            "-ar",
            "48000",
            "-ac",
            "2",
            "-i",
            pcmFile,
            "-re",
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=48000:cl=stereo",
            "-filter_complex",
            "[0:a][1:a]concat=n=2:v=0:a=1[a]",
            "-map",
            "[a]",
            "-c:a",
            "libopus",
            "-b:a",
            "32k",
            "-application",
            "voip",
            "-frame_duration",
            "20",
            "-payload_type",
            String(payloadType),
            "-f",
            "rtp",
            `rtp://127.0.0.1:${port}`,
          ],
          { stdio: ["ignore", "ignore", "ignore"] }
        );
        console.log(`[mic] Streaming PCM file (${pcmFile}) -> Opus RTP`);
        return;
      }
      const pwArgs = ["--raw", "--rate", "48000", "--channels", "2", "--format", "s16"];
      if (target) {
        pwArgs.push("--target", target);
      }
      pwArgs.push("-");
      this.pw = spawn("pw-record", pwArgs, { stdio: ["ignore", "pipe", "pipe"] });
      this.pw.stdout?.on("data", (d: Buffer) => {
        for (let i = 0; i + 1 < d.length; i += 8) {
          const v = Math.abs(d.readInt16LE(i));
          if (v > this.recentPeak) this.recentPeak = v;
        }
      });
      this.pw.stderr?.on("data", (d) => {
        const s = d.toString().trim();
        if (s) console.error(`[mic:pw-record] ${s}`);
      });
      this.pw.on("exit", (code, sig) => {
        if (this.active) scheduleRestart(`pw-record exited (code=${code}, sig=${sig})`);
      });
      this.pw.on("error", (err) => {
        console.error(`[mic:pw-record] error:`, err);
        if (this.active) scheduleRestart("pw-record error");
      });
      this.ff = spawn(
        "ffmpeg",
        [
          "-loglevel",
          "warning",
          "-f",
          "s16le",
          "-ar",
          "48000",
          "-ch_layout",
          "stereo",
          "-i",
          "pipe:0",
          "-c:a",
          "libopus",
          "-b:a",
          "32k",
          "-application",
          "voip",
          "-frame_duration",
          "20",
          "-payload_type",
          String(payloadType),
          "-f",
          "rtp",
          `rtp://127.0.0.1:${port}`,
        ],
        { stdio: ["pipe", "ignore", "pipe"] }
      );
      this.ff.stderr?.on("data", (d) => {
        const s = d.toString().trim();
        if (s) console.error(`[mic:ffmpeg] ${s}`);
      });
      this.ff.on("exit", (code, sig) => {
        if (this.active) scheduleRestart(`ffmpeg exited (code=${code}, sig=${sig})`);
      });
      this.ff.on("error", (err) => {
        console.error(`[mic:ffmpeg] error:`, err);
        if (this.active) scheduleRestart("ffmpeg error");
      });
      if (this.pw.stdout && this.ff.stdin) {
        this.pw.stdout.pipe(this.ff.stdin);
        this.ff.stdin.on("error", () => {});
      }
      this.watchdog = setInterval(() => {
        if (!this.active) return;
        const staleMs = Date.now() - this.lastPacketAt;
        if (staleMs > 4000) {
          scheduleRestart(`no Opus RTP packets for ${(staleMs / 1000).toFixed(1)}s (total=${this.packetCount})`);
        }
      }, 2000);
      console.log(`[mic] Microphone streaming started (PipeWire target=${target ?? "default"} -> Opus RTP)`);
    });
  }

  getStatus() {
    const peakPct = Math.round((this.recentPeak / 32768) * 100);
    this.recentPeak = 0;
    return {
      active: this.active,
      packets: this.packetCount,
      lastPacketAgoMs: this.lastPacketAt ? Date.now() - this.lastPacketAt : -1,
      peakPct,
    };
  }

  stop() {
    if (!this.active) return;
    this.active = false;
    if (this.watchdog) {
      clearInterval(this.watchdog);
      this.watchdog = null;
    }
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    try { this.pw?.kill(); } catch {}
    try { this.ff?.kill(); } catch {}
    try { this.udp?.close(); } catch {}
    this.pw = null;
    this.ff = null;
    this.udp = null;
    console.log("[mic] Microphone streaming stopped");
  }
}

function scaleCoords(
  cmd: Record<string, any>,
  output: NiriOutput
): { x?: number; y?: number } {
  const rawX = typeof cmd.x === "object" ? cmd.x?.absolute : cmd.x;
  const rawY = typeof cmd.y === "object" ? cmd.y?.absolute : cmd.y;
  const scaleX = output.logical.width / CAPTURE_WIDTH;
  const captureHeight = Math.round((output.logical.height * CAPTURE_WIDTH) / output.logical.width / 2) * 2;
  const scaleY = output.logical.height / captureHeight;
  return {
    x: typeof rawX === "number" ? Math.round(rawX * scaleX) : undefined,
    y: typeof rawY === "number" ? Math.round(rawY * scaleY) : undefined,
  };
}

function pressKeys(keys: string[]) {
  const codes = keys
    .map((k) => LINUX_KEYCODES[k.toLowerCase()])
    .filter((c): c is number => typeof c === "number");
  if (codes.length === 0) return;
  const args = [
    "key",
    ...codes.map((c) => `${c}:1`),
    ...codes.reverse().map((c) => `${c}:0`),
  ];
  runYdotool(args);
}

async function executeCommand(
  cmd: Record<string, any>,
  output: NiriOutput
): Promise<{ ok: boolean; finish?: boolean; error?: string; output?: Record<string, any> }> {
  const kind = String(cmd.type ?? cmd.action ?? cmd.kind ?? "");
  const { x, y } = scaleCoords(cmd, output);
  const sw = output.logical.width;
  const sh = output.logical.height;

  try {
    switch (kind) {
      case "click":
      case "left_click":
      case "computer.click": {
        if (x !== undefined && y !== undefined) {
          pointerOverlay.move(x, y);
          await Bun.sleep(160);
        }
        pointerOverlay.click(x, y);
        const btn = cmd.button === "right" ? "0xC1" : cmd.button === "middle" ? "0xC2" : "0xC0";
        await withRestoredCursor(x, y, sw, sh, () => runYdotool(["click", btn]));
        return { ok: true };
      }
      case "double_click":
      case "computer.double_click": {
        if (x !== undefined && y !== undefined) {
          pointerOverlay.move(x, y);
          await Bun.sleep(160);
        }
        pointerOverlay.click(x, y);
        await withRestoredCursor(x, y, sw, sh, () => runYdotool(["click", "--repeat", "2", "0xC0"]));
        return { ok: true };
      }
      case "right_click":
      case "computer.right_click": {
        if (x !== undefined && y !== undefined) {
          pointerOverlay.move(x, y);
          await Bun.sleep(160);
        }
        pointerOverlay.click(x, y);
        await withRestoredCursor(x, y, sw, sh, () => runYdotool(["click", "0xC1"]));
        return { ok: true };
      }
      case "move":
      case "mouse_move":
      case "computer.move": {
        // Move only the virtual pointer overlay so the user's real cursor is never hijacked
        if (x !== undefined && y !== undefined) {
          pointerOverlay.move(x, y);
        }
        return { ok: true };
      }
      case "down":
      case "computer.down": {
        if (x !== undefined && y !== undefined) {
          pointerOverlay.move(x, y);
          moveRealMouseAbs(x, y, sw, sh);
        }
        runYdotool(["click", "0x40"]);
        return { ok: true };
      }
      case "release":
      case "lift":
      case "computer.release": {
        releaseAllHeldKeys();
        runYdotool(["click", "0x80"]);
        return { ok: true };
      }
      case "drag":
      case "computer.drag": {
        const orig = await pointerOverlay.probeRealPos();
        if (cmd.from) {
          const f = scaleCoords(cmd.from, output);
          if (f.x !== undefined && f.y !== undefined) {
            pointerOverlay.move(f.x, f.y);
            moveRealMouseAbs(f.x, f.y, sw, sh);
          }
        }
        runYdotool(["click", "0x40"]);
        if (x !== undefined && y !== undefined) {
          pointerOverlay.move(x, y);
          moveRealMouseAbs(x, y, sw, sh);
        }
        runYdotool(["click", "0x80"]);
        if (orig) moveRealMouseAbs(orig.x, orig.y, sw, sh);
        return { ok: true };
      }
      case "type":
      case "text":
      case "computer.type":
      case "computer.text": {
        const text = String(cmd.text ?? cmd.character ?? "");
        if (text) {
          const ok = await pointerOverlay.typeText(text);
          if (!ok) {
            runYdotool(["type", "--", text]);
          }
        }
        return { ok: true };
      }
      case "press":
      case "key":
      case "computer.press":
      case "computer.key": {
        if (heldKeyCodes.size === 0 && typeof cmd.character === "string" && cmd.character.length > 0) {
          const ok = await pointerOverlay.typeText(cmd.character);
          if (!ok) pressKeys([cmd.character]);
          return { ok: true };
        }
        const key = String(cmd.key ?? cmd.character ?? "");
        const keyToChar: Record<string, string> = {
          space: " ",
          enter: "\n",
          return: "\n",
          tab: "\t",
          backspace: "\b",
        };
        const mapped = heldKeyCodes.size === 0 ? keyToChar[key.toLowerCase()] : undefined;
        if (mapped) {
          const ok = await pointerOverlay.typeText(mapped);
          if (!ok) pressKeys([key]);
        } else if (key) {
          pressKeys([key]);
        }
        return { ok: true };
      }
      case "hold":
      case "computer.hold": {
        const key = String(cmd.key ?? cmd.character ?? "");
        const code = LINUX_KEYCODES[key.toLowerCase()];
        if (typeof code === "number") {
          heldKeyCodes.add(code);
          runYdotool(["key", `${code}:1`]);
        }
        return { ok: true };
      }
      case "hotkey":
      case "computer.hotkey": {
        if (cmd.name === "spotlight") {
          spawnSync("niri", ["msg", "action", "toggle-overview"]);
          return { ok: true };
        }
        const keys: string[] = Array.isArray(cmd.keys)
          ? cmd.keys.map(String)
          : typeof cmd.hotkey === "string"
            ? cmd.hotkey.split("+")
            : [];
        if (keys.length === 1 && keys[0] === "spotlight") {
          spawnSync("niri", ["msg", "action", "toggle-overview"]);
        } else if (keys.length > 0) {
          pressKeys(keys);
        }
        return { ok: true };
      }
      case "scroll":
      case "computer.scroll": {
        const dx = Number(cmd.dx ?? cmd.delta_x ?? 0);
        const dy = Number(cmd.dy ?? cmd.delta_y ?? 0);
        runYdotool(["mousemove", "--wheel", "--", String(Math.round(dx)), String(Math.round(dy))]);
        return { ok: true };
      }
      case "sleep":
      case "wait":
      case "computer.sleep":
      case "computer.wait": {
        const ms = Math.min(Number(cmd.ms ?? cmd.duration_ms ?? 500), 5000);
        if (ms > 0) Bun.sleepSync(ms);
        return { ok: true };
      }
      case "spotlight": {
        spawnSync("niri", ["msg", "action", "toggle-overview"]);
        return { ok: true };
      }
      case "computer.ink":
      case "ink": {
        if (typeof cmd.text === "string" && cmd.text.trim()) {
          let lx = Math.round(output.logical.width * 0.2);
          let ly = Math.round(output.logical.height * 0.2);
          if (Array.isArray(cmd.points) && typeof cmd.points[0] === "string") {
            const parts = cmd.points[0].split(",").map(Number);
            if (parts.length === 2 && !Number.isNaN(parts[0]) && !Number.isNaN(parts[1])) {
              const scaled = scaleCoords({ x: parts[0], y: parts[1] }, output);
              if (scaled.x !== undefined) lx = scaled.x;
              if (scaled.y !== undefined) ly = scaled.y;
            }
          }
          pointerOverlay.inkText(lx, ly, cmd.text);
          console.log(`\n[OVERLAY] ${cmd.text}`);
        } else if (cmd.tool === "bg") {
          pointerOverlay.inkBg(cmd.gesture === "on");
          console.log(`[OVERLAY bg=${cmd.gesture ?? "?"}]`);
        } else if (cmd.tool === "eraser") {
          pointerOverlay.inkClear();
          console.log(`[OVERLAY eraser -> clear]`);
        } else {
          console.log(`[OVERLAY ink]`, JSON.stringify(cmd));
        }
        return { ok: true };
      }
      case "box":
      case "rect":
      case "line":
      case "fill":
      case "label":
      case "drawing.label":
      case "drawing.box":
      case "drawing.rect": {
        console.log(`[DRAWING ${kind}]`, JSON.stringify(cmd));
        return { ok: true };
      }
      case "confirm":
      case "computer.confirm": {
        const action = String(cmd.action ?? cmd.title ?? cmd.message ?? "confirm");
        const ms = Number(cmd.ms ?? 5000);
        let cx = Math.round(output.logical.width * 0.5);
        let cy = Math.round(output.logical.height * 0.4);
        if (Array.isArray(cmd.at) && cmd.at.length === 2) {
          const scaled = scaleCoords({ x: Number(cmd.at[0]), y: Number(cmd.at[1]) }, output);
          if (scaled.x !== undefined && scaled.y !== undefined) {
            cx = scaled.x;
            cy = scaled.y;
            pointerOverlay.move(cx, cy);
          }
        }
        console.log(`[CONFIRM] ${action} (${ms}ms — press Tab to continue, Esc to cancel)`);
        const outcome = await pointerOverlay.confirm(cx, cy, ms, action);
        if (outcome === "cancelled") {
          return { ok: false, error: "cancelled" };
        }
        return { ok: true, output: { review: outcome } };
      }
      case "confirm.cancel":
      case "computer.confirm.cancel": {
        pointerOverlay.confirmCancel();
        console.log("[CONFIRM] cancelled");
        return { ok: true };
      }
      case "task.finish":
      case "computer.finish":
      case "stop":
      case "computer.stop":
      case "hangup":
      case "computer.hangup": {
        console.log("\n[FINISH]", cmd.message ?? cmd.text ?? cmd.summary ?? kind);
        return { ok: true, finish: true };
      }
      default:
        console.log(`[CMD] ${kind}:`, JSON.stringify(cmd));
        return { ok: true };
    }
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

class SkydiveSession {
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private rtpSender: H264RtpSender | null = null;
  private audioTrack: MediaStreamTrack | null = null;
  private audioSsrc = 0;
  private audioPlayer = new AudioPlayer();
  private micStreamer = new MicStreamer();
  public history = new HistoryStore();
  private sessionId = "unknown";
  private currentTaskId: number | null = null;
  private stateRevision = 0;
  private frameTimer: ReturnType<typeof setInterval> | null = null;
  private frameDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private frameInFlight = false;
  private cmdQueue: Promise<void> = Promise.resolve();
  private output: NiriOutput | null = null;
  private onTurnEnd: ((reason: string) => void) | null = null;
  public connected = false;
  public reasoningEffort = "xlow";
  public micTarget?: string;

  async connect(enableMic = false): Promise<void> {
    if (this.connected) return;

    const { accessToken, accountId } = loadCodexAuth();
    this.output = getFocusedNiriOutput();
    const { name, logical } = this.output;
    console.log(`[niri] Focused output: ${name} (${logical.width}x${logical.height})`);
    pointerOverlay.start(logical.width, logical.height);
    pointerOverlay.setMicState(enableMic);
    pointerOverlay.onUiMic = (on) => this.toggleMic(on);
    pointerOverlay.onUiText = (txt) => {
      if (this.connected) this.sendText(txt);
    };
    pointerOverlay.onUiClose = () => {
      void this.close("UI close").then(() => process.exit(0));
    };

    const headers: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      "User-Agent": "Skydive/1.0 (macOS) SkydiveEvents/1",
      "OAI-Client-Version": "26.1217.1002610",
      "X-Skydive-Preview": "1",
      "Content-Type": "application/json",
    };
    if (accountId) headers["ChatGPT-Account-ID"] = accountId;

    // 1. Official Skydive pre-flight checks: /backend-api/wham/usage & /backend-api/tbo/primary
    try {
      const [usageRes, tboRes] = await Promise.all([
        fetch("https://chatgpt.com/backend-api/wham/usage", { headers }),
        fetch("https://chatgpt.com/backend-api/tbo/primary", { headers }),
      ]);
      console.log(`[preflight] wham/usage=${usageRes.status} tbo/primary=${tboRes.status}`);
    } catch (e) {
      console.warn("[preflight] warning:", e);
    }

    const pc = new RTCPeerConnection({
      iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
      codecs: {
        audio: [
          new RTCRtpCodecParameters({
            mimeType: "audio/opus",
            clockRate: 48000,
            channels: 2,
          }),
        ],
        video: [
          new RTCRtpCodecParameters({
            mimeType: "video/H264",
            clockRate: 90000,
            rtcpFeedback: [
              { type: "nack" },
              { type: "nack", parameter: "pli" },
              { type: "ccm", parameter: "fir" },
            ],
            parameters:
              "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
          }),
        ],
      },
    });
    this.pc = pc;

    const audioTrack = new MediaStreamTrack({ kind: "audio" });
    const videoTrack = new MediaStreamTrack({ kind: "video" });
    const audioTr = pc.addTransceiver(audioTrack, { direction: "sendrecv" });
    const videoTr = pc.addTransceiver(videoTrack, { direction: "sendonly" });
    this.audioTrack = audioTrack;
    this.audioSsrc = audioTr.sender.ssrc;

    pc.onDataChannel.subscribe((ch) => {
      console.log(`[pc.onDataChannel] label=${ch.label} id=${ch.id}`);
      ch.onMessage.subscribe((m) => {
        console.log(`[DC:${ch.label}]`, typeof m === "string" ? m.slice(0, 300) : `<binary ${m.length}B>`);
      });
    });

    let audioRtpCount = 0;
    pc.ontrack = (ev) => {
      console.log(`[audio] ontrack kind=${ev.track.kind} id=${ev.track.id}`);
      if (ev.track.kind === "audio") {
        let playerStarted = false;
        ev.track.onReceiveRtp.subscribe((pkt) => {
          audioRtpCount++;
          if (!playerStarted) {
            playerStarted = true;
            this.audioPlayer.start(pkt.header.payloadType);
          }
          if (audioRtpCount === 1 || audioRtpCount % 50 === 0) {
            console.log(
              `[audio] recv RTP #${audioRtpCount} (pt=${pkt.header.payloadType}, seq=${pkt.header.sequenceNumber}, bytes=${pkt.payload.length})`
            );
          }
          this.audioPlayer.writeRtp(pkt);
        });
      }
    };

    const dc = pc.createDataChannel("oai-events", { ordered: true });
    this.dc = dc;
    this.rtpSender = new H264RtpSender(videoTrack, videoTr.sender.ssrc, 97);

    const t0 = Date.now();
    const sessionCreatedPromise = new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("Timed out waiting for session.created")), 15000);

      dc.stateChanged.subscribe((state) => {
        if (state === "closed") {
          console.log("[dc] DataChannel closed by server — stopping media");
          this.connected = false;
          this.stopMedia();
          this.onTurnEnd?.("DataChannel closed by server");
        }
      });

      dc.onMessage.subscribe(async (msg) => {
        const text = typeof msg === "string" ? msg : Buffer.from(msg).toString("utf8");
        let ev: any;
        try {
          ev = JSON.parse(text);
        } catch {
          console.log("[DC raw]", text.slice(0, 300));
          return;
        }

        if (ev.type === "session.created") {
          clearTimeout(t);
          this.connected = true;
          this.sessionId = ev.session?.id ?? "unknown";
          this.history.append(this.sessionId, "session.created", ev.session);
          console.log(`[session.created +${((Date.now() - t0) / 1000).toFixed(1)}s]`, JSON.stringify(ev.session));
          this.sendCurrentFrame();
          this.frameTimer = setInterval(() => this.sendCurrentFrame(), 1000);
          if (enableMic) {
            this.toggleMic(true);
          }
          resolve();
          return;
        }

        if (ev.type === "computer.label.updated") {
          this.history.append(this.sessionId, "label", ev.title ?? ev);
          console.log(`[STATUS] ${ev.title ?? JSON.stringify(ev)}`);
          return;
        }

        if (ev.type === "annotations.clear") {
          pointerOverlay.inkClear();
          console.log("[DRAWING] annotations.clear");
          return;
        }

        if (ev.type?.startsWith("memory.") || ev.update_id || ev.upsert_tasks || ev.update) {
          console.log(`[MEMORY +${((Date.now() - t0) / 1000).toFixed(1)}s] ${ev.type}`, JSON.stringify(ev).slice(0, 400));
          const upd = ev.update ?? ev;
          if (typeof upd.base_revision === "number") {
            this.stateRevision = upd.base_revision + 1;
          }
          const tasks: any[] = upd.upsert_tasks ?? [];
          for (const task of tasks) {
            console.log(
              `[TASK UPDATE] id=${task.id} source=${task.source} state=${task.state} request=${JSON.stringify(task.request)}`
            );
            this.history.append(this.sessionId, "memory_task", task, task.id);
            if (task.state === "active" && task.request) {
              pointerOverlay.setTask(String(task.request));
            } else if (task.state === "done" || task.state === "dismissed") {
              pointerOverlay.setTask(null);
            }
          }
          if (ev.type === "memory.update" && upd.update_id) {
            dc.send(
              JSON.stringify({
                type: "memory.updated",
                event_id: `evt_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
                update_id: upd.update_id,
                outcome: "committed",
                revision: this.stateRevision,
              })
            );
          }
          return;
        }

        if (ev.type === "computer.commands") {
          const updates: any[] = ev.updates ?? [];
          const batchSeq = ev.batch_seq;
          this.cmdQueue = this.cmdQueue.then(async () => {
            let finishedTurn = false;
            for (const u of updates) {
              if (u.op === "begin") {
                if (u.text || u.delta || u.body) {
                  process.stdout.write(String(u.text ?? u.delta ?? u.body));
                }
              } else if (u.op === "delta") {
                if (u.text || u.delta || u.body) {
                  process.stdout.write(String(u.text ?? u.delta ?? u.body));
                }
              } else if (u.op === "ready" && u.command && this.output) {
                console.log(`[computer.commands] batch_seq=${batchSeq}`, JSON.stringify(u));
                this.history.append(this.sessionId, "command", u.command, this.currentTaskId);
                const res = await executeCommand(u.command, this.output);
                this.history.append(this.sessionId, "command_result", { command_id: u.command_id, ...res }, this.currentTaskId);
                if (u.command_id && this.dc && this.connected) {
                  try {
                    this.dc.send(
                      JSON.stringify({
                        type: "computer.command.results",
                        event_id: `evt_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
                        results: [
                          {
                            command_id: u.command_id,
                            status: res.ok ? "succeeded" : "failed",
                            ...(res.output ? { output: res.output } : {}),
                          },
                        ],
                      })
                    );
                  } catch {}
                }
                if (res.finish) {
                  finishedTurn = true;
                  if (this.currentTaskId != null) {
                    this.history.finishTask(this.currentTaskId, "done");
                    this.currentTaskId = null;
                  }
                }
              } else if (u.op === "cancelled") {
                console.log(`[computer.commands] cancelled command_id=${u.command_id}`);
              } else {
                console.log(`[computer.commands] batch_seq=${batchSeq}`, JSON.stringify(u));
              }
            }
            this.scheduleFrame(120);
            if (finishedTurn) {
              this.onTurnEnd?.("task.finish");
            }
          });
          return;
        }

        if (ev.type === "error") {
          console.error("[server error]", JSON.stringify(ev.error ?? ev));
          this.onTurnEnd?.("server error");
          return;
        }

        if (typeof ev.delta === "string") {
          process.stdout.write(ev.delta);
        } else if (typeof ev.text === "string") {
          console.log(`[${ev.type}]`, ev.text);
        } else {
          console.log(`[event] ${ev.type}`, JSON.stringify(ev).slice(0, 300));
        }

        if (
          ev.type === "response.done" ||
          ev.type === "turn.completed" ||
          ev.type === "session.completed"
        ) {
          this.onTurnEnd?.(ev.type);
        }
      });
    });

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await new Promise<void>((resolve) => {
      if (pc.iceGatheringState === "complete") return resolve();
      const t = setTimeout(resolve, 2000);
      pc.iceGatheringStateChange.subscribe((s) => {
        if (s === "complete") {
          clearTimeout(t);
          resolve();
        }
      });
    });

    const localSdp = pc.localDescription?.sdp ?? offer.sdp;
    const res = await fetch("https://chatgpt.com/realtime/sd", {
      method: "POST",
      headers,
      body: JSON.stringify({
        session: {
          type: "skydive",
          model: "sd-fast",
          history: {
            id: crypto.randomUUID(),
            number: 1,
            resume: false,
            retention_days: 30,
          },
          state_snapshot: {
            version: 1,
            revision: 0,
            tasks: [],
            files: [],
            items: [],
            next_task_id: 1,
          },
          computer: {
            platform: "macos",
            ...(this.reasoningEffort && this.reasoningEffort !== "default"
              ? { reasoning_effort: this.reasoningEffort }
              : {}),
            command_extensions: ["confirm", "hangup"],
            drawing: {
              supported: [
                "box",
                "clear",
                "fill",
                "label",
                "line",
                "rect",
                "canvas",
                "canvas.list",
                "ink",
                "annotations.clear",
              ],
            },
            previews: ["label_text"],
            timing: {
              sleep_mode: "elapsed_credit",
              client_monotonic: true,
              client_action_freshness: true,
            },
          },
        },
        transport: { type: "webrtc", sdp: localSdp },
      }),
    });

    if (!res.ok) {
      this.close(`HTTP ${res.status}`);
      throw new Error(`POST /realtime/sd failed: ${res.status} ${await res.text()}`);
    }

    const json = (await res.json()) as { transport?: { sdp?: string } };
    if (!json.transport?.sdp) {
      this.close("missing answer SDP");
      throw new Error("Missing transport.sdp in response");
    }

    await pc.setRemoteDescription({ type: "answer", sdp: json.transport.sdp });
    const audioSdpLines = json.transport.sdp
      .split(/\r?\n/)
      .filter((l) => l.startsWith("m=audio") || l.startsWith("a=send") || l.startsWith("a=recv") || l.startsWith("a=inactive"));
    console.log(`[sdp] remote directions:`, audioSdpLines);
    await sessionCreatedPromise;
  }

  getMicStatus() {
    return this.micStreamer.getStatus();
  }

  toggleMic(force?: boolean, pcmFile?: string, target?: string) {
    if (target !== undefined) this.micTarget = target;
    const next = force ?? !this.micStreamer.active;
    if (next && this.audioTrack && this.audioSsrc) {
      this.micStreamer.stop();
      this.micStreamer.start(this.audioTrack, this.audioSsrc, 96, pcmFile, this.micTarget);
      pointerOverlay.setMicState(true);
    } else {
      this.micStreamer.stop();
      pointerOverlay.setMicState(false);
    }
  }

  scheduleFrame(delayMs = 120) {
    if (this.frameDebounceTimer) clearTimeout(this.frameDebounceTimer);
    this.frameDebounceTimer = setTimeout(() => {
      this.frameDebounceTimer = null;
      this.sendCurrentFrame();
    }, delayMs);
  }

  async sendCurrentFrame() {
    if (!this.output || !this.rtpSender || this.frameInFlight) return;
    this.frameInFlight = true;
    try {
      const nalus = await captureNiriFrameH264(this.output.name);
      this.rtpSender?.sendNalus(nalus);
    } catch (e) {
      console.error("[capture] frame error:", e);
    } finally {
      this.frameInFlight = false;
    }
  }

  sendText(prompt: string) {
    if (!this.dc || !this.connected) {
      throw new Error("Session is not connected");
    }
    this.currentTaskId = this.history.createTask(this.sessionId, prompt, "text");
    this.sendCurrentFrame();
    console.log(`[send] input.text.append (task #${this.currentTaskId}): "${prompt}"`);
    this.dc.send(
      JSON.stringify({
        type: "input.text.append",
        event_id: `evt_${Date.now()}`,
        submission_id: crypto.randomUUID(),
        text: prompt,
      })
    );
  }

  waitTurn(timeoutSec: number): Promise<string> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.onTurnEnd = null;
        resolve(`timeout ${timeoutSec}s`);
      }, timeoutSec * 1000);
      this.onTurnEnd = (reason) => {
        clearTimeout(timer);
        this.onTurnEnd = null;
        resolve(reason);
      };
    });
  }

  private stopMedia() {
    if (this.frameTimer) {
      clearInterval(this.frameTimer);
      this.frameTimer = null;
    }
    if (this.frameDebounceTimer) {
      clearTimeout(this.frameDebounceTimer);
      this.frameDebounceTimer = null;
    }
    this.micStreamer.stop();
    this.audioPlayer.stop();
  }

  async close(reason = "manual") {
    releaseAllHeldKeys();
    pointerOverlay.stop();
    this.stopMedia();
    if (this.pc) {
      try {
        const stats = await this.pc.getStats();
        for (const [, raw] of stats) {
          const v = raw as any;
          if (v.type === "inbound-rtp" || v.type === "outbound-rtp") {
            console.log(`[stats] ${v.type} kind=${v.kind} packets=${v.packetsReceived ?? v.packetsSent} bytes=${v.bytesReceived ?? v.bytesSent}`);
          }
        }
      } catch {}
      console.log(`\n[disconnect] Closing WebRTC session (${reason}).`);
      try {
        this.pc.close();
      } catch {}
      this.pc = null;
    }
    this.dc = null;
    this.rtpSender = null;
    this.audioTrack = null;
    this.connected = false;
  }
}

async function main() {
  const args = process.argv.slice(2);
  let timeoutSec = 25;
  let enableMic = false;
  let micTarget: string | undefined;
  let audioFile: string | undefined;
  let effort = "xlow";
  const filtered: string[] = [];

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--timeout" && args[i + 1]) {
      timeoutSec = Number(args[++i]) || 25;
    } else if (args[i] === "--mic") {
      enableMic = true;
    } else if (args[i] === "--mic-target" && args[i + 1]) {
      micTarget = args[++i];
      enableMic = true;
    } else if (args[i] === "--audio-file" && args[i + 1]) {
      audioFile = args[++i];
    } else if (args[i] === "--effort" && args[i + 1]) {
      effort = args[++i]!;
    } else if (args[i] === "--mouse-scale" && args[i + 1]) {
      MOUSE_ABS_SCALE = Number(args[++i]) || 0.5;
    } else {
      filtered.push(args[i]!);
    }
  }

  const session = new SkydiveSession();
  session.reasoningEffort = effort;
  session.micTarget = micTarget;

  process.on("SIGINT", async () => {
    await session.close("SIGINT");
    process.exit(0);
  });

  if (audioFile) {
    await session.connect(false);
    session.toggleMic(true, audioFile);
    const reason = await session.waitTurn(timeoutSec);
    await session.close(reason);
    return;
  }

  // Single-shot mode
  if (filtered.length > 0 && filtered[0] !== "--repl") {
    const prompt = filtered.join(" ");
    await session.connect(enableMic);
    session.sendText(prompt);
    const reason = await session.waitTurn(timeoutSec);
    await session.close(reason);
    return;
  }

  // Interactive REPL (pure Skydive APIs only)
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  console.log(
    "Skydive Niri REPL (公式 Skydive API のみ使用。/mic でマイク切替、/frame、/history、/effort、/disconnect、exit)"
  );
  try {
    while (true) {
      const line = (await rl.question("\nskydive> ")).trim();
    if (!line) continue;
    if (line === "exit" || line === "quit") {
      await session.close("exit");
      break;
    }
    if (line === "/disconnect") {
      await session.close("manual /disconnect");
      continue;
    }
    if (line === "/mic-status") {
      console.log("[mic-status]", session.getMicStatus());
      continue;
    }
    if (line === "/mic-list") {
      const res = spawnSync("pactl", ["list", "short", "sources"], { encoding: "utf8" });
      console.log(res.stdout?.trim() || res.stderr || "No sources found");
      continue;
    }
    if (line === "/mic" || line.startsWith("/mic ")) {
      const target = line.startsWith("/mic ") ? line.slice(5).trim() : undefined;
      if (target) session.micTarget = target;
      if (!session.connected) {
        await session.connect(true);
      } else {
        session.toggleMic(target ? true : undefined, undefined, target);
      }
      continue;
    }
    if (line === "/frame") {
      session.sendCurrentFrame();
      console.log("[frame] Sent current screen frame");
      continue;
    }
    if (line === "/tasks") {
      const rows = session.history.listTasks(10);
      for (const r of rows.reverse()) {
        console.log(`  #${r.id} [${r.state}] (${r.source}) ${r.request}`);
      }
      continue;
    }
    if (line === "/history") {
      const rows = session.history.recent(10);
      for (const r of rows.reverse()) {
        console.log(`  [${new Date(r.created_at).toLocaleTimeString()}] (${r.kind}) ${r.payload.slice(0, 120)}`);
      }
      continue;
    }
    if (line.startsWith("/effort ")) {
      session.reasoningEffort = line.slice(8).trim() || "xlow";
      console.log(`[effort] Set reasoning_effort=${session.reasoningEffort} (次回接続時に反映)`);
      continue;
    }
    try {
      if (!session.connected) {
        await session.connect(enableMic);
      }
      session.sendText(line);
    } catch (err) {
      console.error("Error:", err);
    }
    }
  } catch (err: any) {
    if (err?.code !== "ABORT_ERR" && err?.name !== "AbortError") {
      throw err;
    }
    await session.close("SIGINT");
  }
  rl.close();
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
