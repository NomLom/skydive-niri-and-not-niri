import { afterEach, expect, test } from "bun:test";
import type { RTCDataChannel } from "werift";
import { Desktop, ntpNow, type Action } from "./desktop/desktop";
import { HistorySync, RestoreRejected } from "./history-sync";
import { emptyUpdate } from "./history-sync.fixtures";
import { decode, encode, type Fields, type Message } from "./protocol";
import { SkydiveSession } from "./main";

const sessions: SkydiveSession[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) {
    await session.close();
    session.history.db.close();
  }
});

// Exercise the client's actual channel callbacks without signaling or real I/O.
async function fixture(start = true) {
  const sent: Message[] = [], errors: unknown[] = [], actions: Action[] = [];
  let listener: (data: string) => void;
  let stopped = false, title: string | null = null;
  const dc = {
    readyState: "open", bufferedAmount: 0,
    onMessage: { subscribe(fn: typeof listener) { listener = fn; } },
    send(data: string) { sent.push(decode(data)); },
  } as unknown as RTCDataChannel;
  const size = { width: 320, height: 240 };
  const desktop = new Desktop({
    input: { isolated: false, heldModifiers: [], async perform(a) { actions.push(a); }, async release() {} },
    capture: { async open() { return { name: "test", picture: size, logical: size }; },
      async capture() { throw Error("unexpected capture"); }, close() { stopped = true; } },
    overlay: { drawing: true, confirmation: true, angle() {}, async start() {}, stop() {}, setMicState() {},
      setTask(t) { title = t; }, async render() {}, async confirm() { return "continued"; } },
  });
  await desktop.open(new AbortController().signal, () => {});
  const session = new SkydiveSession(desktop, ":memory:");
  sessions.push(session);
  const state = session["state"];
  const db = session.history.db;
  const sync = new HistorySync(db, "local");
  const ready = Promise.withResolvers<void>();
  session["dc"] = dc;
  const bind = (s: HistorySync) => session["bindChannel"](dc, state, s, "pagedTasks", ready, e => errors.push(e));
  bind(sync);
  state.answer({ session: { id: "s" }, transport: { type: "webrtc", sdp: "test" } });
  const receive = (message: Fields) => listener(encode(message));
  if (start) {
    receive({ type: "session.created", session: { id: "s", history: sync.bootstrap().history, state_revision: 0 } });
    await ready.promise;
  }
  let seq = 0;
  const batch = (stamp: number | undefined, ...commands: Fields[]) => {
    const queue = session["commands"]!;
    receive({ type: "computer.commands", batch_seq: ++seq, input_video_capture_ntp_ms: stamp,
      updates: commands.map((command, i) => ({ op: "ready", command, command_id: seq + "-" + i })) });
    return queue.drain();
  };
  const commands = (...commands: Fields[]) => batch(undefined, ...commands);
  const accept = (message: Message) => receive({ type: "input.accepted", client_event_id: message.event_id,
    submission_id: message.submission_id, delivery: "inference_transport" });
  const frame = (stamp = ntpNow()) => {
    desktop.frames.sent(desktop.frames.generation, stamp, stamp);
    return stamp;
  };
  return { session, state, sync, db, sent, receive, commands, batch, frame, accept, actions, errors, bind,
    title: () => title, stopped: () => stopped };
}

test("output and review receipts keep the session open and release only reviewed actions", async () => {
  const f = await fixture();
  f.frame();
  await f.commands({ type: "computer.canvas.list" });
  f.accept(f.sent.at(-1)!);
  await f.commands({ type: "computer.confirm", action: "Continue?", at: [20, 30], ms: 5000 }, { type: "computer.click" });
  const [review, skipped] = f.sent.slice(-2);
  expect(review?.results).toMatchObject([{ status: "succeeded", output: { review: "continued" } }]);
  expect(skipped?.results).toMatchObject([{ status: "skipped", code: "stale_context" }]);
  f.accept(skipped!);
  expect(f.state.awaitingContext).toBeTrue();
  f.accept(review!);
  await f.commands({ type: "computer.click" });
  expect(f.actions).toMatchObject([{ type: "click", at: { x: 20, y: 30 } }]);
  expect(f.state.ready).toBeTrue();
  expect(f.errors).toEqual([]);
});

