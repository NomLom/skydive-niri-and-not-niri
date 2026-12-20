import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { check, encode, event, identifier, integer, KiB, MiB, object, type Fields } from "./protocol";

const CHUNK = 32 * KiB;
const MAX_CHUNKS = 256;
const MAX_ATTACHMENT = CHUNK * MAX_CHUNKS;
const MAX_ATTACHMENTS = 32 * MiB;
const PAGE = 256 * KiB; // 0x10044bb8c reserves two bytes for the JSON array delimiters.
const SNAPSHOT = 7 * MiB;
const RESUME_SECONDS = 8 * 3600;
const unixTime = () => Math.floor(Date.now() / 1000);
export type RestoreMode = "pagedTasks" | "pagedWithSequence" | "paged";
export class RestoreRejected extends Error {
  constructor(readonly mode: RestoreMode, message: string) { super(message); }
}

// Match only the startup errors handled at 0x100345854 and 0x100345bd4.
export function retryRestore(error: Fields, mode: RestoreMode, offer: Fields) {
  if (error.code !== "invalid_session") return;
  if (error.message === "Unsupported field in session.state_snapshot." &&
      mode === "pagedTasks" && offer.state_snapshot && object(offer.state_snapshot).deferred_tasks != null)
    return new RestoreRejected("pagedWithSequence", error.message);
  if (error.message === "Unsupported field in session.history." &&
      mode !== "paged" && object(offer.history).last_item_sequence != null)
    return new RestoreRejected("paged", error.message);
}
type Collection = "tasks" | "files" | "items";
type Snapshot = Record<Collection, Fields[]> & {
  version: number;
  revision: number;
  next_task_id: number;
  last_update_id?: string;
};
type Stored = {
  id: string; number: number; revision: number; snapshot: string;
  last_update: string | null; last_digest: string | null; last_activity: number | null; writer_epoch: string | null;
};
type Position = Pick<Stored, "id" | "revision" | "writer_epoch">;
type Attachment = { id: string; item: string; media: string; size: number };
type Download = { attachment: Attachment; transfer: string; chunks: Chunks };
type Pending = {
  update: Fields;
  next: Snapshot;
  missing: Attachment[];
  received: Map<string, Buffer>;
  download?: Download;
};
export type Frame = string | Buffer;

// Retry equality ignores JSON object key order but preserves array order.
// Object.fromEntries also preserves keys such as "__proto__" as data.
function updateDigest(update: Fields) {
  const canonical = JSON.stringify(update, (_, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const row = object(value);
    return Object.fromEntries(Object.keys(row).sort().map(key => [key, row[key]]));
  });
  return createHash("sha256").update(canonical).digest("hex");
}

function list(value: unknown): unknown[] {
  check(Array.isArray(value), "Expected a list");
  return value;
}

function optionalList(value: unknown) {
  return list(value ?? []);
}

function key(id: unknown) {
  return typeof id === "number" ? String(integer(id)) : identifier(id);
}

function itemId(value: unknown) {
  const id = identifier(value);
  const parts = /^session([1-9][0-9]{0,18})\/window(0|[1-9][0-9]{0,18})\/item([0-9]{6})$/.exec(id);
  const maxInt64 = (1n << 63n) - 1n;
  check(parts && parts[3] !== "000000" && BigInt(parts[1]!) <= maxInt64 && BigInt(parts[2]!) <= maxInt64,
    "Invalid history item identity");
  return id;
}

// Only validate upserts. Older snapshots can lack fields required on the wire.
function validateTask(task: Fields) {
  check(typeof task.title === "string" && typeof task.request === "string", "Invalid task text");
  check(task.source === "typed" || task.source === "spoken_summary", "Invalid task source");
  check(task.state === "active" || task.state === "queued" || task.state === "done", "Invalid task state");
  check(typeof task.hidden === "boolean" && Number.isFinite(task.created), "Invalid task metadata");
  for (const field of ["changed", "activated", "deactivated", "last_accessed"])
    check(task[field] == null || Number.isFinite(task[field]), "Invalid task date");
  for (const field of ["reason", "submission_id", "origin_item_id"])
    check(task[field] == null || typeof task[field] === "string", "Invalid task metadata");
}

