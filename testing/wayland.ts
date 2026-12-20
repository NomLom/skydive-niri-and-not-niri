import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { Desktop } from "../src/desktop/desktop";
import { backendFactory, checkOptions } from "../src/desktop/native";

if (process.env.SDN_TEST_DIR !== process.env.XDG_RUNTIME_DIR || !process.env.SDN_TEST_DIR ||
    process.env.WLR_BACKENDS !== "headless") throw Error("Run via testing/wayland.sh");
const output = process.env.SDN_OUTPUT ?? "HEADLESS-1";
function ipc(query: string) {
  return JSON.parse(execFileSync("swaymsg", ["-rt", query], { encoding: "utf8" }));
}
function target() {
  const tree = ipc("get_tree");
  const workspace = tree.nodes.find((n: any) => n.name === output)?.nodes?.[0];
  const windows = workspace?.nodes || [];
  const human = ipc("get_seats").find((s: any) => s.name === "seat0").focus;
  return windows.length === 2 && windows.find((n: any) => n.id === human) &&
    windows.find((n: any) => n.id !== human);
}
for (let i = 0; !target() && i < 80; i++) await Bun.sleep(30);
assert(target(), "Two tiled test windows required");
function seats() {
  const seats = JSON.parse(execFileSync("swaymsg", ["-rt", "get_seats"], { encoding: "utf8" }));
  return Object.fromEntries(seats.map((s: {name:string;capabilities:number}) => [s.name, s.capabilities]));
}
await Bun.sleep(250);
const overlay = process.env.SDN_TEST_XWAYLAND ? "x11" : "wayland";
if (overlay === "x11") {
  await assert.rejects(checkOptions({ input: "xtest" }), /--input xtest unavailable/);
  await assert.rejects(checkOptions({ capture: "x11" }), /--capture x11 unavailable/);
}
const baseline = seats();
assert.equal(baseline.seat0 & 3, 3);
assert.equal(baseline["sdn-ai"], 0);
for (const capture of ["ext-image-copy", "wlr-screencopy"] as const) {
  const desktop = new Desktop(backendFactory({ capture, input: "multi-seat", overlay }));
  const signal = new AbortController().signal;
  try {
    const d = await desktop.open(signal, () => {});
    assert.equal(desktop.policy.level, 3);
    assert.equal(seats()["sdn-ai"] & 3, 3);
    assert.equal(seats().seat0, baseline.seat0);
    assert.equal(d.name, output);
    assert.deepEqual(d.logical, {width:1280, height:720});
    assert.equal(d.x, output === "HEADLESS-2" ? 1280 : 0);
    assert(d.output && d.seat);
    await desktop.frame(f => assert(f.nalus.some(n => (n[0]! & 31) === 5)));
    const other = target();
    const { x, y, width, height } = other.rect;
    const before: string = readFileSync(process.env.SDN_TEST_DIR + "/" + other.name, "utf8");
    const at = [x - d.x! + width / 2, y - d.y! + height / 2];
    assert.equal((await desktop.execute({type: "click", at}, signal)).status, "succeeded");
    for (let i = 0; i < 30 && ipc("get_seats").find((s: any) => s.name === "sdn-ai").focus !== other.id; i++) await Bun.sleep(15);
    assert.equal(ipc("get_seats").find((s: any) => s.name === "sdn-ai").focus, other.id);
    assert.equal(target().id, other.id, "human seat moved");
    assert.equal((await desktop.execute({type: "press", key: "a"}, signal)).status, "succeeded");
    assert.equal((await desktop.execute({type: "text", text: "あ"}, signal)).status, "succeeded");
    await Bun.sleep(100);
    assert.equal(readFileSync(process.env.SDN_TEST_DIR + "/" + other.name, "utf8"), before + "click\nkey\nunicode\n");
    await desktop.overlay.render({width:1280, height:720, canvases:[], shapes:[]});
    assert.equal(await desktop.overlay.confirm(200, 200, 300, "Continue", signal), "elapsed");
    await desktop.frame(f => assert(f.nalus.length));
  } finally { await desktop.stop(); }
  assert.equal(seats()["sdn-ai"], 0);
}
console.log("Headless Sway capture, independent seats and overlay passed", overlay, output);