test("user receipt invalidates frames sent between submit and acknowledgment", async () => {
  const f = await fixture();
  f.session.sendText("test");
  const message = f.sent[0]!;
  const stamp = f.frame();
  const click = { type: "computer.click" };
  await f.batch(stamp, click);
  expect(f.actions).toEqual([]);
  f.accept(message);
  await f.batch(stamp, click);
  expect(f.actions).toEqual([]);
  expect(f.state.awaitingContext).toBeFalse();
  await f.batch(f.frame(stamp + 100), click);
  expect(f.actions).toHaveLength(1);
  expect(f.errors).toEqual([]);
});

test("a duplicate user receipt leaves fresh commands and history untouched", async () => {
  const f = await fixture();
  f.session.sendText("test");
  const message = f.sent[0]!;
  f.accept(message);
  const pending = f.batch(f.frame(), { type: "computer.click", at: [20, 30] });
  f.accept(message);
  await pending;
  expect(f.errors).toEqual([]);
  expect(f.actions).toHaveLength(1);
  expect(f.session.history.recent().filter(row => row.kind === "input.accepted")).toHaveLength(1);
});

test("a nested user error dismisses only its submission and leaves other turns pending", async () => {
  const f = await fixture();
  f.session.sendText("first");
  f.session.sendText("second");
  const [first, second] = f.sent;
  const turn = f.session.waitTurn(1);
  f.receive({ type: "error", client_event_id: second!.event_id,
    error: { client_event_id: "unknown", message: "unrelated" } });
  expect(f.session.history.listTasks().map(t => t.state)).toEqual(["active", "active"]);
  f.receive({ type: "error", error: { client_event_id: first!.event_id, message: "rejected" } });
  expect(f.session.history.listTasks().map(t => t.state)).toEqual(["active", "dismissed"]);
  expect(f.state.awaitingContext).toBeTrue();
  f.accept(second!);
  expect(f.state.awaitingContext).toBeFalse();
  await f.commands({ type: "computer.stop" });
  expect(await turn).toBe("stop");
  expect(f.session.history.listTasks().map(t => t.state)).toEqual(["done", "dismissed"]);
  expect(f.errors).toEqual([]);
});

test("a late user rejection preserves the newer turn's queued commands and fresh frames", async () => {
  const f = await fixture();
  f.session.sendText("first");
  f.session.sendText("second");
  const [first, second] = f.sent;
  f.accept(second!);
  const turn = f.session.waitTurn(1);
  const stamp = f.frame();
  const queued = f.commands({ type: "computer.canvas.list" });
  f.receive({ type: "error", error: { client_event_id: first!.event_id, message: "late rejection" } });
  await queued;
  expect(f.sent.at(-1)?.results).toMatchObject([{ status: "succeeded" }]);
  await f.batch(stamp, { type: "computer.click", at: [12, 34] }, { type: "computer.stop" });
  expect(f.actions).toHaveLength(1);
  expect(await turn).toBe("stop");
  expect(f.session.history.listTasks().map(t => t.state)).toEqual(["done", "dismissed"]);
  expect(f.errors).toEqual([]);
});

test("a rejected user input clears its task and releases the context gate", async () => {
  const f = await fixture();
  f.session.sendText("test");
  const turn = f.session.waitTurn(1);
  f.receive({ type: "error", error: { client_event_id: f.sent[0]!.event_id, message: "rejected" } });
  expect(f.state.awaitingContext).toBeFalse();
  expect(await turn).toBe("server error");
  await f.commands({ type: "computer.stop" });
  expect(f.session.history.listTasks()[0]?.state).toBe("dismissed");
  expect(f.errors).toEqual([]);
});

