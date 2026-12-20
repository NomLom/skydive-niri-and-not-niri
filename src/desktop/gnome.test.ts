import { expect, test } from "bun:test";
import { parseScene } from "../../gnome/scene.js";
import { Drawings } from "./drawing";

test("the GNOME overlay accepts scenes produced by the drawing controller", async () => {
  const drawings = new Drawings({
    drawing: true,
    async render(scene) {
      const json = JSON.stringify(scene);
      expect(parseScene(json)).toEqual(JSON.parse(json));
    },
  }, { width: 640, height: 360 });
  const signal = new AbortController().signal;
  await drawings.execute("canvas", { canvas_id: "a", origin: [5, 5], size: [100, 100] }, signal);
  await drawings.execute("rect", { canvas_id: "a", at: [1, 2], size: [8, 9] }, signal);
  await drawings.execute("platter", { at: [5, 6], text: "続ける" }, signal);
  await drawings.execute("circle", { center: [70, 80], radius: 10 }, signal);
  await drawings.execute("ink", { tool: "selection", gesture: "hold", points: ["1,2"] }, signal);
  await drawings.execute("annotations.clear", {}, signal);
});

test("the GNOME overlay rejects malformed scene data before repaint", () => {
  const shape = { kind: "rect", points: [{ x: 1, y: 2 }, { x: 4, y: 5 }],
    width: 3, stroke: "#ffffff", fill: "#12345678" };
  const scene = { width: 640, height: 360, canvases: [], shapes: [shape] };
  expect(parseScene("{")).toBeNull();
  for (const invalid of [
    null, { ...scene, width: 0 }, { ...scene, canvases: [null] }, { ...scene, shapes: {} },
    ...[null, { ...shape, canvas: "missing" }, { ...shape, stroke: "#zzzzzz" },
      { ...shape, points: [{ x: 0, y: 0 }] }, { ...shape, points: [null, null] },
      { ...shape, kind: "arc", radius: -1 }, { ...shape, kind: "label", text: {} },
    ].map(s => ({ ...scene, shapes: [s] })),
  ]) expect(parseScene(JSON.stringify(invalid))).toBeNull();
});
