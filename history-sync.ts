import { Database } from "bun:sqlite";
import { gzipSync } from "node:zlib";
import { isDeepStrictEqual } from "node:util";
import { check, encode, event, identifier, integer, KiB, MiB, object, type Fields } from "./protocol";

const CHUNK = 32 * KiB;
const MAX_CHUNKS = 256;
const MAX_ATTACHMENT = CHUNK * MAX_CHUNKS;
const MAX_ATTACHMENTS = 32 * MiB;
const PAGE = 256 * KiB; // 0x10044bb8c reserves two bytes for the JSON array delimiters.
const SNAPSHOT = 7 * MiB;
const collections = ["tasks", "files", "items"] as const;
type Collection = typeof collections[number];
type Snapshot = Record<Collection, Fields[]> & {
  version: number;
  revision: number;
  next_task_id: number;
  last_update_id?: string;
};
type Stored = { id: string; number: number; revision: number; snapshot: string; last_update: string | null };
type Attachment = { id: string; media: string; size: number };
type Download = { attachment: Attachment; transfer: string; chunks: Chunks };
type Pending = {
  update: Fields;
  next: Snapshot;
  missing: Attachment[];
  received: Map<string, Buffer>;
  download?: Download;
};
export type Frame = string | Buffer;

function list(value: unknown): unknown[] {
  if (value === undefined) return [];
  check(Array.isArray(value), "Expected a list");
  return value;
}

function key(id: unknown) {
  return typeof id === "number" ? String(integer(id)) : identifier(id);
}

function merge(collection: Collection, previous: Fields[], update: Fields) {
  const rows = new Map(previous.map(row => [key(row.id), row]));
  const changed = new Set<string>();
  const distinct = (value: unknown) => {
    const id = key(value);
    check(!changed.has(id), "Conflicting changes to the same record");
    changed.add(id);
    return id;
  };
  for (const id of list(update[`delete_${collection.slice(0, -1)}_ids`])) rows.delete(distinct(id));
  for (const value of list(update[`upsert_${collection}`])) {
    const row = object(value);
    const id = distinct(row.id);
    const old = rows.get(id);
    if (collection === "tasks") integer(row.id, 1);
    check(Buffer.byteLength(JSON.stringify(row)) <= MAX_ATTACHMENT - 3,
      "Archive record too large");
    if (row.revision != null) integer(row.revision);
    if (old?.revision != null && (row.revision == null || integer(row.revision) < integer(old.revision) ||
        (row.revision === old.revision && !isDeepStrictEqual(old, row))))
      throw new Conflict("Stale or conflicting record revision");
    rows.set(id, row);
  }
  return [...rows.values()];
}