test("a rejected command result leaves the newer submission pending", async () => {
  const f = await fixture();
  await f.commands({ type: "computer.canvas.list" });
  const result = f.sent.at(-1)!;
  f.session.sendText("new turn");
  const submission = f.sent.at(-1)!;
  const turn = f.session.waitTurn(1);
  f.receive({ type: "error", error: { client_event_id: result.event_id, message: "late rejection" } });
  expect(f.state.awaitingContext).toBeTrue();
  f.accept(submission);
  await f.commands({ type: "computer.stop" });
  expect(await turn).toBe("stop");
  expect(f.errors).toEqual([]);
});

for (const command of [{ type: "computer.canvas.list" },
  { type: "computer.confirm", at: [20, 30], action: "Continue?", ms: 5000 }]) {
  test(`a late ${command.type} rejection does not interrupt a newer accepted turn`, async () => {
    const f = await fixture();
    const stamp = f.frame();
    await f.commands(command);
    const result = f.sent.at(-1)!;
    f.session.sendText("new turn");
    const turn = f.session.waitTurn(1);
    f.accept(f.sent.at(-1)!);
    const fresh = f.frame(stamp + 100);
    f.receive({ type: "error", error: { client_event_id: result.event_id, message: "late rejection" } });
    expect(f.state.awaitingContext).toBeFalse();
    await f.batch(fresh, { type: "computer.click", at: [20, 30] }, { type: "computer.stop" });
    expect(f.actions).toHaveLength(1);
    expect(await turn).toBe("stop");
    expect(f.errors).toEqual([]);
  });

  test(`a current ${command.type} rejection still ends its turn`, async () => {
    const f = await fixture();
    f.session.sendText("current");
    f.accept(f.sent.at(-1)!);
    const turn = f.session.waitTurn(1);
    await f.batch(f.frame(), command);
    f.receive({ type: "error", error: { client_event_id: f.sent.at(-1)!.event_id, message: "rejected" } });
    expect(await turn).toBe("server error");
    expect(f.state.awaitingContext).toBeFalse();
    expect(f.errors).toEqual([]);
  });
}

test("a server error without a client event still ends the current turn", async () => {
  const f = await fixture();
  f.session.sendText("test");
  const turn = f.session.waitTurn(1);
  f.receive({ type: "error", error: { message: "server error" } });
  expect(await turn).toBe("server error");
});

test("a rejected review releases the context gate and invalidates old frames", async () => {
  const f = await fixture();
  const stamp = f.frame();
  await f.commands({ type: "computer.confirm", at: [20, 30], action: "Continue?", ms: 5000 });
  expect(f.state.awaitingContext).toBeTrue();
  f.receive({ type: "error", error: { client_event_id: f.sent[0]!.event_id, message: "rejected" } });
  expect(f.state.awaitingContext).toBeFalse();
  const click = { type: "computer.click", at: [20, 30] };
  await f.batch(stamp, click);
  expect(f.actions).toEqual([]);
  await f.batch(f.frame(stamp + 100), click);
  expect(f.actions).toHaveLength(1);
  expect(f.errors).toEqual([]);
});

test("an incomplete edit is visible to the immediately following command", async () => {
  const f = await fixture();
  f.frame();
  const chunk = (index: number, data: string) => f.receive({ type: "memory.update",
    chunk: { update_id: "edit", index, count: 2, data: Buffer.from(data).toString("base64") } });
  const edit = JSON.stringify({ ...emptyUpdate, update_id: "edit" });
  chunk(0, edit.slice(0, 20));
  const pending = f.commands({ type: "computer.click" });
  chunk(1, edit.slice(20));
  await pending;
  expect(f.sync.revision).toBe(1);
  expect(String(f.errors[0])).toContain("incomplete");
  expect(f.actions).toEqual([]);
});

