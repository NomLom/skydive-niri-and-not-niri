import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { gunzipSync } from "node:zlib";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HistorySync, archivePages, historyPage, retryRestore } from "./history-sync";
import { emptyUpdate } from "./history-sync.fixtures";
import { decode, KiB, MiB, type Fields } from "./protocol";

let db: Database;
let sync: HistorySync;

beforeEach(() => {
  db = new Database(":memory:");
  sync = new HistorySync(db, "account");
  sync.confirm();
});
afterEach(() => db.close());

function replies(ev: Fields, from = sync) {
  return [...from.handle(ev)].map(decode);
}
function apply(change: Fields, from = sync) {
  const update = { ...emptyUpdate, base_revision: from.revision, next_task_id: 2, ...change };
  return replies({ type: "memory.update", update }, from)[0]!;
}
function chunk(id: string, data: Buffer, index: number, count = 2) {
  return replies({ type: "memory.update", chunk: { update_id: id, index, count, data: data.toString("base64") } });
}
const task = { id: 1, title: "First", request: "first", source: "typed", state: "active", hidden: false, created: 1 };
const itemFields = { id: "session1/window0/item000001", revision: 1, created: Math.floor(Date.now() / 1000),
  expires_at: 4_000_000_000, task_ids: [] };
const item = { ...itemFields, kind: "user_text", text: "hello" };
const file = { id: "f", revision: 1, owner_task_id: 1, ciphertext: "opaque", referenced_task_ids: [] };
const mutation = { ...emptyUpdate, upsert_tasks: [task], upsert_files: [file], upsert_items: [item], next_task_id: 2 };
const blobId = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"; // SHA-256("abc")
const readBlob = { type: "memory.attachment.request", transfer_id: "read", attachment_id: blobId };
function withAttachment(size: number, attachmentId = blobId, id = item.id) {
  return { upsert_files: [{ ...file, id: "cite", owner_task_id: null, referenced_item_ids: [id] }],
    upsert_items: [{ ...itemFields, id, kind: "observation",
      attachments: [{ id: attachmentId, media_type: "image/jpeg", byte_count: size }] }] };
}

