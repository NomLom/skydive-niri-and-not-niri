import { setTimeout as delay } from "node:timers/promises";
import { check, identifier, MiB, object, type Fields } from "../protocol";

export type Point = { x: number; y: number };
export type Size = { width: number; height: number };
type Canvas = Point & Size & { id: string; title: string };
type Shape = {
  kind: string; points: Point[]; width: number; stroke: string; fill: string;
  text?: string; size?: number; radius?: number; start?: number; end?: number;
  id?: string; canvas?: string; ink?: string; selected?: boolean;
};
export type Scene = Size & { shapes: Shape[]; canvases: Canvas[] };
type DrawingState = Scene & {
  textBackground?: string;
  cursors?: Record<string, Point>;
  selection?: { canvas?: string; path: Point[] };
};
export interface Renderer {
  readonly drawing: boolean;
  render(scene: Scene): Promise<void>;
}

const palette: Record<string, string> = {
  red: "#ff453a", blue: "#0a84ff", green: "#30d158", pink: "#ff375f", orange: "#ff9f0a",
  yellow: "#ffd60a", purple: "#bf5af2", black: "#000000", white: "#ffffff", gray: "#8e8e93",
  grey: "#8e8e93", cyan: "#64d2ff", teal: "#40c8e0", clear: "#00000000", transparent: "#00000000",
  none: "#00000000", system: "#101522da",
};
const sizes: Record<string, number> = {
  large_title: 34, largeTitle: 34, title1: 28, title2: 22, title3: 20, headline: 17, body: 17,
  callout: 16, subheadline: 15, footnote: 13, caption1: 12, caption2: 11,
};
const pens = ["pen", "pen2", "pen3", "pen4", "pen5", "pen6", "pen7"];
const colors = ["red", "blue", "green", "yellow", "purple", "orange", "pink"];
export const drawingTypes = new Set(["box", "fill", "rect", "line", "circle", "arc", "polyline",
  "platter", "label", "canvas", "canvas.list", "ink", "annotations.clear"]);

export function number(value: unknown, min = -65536, max = 65536): number {
  check(typeof value === "number" && Number.isFinite(value) && value >= min && value <= max, "Invalid drawing number");
  return value;
}
export function point(value: unknown): Point {
  const p = Array.isArray(value) && value.length === 2 ? { x: value[0], y: value[1] } : object(value);
  return { x: number(p.x), y: number(p.y) };
}
function path(value: unknown, min = 1, previous?: Point) {
  check(Array.isArray(value) && value.length >= min && value.length <= 8192, "Invalid drawing path");
  return value.map(p => {
    if (typeof p !== "string") return previous = point(p);
    // Ink.points is [String]. Signed components continue from the last position.
    const match = /^([+-]?(?:\d+\.?\d*|\.\d+)),([+-]?(?:\d+\.?\d*|\.\d+))$/.exec(p);
    check(match, "Invalid ink coordinate");
    function axis(value: string, base?: number) {
      if (!/^[+-]/.test(value)) return number(Number(value));
      check(base != null, "Ink requires an absolute starting point");
      return number(base + Number(value));
    }
    return previous = { x: axis(match[1]!, previous?.x), y: axis(match[2]!, previous?.y) };
  });
}
function color(value: unknown): string {
  check(typeof value === "string", "Invalid color");
  const name = value.toLowerCase();
  const hex = Object.hasOwn(palette, name) ? palette[name]! : name.replace(/^#?/, "#");
  check(/^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/.test(hex), "Invalid color");
  return hex.length <= 5 ? "#" + [...hex.slice(1)].map(c => c + c).join("") : hex;
}
function name(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) ? String(value) : identifier(value);
}
function text(value: unknown) {
  check(typeof value === "string" && value.length > 0 && !value.includes("\0") &&
    Buffer.byteLength(value) <= 8192, "Invalid label");
  return value;
}
export class CanvasLimitError extends Error {}
const MAX_CANVAS_RESULTS = 32;
function canvasPair(value: unknown) {
  check(Array.isArray(value) && value.length === 2 && value.every(Number.isSafeInteger), "Invalid canvas coordinate pair");
  return point(value);
}
function extent(cmd: Fields) {
  const start = point(cmd.origin ?? cmd.from ?? cmd.at ?? cmd);
  if (cmd.to != null) {
    const end = point(cmd.to);
    check(end.x > start.x && end.y > start.y, "Empty rectangle");
    return [start, end] as const;
  }
  const value = cmd.size;
  const size = Array.isArray(value) ? point(value) : {
    x: number(object(value).width, 1), y: number(object(value).height, 1),
  };
  return [start, { x: start.x + number(size.x, 1), y: start.y + number(size.y, 1) }] as const;
}