test("hangup stops capture, closing the session before another command can run", async () => {
  const f = await fixture();
  await f.commands({ type: "computer.hangup" });
  expect(f.sent.at(-1)?.results).toMatchObject([{ status: "skipped", code: "stale_context" }]);
  f.frame();
  await f.commands({ type: "computer.hangup" }, { type: "computer.click" });
  expect(f.sent.at(-1)?.results).toMatchObject([{ status: "succeeded" }]);
  expect(f.stopped()).toBeTrue();
  expect(f.session.connected).toBeFalse();
  expect(f.actions).toEqual([]);
  expect(f.errors).toEqual([]);
});

async function taskFixture(activeSource: "typed" | "spoken_summary" = "typed") {
  const f = await fixture();
  const submit = (id: number, title: string, state: string, source = "typed") => {
    let submission_id;
    if (source === "typed") {
      f.session.sendText(title);
      const m = f.sent.at(-1)!;
      f.accept(m);
      submission_id = m.submission_id;
    }
    return { id, title, state, request: title, source, hidden: false, created: 1, submission_id };
  };
  const update = (fields: Fields) => {
    const base_revision = f.sync.revision;
    const update = { ...emptyUpdate, base_revision, update_id: "u" + base_revision, next_task_id: 100, ...fields };
    f.receive({ type: "memory.update", update });
    expect(f.sync.revision).toBe(base_revision + 1);
  };
  const first = submit(52, "one", "queued"), second = submit(37, "two", "active", activeSource);
  update({ upsert_tasks: [first, second] });
  const addItem = () => update({ upsert_items: [{ id: "session1/window0/item000001", kind: "command",
    revision: 1, created: 1, expires_at: 4_000_000_000, task_ids: [], ciphertext: "opaque" }] });
  const tasks = () => f.session.history.listTasks().map(row => [row.request, row.state]);
  return { ...f, first, second, update, addItem, tasks };
}

test("remote task commands follow submission IDs even after acceptance", async () => {
  const f = await taskFixture();
  await f.commands({ type: "computer.task.finish", task_id: 731 });
  expect(f.tasks()).toEqual([["two", "active"], ["one", "active"]]);
  await f.commands({ type: "computer.task.activate", task_id: 52 });
  expect(f.title()).toBe("one");
  await f.commands({ type: "computer.task.dismiss", task_id: 37 });
  expect(f.title()).toBe("one");
  await f.commands({ type: "computer.task.finish", task_id: 52 });
  expect(f.title()).toBeNull();
  expect(f.tasks()).toEqual([["two", "dismissed"], ["one", "done"]]);
  expect(f.errors).toEqual([]);
});

for (const type of ["task.dismiss", "task.finish", "stop", "finish"]) {
  test(`queued ${type} keeps its original task when a later edit changes the selection`, async () => {
    const f = await taskFixture();
    const command = type.startsWith("task.") ? { type: "computer." + type, task_id: f.second.id }
      : { type: "computer." + type };
    const pending = f.commands(command);
    const active = { ...f.first, state: "active" };
    f.update({ delete_task_ids: [f.second.id], upsert_tasks: [active] });
    expect(f.title()).toBe("one");
    await pending;
    expect(f.sent.at(-1)?.results).toMatchObject([{ status: "succeeded" }]);
    expect(f.tasks()).toEqual([["two", type === "task.dismiss" ? "dismissed" : "done"], ["one", "active"]]);
    expect(f.title()).toBe("one");
    expect(f.sync.tasks).toEqual([active]);
    const original = f.session.history.localTask(f.second.submission_id);
    expect(f.db.query("SELECT task_id FROM history_items WHERE kind IN ('command', 'command_result')").all())
      .toEqual([{ task_id: original }, { task_id: original }]);
    await f.commands({ type: "computer.stop" });
    expect(f.tasks()[1]).toEqual(["one", "done"]);
    expect(f.errors).toEqual([]);
  });
}