function validateFile(file: Fields) {
  check(typeof file.ciphertext === "string" && file.ciphertext.length > 0, "Expected a sealed file");
  check(Array.isArray(file.referenced_task_ids), "Missing file task references");
}

// Native item decoder 0x100b4d460.
function validateItem(item: Fields) {
  const { created, expires_at, task_ids, kind, text, ciphertext } = item;
  check(typeof created === "number" && Number.isFinite(created) &&
    typeof expires_at === "number" && Number.isFinite(expires_at) && created <= expires_at,
    "Invalid history item dates");
  check(Array.isArray(task_ids) && new Set(task_ids.map(id => integer(id, 1))).size === task_ids.length,
    "Invalid history task IDs");

  const sealed = typeof ciphertext === "string" && ciphertext.length > 0;
  switch (kind) {
    case "user_text":
      check(typeof text === "string" && ciphertext == null, "Invalid user history body");
      break;
    case "observation":
      check(text == null && (ciphertext == null || sealed), "Invalid observation history body");
      break;
    case "assistant_text": case "reasoning": case "command": case "command_result":
    case "image_header": case "system_prompt":
      check(text == null && sealed, "Expected a sealed history body");
      break;
    default:
      throw new Error("Unknown history item kind");
  }
  const manifests = optionalList(item.attachments);
  check(manifests.length <= 2 && (!manifests.length || kind === "observation"), "Invalid history attachments");
  const media = new Set<string>();
  for (const value of manifests) {
    const manifest = object(value);
    check(/^[0-9a-f]{64}$/.test(identifier(manifest.id)), "Invalid attachment digest");
    const type = identifier(manifest.media_type);
    check(!media.has(type), "Duplicate attachment media type");
    media.add(type);
  }
}

// The manifest identifies the opaque bytes exactly as transferred (0x100b4c4e4).
function matchesManifest(bytes: Uint8Array, manifest: Attachment) {
  return bytes.length === manifest.size && createHash("sha256").update(bytes).digest("hex") === manifest.id;
}

function merge(collection: Collection, previous: Fields[], upserts: unknown[], deletions: unknown[]) {
  const rows = new Map(previous.map(row => [key(row.id), row]));
  const changed = new Set<string>();
  const distinct = (value: unknown) => {
    const id = collection === "tasks" ? String(integer(value, 1)) :
      collection === "items" ? itemId(value) : identifier(value);
    check(!changed.has(id), "Conflicting changes to the same record");
    changed.add(id);
    return id;
  };
  for (const id of deletions) rows.delete(distinct(id));
  for (const value of upserts) {
    const row = object(value);
    const id = distinct(row.id);
    const old = rows.get(id);
    check(Buffer.byteLength(JSON.stringify(row)) <= MAX_ATTACHMENT - 3,
      "Archive record too large");
    if (collection === "tasks") {
      validateTask(row);
    } else {
      if (old && (row.revision == null || integer(row.revision) <= integer(old.revision ?? 0)))
        throw new Conflict("Record revision did not advance");
      integer(row.revision, 1);
      if (collection === "files") {
        validateFile(row);
      } else {
        if (old && (old.kind !== row.kind || old.created !== row.created))
          throw new Conflict("History item identity changed");
        validateItem(row);
      }
    }
    rows.set(id, row);
  }
  return [...rows.values()];
}

function citedItems(snapshot: Snapshot) {
  return new Set(snapshot.files.flatMap(file => optionalList(file.referenced_item_ids).map(identifier)));
}

function requiresCitation({ kind }: Fields) {
  return kind === "observation" || kind === "image_header" || kind === "system_prompt";
}

function validateRelations(snapshot: Snapshot) {
  const tasks = new Set(snapshot.tasks.map(t => integer(t.id, 1)));
  const items = new Set(snapshot.items.map(t => identifier(t.id)));
  for (const id of tasks) if (id >= snapshot.next_task_id) throw new Conflict("Invalid next_task_id");
  for (const file of snapshot.files) {
    if (file.owner_task_id != null) check(tasks.has(integer(file.owner_task_id, 1)), "Unknown file owner");
    // Legacy files can lack task references. validateFile requires them on new rows.
    const taskRefs = optionalList(file.referenced_task_ids).map(id => integer(id, 1));
    const itemRefs = optionalList(file.referenced_item_ids).map(itemId);
    check(new Set(taskRefs).size === taskRefs.length && taskRefs.every(id => tasks.has(id)), "Invalid task reference");
    check(new Set(itemRefs).size === itemRefs.length && itemRefs.every(id => items.has(id)), "Invalid item reference");
  }
}