function shape(kind: string, cmd: Fields): Shape {
  const style = object(cmd.style ?? {});
  const platterText = kind === "platter" && cmd.size == null && cmd.to == null;
  const base = color(style.color ?? cmd.color ?? (kind === "platter" ? "white" : "red"));
  const fill = color(style.fill ?? (kind === "fill" ? base : kind === "platter" ? style.color ?? "#151827dc" : "none"));
  const stroke = platterText ? cmd.color ?? (fill.startsWith("#ffffff") ? "black" : "white")
    : kind === "fill" ? "none" : base;
  const s: Shape = {
    kind, points: [], width: number(style.width ?? 3, 0.01, 256),
    stroke: color(style.stroke ?? stroke), fill,
    id: cmd.drawing_id == null ? undefined : name(cmd.drawing_id),
    canvas: cmd.canvas_id == null ? undefined : name(cmd.canvas_id),
  };
  if (kind === "label" || platterText) {
    s.points = [point(cmd.at ?? cmd.origin ?? cmd)];
    s.text = text(cmd.text ?? cmd.title);
    s.size = number(sizes[String(style.text_style ?? "body")] ?? 17, 1, 160);
  } else if (kind === "line") s.points = [point(cmd.from), point(cmd.to)];
  else if (kind === "polyline") s.points = path(cmd.points, 2);
  else if (kind === "circle" || kind === "arc") {
    s.points = [point(cmd.center ?? cmd.at)];
    s.radius = number(cmd.radius, 0.01);
    s.start = kind === "arc" ? number(cmd.start_degrees) : 0;
    s.end = kind === "arc" ? number(cmd.end_degrees) : 360;
  } else {
    s.points = [...extent(cmd)];
    if (kind === "platter") s.radius = number(cmd.radius ?? 12, 0);
  }
  if (kind === "line" || kind === "polyline")
    check(s.points.some(p => p.x !== s.points[0]!.x || p.y !== s.points[0]!.y), "Empty path");
  return s;
}

function marker(scene: DrawingState, cmd: Fields, canvas: string | undefined, cursorKey: string) {
  const { gesture, points } = cmd;
  check(Array.isArray(points) && points.length <= 2048 && points.every(p => typeof p === "string") &&
    cmd.at == null && cmd.text == null, "Invalid bg path");
  if (gesture !== "move") check(!points.length, "Only bg move takes points");
  if (gesture === "on" || gesture === "off") {
    check(cmd.size == null && cmd.speed == null && (gesture === "on" || cmd.color == null), "Invalid text background options");
    scene.textBackground = gesture === "off" ? undefined : color(cmd.color ?? "system");
    return;
  }

  check(!scene.selection, "Finish the selection first");
  if (cmd.speed != null) number(cmd.speed, 1, 10_000);
  const cursor = scene.cursors?.[cursorKey];
  // Other drawings can be added above a lowered marker, even on another canvas.
  const index = scene.shapes.findIndex(s => s.canvas === canvas && s.ink === "bg");
  const active = scene.shapes[index];
  if (gesture === "down") {
    check(cursor, "Position bg with move before down");
    check(!active, "Background marker already down");
    const id = cmd.drawing_id == null ? undefined : name(cmd.drawing_id);
    if (id) scene.shapes = scene.shapes.filter(s => s.canvas !== canvas || s.id !== id);
    const size = number(cmd.size ?? 4, 0.1, 256);
    scene.shapes.push({ kind: "polyline", canvas, id, ink: "bg", points: [cursor], size, width: size,
      stroke: color(cmd.color ?? "white"), fill: color("none") });
    return;
  }
  check(cmd.color == null && cmd.size == null, "Set marker color and size on bg down");
  if (gesture === "lift") {
    check(active && cmd.speed == null, "Invalid bg lift");
    scene.shapes[index] = { ...active, ink: undefined };
    return;
  }
  check(gesture === "move", "Invalid bg gesture");
  const moved = path(points, 1, cursor);
  scene.cursors = { ...scene.cursors, [cursorKey]: moved.at(-1)! };
  if (active) {
    check(active.points.length + moved.length <= 8192, "Ink path too long");
    scene.shapes[index] = { ...active, points: [...active.points, ...moved] };
  }
}

