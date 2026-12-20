/** Times are milliseconds in the capture provider's monotonic clock domain. */
export type ActivityKind = "pointer" | "keyboard" | "click";
export type Activity =
  | { kind: ActivityKind; at: number; held?: boolean }
  | { kind: "lost" | "restored" | "revoked"; at: number; reason?: string };

export function category(type: string, dragging = false): ActivityKind | undefined {
  if (["click", "left_click", "right_click", "double_click", "drag", "down", "mouse_down"].includes(type) ||
      (type === "move" && dragging)) return "click";
  if (["type", "text", "press", "key", "hold", "hotkey", "spotlight"].includes(type)) return "keyboard";
  if (type === "move" || type === "scroll") return "pointer";
}

export type Level = 0 | 1 | 2 | 3;
export class ControlPolicy {
  // Indexed by AI action class. A key affects subsequent key actions and
  // clicks. A physical pointer move affects click/drag, including held drags.
  private after = { click: -Infinity, keyboard: -Infinity, pointer: -Infinity };
  private held = { click: false, keyboard: false };
  private unavailable = false;
  private revoked = false;
  private lostAt = -Infinity;
  private restoredAt = -Infinity;
  private last = { click: -Infinity, keyboard: -Infinity, pointer: -Infinity };
  constructor(readonly level: Level) {}
  get paused() { return this.unavailable || this.revoked; }
  conflicts(user: ActivityKind, action: ActivityKind | undefined) {
    if (!action || this.level === 0 || this.level === 3) return false;
    return this.level === 1 || action === "click" || user === "click" ||
      (user === "keyboard" && action === "keyboard");
  }
  acceptsFrame(at: number) { return !this.paused && at > this.restoredAt; }
  observe(event: Activity) {
    const { at, kind } = event;
    if (!Number.isFinite(at)) throw Error("Invalid activity timestamp");
    if (kind === "revoked") { this.revoked = true; return; }
    if (kind === "lost") {
      if (at < this.restoredAt) return;
      this.unavailable = true;
      this.lostAt = Math.max(this.lostAt, at);
      return;
    }
    if (kind === "restored") {
      if (!this.unavailable || at < this.lostAt) return;
      this.unavailable = false;
      this.restoredAt = at;
      this.held = { keyboard: false, click: false };
      this.after = { click: at, keyboard: at, pointer: at };
      return;
    }
    if (this.level === 0 || this.level === 3 || this.paused || this.last[kind] > at) return;
    this.last[kind] = at;
    if (kind !== "pointer") this.held[kind] = "held" in event && !!event.held;
    // Unexpected cursor motion is the only takeover signal in Level 1.
    for (const action of ["pointer", "keyboard", "click"] as const) {
      if (this.conflicts(kind, action)) this.after[action] = Math.max(this.after[action], at);
    }
  }
  permits(action: ActivityKind | undefined, captured?: number) {
    if (!action) return true;
    if (this.paused || this.held.click || (this.held.keyboard && action !== "pointer")) return false;
    const limit = this.after[action];
    return limit === -Infinity || (captured != null && captured > limit);
  }
}