function prune(snapshot: Snapshot, now: number, days: number) {
  const cited = citedItems(snapshot);
  const expired = new Set<string>();
  snapshot.items = snapshot.items.filter(item => {
    if (cited.has(identifier(item.id))) return true;
    const text = item.kind === "user_text" || item.kind === "assistant_text";
    if (!requiresCitation(item) && !(typeof item.expires_at === "number" && item.expires_at <= now) &&
        !(text && typeof item.created === "number" && item.created <= now - days * 86400)) return true;
    for (const a of optionalList(item.attachments)) expired.add(identifier(object(a).id));
    return false;
  });
  return expired;
}

function attachments(snapshot: Snapshot) {
  const result = new Map<string, Attachment>();
  for (const item of snapshot.items) {
    for (const value of optionalList(item.attachments)) {
      const manifest = object(value);
      const id = identifier(manifest.id);
      const size = integer(manifest.byte_count, 1);
      const media = identifier(manifest.media_type);
      check(media === "image/jpeg" || media === "audio/wav", "Unsupported attachment media");
      check(size <= MAX_ATTACHMENT && !result.has(id), "Invalid or duplicate attachment");
      result.set(id, { id, item: identifier(item.id), size, media });
    }
  }
  return result;
}

class Chunks {
  private parts: Buffer[] = [];
  private count?: number;
  private total = 0;

  push(chunk: Fields, limit = MAX_ATTACHMENT) {
    const count = integer(chunk.count, 1);
    check(count <= MAX_CHUNKS && (this.count === undefined || this.count === count) &&
      chunk.index === this.parts.length && this.parts.length < count, "Invalid chunk sequence");
    const data = chunk.data;
    check(typeof data === "string" && data.length > 0, "Empty chunk");
    const bytes = Buffer.from(data, "base64");
    check(bytes.length <= CHUNK && bytes.toString("base64") === data, "Invalid chunk encoding");
    this.total += bytes.length;
    check(this.total <= limit, "Transfer exceeds size limit");
    this.count = count;
    this.parts.push(bytes);
    if (this.parts.length === count) return Buffer.concat(this.parts, this.total);
  }
}

function* split(bytes: Buffer) {
  const count = Math.ceil(bytes.length / CHUNK);
  for (let index = 0; index < count; index++) {
    yield { index, count, data: bytes.subarray(index * CHUNK, (index + 1) * CHUNK) };
  }
}

// A page is a JSON array of archive records, compressed once before fragmentation.
// Native page writer 0x100b5537c appends two UInt64s and two UInt32s in network order.
export function* historyPage(records: Fields[], origin: number, page: number, binary: boolean): Generator<Frame> {
  const json = Buffer.from(JSON.stringify(records));
  for (const { index, count, data } of split(binary ? gzipSync(json) : json)) {
    if (binary) {
      const header = Buffer.alloc(24);
      header.writeBigUInt64BE(BigInt(origin), 0);
      header.writeBigUInt64BE(BigInt(page), 8);
      header.writeUInt32BE(index, 16);
      header.writeUInt32BE(count, 20);
      yield Buffer.concat([header, data]);
    } else {
      yield encode(event("memory.history.page", {
        origin_revision: origin, page_index: page, chunk_index: index, chunk_count: count,
        data: data.toString("base64"),
      }));
    }
  }
}

function byCreated(a: Fields, b: Fields) {
  return Number(b.created ?? 0) - Number(a.created ?? 0) ||
    Buffer.compare(Buffer.from(key(a.id)), Buffer.from(key(b.id)));
}