function attachments(snapshot: Snapshot) {
  const result = new Map<string, Attachment>();
  for (const item of snapshot.items) {
    for (const value of list(item.attachments)) {
      const manifest = object(value);
      const id = identifier(manifest.id);
      const size = integer(manifest.byte_count, 1);
      const media = identifier(manifest.media_type);
      check(media === "image/jpeg" || media === "audio/wav", "Unsupported attachment media");
      check(size <= MAX_ATTACHMENT && !result.has(id), "Invalid or duplicate attachment");
      result.set(id, { id, size, media });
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

function archivePages(items: Fields[]) {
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
function planRestore(origin: Snapshot, session: HistorySync["history"]) {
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
  if (sequence) history.last_item_sequence = sequence;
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
      task_id, count: files.length, wire_bytes: byteLength(files),
    }));
    let size = 2;
    for (const [, files] of entries) {
      const length = byteLength(files) - 2;
      check(length + 2 <= MAX_ATTACHMENT, "Deferred file folder exceeds transfer limit");
      if (!folders.length || size + 1 + length > PAGE) {
        folders.push([]);
        size = 2;
      }
      const page = folders.at(-1)!;
      size += Number(page.length > 0) + length;
      page.push(...files);
    }
    if (byteLength(base) > SNAPSHOT) {
      base.tasks = origin.tasks.filter(t => t.state === "active");
      const deferred = origin.tasks.filter(t => t.state !== "active").sort((a, b) => Number(b.id) - Number(a.id));
      if (deferred.length) {
        base.deferred_tasks = {
          ids: deferred.map(t => t.id), visible_count: deferred.filter(t => !t.hidden).length,
          submission_ids: deferred.flatMap(t => t.submission_id ? [t.submission_id] : []),
          wire_bytes: byteLength(deferred),
        };
        pages.push(...archivePages(deferred));
      }
    }
  }
  let size = byteLength(base);
  if (size > SNAPSHOT) {
    check(session.resume, "A history checkpoint requires a resumed session");
    const { revision, last_update_id } = origin;
    return { restore: { history: { ...history, remaining_items: sorted.length },
      state_checkpoint: { revision, last_update_id } }, pages: archivePages(sorted) };
  }
  for (const item of sorted) {
    size += byteLength(item) + Number(base.items.length > 0);
    if (size > SNAPSHOT) break;
    base.items.push(item);
  }
  const remaining = sorted.slice(base.items.length);
  history.remaining_items = remaining.length;
  pages.push(...folders, ...archivePages(remaining));
  if (!pages.length) pages.push(...(sorted.length ? archivePages(sorted) : [[]]));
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
  private readonly retired = new Map<string, Buffer>();
  private readonly originalAttachments: Map<string, Attachment>;
  private assembling?: { id: string; chunks: Chunks };
  private pending?: Pending;
  private lastUpdate?: Fields;

  constructor(private db: Database, private scope: string, fresh = false) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sync_state (
        scope TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, number INTEGER NOT NULL,
        revision INTEGER NOT NULL, snapshot TEXT NOT NULL, last_update TEXT
      );
      CREATE TABLE IF NOT EXISTS sync_attachments (
        history_id TEXT NOT NULL, id TEXT NOT NULL, media TEXT NOT NULL, bytes BLOB NOT NULL,
        PRIMARY KEY (history_id, id)
      );
    `);
    const stored = db.query<Stored, [string]>(
      "SELECT id, number, revision, snapshot, last_update FROM sync_state WHERE scope=?"
    ).get(scope);
    const resume = !fresh && !!stored;
    this.history = {
      id: resume ? stored.id : crypto.randomUUID(),
      number: resume ? stored.number : (stored?.number ?? 0) + 1,
      resume, retention_days: 30,
    };
    this.snapshot = resume ? JSON.parse(stored.snapshot) :
      { version: 1, revision: 0, next_task_id: 1, tasks: [], files: [], items: [] };
    if (resume && stored.last_update) this.lastUpdate = JSON.parse(stored.last_update);
    this.origin = this.snapshot;
    const plan = planRestore(this.origin, this.history);
    this.restore = plan.restore;
    this.pages = plan.pages;
    this.originalAttachments = attachments(this.origin);
    if (resume) check(this.snapshot.revision === stored.revision, "Inconsistent persisted revision");
    if (stored) this.previous = { id: stored.id, revision: stored.revision };
  }

  private readonly previous?: Pick<Stored, "id" | "revision">;
  private current() {
    return this.db.query<Pick<Stored, "id" | "revision">, [string]>(
      "SELECT id, revision FROM sync_state WHERE scope=?"
    ).get(this.scope);
  }

  get revision() { return this.snapshot.revision; }
  get tasks(): readonly Fields[] { return this.snapshot.tasks; }
  get incomplete() { return !!(this.pending || this.assembling); }

  bootstrap(): Fields { return this.restore; }

  // Do not replace the last usable history if opening a new connection failed.
  confirm() {
    const previous = this.previous;
    this.db.transaction(() => {
      const current = this.current();
      if (current?.id !== previous?.id || current?.revision !== previous?.revision)
        throw new Conflict("History changed during startup");
      if (this.history.resume) return;
      this.db.run("INSERT OR REPLACE INTO sync_state (scope,id,number,revision,snapshot) VALUES (?,?,?,?,?)",
        [this.scope, this.history.id, this.history.number, 0, JSON.stringify(this.snapshot)]);
      if (previous) this.db.run("DELETE FROM sync_attachments WHERE history_id=?", [previous.id]);
    }).immediate();
  }

  private reply(id: string, reason?: "storage_failure" | "revision_conflict") {
    return encode(event("memory.updated", {
      update_id: id, revision: this.revision, outcome: reason ? "rejected" : "committed", reason,
    }));
  }

  private commit(pending: Pending) {
    const { update, next, received } = pending;
    const id = identifier(update.update_id);
    const refs = attachments(next);
    const retired = new Map<string, Buffer>();
    this.db.transaction(() => {
      const changed = this.db.run(
        "UPDATE sync_state SET revision=?, snapshot=?, last_update=? WHERE scope=? AND id=? AND revision=?",
        [next.revision, JSON.stringify(next), JSON.stringify(update), this.scope, this.history.id, this.revision]
      );
      if (changed.changes !== 1) throw new Conflict("Stale history writer");
      for (const [blobId, data] of received) {
        this.db.run("INSERT INTO sync_attachments VALUES (?,?,?,?)",
          [this.history.id, blobId, refs.get(blobId)!.media, data]);
      }
      for (const blobId of attachments(this.snapshot).keys()) {
        if (refs.has(blobId)) continue;
        if (this.originalAttachments.has(blobId)) {
          const row = this.readAttachment(blobId);
          if (row) retired.set(blobId, Buffer.from(row.bytes));
        }
        this.db.run("DELETE FROM sync_attachments WHERE history_id=? AND id=?", [this.history.id, blobId]);
      }
    }).immediate();
    for (const [key, bytes] of retired) this.retired.set(key, bytes);
    this.snapshot = next;
    this.lastUpdate = update;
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
    if (id === this.snapshot.last_update_id) {
      const current = this.current();
      const same = current?.id === this.history.id && current.revision === this.revision &&
        isDeepStrictEqual(update, this.lastUpdate);
      return this.reply(id, same ? undefined : "revision_conflict");
    }
    if (integer(update.base_revision) !== this.revision) return this.reply(id, "revision_conflict");
    const next: Snapshot = {
      ...this.snapshot, revision: integer(this.revision + 1), last_update_id: id,
      next_task_id: integer(update.next_task_id ?? this.snapshot.next_task_id, 1),
    };
    for (const name of collections) next[name] = merge(name, this.snapshot[name], update);
    if (next.next_task_id < this.snapshot.next_task_id) throw new Conflict("Task counter went backwards");
    for (const row of next.tasks) {
      if (typeof row.id === "number") next.next_task_id = Math.max(next.next_task_id, integer(row.id + 1));
    }
    if (byteLength({ ...next, items: [] }) > SNAPSHOT) {
      const plan = planRestore(next, { ...this.history, resume: true });
      check("state_snapshot" in plan.restore, "Task and file snapshot exceeds bootstrap limit");
    }
    const known = attachments(this.snapshot);
    const missing: Attachment[] = [];
    let size = 0;
    for (const a of attachments(next).values()) {
      const old = known.get(a.id);
      if (old) {
        check(old.size === a.size && old.media === a.media, "Attachment identity changed");
        continue;
      }
      check(!this.retired.has(a.id), "Attachment ID already used by the archive");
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
    check(data.length === download.attachment.size, "Attachment size mismatch");
    pending.received.set(download.attachment.id, data);
    return this.advance(pending);
  }

  private readAttachment(id: string) {
    return this.db.query<{ bytes: Uint8Array }, [string, string]>(
      "SELECT bytes FROM sync_attachments WHERE history_id=? AND id=?"
    ).get(this.history.id, id);
  }

  private *provideAttachment(message: Fields) {
    const attachment_id = identifier(message.attachment_id);
    const transfer_id = identifier(message.transfer_id);
    const ref = attachments(this.snapshot).get(attachment_id) ?? this.originalAttachments.get(attachment_id);
    const saved = this.retired.get(attachment_id);
    const row = ref && (saved ? { bytes: saved } : this.readAttachment(attachment_id));
    if (!row || row.bytes.length !== ref?.size) {
      yield encode(event("memory.attachment.unavailable", { attachment_id, transfer_id }));
      return;
    }
    for (const { index, count, data } of split(Buffer.from(row.bytes))) {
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
      check(message.origin_revision === this.origin.revision && this.pages[page], "Unknown history page");
      check(message.stream == null || message.stream === "gzip-binary-v1", "Unsupported history stream");
      // Only page zero starts the stream. The native loop advances the page
      // index until the archive signals completion (0x10036fb78).
      const stream = page === 0 && message.stream === "gzip-binary-v1";
      const end = stream ? this.pages.length : page + 1;
      for (let index = page; index < end; index++)
        yield* historyPage(this.pages[index]!, this.origin.revision, index, stream);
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