test("queued activation and stop share a selection without replacing a newer activation", async () => {
  const f = await taskFixture();
  const pending = f.commands({ type: "computer.task.activate", task_id: f.first.id }, { type: "computer.stop" });
  const active = { ...f.second, id: 73, title: "new selection" };
  f.update({ delete_task_ids: [f.second.id], upsert_tasks: [active] });
  const turn = f.session.waitTurn(1);
  await pending;
  expect(f.tasks()).toEqual([["two", "active"], ["one", "done"]]);
  expect(f.title()).toBe("new selection");
  await f.commands({ type: "computer.finish" });
  expect(await turn).toBe("finish");
  expect(f.errors).toEqual([]);
});

test("a queued stop leaves a new activation after an existing active row untouched", async () => {
  const f = await taskFixture();
  const stop = f.commands({ type: "computer.stop" });
  const next = { ...f.second, id: 74, title: "new", submission_id: "new" };
  f.update({ upsert_tasks: [next] });
  const turn = f.session.waitTurn(1);
  await stop;
  expect(f.tasks()).toEqual([["two", "done"], ["one", "active"]]);
  expect(f.title()).toBe("new");
  await f.commands({ type: "computer.finish" });
  expect(await turn).toBe("finish");
  expect(f.errors).toEqual([]);
});

test("restore selects the first active task and later edits cannot revive older activations", async () => {
  const f = await fixture(false);
  f.sync.confirm();
  const first = { id: 37, title: "first", state: "active", source: "spoken_summary",
    request: "first", hidden: false, created: 1 };
  const second = { ...first, id: 74, title: "second" };
  Array.from(f.sync.handle({ type: "memory.update",
    update: { ...emptyUpdate, next_task_id: 75, upsert_tasks: [first, second] } }));
  const sync = new HistorySync(f.db, "local");
  f.bind(sync);
  f.receive({ type: "session.created", session: { id: "s", history: sync.bootstrap().history, state_revision: 1 } });
  expect(f.title()).toBe("first");
  await f.commands({ type: "computer.finish" });
  f.receive({ type: "memory.update", update: { ...emptyUpdate, base_revision: 1, update_id: "rename",
    next_task_id: 75, upsert_tasks: [{ ...second, title: "renamed" }] } });
  expect(f.title()).toBeNull();
  f.receive({ type: "memory.update", update: { ...emptyUpdate, base_revision: 2, update_id: "delete",
    next_task_id: 75, delete_task_ids: [first.id] } });
  expect(sync.revision).toBe(3);
  expect(f.title()).toBeNull();
  expect(f.errors).toEqual([]);
});

test("an omitted submission ID becoming null keeps the queued activation across a spoken task rename", async () => {
  const f = await taskFixture("spoken_summary");
  expect(f.sync.tasks[1]).not.toHaveProperty("submission_id");
  const activate = f.commands({ type: "computer.task.activate", task_id: f.first.id });
  f.update({ upsert_tasks: [{ ...f.second, title: "renamed", submission_id: null }] });
  expect(f.sync.tasks[1]?.submission_id).toBeNull();
  expect(f.title()).toBe("renamed");
  await activate;
  expect(f.title()).toBe("one");
  await f.commands({ type: "computer.stop" });
  expect(f.tasks()).toEqual([["one", "done"]]);
  expect(f.errors).toEqual([]);
});

test("a queued activation survives removal of the previous task", async () => {
  const f = await taskFixture();
  const activate = f.commands({ type: "computer.task.activate", task_id: f.first.id });
  f.update({ delete_task_ids: [f.second.id] });
  expect(f.title()).toBeNull();
  await activate;
  expect(f.title()).toBe("one");
  await f.commands({ type: "computer.stop" });
  expect(f.tasks()).toEqual([["two", "active"], ["one", "done"]]);
  expect(f.errors).toEqual([]);
});

for (const change of ["deleted", "done"]) {
  test(`a later stop follows a pending activation when the previous task is ${change}`, async () => {
    const f = await taskFixture();
    const activate = f.commands({ type: "computer.task.activate", task_id: f.first.id });
    f.update(change === "deleted" ? { delete_task_ids: [f.second.id] }
      : { upsert_tasks: [{ ...f.second, state: "done" }] });
    const stop = f.commands({ type: "computer.stop" });
    await Promise.all([activate, stop]);
    expect(f.tasks()).toEqual([["two", "active"], ["one", "done"]]);
    expect(f.title()).toBeNull();
    expect(f.errors).toEqual([]);
  });
}