describe("revisioned memory", () => {
  function rejectDirectAndChunked(update: Fields) {
    const rejected = { outcome: "rejected", revision: 0, reason: "storage_failure" };
    expect(replies({ type: "memory.update", update })[0]).toMatchObject(rejected);
    const raw = Buffer.from(JSON.stringify(update));
    expect(chunk("u1", raw.subarray(0, 20), 0)).toEqual([]);
    expect(chunk("u1", raw.subarray(20), 1)[0]).toMatchObject(rejected);
    expect(sync.incomplete).toBeFalse();
  }

  test("task and file operations and the task counter are required even for empty edits", () => {
    rejectDirectAndChunked({ update_id: "u1", base_revision: 0 });
    for (const name of ["upsert_tasks", "delete_task_ids", "upsert_files", "delete_file_ids", "next_task_id"]) {
      for (const missing of [undefined, null]) rejectDirectAndChunked({ ...emptyUpdate, [name]: missing });
    }
    for (const name of ["upsert_items", "delete_item_ids", "origin_event_id"])
      rejectDirectAndChunked({ ...emptyUpdate, [name]: 1 });
    expect(apply({ upsert_items: null, delete_item_ids: null, origin_event_id: null }).outcome).toBe("committed");
    expect(apply({ update_id: "u2", origin_event_id: "event" }).outcome).toBe("committed");
  });

  test("task upserts validate required fields, enums and optional metadata", () => {
    rejectDirectAndChunked({ ...mutation, upsert_tasks: [{ id: 1 }] });
    const write = (fields: Fields) => apply({ upsert_tasks: [{ ...task, ...fields }] });
    for (const field of Object.keys(task))
      expect(write({ [field]: undefined })).toMatchObject({ outcome: "rejected", revision: 0 });
    for (const fields of [
      { id: 1.5 }, { title: null }, { request: true }, { source: "spoken" }, { state: "dismissed" },
      { hidden: 0 }, { created: Infinity }, { changed: "1" }, { activated: NaN }, { deactivated: -Infinity },
      { last_accessed: false }, { reason: {} }, { submission_id: 0 }, { origin_item_id: [] },
    ]) expect(write(fields)).toMatchObject({ outcome: "rejected", revision: 0 });
    expect(sync.tasks).toEqual([]);
    expect(write({ source: "spoken_summary", state: "queued", hidden: true, created: 1.25, changed: 2,
      activated: null, deactivated: null, last_accessed: 2, reason: null, submission_id: "s", origin_item_id: item.id })
      .outcome).toBe("committed");
    expect(apply({ update_id: "u2", upsert_tasks: [{ ...task, state: "done" }] }).outcome).toBe("committed");
  });

  test("malformed files in direct and chunked edits never change tasks or request blobs", () => {
    const media = withAttachment(3);
    for (const fields of [
      { id: "" }, { revision: 0 }, { ciphertext: undefined }, { ciphertext: "" }, { ciphertext: true },
      { referenced_task_ids: undefined }, { referenced_task_ids: null }, { referenced_item_ids: "invalid" },
      { owner_task_id: "1" },
    ]) {
      rejectDirectAndChunked({ ...mutation, ...media, upsert_files: [{ ...media.upsert_files[0], ...fields }] });
    }
    expect(sync.tasks).toEqual([]);
    expect(storedState()).toMatchObject({ revision: 0, tasks: [], files: [], items: [] });
    expect(apply({ ...mutation, upsert_files: [{ ...file, referenced_item_ids: null }],
      upsert_items: [{ ...item, attachments: null }] }).outcome).toBe("committed");
    expect(new HistorySync(db, "account").revision).toBe(1);
  });

  test("unmodified task and file rows from older snapshots can still be restored and retained", () => {
    const legacy = { ...storedState(), next_task_id: 2, tasks: [{ id: 1 }], files: [{ id: "f", revision: 1 }] };
    db.run("UPDATE sync_state SET snapshot=?", [JSON.stringify(legacy)]);
    const resumed = new HistorySync(db, "account");
    resumed.confirm();
    expect(apply({ upsert_items: [item] }, resumed).outcome).toBe("committed");
    expect(storedState()).toMatchObject({ tasks: legacy.tasks, files: legacy.files, items: [item] });
  });

  test("item dates, task IDs and signed 64-bit namespaces are checked on upsert", () => {
    for (const fields of [
      { created: undefined }, { created: NaN }, { created: -Infinity }, { expires_at: undefined },
      { expires_at: Infinity }, { expires_at: item.created - 1 }, { task_ids: undefined }, { task_ids: null },
      { task_ids: [1, 1] }, { task_ids: [0] }, { task_ids: [-1] }, { task_ids: [0.5] }, { task_ids: ["1"] },
      { id: "session9223372036854775808/window0/item000001" },
      { id: "session1/window9223372036854775808/item000001" },
    ]) {
      expect(apply({ ...mutation, upsert_items: [{ ...item, ...fields }] }))
        .toMatchObject({ outcome: "rejected", revision: 0 });
    }
    expect(sync.tasks).toEqual([]);
    expect(apply({ upsert_items: [{ ...item, id: "session9223372036854775807/window9223372036854775807/item000001",
      expires_at: item.created, task_ids: [1, 2] }] }).outcome).toBe("committed");
  });

  test("item kinds require their corresponding text or sealed body", () => {
    const sealed = ["assistant_text", "reasoning", "command", "command_result", "image_header", "system_prompt"];
    const cite = (items: Fields[]) => apply({ upsert_items: items, upsert_files: [
      { ...file, owner_task_id: null, referenced_item_ids: items.map(i => i.id) },
    ] });
    for (const body of [
      { kind: "unknown", ciphertext: "opaque" }, { kind: "user_text" }, { kind: "user_text", text: 0 },
      { kind: "user_text", text: "", ciphertext: "opaque" }, { kind: "observation", text: "" },
      { kind: "observation", ciphertext: "" }, { kind: "observation", ciphertext: true },
      ...sealed.flatMap(kind => [{ kind }, { kind, ciphertext: "" }, { kind, ciphertext: "opaque", text: "" }]),
    ]) {
      expect(cite([{ ...itemFields, ...body }])).toMatchObject({ outcome: "rejected", revision: 0 });
    }
    const bodies = [{ kind: "user_text", text: "" }, { kind: "observation" },
      { kind: "observation", ciphertext: "opaque" }, ...sealed.map(kind => ({ kind, ciphertext: "opaque" }))];
    expect(cite(bodies.map((body, i) => ({ ...itemFields, id: "session1/window0/item00000" + (i + 1), ...body })))
      .outcome).toBe("committed");
  });

  test("only observations can attach one image and one audio blob with distinct IDs", () => {
    const image = { id: "a".repeat(64), media_type: "image/jpeg", byte_count: 1 };
    const audio = { ...image, id: "b".repeat(64), media_type: "audio/wav" };
    const attach = (attachments: Fields[], row: Fields = { ...itemFields, kind: "observation" }) =>
      apply({ ...withAttachment(1), upsert_items: [{ ...row, attachments }] });
    expect(attach([image], item).outcome).toBe("rejected");
    expect(attach([image, { ...image, id: audio.id }]).outcome).toBe("rejected");
    expect(attach([image, { ...audio, id: image.id }]).outcome).toBe("rejected");
    expect(attach([image, audio, { ...image, id: "c".repeat(64) }]).outcome).toBe("rejected");
    expect(attach([image, audio]).type).toBe("memory.attachment.request");
  });

  test("restart persists all collections independently of legacy logs", () => {
    const dir = mkdtempSync(join(tmpdir(), "skydive-sync-test-"));
    const filePath = join(dir, "state.db");
    try {
      const db1 = new Database(filePath);
      const first = new HistorySync(db1, "account");
      first.confirm();
      expect(apply(mutation, first)).toMatchObject({ type: "memory.updated", outcome: "committed", revision: 1 });
      db1.close();
      const db2 = new Database(filePath);
      const resumed = new HistorySync(db2, "account");
      expect(resumed.bootstrap()).toMatchObject({
        history: { id: first.history.id, number: 1, resume: true },
        state_snapshot: { revision: 1, last_update_id: "u1", tasks: [task], files: [file], items: [item], next_task_id: 2 },
      });
      resumed.confirm();
      expect(apply(mutation, resumed)).toMatchObject({ outcome: "committed", revision: 1 });
      expect(apply({ update_id: "u2", delete_file_ids: ["f"], delete_task_ids: [1], delete_item_ids: [item.id] }, resumed))
        .toMatchObject({ revision: 2 });
      expect(new HistorySync(db2, "account").bootstrap().state_snapshot).toMatchObject({ tasks: [], files: [], items: [] });
      db2.close();
    } finally { rmSync(dir, { recursive: true }); }
  });

  test("revision mismatch and ID reuse do not mutate state", () => {
    expect(apply({ base_revision: 3 })).toMatchObject({ outcome: "rejected", reason: "revision_conflict", revision: 0 });
    apply(mutation);
    expect(apply(mutation)).toMatchObject({ outcome: "committed", revision: 1 });
    expect(apply({ ...mutation, next_task_id: 9 })).toMatchObject({ outcome: "rejected", reason: "revision_conflict" });
    expect(sync.revision).toBe(1);
  });

  test("retry digests preserve array order and arbitrary nested keys across restarts", () => {
    const metadata = { ["__proto__"]: "first", constructor: 2, nested: [{ a: 1, b: 2 }, { c: 3 }] };
    const update = { ...mutation, upsert_tasks: [{ ...task, metadata }] };
    expect(apply(update).outcome).toBe("committed");
    const receipt = db.query("SELECT last_update,last_digest FROM sync_state").get();
    expect(receipt).toEqual({ last_update: null, last_digest: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const resumed = new HistorySync(db, "account");
    resumed.confirm();
    const reordered = { nested: [{ b: 2, a: 1 }, { c: 3 }], constructor: 2, ["__proto__"]: "first" };
    const retry = (fields: Fields) => replies({ type: "memory.update", update: {
      next_task_id: 2, upsert_items: [item], upsert_files: [file], upsert_tasks: [{ metadata: fields, ...task }],
      delete_file_ids: [], delete_task_ids: [], update_id: "u1", base_revision: 0,
    } }, resumed)[0]!;
    expect(retry(reordered)).toMatchObject({ outcome: "committed", revision: 1 });
    expect(retry({ ...reordered, ["__proto__"]: "second" }).reason).toBe("revision_conflict");
    expect(retry({ ...reordered, nested: [...reordered.nested].reverse() }).reason).toBe("revision_conflict");
  });

  test("confirmation migrates a legacy receipt and prunes expired text without losing replay detection", () => {
    const update = { ...emptyUpdate, update_id: "legacy",
      upsert_items: [{ ...item, text: "expired plaintext", expires_at: item.created }] };
    expect(apply(update).outcome).toBe("committed");
    db.exec("ALTER TABLE sync_state DROP COLUMN last_digest");
    db.run("UPDATE sync_state SET last_update=?", [JSON.stringify(update)]);
    const row = () => db.query("SELECT * FROM sync_state").get();
    const resumed = new HistorySync(db, "account");
    expect(row()).toMatchObject({ last_update: JSON.stringify(update) });
    resumed.confirm();
    expect(row()).toMatchObject({ last_update: null, last_digest: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(JSON.stringify(row())).not.toContain("expired plaintext");
    const again = new HistorySync(db, "account");
    again.confirm();
    expect(apply(update, again)).toMatchObject({ outcome: "committed", revision: 1 });
    expect(apply({ ...update, upsert_items: [item] }, again).reason).toBe("revision_conflict");
    expect(storedState().items).toEqual([]);
  });

  test("writer conflict and failed startup do not replace a committed history", () => {
    const other = new HistorySync(db, "account");
    other.confirm();
    const attempt = new HistorySync(db, "account", true);
    expect(attempt.history.id).not.toBe(sync.history.id);
    expect(new HistorySync(db, "account").history.id).toBe(sync.history.id);
    expect(apply(mutation, other).outcome).toBe("committed");
    expect(apply({ update_id: "race" })).toMatchObject({ outcome: "rejected", reason: "revision_conflict" });
    expect(() => attempt.confirm()).toThrow();
    expect(new HistorySync(db, "different").revision).toBe(0);
    const fresh = new HistorySync(db, "account", true);
    fresh.confirm();
    expect(fresh.history.number).toBe(2);
    expect(new HistorySync(db, "account").revision).toBe(0);
  });

  test("chunked mutation applies only once, after its last fragment", () => {
    const raw = Buffer.from(JSON.stringify(mutation));
    expect(chunk("u1", raw.subarray(0, 20), 0)).toEqual([]);
    expect(sync.revision).toBe(0);
    expect(sync.incomplete).toBeTrue();
    expect(chunk("u1", raw.subarray(20), 1)[0]).toMatchObject({ outcome: "committed", revision: 1 });
    expect(sync.incomplete).toBeFalse();
    expect(sync.tasks).toEqual([task]);
  });

  test("wrong order, sizes, IDs and ambiguous bodies fail closed", () => {
    const data = Buffer.from(JSON.stringify(mutation));
    expect(chunk("u1", data, 1)[0]?.outcome).toBe("rejected");
    expect(chunk("u1", Buffer.alloc(32769), 0)[0]?.outcome).toBe("rejected");
    expect(chunk("u1", data, 0, 257)[0]?.outcome).toBe("rejected");
    expect(chunk("other", data, 0, 1)[0]?.outcome).toBe("rejected");
    expect(replies({ type: "memory.update", update: mutation, chunk: {} })[0]?.outcome).toBe("rejected");
    expect(chunk("u1", data, 0)).toEqual([]);
    expect(() => chunk("u2", data, 1)).toThrow("Interleaved");
    expect(sync.revision).toBe(0);
  });

  test("invalid operations and excessive manifests are rejected", () => {
    expect(apply({ upsert_tasks: [task], delete_task_ids: [1] }).outcome).toBe("rejected");
    expect(apply(withAttachment(8 * MiB + 1)).outcome).toBe("rejected");
    const items = Array.from({ length: 5 }, (_, i) => ({
      ...itemFields, id: "session1/window0/item00000" + (i + 1), kind: "observation",
      attachments: [{ id: String(i).repeat(64), media_type: "audio/wav", byte_count: 8 * MiB }],
    }));
    expect(apply({ upsert_items: items, upsert_files: [
      { ...file, owner_task_id: null, referenced_item_ids: items.map(row => row.id) },
    ] }).outcome).toBe("rejected");
    expect(sync.revision).toBe(0);
  });
});

describe("history transfers", () => {
  const piece = ({ transfer_id, attachment_id }: Fields, bytes: Buffer, index = 0, count = 1) => ({
    type: "memory.attachment.chunk", index, count, data: bytes.toString("base64"),
    transfer_id, attachment_id,
  });

  test("only 64 lowercase hex digits can identify an incoming attachment", () => {
    for (const id of [blobId.slice(1), blobId + "0", blobId.toUpperCase(), "g" + blobId.slice(1)]) {
      expect(apply(withAttachment(3, id))).toMatchObject({ outcome: "rejected", revision: 0 });
      expect(sync.incomplete).toBeFalse();
    }
  });

  test("a same-size digest mismatch rolls back all attachments in the update", () => {
    const update = withAttachment(3);
    update.upsert_items[0]!.attachments.push({ id: "0".repeat(64), media_type: "audio/wav", byte_count: 3 });
    const first = apply(update);
    const second = replies(piece(first, Buffer.from("abc")))[0]!;
    expect(second.type).toBe("memory.attachment.request");
    expect(replies(piece(second, Buffer.from("xyz")))[0]).toMatchObject({
      outcome: "rejected", reason: "storage_failure", revision: 0,
    });
    expect(sync.incomplete).toBeFalse();
    expect(db.query("SELECT 1 FROM sync_attachments").get()).toBeNull();
    expect(new HistorySync(db, "account").revision).toBe(0);
    saveBlob();
  });

  test("the archive refuses a saved blob with same-length corruption", () => {
    saveBlob();
    const reader = new HistorySync(db, "account");
    db.run("UPDATE sync_attachments SET bytes=? WHERE id=?", [Buffer.from("abd"), blobId]);
    expect(replies(readBlob, reader)[0]).toMatchObject({ ...readBlob, type: "memory.attachment.unavailable" });
  });

  test("restoring a citation downloads the retired blob again and preserves the original archive", () => {
    saveBlob();
    const resumed = new HistorySync(db, "account");
    resumed.confirm();
    const { upsert_files, upsert_items } = withAttachment(3);
    const cite = upsert_files[0]!;
    const uncite = (revision: number) => apply({ update_id: "u" + revision,
      upsert_files: [{ ...cite, revision, referenced_item_ids: [] }] }, resumed);
    const live = () => replies(readBlob, new HistorySync(db, "account"))[0]!;
    expect(uncite(2)).toMatchObject({ outcome: "committed", revision: 2 });
    expect(live().type).toBe("memory.attachment.unavailable");

    const restore = { update_id: "u3", upsert_files: [{ ...cite, revision: 3 }], upsert_items };
    const request = apply(restore, resumed);
    expect(request).toMatchObject({ type: "memory.attachment.request", update_id: "u3", attachment_id: blobId });
    expect(replies(readBlob, resumed)[0]?.data).toBe("YWJj");
    expect(replies(piece(request, Buffer.from("abd")), resumed)[0]).toMatchObject({ outcome: "rejected", revision: 2 });
    expect(storedState().items).toEqual([]);
    const retry = apply(restore, resumed);
    expect(replies(piece(retry, Buffer.from("abc")), resumed)[0]).toMatchObject({ outcome: "committed", revision: 3 });
    expect(live().data).toBe("YWJj");

    // Damage only the second copy so a second retirement cannot silently replace the first.
    db.run("UPDATE sync_attachments SET bytes=? WHERE id=?", [Buffer.from("abd"), blobId]);
    expect(live().type).toBe("memory.attachment.unavailable");
    expect(replies(readBlob, resumed)[0]?.data).toBe("YWJj");
    expect(uncite(4)).toMatchObject({ outcome: "committed", revision: 4 });
    expect(db.query("SELECT 1 FROM sync_attachments").get()).toBeNull();
    expect(replies(readBlob, resumed)[0]?.data).toBe("YWJj");
  });

  const source = withAttachment(3).upsert_items[0]!;
  const release = { ...itemFields, kind: "observation", revision: 2 };
  const target = { ...source, id: "session1/window0/item000002" };
  const move = { update_id: "move", upsert_items: [release, target],
    upsert_files: [{ ...file, owner_task_id: null, referenced_item_ids: [target.id] }] };

  test("moving an attachment to a later upsert downloads it again and preserves the frozen archive", () => {
    saveBlob();
    const resumed = new HistorySync(db, "account");
    resumed.confirm();
    const request = apply(move, resumed);
    expect(request).toMatchObject({ type: "memory.attachment.request", attachment_id: blobId, update_id: "move" });
    expect(storedState().items).toEqual([source]);
    expect(replies(piece(request, Buffer.from("abc")), resumed)[0]).toMatchObject({ outcome: "committed", revision: 2 });
    expect(storedState().items).toEqual([release, target]);
    expect(replies(readBlob, new HistorySync(db, "account"))[0]?.data).toBe("YWJj");
    db.run("DELETE FROM sync_attachments WHERE id=?", [blobId]);
    expect(resumed.bootstrap().state_snapshot).toMatchObject({ revision: 1, items: [source] });
    expect(replies(readBlob, resumed)[0]?.data).toBe("YWJj");
  });

  test("failed attachment moves retain the original owner and bytes", () => {
    saveBlob();
    const before = storedState();
    const attempt = (bytes: string) => {
      const request = apply(move);
      expect(request.type).toBe("memory.attachment.request");
      expect(replies(piece(request, Buffer.from(bytes)))[0]).toMatchObject({
        outcome: "rejected", reason: "storage_failure", revision: 1,
      });
      expect(storedState()).toEqual(before);
      expect(replies(readBlob, new HistorySync(db, "account"))[0]?.data).toBe("YWJj");
    };
    attempt("abd");
    db.exec("CREATE TRIGGER broken BEFORE INSERT ON sync_attachments BEGIN SELECT RAISE(ABORT,'test'); END;");
    attempt("abc");
  });

  test("attachment moves require an earlier release and identical manifest metadata", () => {
    saveBlob();
    const manifest = target.attachments[0]!;
    for (const upsert_items of [
      [target, release],
      [{ ...source, revision: 2 }, target],
      [release, { ...target, attachments: [{ ...manifest, byte_count: 4 }] }],
      [release, { ...target, attachments: [{ ...manifest, media_type: "audio/wav" }] }],
    ]) {
      expect(apply({ ...move, upsert_items })).toMatchObject({ outcome: "rejected", reason: "storage_failure", revision: 1 });
      expect(sync.incomplete).toBeFalse();
    }
    expect(storedState().items).toEqual([source]);
  });

  test("only an upsert of the affected observation requests a missing live blob", () => {
    saveBlob();
    const resumed = new HistorySync(db, "account");
    resumed.confirm();
    const observation = withAttachment(3).upsert_items[0]!;
    const revise = (revision: number) => apply({ update_id: "edit" + revision,
      upsert_items: [{ ...observation, revision }] }, resumed);
    expect(revise(2).outcome).toBe("committed");
    db.run("UPDATE sync_attachments SET history_id='other' WHERE id=?", [blobId]);
    expect(apply({ update_id: "other", upsert_items: [{ ...item, id: "session1/window0/item000002" }] }, resumed)
      .outcome).toBe("committed");
    const request = revise(3);
    expect(request).toMatchObject({ type: "memory.attachment.request", update_id: "edit3", attachment_id: blobId });
    expect(replies(piece(request, Buffer.from("abc")), resumed)[0]).toMatchObject({ outcome: "committed", revision: 4 });
    expect(replies(readBlob, resumed)[0]?.type).toBe("memory.attachment.unavailable");
    expect(replies(readBlob, new HistorySync(db, "account"))[0]?.data).toBe("YWJj");
  });

  test("a truncated live blob is replaced atomically on observation upsert", () => {
    saveBlob();
    db.run("UPDATE sync_attachments SET bytes=? WHERE id=?", [Buffer.from("a"), blobId]);
    const update = { update_id: "fix", upsert_items: [{ ...withAttachment(3).upsert_items[0], revision: 2 }] };
    const request = apply(update);
    expect(request.type).toBe("memory.attachment.request");
    db.exec("CREATE TRIGGER broken BEFORE INSERT ON sync_attachments BEGIN SELECT RAISE(ABORT,'test'); END;");
    expect(replies(piece(request, Buffer.from("abc")))[0]).toMatchObject({ outcome: "rejected", revision: 1 });
    expect(db.query("SELECT length(bytes) AS size FROM sync_attachments").get()).toEqual({ size: 1 });
    db.exec("DROP TRIGGER broken");
    expect(replies(piece(apply(update), Buffer.from("abc")))[0]).toMatchObject({ outcome: "committed", revision: 2 });
    expect(replies(readBlob, new HistorySync(db, "account"))[0]?.data).toBe("YWJj");
  });

  test("attachment round trip, isolation and deletion", () => {
    const blob = randomBytes(32 * KiB + 5);
    const attachment_id = createHash("sha256").update(blob).digest("hex");
    const request = { ...readBlob, attachment_id };
    const incoming = apply(withAttachment(blob.length, attachment_id));
    expect(incoming).toMatchObject({ type: "memory.attachment.request", update_id: "u1", attachment_id });
    expect(replies(piece(incoming, blob.subarray(0, 32768), 0, 2))).toHaveLength(0);
    expect(new HistorySync(db, "account").revision).toBe(0);
    expect(replies(piece(incoming, blob.subarray(32768), 1, 2))[0]).toMatchObject({ outcome: "committed" });
    const chunks = replies(request, new HistorySync(db, "account"));
    expect(chunks).toHaveLength(2);
    expect(chunks[1]).toMatchObject({ index: 1, count: 2, transfer_id: request.transfer_id, attachment_id });
    expect(Buffer.concat(chunks.map(c => Buffer.from(String(c.data), "base64")))).toEqual(blob);
    expect(replies(request, new HistorySync(db, "other"))[0]!.type).toBe("memory.attachment.unavailable");
    expect(apply({ update_id: "u2", delete_file_ids: ["cite"], delete_item_ids: [item.id] }).outcome).toBe("committed");
    expect(replies(request)[0]!.type).toBe("memory.attachment.unavailable");
  });

  test("storage failure rolls back the revision and the blob together", () => {
    db.exec("CREATE TRIGGER broken BEFORE INSERT ON sync_attachments BEGIN SELECT RAISE(ABORT,'test'); END;");
    const incoming = apply(withAttachment(3));
    const result = replies(piece(incoming, Buffer.from("abc")));
    expect(result[0]).toMatchObject({ outcome: "rejected", reason: "storage_failure", revision: 0 });
    expect(new HistorySync(db, "account").revision).toBe(0);
    expect(replies(readBlob)[0]!.type).toBe("memory.attachment.unavailable");
  });

  test("wrong transfer, unavailable blob and truncated attachment never commit", () => {
    apply(withAttachment(3));
    expect(replies(piece({ ...readBlob, transfer_id: "wrong" }, Buffer.from("abc")))[0]?.outcome).toBe("rejected");
    const unavailable = apply(withAttachment(3));
    expect(replies({ ...unavailable, type: "memory.attachment.unavailable" })[0]?.outcome).toBe("rejected");
    const retry = apply(withAttachment(3));
    expect(replies(piece(retry, Buffer.from("a")))[0]?.outcome).toBe("rejected");
    expect(sync.revision).toBe(0);
  });

  test("empty and fully inline histories have no page zero", () => {
    apply(mutation);
    const resumed = new HistorySync(db, "account");
    resumed.confirm();
    apply({ update_id: "u2", delete_file_ids: ["cite"], delete_item_ids: [item.id] }, resumed);
    const read = { type: "memory.history.request", origin_revision: 1, page_index: 0 };
    expect(() => replies({ ...read, origin_revision: 0 })).toThrow("Unknown history page");
    expect(() => replies(read, resumed)).toThrow("Unknown history page");
    expect(() => replies({ ...read, origin_revision: 2 }, resumed)).toThrow();
    expect(() => replies({ ...read, page_index: 1 }, resumed)).toThrow();
    expect(() => replies({ ...read, stream: "other" }, resumed)).toThrow();
  });

  test("gzip-binary-v1 has big endian header per fragment and one gzip stream", () => {
    const records = [{ ...item, text: randomBytes(90_000).toString("base64") }];
    const chunks = [...historyPage(records, 2 ** 35, 3, true)];
    expect(chunks.length).toBeGreaterThan(1);
    const parts = chunks.map((frame, i) => {
      if (typeof frame === "string") throw new Error("Expected binary");
      expect(frame.readBigUInt64BE(0)).toBe(2n ** 35n);
      expect(frame.readBigUInt64BE(8)).toBe(3n);
      expect(frame.readUInt32BE(16)).toBe(i);
      expect(frame.readUInt32BE(20)).toBe(chunks.length);
      expect(frame.length).toBeLessThanOrEqual(32 * KiB + 24);
      return frame.subarray(24);
    });
    expect(JSON.parse(gunzipSync(Buffer.concat(parts)).toString())).toEqual(records);
  });
});

test("oversized restore sends a bounded snapshot then streams all remaining pages", () => {
  const snapshot = {
    version: 1, revision: 10, last_update_id: "prev", next_task_id: 2,
    tasks: [task], files: [],
    items: Array.from({ length: 32 }, (_, i) => ({
      id: "session1/window0/item" + String(i + 1).padStart(6, "0"), created: i, kind: "command", text: "A".repeat(256 * KiB),
    })),
  };
  db.run("UPDATE sync_state SET revision=?,snapshot=? WHERE scope=?", [10, JSON.stringify(snapshot), "account"]);
  const from = new HistorySync(db, "account");
  from.confirm();
  const boot = from.bootstrap();
  const inline = boot.state_snapshot as { items: Fields[] };
  expect(inline.items.length).toBe(27);
  expect(Buffer.byteLength(JSON.stringify(inline))).toBeLessThanOrEqual(7 * MiB);
  expect(boot.history).toMatchObject({ remaining_items: 5, resume: true });
  const request = { type: "memory.history.request", origin_revision: 10, page_index: 0, stream: "gzip-binary-v1" };
  expect(() => replies({ ...request, page_index: 1 }, from)).toThrow("Unknown history page");
  expect(() => replies({ ...request, stream: "other" }, from)).toThrow("Unsupported");
  expect(apply({ update_id: "new", delete_item_ids: [snapshot.items[0]!.id] }, from).outcome).toBe("committed");
  const frames = [...from.handle(request)];
  expect(frames).toHaveLength(5);
  const paged = frames.flatMap((frame, page) => {
    expect(Buffer.isBuffer(frame)).toBeTrue();
    const bytes = Buffer.from(frame);
    expect(bytes.readBigUInt64BE(8)).toBe(BigInt(page));
    return JSON.parse(gunzipSync(bytes.subarray(24)).toString());
  });
  expect([...inline.items, ...paged]).toEqual([...snapshot.items].reverse());
  expect(replies({ ...request, page_index: 1 }, from)[0]).toMatchObject({ type: "memory.history.page", page_index: 1 });
  new HistorySync(db, "account").confirm();
  expect(() => replies(request, from)).toThrow("Stale history reader");
});

test("abandoned transfers release the pending update and can be retried", () => {
  const pending = apply(withAttachment(3));
  expect(sync.incomplete).toBeTrue();
  expect(decode(sync.expire()!)).toMatchObject({
    outcome: "rejected", reason: "storage_failure", revision: 0, update_id: "u1",
  });
  expect(sync.incomplete).toBeFalse();
  expect(sync.expire()).toBeUndefined();
  expect(apply(withAttachment(3)).transfer_id).not.toBe(pending.transfer_id);
});

test("stale writer cannot acknowledge a replay after another writer advanced", () => {
  apply(mutation);
  const other = new HistorySync(db, "account");
  other.confirm();
  apply({ update_id: "u2" }, other);
  expect(apply(mutation)).toMatchObject({ outcome: "rejected", reason: "revision_conflict" });
});

test("a same-revision confirmation fences older writers and competing startups", () => {
  saveBlob();
  let time = item.created;
  const open = () => new HistorySync(db, "account", false, "pagedTasks", () => time);
  const first = open();
  first.confirm();
  const second = open(), racing = open();
  expect(replies(readBlob, second)[0]?.data).toBe("YWJj");
  expect(apply({ update_id: "unconfirmed" }, second).reason).toBe("revision_conflict");
  second.confirm();
  expect(second.history.id).toBe(first.history.id);
  expect(second.revision).toBe(first.revision);
  expect(() => racing.confirm()).toThrow("History changed");
  const retry = { ...withAttachment(3), base_revision: 0 };
  expect(apply(retry, first).reason).toBe("revision_conflict");
  expect(apply({ update_id: "next" }, first).reason).toBe("revision_conflict");
  expect(apply(retry, second).outcome).toBe("committed");
  time++;
  first.touch();
  racing.touch();
  expect(db.query("SELECT last_activity FROM sync_state").get()).toEqual({ last_activity: item.created });
  second.touch();
  expect(db.query("SELECT last_activity FROM sync_state").get()).toEqual({ last_activity: time });
  expect(replies(readBlob, first)[0]?.type).toBe("memory.attachment.unavailable");
  expect(replies(readBlob, racing)[0]?.type).toBe("memory.attachment.unavailable");
  expect(replies(readBlob, second)[0]?.data).toBe("YWJj");
  expect(apply({ update_id: "next", delete_file_ids: ["cite"] }, second).outcome).toBe("committed");
  expect(replies(readBlob, second)[0]?.data).toBe("YWJj");
  open().confirm();
  expect(replies(readBlob, second)[0]?.type).toBe("memory.attachment.unavailable");
});

test("a pending attachment cannot commit after another writer confirms", () => {
  const pending = apply(withAttachment(3));
  new HistorySync(db, "account").confirm();
  const result = replies({ ...pending, type: "memory.attachment.chunk", data: "YWJj", count: 1, index: 0 });
  expect(result[0]).toMatchObject({ outcome: "rejected", revision: 0, reason: "revision_conflict" });
  expect(sync.incomplete).toBeFalse();
  expect(db.query("SELECT 1 FROM sync_attachments").get()).toBeNull();
});

test("a writer cannot restore the text pruned by a same-revision restart", () => {
  const old = { ...item, created: item.created - 31 * 86400 };
  expect(apply({ upsert_items: [old] }).outcome).toBe("committed");
  expect(storedState().items).toEqual([old]);
  const resumed = new HistorySync(db, "account");
  resumed.confirm();
  expect(storedState().items).toEqual([]);
  expect(apply({ update_id: "next" })).toMatchObject({ outcome: "rejected", reason: "revision_conflict", revision: 1 });
  expect(apply({ update_id: "next" }, resumed)).toMatchObject({ outcome: "committed", revision: 2 });
  expect(storedState().items).toEqual([]);
});

test("a rejected transfer keeps the preceding tasks and files intact", () => {
  apply(mutation);
  const request = apply({ update_id: "u2", delete_task_ids: [1], delete_file_ids: ["f"],
    ...withAttachment(3, blobId, "session1/window0/item000002") });
  expect(request.type).toBe("memory.attachment.request");
  const result = replies({ ...request, type: "memory.attachment.unavailable" });
  expect(result[0]).toMatchObject({ outcome: "rejected", revision: 1 });
  expect(new HistorySync(db, "account").bootstrap().state_snapshot).toMatchObject({
    tasks: [task], files: [file], items: [item],
  });
});

test("record revisions reject stale and conflicting writes atomically", () => {
  expect(apply({ upsert_tasks: [task], next_task_id: 2, upsert_files: [{ ...file, revision: 8 }], upsert_items: [{ ...item, revision: 4 }] })
    .outcome).toBe("committed");
  for (const change of [
    { upsert_files: [{ ...file, revision: 7 }] },
    { upsert_files: [{ ...file, revision: 8 }] },
    { upsert_items: [{ ...item, revision: 5, created: item.created + 1 }] },
    { upsert_items: [{ ...itemFields, revision: 5, kind: "command", ciphertext: "opaque" }] },
    { upsert_items: [{ ...item, revision: 4, text: "conflict" }] },
    { upsert_items: [item] },
    { upsert_items: [{ ...item, revision: 3 }] },
  ]) {
    expect(apply({ update_id: "bad", ...change })).toMatchObject({
      outcome: "rejected", revision: 1, reason: "revision_conflict",
    });
  }
  expect(apply({ update_id: "new", upsert_files: [{ ...file, revision: 9 }] }).outcome).toBe("committed");
});

test("resume derives the sequence only from this session's item namespace", () => {
  const items = ["session1/window0/item000104", "session1/window0/item000003",
    "session2/window0/item999999", "session1/window1/item000999"].map(id => ({ ...item, id }));
  expect(apply({ upsert_items: items }).outcome).toBe("committed");
  expect(new HistorySync(db, "account").bootstrap().history).toMatchObject({
    remaining_items: 0, last_item_sequence: 104,
  });
});

test("a frozen archive keeps its own attachments during live deletion", () => {
  saveBlob();
  const resumed = new HistorySync(db, "account");
  resumed.confirm();
  expect(apply({ update_id: "u2", delete_file_ids: ["cite"], delete_item_ids: [item.id] }, resumed).outcome).toBe("committed");
  expect(replies(readBlob, resumed)[0]?.data).toBe("YWJj");
  expect(replies(readBlob, new HistorySync(db, "account"))[0]?.type).toBe("memory.attachment.unavailable");
});

test("oversized task metadata is paged before complete file folders", () => {
  const tasks = Array.from({ length: 32 }, (_, i) => ({
    ...task, id: i + 1, state: i === 0 ? "active" : "done", request: "X".repeat(235 * KiB),
  }));
  const files = [1, 2].map(id => ({ ...file, id: String(id), ciphertext: "Y".repeat(160 * KiB) }));
  const snapshot = { version: 1, revision: 2, last_update_id: "u2", next_task_id: 33,
    tasks, files, items: [item] };
  db.run("UPDATE sync_state SET revision=?,snapshot=? WHERE scope=?", [2, JSON.stringify(snapshot), "account"]);
  const from = new HistorySync(db, "account");
  const boot = from.bootstrap().state_snapshot as Fields;
  expect(boot.tasks).toEqual([tasks[0]]);
  const wire = (rows: Fields[]) => rows.reduce((n, r) => n + Buffer.byteLength(JSON.stringify(r)), 0);
  expect(boot.deferred_tasks).toMatchObject({ visible_count: 31, wire_bytes: wire(tasks.slice(1)) });
  expect(boot.deferred_files).toMatchObject([{ task_id: 1, count: 2, wire_bytes: wire(files) }]);
  const error = { code: "invalid_session", message: "Unsupported field in session.state_snapshot." };
  expect(retryRestore(error, "pagedTasks", from.bootstrap())?.mode).toBe("pagedWithSequence");
  const retry = new HistorySync(db, "account", false, "pagedWithSequence");
  expect(retry.bootstrap()).toMatchObject({ state_checkpoint: { revision: 2, last_update_id: "u2" } });
  expect(retryRestore(error, "pagedWithSequence", retry.bootstrap())).toBeUndefined();
  expect(boot.items).toEqual([item]);
  const request = { type: "memory.history.request", origin_revision: 2, page_index: 0, stream: "gzip-binary-v1" };
  const pages = [...from.handle(request)].map(frame => JSON.parse(gunzipSync(Buffer.from(frame).subarray(24)).toString()));
  expect(pages.pop()).toEqual(files);
  expect(pages.flat()).toEqual(tasks.slice(1).reverse());
});

test("page boundaries count UTF-8, commas and array delimiters", () => {
  const a = { ...item, text: "あ" }, b = { ...item, id: "session1/window0/item000002", text: "" };
  const c = { ...item, id: "session1/window0/item000003" };
  b.text = "x".repeat(256 * KiB - Buffer.byteLength(JSON.stringify([a, b])));
  expect(archivePages([a, b, c])).toEqual([[a, b], [c]]);
  b.text += "x";
  expect(archivePages([a, b, c])[0]).toEqual([a]);
});

test("invalid item IDs, missing owners, dangling references and task counter conflicts fail atomically", () => {
  for (const id of ["a", "session0/window0/item000001", "session1/window0/item000000",
                    "session1/window0/itemfoo999", "session1/window01/item000123"]) {
    expect(apply({ upsert_items: [{ ...item, id }] }).outcome).toBe("rejected");
  }
  expect(apply({ upsert_files: [file] }).outcome).toBe("rejected");
  expect(apply({ ...mutation, next_task_id: 1 }).reason).toBe("revision_conflict");
  expect(apply({ ...mutation, upsert_files: [{ ...file, referenced_task_ids: [2] }] }).outcome).toBe("rejected");
  expect(apply({ ...mutation, upsert_files: [{ ...file, referenced_item_ids: [item.id] }] }).outcome).toBe("committed");
  expect(apply({ update_id: "u2", delete_item_ids: [item.id] }).outcome).toBe("rejected");
  expect(apply({ update_id: "u2", delete_task_ids: [1] }).outcome).toBe("committed");
  expect(new HistorySync(db, "account").bootstrap().state_snapshot).toMatchObject({ tasks: [], files: [], items: [item] });
});

function saveBlob() {
  const transfer = apply(withAttachment(3));
  expect(transfer.type).toBe("memory.attachment.request");
  const reply = replies({ ...transfer, type: "memory.attachment.chunk", index: 0, count: 1, data: "YWJj" });
  expect(reply[0]?.outcome).toBe("committed");
}

function storedState() {
  const row = db.query<{ snapshot: string }, []>("SELECT snapshot FROM sync_state WHERE scope='account'").get()!;
  return JSON.parse(row.snapshot) as Fields;
}

test("reference-only items need a citing file even with no attachments", () => {
  const refs = ["observation", "image_header", "system_prompt"].map((kind, i) => ({
    ...itemFields, id: "session1/window0/item00000" + (i + 2), kind, ciphertext: "opaque",
  }));
  for (const ref of refs) {
    expect(apply({ ...mutation, upsert_items: [ref] })).toMatchObject({ outcome: "rejected", revision: 0 });
  }
  const cite = { ...file, referenced_item_ids: refs.map(r => r.id) };
  const second = { ...cite, id: "other", owner_task_id: null };
  expect(apply({ ...mutation, upsert_items: [item, ...refs], upsert_files: [cite, second] }).outcome).toBe("committed");
  expect(apply({ update_id: "u2", upsert_files: [{ ...second, revision: 2, referenced_item_ids: [] }] })
    .outcome).toBe("committed");
  expect(storedState().items).toHaveLength(4);
  expect(apply({ update_id: "u3", delete_task_ids: [1], upsert_items: [{ ...refs[0], revision: 2 }] }))
    .toMatchObject({ outcome: "rejected", revision: 2 });
  expect(apply({ update_id: "u3", delete_task_ids: [1] }).outcome).toBe("committed");
  expect(storedState().items).toEqual([item]);
});

test("removing the final citation retires the item and blob atomically for frozen reads", () => {
  saveBlob();
  const resumed = new HistorySync(db, "account");
  resumed.confirm();
  const edit = { update_id: "u2", upsert_files: [{ ...file, id: "cite", owner_task_id: null, revision: 2, ciphertext: "new" }] };
  db.exec("CREATE TRIGGER broken BEFORE DELETE ON sync_attachments BEGIN SELECT RAISE(ABORT,'test'); END;");
  expect(apply(edit, resumed)).toMatchObject({ outcome: "rejected", revision: 1 });
  expect(storedState().items).toHaveLength(1);
  expect(replies(readBlob, new HistorySync(db, "account"))[0]?.data).toBe("YWJj");
  db.exec("DROP TRIGGER broken");
  expect(apply(edit, resumed)).toMatchObject({ outcome: "committed", revision: 2 });
  expect(storedState().items).toEqual([]);
  expect(db.query("SELECT 1 FROM sync_attachments").get()).toBeNull();
  expect(replies(readBlob, resumed)[0]?.data).toBe("YWJj");
  expect(replies(readBlob, new HistorySync(db, "account"))[0]?.type).toBe("memory.attachment.unavailable");
});

test("startup prunes legacy uncited observations only after confirmation", () => {
  saveBlob();
  db.run("UPDATE sync_state SET snapshot=?", [JSON.stringify({ ...storedState(), files: [] })]);
  const startup = new HistorySync(db, "account");
  expect(startup.bootstrap().state_snapshot).toMatchObject({ items: [] });
  expect(storedState().items).toHaveLength(1);
  expect(db.query("SELECT 1 FROM sync_attachments").get()).not.toBeNull();
  startup.confirm();
  expect(storedState().items).toEqual([]);
  expect(db.query("SELECT 1 FROM sync_attachments").get()).toBeNull();
});

test("media transfers require citations in the corresponding snapshot", () => {
  expect(apply({ ...withAttachment(3), upsert_files: [] }).outcome).toBe("rejected");
  saveBlob();
  expect(replies(readBlob)[0]?.type).toBe("memory.attachment.unavailable");
  const reader = new HistorySync(db, "account");
  expect(() => replies({ ...readBlob, update_id: "u1" }, reader)).toThrow("update_id");
  expect(replies(readBlob, reader)[0]?.data).toBe("YWJj");
  expect(apply({ update_id: "u2", delete_file_ids: ["cite"] }).outcome).toBe("committed");
  expect(storedState().items).toEqual([]);
  expect(db.query("SELECT 1 FROM sync_attachments").get()).toBeNull();
  expect(replies(readBlob, new HistorySync(db, "account"))[0]?.type).toBe("memory.attachment.unavailable");
});

test("eight idle hours rotate only the session identity, including on legacy databases", () => {
  saveBlob();
  db.exec("ALTER TABLE sync_state DROP COLUMN last_activity");
  db.exec("ALTER TABLE sync_state DROP COLUMN writer_epoch");
  let time = item.created;
  const open = () => new HistorySync(db, "account", false, "pagedTasks", () => time);
  const legacy = open();
  expect(legacy.history.resume).toBeTrue();
  legacy.confirm();
  time += 28799;
  expect(open().history.id).toBe(legacy.history.id);
  legacy.touch();
  time += 28799;
  expect(open().history.id).toBe(legacy.history.id);
  time++;
  const next = open();
  expect(next.history).toMatchObject({ resume: false, number: 2 });
  expect(next.history.id).not.toBe(legacy.history.id);
  expect(next.revision).toBe(1);
  expect(replies(readBlob, legacy)[0]?.data).toBe("YWJj");
  next.confirm();
  const again = open();
  expect(again.history).toMatchObject({ id: next.history.id, resume: true, number: 2 });
  expect(replies(readBlob, again)[0]?.data).toBe("YWJj");
  again.confirm();
  expect(apply(withAttachment(3), again)).toMatchObject({ outcome: "rejected" });
  expect(apply({ ...withAttachment(3), base_revision: 0 }, again)).toMatchObject({ outcome: "committed", revision: 1 });
});

test("pruning respects file references and only persists after startup confirmation", () => {
  const old = { ...item, created: item.created - 30 * 86400 };
  const expired = { ...itemFields, id: "session1/window0/item000002", kind: "command",
    ciphertext: "opaque", expires_at: item.created };
  const keep = { ...expired, id: "session1/window0/item000003" };
  expect(apply({ upsert_items: [old, expired, keep], upsert_files: [
    { ...file, owner_task_id: null, referenced_item_ids: [keep.id] },
  ] }).outcome).toBe("committed");
  const stored = () => (db.query("SELECT json_array_length(snapshot, '$.items') AS n FROM sync_state").get() as { n: number }).n;
  const next = new HistorySync(db, "account");
  expect(next.bootstrap().state_snapshot).toMatchObject({ items: [keep] });
  expect(stored()).toBe(3);
  next.confirm();
  expect(stored()).toBe(1);
});

test("only a recognized startup failure can downgrade the history offer", () => {
  apply(mutation);
  const resume = new HistorySync(db, "account").bootstrap();
  const error = { code: "invalid_session", message: "Unsupported field in session.history." };
  expect(retryRestore(error, "pagedTasks", resume)?.mode).toBe("paged");
  expect(retryRestore({ ...error, code: "other" }, "pagedTasks", resume)).toBeUndefined();
  expect(retryRestore({ ...error, message: "Rejected" }, "pagedTasks", resume)).toBeUndefined();
  const retry = new HistorySync(db, "account", false, "paged").bootstrap();
  expect(retry.history).not.toHaveProperty("last_item_sequence");
  expect(retryRestore(error, "paged", retry)).toBeUndefined();
});

test("the 7 MiB bootstrap limit counts the envelope, tasks and files but excludes paged items", () => {
  const large = { ...task, request: "" };
  const files = [file, { ...file, id: "f2" }];
  const envelope = { version: 1, revision: 1, last_update_id: "u1", next_task_id: 2,
    tasks: [large], files, items: [] };
  large.request = "x".repeat(7 * MiB - Buffer.byteLength(JSON.stringify(envelope)) - 3) + "あ";
  const update = { ...mutation, upsert_tasks: [large], upsert_files: files };
  expect(apply({ ...update, update_id: "u10" })).toMatchObject({
    outcome: "rejected", revision: 0, reason: "storage_failure",
  });
  expect(sync.tasks).toEqual([]);
  expect(apply(update)).toMatchObject({ outcome: "committed", revision: 1 });
  const boot = new HistorySync(db, "account").bootstrap();
  expect(Buffer.byteLength(JSON.stringify(boot.state_snapshot))).toBe(7 * MiB);
  expect(boot.history).toMatchObject({ remaining_items: 1 });
});

test("a second file cannot push stored tasks and files over the limit, even before a download", () => {
  const ciphertext = "x".repeat(4 * MiB);
  expect(apply({ upsert_tasks: [task], next_task_id: 2, upsert_files: [{ ...file, ciphertext }] }).outcome).toBe("committed");
  const media = withAttachment(3);
  expect(apply({ ...media, update_id: "u2", upsert_files: [...media.upsert_files, { ...file, ciphertext, id: "f2" }] }))
    .toMatchObject({ outcome: "rejected", revision: 1, reason: "storage_failure" });
  expect(sync.incomplete).toBeFalse();
  const saved = new HistorySync(db, "account").bootstrap().state_snapshot as Fields;
  expect(saved.revision).toBe(1);
  expect(saved.files).toHaveLength(1);
  expect(saved.items).toEqual([]);
  expect(apply({ update_id: "u2", upsert_files: [{ ...file, id: "f2" }] }).outcome).toBe("committed");
});

test("already-stored oversized active tasks or indivisible file folders resume from a checkpoint", () => {
  const ciphertext = "x".repeat(4 * MiB);
  for (const rows of [
    { tasks: [{ ...task, request: "x".repeat(7 * MiB) }], files: [] },
    { tasks: [task], files: [{ ...file, ciphertext }, { ...file, ciphertext, id: "f2" }] },
  ]) {
    const snapshot = { version: 1, revision: 2, last_update_id: "u2", next_task_id: 2, ...rows, items: [] };
    db.run("UPDATE sync_state SET revision=?,snapshot=? WHERE scope=?", [2, JSON.stringify(snapshot), "account"]);
    const next = new HistorySync(db, "account").bootstrap();
    expect(next).toMatchObject({ state_checkpoint: { revision: 2, last_update_id: "u2" } });
    expect(next).not.toHaveProperty("state_snapshot");
  }
});
