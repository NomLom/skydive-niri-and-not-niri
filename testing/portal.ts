import { NativeClient } from "../src/desktop/native";
import { strict as assert } from "node:assert";
import type { VideoFrame } from "../src/desktop/desktop";

const dir = process.env.SDN_TEST_DIR;
assert(dir && dir === process.env.HOME && process.env.DBUS_SESSION_BUS_ADDRESS?.startsWith("unix:path=" + dir + "/"));
for (const scenario of ["cancel", "explicit", "auto", "eis"]) {
  const client = new NativeClient();
  try {
    const { caps } = await client.request("probe");
    assert(caps.input.includes("libei"));
    const open = client.request("open", { capture: "pipewire", input: "libei",
      activity: "cursor", overlay: "gnome", autoInput: scenario !== "explicit" });
    if (scenario === "cancel") { await assert.rejects(open, /denied/); continue; }
    if (scenario === "explicit") { await assert.rejects(open, /ConnectToEIS/); continue; }
    const {selected} = await open;
    assert.equal(selected.input, scenario === "eis" ? "libei" : "notify");
    assert.equal(selected.activity, "cursor");
    const f = await client.request<VideoFrame>("capture");
    assert(f.nalus.some(n => (n[0]! & 31) === 5));
    if (scenario === "eis") {
      const paused = Promise.withResolvers<void>();
      const resumed = Promise.withResolvers<void>();
      client.observe(e => {
        if (e.kind === "lost") paused.resolve();
        if (e.kind === "restored") resumed.resolve();
      });
      const input = (frame: number | undefined, action: object) => client.request("input", { frame, action });
      await input(f.id, {type: "move", at: {x: 123, y: 234}});
      await input(f.id, {type: "press", keys: [30]});
      const timeout = async () => { await Bun.sleep(1500); throw Error("Expected EIS state change"); };
      await Promise.race([paused.promise, timeout()]);
      await assert.rejects(input(f.id, {type: "click"}), /Stale/);
      await Promise.race([resumed.promise, timeout()]);
      await assert.rejects(input(f.id, {type: "click"}), /Stale/);
      const fresh = await client.request<VideoFrame>("capture");
      await input(fresh.id, {type: "move", at: {x: 400, y: 100}});
      continue;
    }
    const stopped = Promise.withResolvers<string>();
    const moved = Promise.withResolvers<string>();
    client.observe(e => {
      if (e.kind === "pointer") moved.resolve(e.kind);
      else stopped.resolve(e.kind);
    });
    // An early echo of our own motion must not invalidate the click or the next move.
    await client.request("input", { frame: f.id, action: { type: "click", at: { x: 200, y: 150 } } });
    await client.request("input", { frame: f.id, action: { type: "move", at: { x: 123, y: 234 } } });
    assert.equal(await Promise.race([moved.promise, Bun.sleep(400)]), "pointer");
    await assert.rejects(client.request("input", { frame: f.id, action: {type: "click"} }), /Stale/);
    assert.equal(await Promise.race([stopped.promise, Bun.sleep(1200)]), "revoked");
    await assert.rejects(client.request("input"));
  } finally { await client.close(); }
}
console.log("Portal cancellation, explicit EIS failure, region mapping, EIS resume, Notify fallback, cursor takeover, PipeWire and revocation passed");