test("deleting a task while its stop waits still ends the turn", async () => {
  const f = await taskFixture();
  const turn = f.session.waitTurn(1);
  const stop = f.commands({ type: "computer.stop" });
  f.update({ delete_task_ids: [f.second.id] });
  expect(f.title()).toBeNull();
  await stop;
  expect(await turn).toBe("stop");
  expect(f.tasks()).toEqual([["two", "done"], ["one", "active"]]);
  expect(f.errors).toEqual([]);
});

test("reusing a deleted task ID cannot revive a pending activation", async () => {
  const f = await taskFixture();
  const activate = f.commands({ type: "computer.task.activate", task_id: f.first.id });
  f.update({ delete_task_ids: [f.first.id] });
  f.update({ upsert_tasks: [f.first] });
  await activate;
  f.addItem();
  expect(f.title()).toBeNull();
  await f.commands({ type: "computer.stop" });
  expect(f.tasks()).toEqual([["two", "active"], ["one", "active"]]);
  expect(f.errors).toEqual([]);
});

test("an earlier queued activation guides a later batch across title edits", async () => {
  const f = await taskFixture();
  const activate = f.commands({ type: "computer.task.activate", task_id: f.first.id });
  f.update({ upsert_tasks: [{ ...f.first, title: "renamed" }] });
  const stop = f.commands({ type: "computer.stop" });
  await Promise.all([activate, stop]);
  expect(f.tasks()).toEqual([["two", "active"], ["one", "done"]]);
  expect(f.title()).toBeNull();
  expect(f.errors).toEqual([]);
});

test("a stop queued after removal cannot finish an earlier pending activation", async () => {
  const f = await taskFixture();
  const activate = f.commands({ type: "computer.task.activate", task_id: f.first.id });
  f.update({ delete_task_ids: [f.first.id] });
  const stop = f.commands({ type: "computer.stop" });
  await Promise.all([activate, stop]);
  expect(f.tasks()).toEqual([["two", "active"], ["one", "active"]]);
  expect(f.title()).toBeNull();
  expect(f.errors).toEqual([]);
});

for (const change of ["renamed", "deleted", "done", "remapped"]) {
  test(`queued activation reconciles a ${change} target before displaying it`, async () => {
    const f = await taskFixture();
    const pending = f.commands({ type: "computer.task.activate", task_id: f.first.id });
    const edited = { ...f.first, title: "edited" };
    if (change === "done") edited.state = "done";
    if (change === "remapped") edited.submission_id = "another";
    f.update(change === "deleted" ? { delete_task_ids: [f.first.id] } : { upsert_tasks: [edited] });
    await pending;
    expect(f.title()).toBe(change === "renamed" ? "edited" : null);
    await f.commands({ type: "computer.stop" });
    expect(f.tasks()).toEqual([["two", "active"], ["one", change === "renamed" ? "done" : "active"]]);
    expect(f.errors).toEqual([]);
  });
}

test("a new submission interrupts queued task commands", async () => {
  const f = await taskFixture();
  const pending = f.commands({ type: "computer.task.dismiss", task_id: f.second.id }, { type: "computer.stop" });
  f.session.sendText("three");
  f.accept(f.sent.at(-1)!);
  await pending;
  expect(f.sent.at(-1)?.results).toMatchObject([{ status: "skipped", code: "stale_context" }]);
  expect(f.tasks()).toEqual([["three", "active"], ["two", "active"], ["one", "active"]]);
  expect(f.errors).toEqual([]);
});

