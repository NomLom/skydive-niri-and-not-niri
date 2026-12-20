import { describe, expect, test } from "bun:test";
import { RTCPeerConnection } from "werift";
import { decode, encode, KiB, MAX_EVENT, MiB, offerBody, openChannel, selectedDot, SessionState,
  type Message } from "./protocol";

const answer = { session: { id: "s" }, transport: { type: "webrtc", sdp: "v=0" } };
const history = { id: "history-1", number: 1, resume: false, remaining_items: 0, retention_days: 30 };
function opened() {
  const state = new SessionState();
  state.answer(answer);
  state.created({ id: "s", state_revision: 0, history }, history, 0);
  return state;
}

describe("Skydive v1", () => {
  test("negotiated channel and offer agree without making a connection", async () => {
    const pc = new RTCPeerConnection({ iceServers: [] });
    try {
      const dc = openChannel(pc);
      expect(dc.label).toBe("");
      expect(dc.id).toBe(0);
      expect(dc.negotiated).toBe(true);
      const body = JSON.parse(offerBody({ type: "skydive" }, "test"));
      expect(body.transport).toEqual({ type: "webrtc", dcid: dc.id, sdp: "test" });
    } finally { await pc.close(); }
  });

  test("limits apply to encoded bytes, not JS characters", () => {
    expect(() => decode("あ".repeat(22 * KiB))).toThrow("Oversized");
    expect(decode(Buffer.from('{"type":"session.created"}')).type).toBe("session.created");
    expect(() => decode(Buffer.from([0xff]))).toThrow();
    expect(() => decode(Buffer.alloc(MAX_EVENT + 1))).toThrow("Oversized");
    expect(() => decode(Buffer.alloc(24))).toThrow();
    expect(() => decode("{}")).toThrow();
    expect(() => encode({ type: "x", data: "x".repeat(MAX_EVENT) })).toThrow();
    expect(() => offerBody({ state_snapshot: { text: "x".repeat(7 * MiB) } }, "")).toThrow();
    expect(() => offerBody({ context: "x".repeat(8 * MiB) }, "")).toThrow();
    expect(() => offerBody({}, "x".repeat(10 * MiB))).toThrow();
  });

  test("creation correlates answer ID, revision and restored history exactly once", () => {
    const state = new SessionState();
    const resume = { ...history, resume: true };
    expect(() => state.created({ id: "s" }, history, 0)).toThrow();
    expect(() => state.answer({ session: answer.session, transport: { sdp: "x" } })).toThrow();
    expect(state.answer(answer)).toBe("v=0");
    expect(() => state.created({ id: "other" }, history, 0)).toThrow();
    expect(() => state.created({ id: "s", state_revision: 4 }, resume, 3)).toThrow();
    expect(() => state.created({ id: "s", state_revision: 3 }, resume, 3)).toThrow();
    expect(() => state.created({ id: "s", state_revision: 3, history: { id: "other" } }, resume, 3)).toThrow();
    expect(state.ready).toBeFalse();
    expect(() => state.created({ id: "s" }, history, 0)).toThrow();
    expect(() => state.created({ id: "s", state_revision: 0 }, history, 0)).toThrow();
    expect(() => state.created({ id: "s", state_revision: 0, history }, undefined, 0)).toThrow();
    for (const field of ["id", "number", "resume", "remaining_items", "retention_days", "last_item_sequence"]) {
      const expected = { ...resume, last_item_sequence: 23 };
      const actual = { ...expected, [field]: field === "resume" ? false : undefined };
      expect(() => state.created({ id: "s", state_revision: 3, history: actual }, expected, 3)).toThrow();
    }
    state.created({ id: "s", state_revision: 3, history: resume }, resume, 3);
    expect(() => state.created({ id: "s" }, history, 0)).toThrow();
    expect(state.closing()?.type).toBe("session.close");
    expect(state.closing()).toBeUndefined();
    state.closed();
    expect(() => state.submit("x", () => {})).toThrow();
  });

  test("only matching typed input receipts can repeat within a session", () => {
    const state = opened();
    const sent: Message[] = [];
    const send = (message: Message) => sent.push(message);
    expect(() => state.submit("", send)).toThrow();
    expect(() => state.submit("あ".repeat(2731), send)).toThrow();
    const submission_id = state.submit("あ".repeat(2730) + "ab", send);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: "input.text.append", source: "typed", submission_id });
    const receipt = { delivery: "inference_transport", submission_id, client_event_id: sent[0]!.event_id };
    expect(() => state.receipt({ ...receipt, delivery: "wrong" })).toThrow();
    expect(() => state.receipt({ ...receipt, submission_id: "wrong" })).toThrow();
    expect(sent[0]?.event_id).toBe(submission_id);
    expect(state.awaitingContext).toBeTrue();
    expect(() => state.receipt({ ...receipt, submission_id: undefined })).toThrow();
    expect(state.receipt(receipt)).toBe("user");
    expect(state.awaitingContext).toBeFalse();
    const next = state.submit("next", send);
    expect(state.receipt(receipt)).toBeUndefined();
    expect(state.awaitingContext).toBeTrue();
    expect(() => state.receipt({ ...receipt, delivery: "wrong" })).toThrow();
    expect(() => state.receipt({ ...receipt, submission_id: next })).toThrow();
    expect(() => state.receipt({ ...receipt, submission_id: undefined })).toThrow();
    expect(() => opened().receipt(receipt)).toThrow();
    state.closing();
    expect(() => state.receipt(receipt)).toThrow();
  });

  test("only output, non-success and review results have single-use receipts", () => {
    const state = opened();
    let receipt = {};
    const send = (m: Message) => {
      expect(m.type).toBe("computer.command.results");
      receipt = { client_event_id: m.event_id, delivery: "inference_transport" };
    };
    state.result("ok", { status: "succeeded" }, false, [], send);
    expect(() => state.receipt(receipt)).toThrow();
    for (const status of ["skipped", "failed", "interrupted", "succeeded"]) {
      state.result("c", { status, output: status === "succeeded" ? { canvases: [] } : undefined }, false, [], send);
      expect(state.awaitingContext).toBeFalse();
      expect(state.receipt(receipt)).toBe("commandResult");
      expect(() => state.receipt(receipt)).toThrow();
    }
    state.result("review", { status: "succeeded", output: { review: "continued" } }, true, [], send);
    expect(state.awaitingContext).toBeTrue();
    expect(state.receipt(receipt)).toBe("reviewResult");
    expect(state.awaitingContext).toBeFalse();
    expect(() => state.receipt(receipt)).toThrow();
    expect(() => state.result("fail", { status: "failed" }, true, [], () => { throw Error(); })).toThrow();
    expect(state.awaitingContext).toBeFalse();
  });

  test("a command queued before submit keeps its turn when reported later", () => {
    const state = opened();
    state.batch({ batch_seq: 1, updates: [
      { op: "ready", command_id: "old", command: { type: "computer.canvas.list" } },
    ] });
    state.submit("next", () => {});
    expect(state.claim("old")).toBeTrue();
    state.finish("old");
    let error = {};
    state.result("old", { status: "skipped" }, false, [], m => { error = { client_event_id: m.event_id }; });
    expect(state.rejectInput(error)).toBeUndefined();
    expect(() => state.receipt({ ...error, delivery: "inference_transport" })).toThrow();
    expect(state.awaitingContext).toBeTrue();
  });

  test("a failed submit does not supersede pending results", () => {
    const state = opened();
    let error = {};
    state.result("c", { status: "failed" }, false, [], m => { error = { client_event_id: m.event_id }; });
    expect(() => state.submit("next", () => { throw Error(); })).toThrow();
    expect(state.rejectInput(error)).toBe("commandResult");
    expect(state.rejectInput(error)).toBeUndefined();
  });

  test("uses only an available primary selection", () => {
    expect(selectedDot({ selection: { available: false, aeon_id: "ignored" } })).toBeUndefined();
    expect(selectedDot({ selection: { available: true, aeon_id: "dot" } })).toBe("dot");
  });

  test("safety checks hold commands until allowed, and unblock on shutdown", async () => {
    const state = opened();
    const start = { type: "computer.safety.started", check_id: "safety" };
    const finish = { type: "computer.safety.finished", check_id: "safety" };
    state.safety(start);
    const blocked = state.permission();
    state.safety({ ...finish, outcome: "blocked" });
    expect(await blocked).toBeFalse();
    state.safety(start);
    const allowed = state.permission();
    state.safety({ ...finish, outcome: "allowed" });
    expect(await allowed).toBeTrue();
    state.safety(start);
    const interrupted = state.permission();
    state.closed();
    expect(await interrupted).toBeFalse();
  });

  test("a denial applies to all current waiters, including those waiting before the check started", async () => {
    const state = opened();
    const start = (check_id: string) => state.safety({ type: "computer.safety.started", check_id });
    const finish = (check_id: string, outcome: string) =>
      state.safety({ type: "computer.safety.finished", check_id, outcome });
    start("a");
    const first = state.permission();
    start("b");
    const both = state.permission();
    finish("b", "blocked");
    const next = state.permission();
    start("c");
    finish("a", "allowed");
    finish("c", "blocked");
    expect(await first).toBeFalse();
    expect(await both).toBeFalse();
    expect(await next).toBeFalse();
    expect(await state.permission()).toBeTrue();
  });

  test("invalid safety IDs cannot release overlapping checks, and closing denies pending commands", async () => {
    const state = opened();
    const start = { type: "computer.safety.started", check_id: "a" };
    const finish = { type: "computer.safety.finished", check_id: "a", outcome: "allowed" };
    state.safety(start);
    const waiting = state.permission();
    state.safety({ ...start, check_id: "b" });
    expect(() => state.safety(start)).toThrow("Duplicate safety check");
    expect(() => state.safety({ ...finish, check_id: "unknown" })).toThrow("Unknown safety check");
    state.safety(finish);
    expect(() => state.safety(finish)).toThrow("Unknown safety check");
    state.closed();
    expect(await waiting).toBeFalse();
    expect(await state.permission()).toBeFalse();
  });

  test("batch gap, repeated command and cancellation", () => {
    const state = opened();
    const updates = [{ op: "ready", command_id: "cmd1", command: { type: "computer.wait" } }];
    for (const batch_seq of [0, 2]) expect(() => state.batch({ batch_seq, updates })).toThrow();
    expect(() => state.batch({ batch_seq: 1, updates: [{ ...updates[0], command: { type: "click" } }] })).toThrow("prefix");
    expect(() => state.batch({ batch_seq: 1, updates }, true)).toThrow("incomplete");
    expect(state.batch({ batch_seq: 1, updates })).toHaveLength(1);
    expect(() => state.batch({ batch_seq: 1, updates })).toThrow("duplicate");
    expect(() => state.batch({ batch_seq: 3, updates })).toThrow("gap");
    state.batch({ batch_seq: 2, updates: [{ op: "cancelled", command_id: "cmd1" }] });
    expect(state.claim("cmd1")).toBeFalse();
    expect(state.claim("cmd2")).toBeTrue();
    expect(state.claim("cmd2")).toBeFalse();
    state.closed();
    expect(state.active("cmd2")).toBeFalse();
  });


});
