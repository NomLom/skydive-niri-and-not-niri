import { readSync, writeSync } from "node:fs";

const mode = process.argv[2];
const caps = { capture: ["pipewire", "drm"], input: ["libei", "notify", "uinput"],
  overlay: ["wayland"], activity: ["evdev", "cursor", "none"] };
const size = { width: 1280, height: 720 };
let captured = 99;
let held = false;
let pending: Buffer | undefined;
function handle(line: string) {
  const request = JSON.parse(line);
  const { id, op, generation } = request;
  const send = (o: object) => console.log(JSON.stringify({ id, generation, ...o }));
  if (op === "probe") return send({ caps });
  if (op === "open") {
    if (mode === "denied" && request.input === "libei") return send({ error: "Portal cancelled" });
    if (mode === "unsupported" && request.input === "libei") return send({ error: "No EIS", unsupported: "input" });
    return send({ display: { name: request.input, logical: size, picture: size }, selected: request });
  }
  if (op === "capture") {
    const packet = Buffer.alloc(38);
    packet.write("SDN1");
    packet.writeUInt32LE(id, 4);
    packet.writeUInt32LE(6, 8);
    packet.writeUInt32LE(generation - 1, 12);
    packet.writeDoubleLE(10, 16);
    packet.writeDoubleLE(Date.now() + 2208988800000, 24);
    packet.set([0, 0, 0, 1, 0x65, 0x80], 32);
    writeSync(3, packet);
    packet.writeUInt32LE(generation, 12);
    packet.writeDoubleLE(captured++, 16);
    writeSync(3, packet.subarray(0, 13));
    pending = packet.subarray(13);
    send({ kind: "pointer", at: 100, id: 0 });
    return;
  }
  if (op === "input") held = request.action.type === "down";
  if (op === "release") {
    held = false;
    if (pending) { writeSync(3, pending); pending = undefined; }
  }
  if (op === "die") process.exit(1);
  send({ held });
  if (op === "close") process.exit(0);
}

let line = "";
const buffer = Buffer.alloc(4096);
for (;;) {
  let length = 0;
  try { length = readSync(0, buffer); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EAGAIN") throw err;
    await Bun.sleep(1);
    continue;
  }
  if (!length) break;
  line += buffer.toString("utf8", 0, length);
  const parts = line.split("\n");
  line = parts.pop()!;
  for (const part of parts) handle(part);
}