export function archivePages(items: Fields[]) {
  const pages: Fields[][] = items.length ? [[]] : [];
  let size = 2;
  for (const item of items) {
    const length = Buffer.byteLength(JSON.stringify(item));
    if (size > 2 && size + 1 + length > PAGE) {
      pages.push([]);
      size = 2;
    }
    size += length + Number(size > 2);
    pages[pages.length - 1]!.push(item);
  }
  return pages;
}

const byteLength = (record: unknown) => Buffer.byteLength(JSON.stringify(record));

// File folders are indivisible. Task rows precede folders and history items
// (PrimaryTaskArchive.Cursor, 0x10044ba6c).
function planRestore(origin: Snapshot, session: HistorySync["history"], mode: RestoreMode) {
  const sorted = [...origin.items].sort(byCreated);
  const base: Snapshot & Fields = { ...origin, items: [] };
  const history: Fields = { ...session, remaining_items: 0 };
  const prefix = `session${session.number}/window0/item`;
  let sequence = 0;
  for (const item of sorted) {
    const id = key(item.id);
    if (id.startsWith(prefix) && /^\d{6}$/.test(id.slice(prefix.length)))
      sequence = Math.max(sequence, Number(id.slice(prefix.length)));
  }
  if (sequence && mode !== "paged") history.last_item_sequence = sequence;
  const checkpoint = () => {
    check(origin.revision > 0, "A history checkpoint requires stored state");
    const { revision, last_update_id } = origin;
    return { restore: { history: { ...history, remaining_items: sorted.length },
      state_checkpoint: { revision, last_update_id } }, pages: archivePages(sorted) };
  };
  const pages: Fields[][] = [];
  const folders: Fields[][] = [];
  if (byteLength(base) > SNAPSHOT) {
    const grouped = new Map<number, Fields[]>();
    base.files = origin.files.filter(file => {
      if (file.owner_task_id == null) return true;
      const id = integer(file.owner_task_id, 1);
      const group = grouped.get(id) ?? [];
      group.push(file);
      grouped.set(id, group);
      return false;
    });
    const entries = [...grouped.entries()].sort(([a], [b]) => b - a);
    if (entries.length) base.deferred_files = entries.map(([task_id, files]) => ({
      task_id, count: files.length, wire_bytes: files.reduce((sum, row) => sum + byteLength(row), 0),
    }));
    let size = 2;
    for (const [, files] of entries) {
      const length = byteLength(files) - 2;
      if (length + 2 > MAX_ATTACHMENT) return checkpoint();
      if (!folders.length || size + 1 + length > PAGE) {
        folders.push([]);
        size = 2;
      }
      const page = folders.at(-1)!;
      size += Number(page.length > 0) + length;
      page.push(...files);
    }
    if (mode === "pagedTasks" && byteLength(base) > SNAPSHOT) {
      base.tasks = origin.tasks.filter(t => t.state === "active");
      const deferred = origin.tasks.filter(t => t.state !== "active").sort((a, b) => Number(b.id) - Number(a.id));
      if (deferred.length) {
        base.deferred_tasks = {
          ids: deferred.map(t => t.id), visible_count: deferred.filter(t => !t.hidden).length,
          submission_ids: deferred.flatMap(t => t.submission_id ? [t.submission_id] : []),
          wire_bytes: deferred.reduce((sum, row) => sum + byteLength(row), 0),
        };
        pages.push(...archivePages(deferred));
      }
    }
  }
  let size = byteLength(base);
  if (size > SNAPSHOT) return checkpoint();
  for (const item of sorted) {
    size += byteLength(item) + Number(base.items.length > 0);
    if (size > SNAPSHOT) break;
    base.items.push(item);
  }
  const remaining = sorted.slice(base.items.length);
  history.remaining_items = remaining.length;
  pages.push(...folders, ...archivePages(remaining));
  return { restore: { history, state_snapshot: base }, pages };
}

class Conflict extends Error {}

/** A session has a frozen archive for restore requests and a separate live revision.
 *  Legacy REPL logs are never included in the snapshot or served as history. */