test("unrelated edits keep the command-selected task for stop without rewriting server state", async () => {
  const f = await taskFixture();
  await f.commands({ type: "computer.task.activate", task_id: f.first.id });
  f.addItem();
  expect(f.title()).toBe("one");
  expect(f.sync.tasks).toEqual([f.first, f.second]);
  f.update({ upsert_tasks: [{ ...f.second, title: "renamed" }] });
  expect(f.title()).toBe("one");
  f.update({ upsert_tasks: [{ ...f.first, title: "selected" }] });
  expect(f.title()).toBe("selected");
  await f.commands({ type: "computer.stop" });
  expect(f.tasks()).toEqual([["two", "active"], ["one", "done"]]);
  expect(f.errors).toEqual([]);
});

for (const change of ["deleted", "done"]) {
  test(`a ${change} command-selected task does not revive a dismissed task`, async () => {
    const f = await taskFixture();
    await f.commands({ type: "computer.task.activate", task_id: f.first.id },
      { type: "computer.task.dismiss", task_id: f.second.id });
    expect(f.title()).toBe("one");
    f.update(change === "deleted" ? { delete_task_ids: [f.first.id] }
      : { upsert_tasks: [{ ...f.first, state: "done" }] });
    expect(f.title()).toBeNull();
    await f.commands({ type: "computer.stop" });
    expect(f.tasks()[0]).toEqual(["two", "dismissed"]);
    expect(f.errors).toEqual([]);
  });
}

for (const action of ["finish", "dismiss"]) {
  test(`memory edits after task.${action} wait for a new active task`, async () => {
    const f = await taskFixture();
    await f.commands({ type: "computer.task." + action, task_id: f.second.id });
    f.addItem();
    expect(f.title()).toBeNull();
    await f.commands({ type: "computer.stop" });
    expect(f.tasks()[0]).toEqual(["two", action === "finish" ? "done" : "dismissed"]);
    f.update({ upsert_tasks: [{ ...f.first, state: "active" }, { ...f.second, state: "queued" }] });
    expect(f.title()).toBe("one");
    f.update({ delete_task_ids: [f.first.id] });
    expect(f.title()).toBeNull();
    expect(f.errors).toEqual([]);
  });
}

test("a new submission survives item edits while the old task is still active on the server", async () => {
  const f = await taskFixture();
  f.session.sendText("three");
  const submission = f.sent.at(-1)!;
  f.addItem();
  f.accept(submission);
  await f.commands({ type: "computer.stop" });
  expect(f.tasks()).toEqual([["three", "done"], ["two", "active"], ["one", "active"]]);
  expect(f.errors).toEqual([]);
});

test("a partial session.created cannot confirm a fresh replacement", async () => {
  const f = await fixture(false);
  f.sync.confirm();
  const id = f.sync.history.id;
  const item = { id: "session1/window0/item000001", kind: "command", revision: 1,
    created: 1, expires_at: 4_000_000_000, task_ids: [], ciphertext: "opaque" };
  Array.from(f.sync.handle({ type: "memory.update", update: { ...emptyUpdate, upsert_items: [item] } }));
  f.bind(new HistorySync(f.db, "local", true));
  f.receive({ type: "session.created", session: { id: "s" } });
  expect(f.errors).toHaveLength(1);
  expect(f.state.ready).toBeFalse();
  const persisted = new HistorySync(f.db, "local");
  expect(persisted.history.id).toBe(id);
  expect(persisted.revision).toBe(1);
});

test("pre-ready protocol errors preserve the requested restore downgrade", async () => {
  const f = await fixture(false);
  f.sync.confirm();
  const item = { id: "session1/window0/item000002", kind: "command", revision: 1,
    created: 1, expires_at: 4_000_000_000, task_ids: [], ciphertext: "opaque" };
  Array.from(f.sync.handle({ type: "memory.update", update: { ...emptyUpdate, upsert_items: [item] } }));
  f.bind(new HistorySync(f.db, "local"));
  f.receive({ type: "error", error: { code: "invalid_session", message: "Unsupported field in session.history." } });
  expect(f.errors[0]).toBeInstanceOf(RestoreRejected);
  expect(f.errors[0]).toMatchObject({ mode: "paged" });
});