function ink(scene: DrawingState, cmd: Fields, clipboard: Shape[]): Shape[] {
  const tool = String(cmd.tool ?? (cmd.text != null ? "text1" : "pen"));
  const gesture = String(cmd.gesture ?? "stroke");
  const target = cmd.canvas_id == null ? undefined : name(cmd.canvas_id);
  const here = (s: Shape) => s.canvas === target;
  const cursorKey = JSON.stringify([target, tool]);
  if (tool === "bg") {
    marker(scene, cmd, target, cursorKey);
    return clipboard;
  }
  const cursor = scene.cursors?.[cursorKey];
  if (tool === "selection" && ["copy", "cut", "paste"].includes(gesture)) {
    check(!scene.selection, "Lift the selection before editing");
    const selected = scene.shapes.filter(s => here(s) && s.selected);
    if (gesture !== "paste") {
      check(selected.length, "Nothing selected");
      if (gesture === "cut") scene.shapes = scene.shapes.filter(s => !selected.includes(s));
      return selected;
    }
    check(clipboard.length, "Empty drawing clipboard");
    const origin = clipboard[0]!.points[0]!;
    const dest = Array.isArray(cmd.points) && cmd.points.length ? path(cmd.points, 1, cursor)[0]! : { x: origin.x + 12, y: origin.y + 12 };
    scene.shapes = scene.shapes.map(s => ({ ...s, selected: false }));
    for (const s of clipboard) scene.shapes.push({ ...s, id: undefined, ink: undefined, canvas: target, selected: true,
      points: s.points.map(p => ({ x: p.x + dest.x - origin.x, y: p.y + dest.y - origin.y })) });
    return clipboard;
  }
  if (tool !== "selection") check(!scene.selection, "Finish the selection first");
  const incoming = cmd.points ?? (cmd.at != null ? [cmd.at] : []);
  check(Array.isArray(incoming), "Invalid ink path");
  const points = path(incoming, 0, cursor);
  if (cmd.speed != null) number(cmd.speed, 1, 10_000);
  if (points.length) scene.cursors = { ...scene.cursors, [cursorKey]: points.at(-1)! };
  if (tool === "text1" && !points.length) points.push(cursor ?? { x: scene.width / 5, y: scene.height / 5 });
  if (tool === "selection") {
    check(["stroke", "hold", "lift"].includes(gesture) && cmd.size == null && cmd.color == null &&
      cmd.speed == null, "Invalid selection");
    const pending = scene.selection;
    if (pending) check(pending.canvas === target && gesture !== "stroke", "Overlapping selection");
    if (gesture === "lift") check(pending, "No active selection");
    const polygon = [...pending?.path ?? [], ...points];
    check(polygon.length && polygon.length <= 8192, "Invalid selection path");
    if (gesture === "hold") {
      scene.selection = { canvas: target, path: polygon };
      return clipboard;
    }
    scene.selection = undefined;
    const xs = polygon.map(p => p.x), ys = polygon.map(p => p.y);
    const left = Math.min(...xs), right = Math.max(...xs), top = Math.min(...ys), bottom = Math.max(...ys);
    function contains(p: Point) {
      if (p.x < left || p.x > right || p.y < top || p.y > bottom) return false;
      if (polygon.length < 3) return true;
      let inside = false;
      for (let j = 0, k = polygon.length - 1; j < polygon.length; k = j++) {
        const a = polygon[j]!, b = polygon[k]!;
        if ((a.y > p.y) !== (b.y > p.y) &&
            p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x) inside = !inside;
      }
      return inside;
    }
    scene.shapes = scene.shapes.map(s => ({ ...s, selected: here(s) && s.points.some(contains) }));
    return clipboard;
  }
  const i = pens.indexOf(tool);
  check(i >= 0 || ["eraser", "text1"].includes(tool), "Unknown ink tool");
  check(["stroke", "hold", "lift"].includes(gesture), "Invalid ink gesture");
  const last = scene.shapes.at(-1);
  if (gesture === "lift" || (gesture === "hold" && last?.ink === tool && here(last))) {
    check(last && here(last) && last.ink === tool, "Missing ink path");
    const combined = [...last.points, ...points];
    check(combined.length <= 8192, "Ink path too long");
    scene.shapes[scene.shapes.length - 1] = { ...last, points: combined, ink: gesture === "lift" ? undefined : tool };
    return clipboard;
  }
  const label = tool === "text1";
  check(points.length > 0 && (!label || points.length === 1), "Invalid ink path");
  const size = number(cmd.size ?? (label ? 20 : tool === "eraser" ? 24 : 4), 0.1, 256);
  scene.shapes.push({
    kind: label ? "label" : tool === "eraser" ? "eraser" : "polyline", points,
    width: size, size, text: label ? text(cmd.text) : undefined, canvas: target,
    id: cmd.drawing_id == null ? undefined : name(cmd.drawing_id),
    stroke: color(cmd.color ?? colors[i] ?? "white"), fill: label && scene.textBackground || color("none"),
    ink: gesture === "hold" ? tool : undefined,
  });
  return clipboard;
}