export class HistorySync {
  readonly history: { id: string; number: number; resume: boolean; retention_days: number };
  private snapshot: Snapshot;
  private readonly origin: Snapshot;
  private readonly pages: Fields[][];
  private readonly restore: Fields;
  private nextPage = 0;
  private readonly expired: Set<string>;
  private readonly preserve: boolean;
  private readonly pruned: boolean;
  // A missing original must stay unavailable even if the live ID is reused.
  private readonly retired = new Map<string, Buffer | null>();
  private readonly originalAttachments: Map<string, Attachment>;
  private assembling?: { id: string; chunks: Chunks };
  private pending?: Pending;
  private lastDigest: string | null;
  private writerEpoch: string | null = null;
  private readonly previous?: Position;

  constructor(private db: Database, private scope: string, fresh = false,
              mode: RestoreMode = "pagedTasks", private now = unixTime) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sync_state (
        scope TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, number INTEGER NOT NULL,
        revision INTEGER NOT NULL, snapshot TEXT NOT NULL, last_update TEXT, last_digest TEXT,
        last_activity INTEGER, writer_epoch TEXT
      );
      CREATE TABLE IF NOT EXISTS sync_attachments (
        history_id TEXT NOT NULL, id TEXT NOT NULL, media TEXT NOT NULL, bytes BLOB NOT NULL,
        PRIMARY KEY (history_id, id)
      );
    `);
    const columns = new Set(db.query<{ name: string }, []>("PRAGMA table_info(sync_state)").all().map(c => c.name));
    if (!columns.has("last_activity"))
      db.exec("ALTER TABLE sync_state ADD COLUMN last_activity INTEGER");
    if (!columns.has("last_digest"))
      db.exec("ALTER TABLE sync_state ADD COLUMN last_digest TEXT");
    if (!columns.has("writer_epoch"))
      db.exec("ALTER TABLE sync_state ADD COLUMN writer_epoch TEXT");
    const stored = db.query<Stored, [string]>(
      `SELECT id, number, revision, snapshot, last_update, last_digest, last_activity, writer_epoch
       FROM sync_state WHERE scope=?`
    ).get(scope);
    const retained = fresh ? null : stored;
    this.preserve = !!retained;
    const resume = !!retained && (retained.last_activity == null || now() - retained.last_activity < RESUME_SECONDS);
    this.history = {
      id: resume ? retained.id : crypto.randomUUID(),
      number: resume ? retained.number : (stored?.number ?? 0) + 1,
      resume, retention_days: 30,
    };
    this.snapshot = retained ? JSON.parse(retained.snapshot) :
      { version: 1, revision: 0, next_task_id: 1, tasks: [], files: [], items: [] };
    // Legacy stores retain a second copy of the last mutation, even after
    // pruning. Replace it in the same transaction as startup confirmation.
    this.lastDigest = retained?.last_update ? updateDigest(object(JSON.parse(retained.last_update))) :
      retained?.last_digest ?? null;
    const count = this.snapshot.items.length;
    this.expired = prune(this.snapshot, now(), this.history.retention_days);
    this.pruned = count !== this.snapshot.items.length;
    this.origin = this.snapshot;
    const plan = planRestore(this.origin, this.history, mode);
    this.restore = plan.restore;
    this.pages = plan.pages;
    this.originalAttachments = attachments(this.origin);
    const cited = citedItems(this.origin);
    for (const [id, a] of this.originalAttachments) if (!cited.has(a.item)) this.originalAttachments.delete(id);
    if (retained) check(this.snapshot.revision === retained.revision, "Inconsistent persisted revision");
    if (stored) this.previous = { id: stored.id, revision: stored.revision, writer_epoch: stored.writer_epoch };
  }

  private current() {
    return this.db.query<Position, [string]>(
      "SELECT id, revision, writer_epoch FROM sync_state WHERE scope=?"
    ).get(this.scope);
  }

  // Unconfirmed readers can inspect only the state observed during startup.
  // A resumed writer can prune records without advancing the revision.
  private isCurrent() {
    const current = this.current();
    return current?.id === this.history.id && current.revision === this.revision &&
      current.writer_epoch === (this.writerEpoch ?? this.previous?.writer_epoch);
  }

  get revision() { return this.snapshot.revision; }
  get tasks(): readonly Fields[] { return this.snapshot.tasks; }
  get incomplete() { return !!(this.pending || this.assembling); }

  bootstrap(): Fields { return this.restore; }

  // Do not replace the last usable history if opening a new connection failed.
  confirm() {
    const previous = this.previous;
    const epoch = crypto.randomUUID();
    this.db.transaction(() => {
      const current = this.current();
      if (current?.id !== previous?.id || current?.revision !== previous?.revision ||
          current?.writer_epoch !== previous?.writer_epoch)
        throw new Conflict("History changed during startup");
      if (this.preserve && previous) {
        for (const id of this.expired)
          this.db.run("DELETE FROM sync_attachments WHERE history_id=? AND id=?", [previous.id, id]);
        if (previous.id !== this.history.id)
          this.db.run("UPDATE sync_attachments SET history_id=? WHERE history_id=?", [this.history.id, previous.id]);
        this.db.run(`UPDATE sync_state SET id=?,number=?,snapshot=coalesce(?,snapshot),
          last_update=NULL,last_digest=?,last_activity=?,writer_epoch=? WHERE scope=?`,
          [this.history.id, this.history.number, this.pruned ? JSON.stringify(this.snapshot) : null,
            this.lastDigest, this.now(), epoch, this.scope]);
      } else {
        this.db.run(`INSERT OR REPLACE INTO sync_state (scope,id,number,revision,snapshot,last_activity,writer_epoch)
          VALUES (?,?,?,?,?,?,?)`,
          [this.scope, this.history.id, this.history.number, 0, JSON.stringify(this.snapshot), this.now(), epoch]);
        if (previous) this.db.run("DELETE FROM sync_attachments WHERE history_id=?", [previous.id]);
      }
    }).immediate();
    this.writerEpoch = epoch;
  }

  touch() {
    const now = this.now();
    this.db.run(`UPDATE sync_state SET last_activity=?
      WHERE scope=? AND id=? AND revision=? AND writer_epoch=? AND last_activity IS NOT ?`,
      [now, this.scope, this.history.id, this.revision, this.writerEpoch, now]);
  }

  private reply(id: string, reason?: "storage_failure" | "revision_conflict") {
    return encode(event("memory.updated", {
      update_id: id, revision: this.revision, outcome: reason ? "rejected" : "committed", reason,
    }));
  }

  private commit(pending: Pending) {
    const { update, next, received } = pending;
    const id = identifier(update.update_id);
    const digest = updateDigest(update);
    const refs = attachments(next);
    const retired = new Map<string, Buffer | null>();
    this.db.transaction(() => {
      const changed = this.db.run(
        `UPDATE sync_state SET revision=?, snapshot=?, last_update=NULL, last_digest=?, last_activity=?
         WHERE scope=? AND id=? AND revision=? AND writer_epoch=?`,
        [next.revision, JSON.stringify(next), digest, this.now(), this.scope, this.history.id, this.revision, this.writerEpoch]
      );
      if (changed.changes !== 1) throw new Conflict("Stale history writer");
      for (const blobId of attachments(this.snapshot).keys()) {
        if (refs.has(blobId) && !received.has(blobId)) continue;
        if (this.originalAttachments.has(blobId) && !this.retired.has(blobId)) {
          const row = this.readAttachment(blobId);
          retired.set(blobId, row ? Buffer.from(row.bytes) : null);
        }
        this.db.run("DELETE FROM sync_attachments WHERE history_id=? AND id=?", [this.history.id, blobId]);
      }
      for (const [blobId, data] of received) {
        this.db.run("INSERT INTO sync_attachments VALUES (?,?,?,?)",
          [this.history.id, blobId, refs.get(blobId)!.media, data]);
      }
    }).immediate();
    for (const [key, bytes] of retired) this.retired.set(key, bytes);
    this.snapshot = next;
    this.lastDigest = digest;
    this.pending = undefined;
    return this.reply(id);
  }

  private advance(pending: Pending) {
    const attachment = pending.missing.shift();
    if (!attachment) return this.commit(pending);
    const transfer = crypto.randomUUID();
    pending.download = { attachment, transfer, chunks: new Chunks() };
    return encode(event("memory.attachment.request", {
      attachment_id: attachment.id, transfer_id: transfer, update_id: pending.update.update_id,
    }));
  }

  private apply(update: Fields) {
    const id = identifier(update.update_id);
    if (id === this.snapshot.last_update_id)
      return this.reply(id, updateDigest(update) === this.lastDigest ? undefined : "revision_conflict");
    if (integer(update.base_revision) !== this.revision) return this.reply(id, "revision_conflict");
    // Of the six mutation arrays only item edits use decodeIfPresent (0x100b7ca34).
    check(update.origin_event_id == null || typeof update.origin_event_id === "string", "Invalid origin event");
    const deleteTasks = list(update.delete_task_ids);
    const upsertFiles = list(update.upsert_files);
    const deleteFiles = list(update.delete_file_ids);
    const upsertItems = optionalList(update.upsert_items);
    const next: Snapshot = {
      ...this.snapshot, revision: integer(this.revision + 1), last_update_id: id,
      next_task_id: integer(update.next_task_id, 1),
      tasks: merge("tasks", this.snapshot.tasks, list(update.upsert_tasks), deleteTasks),
      files: merge("files", this.snapshot.files, upsertFiles, deleteFiles),
      items: merge("items", this.snapshot.items, upsertItems, optionalList(update.delete_item_ids)),
    };
    if (next.next_task_id < this.snapshot.next_task_id) throw new Conflict("Task counter went backwards");
    const deleted = new Set(deleteTasks);
    const changed = new Set(upsertFiles.map(file => object(file).id));
    next.files = next.files.filter(file => !deleted.has(file.owner_task_id) || changed.has(file.id));
    validateRelations(next);
    // 0x10046885c counts tasks and files inside the empty-items snapshot.
    // Only restores of already-stored state can defer these rows.
    check(byteLength({ ...next, items: [] }) <= SNAPSHOT, "Tasks and files exceed the bootstrap limit");
    const cited = citedItems(next);
    const upsertOrder = new Map<string, number>();
    // Check upserts against the final file references before collecting older
    // orphans (0x100457f48, 0x10045a094). commit() retires their blobs atomically.
    for (const [index, value] of upsertItems.entries()) {
      const item = object(value);
      const id = identifier(item.id);
      check(!requiresCitation(item) || cited.has(id), "Reference-only history has no citing file");
      upsertOrder.set(id, index);
    }
    if (changed.size || deleted.size || deleteFiles.length)
      next.items = next.items.filter(item => !requiresCitation(item) || cited.has(identifier(item.id)));
    const known = attachments(this.snapshot);
    const missing: Attachment[] = [];
    let size = 0;
    for (const a of attachments(next).values()) {
      const old = known.get(a.id);
      if (old) {
        check(old.size === a.size && old.media === a.media, "Attachment identity changed");
        const position = upsertOrder.get(a.item);
        if (old.item === a.item) {
          // A matching manifest alone does not prove that its live bytes still exist (0x1004577ec).
          if (position === undefined || this.hasLiveAttachment(a)) continue;
        } else {
          // Each upsert releases omitted IDs (0x100458cc8) before the next insert.
          // attachments(next) enforces uniqueness. A new owner downloads its own bytes (0x100454200).
          const release = upsertOrder.get(old.item);
          check(release !== undefined && position !== undefined && release < position, "Attachment still in use");
        }
      }
      size += a.size;
      check(size <= MAX_ATTACHMENTS, "Attachments exceed update limit");
      missing.push(a);
    }
    this.pending = { update, next, missing, received: new Map() };
    return this.advance(this.pending);
  }

  private receiveAttachment(message: Fields) {
    const pending = this.pending;
    const download = pending?.download;
    check(pending && download && download.transfer === message.transfer_id &&
      download.attachment.id === message.attachment_id, "Unexpected attachment transfer");
    check(message.type === "memory.attachment.chunk", "Required attachment unavailable");
    const data = download.chunks.push(message, download.attachment.size);
    if (!data) return;
    check(matchesManifest(data, download.attachment), "Attachment does not match its manifest");
    pending.received.set(download.attachment.id, data);
    return this.advance(pending);
  }

  private hasLiveAttachment({ id, media, size }: Attachment) {
    return this.db.query(
      "SELECT 1 FROM sync_attachments WHERE history_id=? AND id=? AND media=? AND length(bytes)=?"
    ).get(this.history.id, id, media, size) !== null;
  }

  private readAttachment(id: string) {
    return this.db.query<{ bytes: Uint8Array }, [string, string]>(
      "SELECT bytes FROM sync_attachments WHERE history_id=? AND id=?"
    ).get(this.history.id, id);
  }

  private *provideAttachment(message: Fields) {
    const attachment_id = identifier(message.attachment_id);
    const transfer_id = identifier(message.transfer_id);
    check(message.update_id == null, "Unexpected update_id on archive read");
    const ref = this.originalAttachments.get(attachment_id);
    // Read the epoch and the blob from the same SQLite snapshot.
    const bytes = ref && this.db.transaction(() => {
      if (!this.isCurrent()) return;
      return this.retired.has(attachment_id) ? this.retired.get(attachment_id) : this.readAttachment(attachment_id)?.bytes;
    })();
    if (!ref || !bytes || !matchesManifest(bytes, ref)) {
      yield encode(event("memory.attachment.unavailable", { attachment_id, transfer_id }));
      return;
    }
    for (const { index, count, data } of split(Buffer.from(bytes))) {
      yield encode(event("memory.attachment.chunk", {
        attachment_id, transfer_id, index, count, data: data.toString("base64"),
      }));
    }
  }

  private receiveUpdate(message: Fields) {
    check(!this.pending, "Previous update awaiting attachments");
    check(("update" in message) !== ("chunk" in message), "Expected one update body");
    if ("update" in message) {
      check(!this.assembling, "Overlapping updates");
      return this.apply(object(message.update));
    }
    const chunk = object(message.chunk);
    const id = identifier(chunk.update_id);
    this.assembling ??= { id, chunks: new Chunks() };
    check(this.assembling.id === id, "Interleaved updates");
    const buffer = this.assembling.chunks.push(chunk);
    if (!buffer) return;
    const update = object(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(buffer)));
    check(update.update_id === id, "Update ID differs from chunks");
    this.assembling = undefined;
    return this.apply(update);
  }

  expire() {
    const id = this.assembling?.id ?? this.pending?.update.update_id;
    this.pending = undefined;
    this.assembling = undefined;
    if (id) return this.reply(identifier(id), "storage_failure");
  }

  *handle(message: Fields): Generator<Frame> {
    if (message.type === "memory.history.request") {
      const page = integer(message.page_index);
      check(message.origin_revision === this.origin.revision && page <= this.nextPage && this.pages[page], "Unknown history page");
      check(message.stream == null || message.stream === "gzip-binary-v1", "Unsupported history stream");
      // Only page zero starts the stream. The native loop advances the page
      // index until the archive signals completion (0x10036fb78).
      const stream = page === 0 && message.stream === "gzip-binary-v1";
      const end = stream ? this.pages.length : page + 1;
      for (let index = page; index < end; index++) {
        if (!this.isCurrent()) throw new Conflict("Stale history reader");
        yield* historyPage(this.pages[index]!, this.origin.revision, index, stream);
        this.nextPage = Math.max(this.nextPage, index + 1);
      }
      return;
    }
    if (message.type === "memory.attachment.request") {
      yield* this.provideAttachment(message);
      return;
    }
    check(message.type === "memory.update" || message.type === "memory.attachment.chunk" ||
      message.type === "memory.attachment.unavailable", "Unsupported history event");
    const incomingId = message.type === "memory.update"
      ? identifier(object(message.update ?? message.chunk).update_id)
      : undefined;
    const activeId = this.assembling?.id ?? this.pending?.update.update_id;
    check(!activeId || !incomingId || incomingId === activeId, "Interleaved updates");
    let response: string | undefined;
    try {
      if (!this.writerEpoch || !this.isCurrent()) throw new Conflict("Stale history writer");
      response = message.type === "memory.update" ? this.receiveUpdate(message) : this.receiveAttachment(message);
    } catch (error) {
      this.pending = undefined;
      this.assembling = undefined;
      if (!activeId && !incomingId) throw error;
      response = this.reply(identifier(activeId ?? incomingId),
        error instanceof Conflict ? "revision_conflict" : "storage_failure");
    }
    if (response) yield response;
  }
}