// Keep previews separate from committed drawings. The renderer receives complete
// scenes so replacing a preview cannot accumulate strokes or erase old content.
export class Drawings {
  private closed = new Set<string>();
  private scene: DrawingState;
  private clipboard: Shape[] = [];
  private preview?: { id: string; command: Fields };
  constructor(private renderer: Renderer, size: Size) {
    this.scene = { ...size, canvases: [], shapes: [] };
  }
  private async paint({ width, height, canvases, shapes, selection }: DrawingState) {
    check(this.renderer.drawing, "Drawing UI unavailable");
    const scene: Scene = { width, height, canvases, shapes };
    if (selection) {
      const guide: Shape = { kind: "polyline", points: selection.path, canvas: selection.canvas,
        width: 2, stroke: "#64d2ff", fill: "#64d2ff20" };
      scene.shapes = [...shapes, guide];
    }
    check(scene.shapes.length <= 1024 && Buffer.byteLength(JSON.stringify(scene)) <= MiB,
      "Drawing capacity exceeded");
    await this.renderer.render(scene);
  }
  private async animateInk(scene: DrawingState, shapeIndex: number, speed: number, signal: AbortSignal) {
    const mark = scene.shapes[shapeIndex];
    if (!mark || mark.text || mark.points.length < 2) return;
    const points = mark.points;
    const previous = this.scene.shapes[shapeIndex];
    const start = previous?.ink && previous.points[0] === points[0] ? previous.points.length - 1 : 0;
    const lengths = [0];
    for (let i = start + 1; i < points.length; i++) {
      const a = points[i - 1]!, b = points[i]!;
      lengths.push(lengths.at(-1)! + Math.hypot(b.x - a.x, b.y - a.y));
    }
    const length = lengths.at(-1)!;
    const duration = Math.min(5000, length * 1000 / speed);
    const begin = performance.now();
    let index = 1;
    for (let elapsed = 0; elapsed < duration; elapsed = performance.now() - begin) {
      signal.throwIfAborted();
      const distance = length * elapsed / duration;
      while (index < lengths.length && lengths[index]! <= distance) index++;
      if (index >= lengths.length) break;
      const a = points[start + index - 1]!, b = points[start + index]!;
      const fraction = (distance - lengths[index - 1]!) / (lengths[index]! - lengths[index - 1]!);
      const partial = points.slice(0, start + index);
      partial.push({ x: a.x + (b.x - a.x) * fraction, y: a.y + (b.y - a.y) * fraction });
      await this.paint({ ...scene, shapes: scene.shapes.with(shapeIndex, { ...mark, points: partial }) });
      await delay(Math.min(33, duration - elapsed), undefined, { signal });
    }
  }
  async discardAll() {
    if (this.preview) await this.discard(this.preview.id);
  }
  async discard(id: string) {
    if (this.preview?.id !== id) return;
    this.preview = undefined;
    await this.paint(this.scene);
  }
  async update(id: string, u: Fields) {
    if (u.op === "begin") {
      const preview = object(u.preview ?? {});
      const type = String(u.command_type ?? preview.type ?? (preview.at ? "label" : "")).replace(/^computer\./, "");
      if (type !== "label" && type !== "ink") return;
      check(!this.preview || this.preview.id === id, "Overlapping drawing previews");
      this.preview = { id, command: { ...preview, type } };
    }
    if (this.preview?.id !== id) return;
    const cmd = this.preview.command;
    if (typeof u.append === "string") cmd.text = text(String(cmd.text ?? "") + u.append);
    else if (Array.isArray(u.append)) {
      const prior = Array.isArray(cmd.points) ? cmd.points : [];
      check(prior.length + u.append.length <= 8192, "Ink preview too long");
      cmd.points = [...prior, ...u.append];
    }
    const draft = this.previewScene();
    if (draft !== this.scene) await this.paint(draft);
  }
  private previewScene(): DrawingState {
    const cmd = this.preview?.command;
    if (!cmd || (!cmd.text && !(cmd.type === "ink" && Array.isArray(cmd.points) && cmd.points.length)))
      return this.scene;
    const draft = { ...this.scene, shapes: [...this.scene.shapes] };
    if (cmd.type === "label") draft.shapes.push(shape("label", cmd));
    else ink(draft, cmd, this.clipboard);
    return draft;
  }
  async execute(kind: string, cmd: Fields, signal: AbortSignal) {
    check(this.renderer.drawing, "Drawing UI unavailable");
    if (kind === "canvas.list") {
      if (this.scene.canvases.length + this.closed.size > MAX_CANVAS_RESULTS)
        throw new CanvasLimitError("Canvas list exceeds 32 entries");
      return { canvases: [
        ...this.scene.canvases.map(c => ({ canvas_id: c.id, status: "open" })),
        ...Array.from(this.closed, canvas_id => ({ canvas_id, status: "closed" })),
      ] };
    }
    const next = { ...this.scene, shapes: [...this.scene.shapes], canvases: [...this.scene.canvases] };
    let clipboard = this.clipboard;
    const id = cmd.drawing_id == null ? undefined : name(cmd.drawing_id);
    const canvas = cmd.canvas_id == null ? undefined : name(cmd.canvas_id);
    const match = (s: Shape) => s.canvas === canvas && s.id === id;
    if (kind === "canvas") {
      check(typeof cmd.canvas_id === "string" && canvas && !/\p{White_Space}/u.test(canvas), "Invalid canvas ID");
      const origin = canvasPair(cmd.origin), size = canvasPair(cmd.size);
      const panel = { ...origin, id: canvas, title: text(cmd.title ?? "Canvas"),
        width: number(size.x, 1), height: number(size.y, 1) };
      next.canvases = next.canvases.filter(c => c.id !== canvas);
      next.canvases.push(panel);
    } else if (kind === "annotations.clear") {
      next.shapes = [];
      next.textBackground = undefined;
      next.cursors = {};
      next.selection = undefined;
      next.canvases = [];
      clipboard = [];
    } else {
      if (canvas) check(next.canvases.some(c => c.id === canvas), "Unknown canvas");
      // A marker replaces a named drawing only when down starts a new stroke.
      const keepDrawing = kind === "ink" && (cmd.tool === "bg" || cmd.gesture === "hold" || cmd.gesture === "lift");
      if (id && !keepDrawing) next.shapes = next.shapes.filter(s => !match(s));
      if (kind === "ink") clipboard = ink(next, cmd, clipboard);
      else {
        const mark = shape(kind, cmd);
        const bounds = next.canvases.find(c => c.id === canvas) ?? next;
        check(mark.points.every(p => p.x >= 0 && p.x <= bounds.width && p.y >= 0 && p.y <= bounds.height),
          "Drawing outside picture");
        if (kind === "arc" || kind === "circle")
          check(mark.radius! <= Math.max(bounds.width, bounds.height), "Radius exceeds picture");
        next.shapes.push(mark);
      }
    }
    signal.throwIfAborted();
    const animatedIndex = kind === "ink" && cmd.speed != null && cmd.tool !== "selection"
      ? next.shapes.findLastIndex((s, i) => s !== this.scene.shapes[i]) : -1;
    try {
      if (animatedIndex >= 0) await this.animateInk(next, animatedIndex, number(cmd.speed, 1, 10000), signal);
      signal.throwIfAborted();
      await this.paint(next);
      signal.throwIfAborted();
    } catch (error) {
      if ((animatedIndex >= 0 || signal.aborted) && this.renderer.drawing)
        await this.paint(kind === "annotations.clear" ? this.previewScene() : this.scene);
      throw error;
    }
    if (kind === "annotations.clear") {
      this.preview = undefined;
      for (const canvas of this.scene.canvases) this.closed.add(canvas.id);
      // Keep one list's worth of recently closed canvases after a clear.
      while (this.closed.size > MAX_CANVAS_RESULTS) this.closed.delete(this.closed.values().next().value!);
    }
    if (kind === "canvas" && canvas) this.closed.delete(canvas);
    this.scene = next;
    this.clipboard = clipboard;
  }
}
