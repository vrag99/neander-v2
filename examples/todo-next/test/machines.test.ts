// UI machines: exhaustive state x event checks over small sample sets.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  backoffMs, editor, editorInitial, MAX_BACKOFF_MS, sync, syncInitial,
  type EditorEvent, type EditorState, type SyncEvent, type SyncState,
} from "../src/ui/machines.ts";
import type { Msg } from "../src/domain/todo.ts";

const m1: Msg = { client: "A", seq: 1, op: { kind: "toggle", todo: "A1" } };
const m2: Msg = { client: "A", seq: 2, op: { kind: "delete", todo: "A1" } };

const editorStates: EditorState[] = [
  editorInitial,
  { tag: "editing", todo: "A1", draft: "milk" },
  { tag: "editing", todo: "A1", draft: "   " },
  { tag: "editing", todo: "A2", draft: "x".repeat(201), error: "too_long" },
];
const editorEvents: EditorEvent[] = [
  { type: "START_EDIT", todo: "A1", title: "milk" }, { type: "START_EDIT", todo: "A2", title: "eggs" },
  { type: "CHANGE", draft: "bread" }, { type: "CHANGE", draft: "" },
  { type: "COMMIT" }, { type: "CANCEL" },
  { type: "TODO_DELETED", todo: "A1" }, { type: "TODO_DELETED", todo: "A3" },
];

test("editor: every (state, event) pair is handled and keeps UI-1..UI-3", () => {
  for (const s of editorStates) for (const e of editorEvents) {
    const { state, effects } = editor(s, e);
    const where = `${JSON.stringify(s)} + ${e.type}`;
    // UI-1: starting an edit never switches away from an edit in progress
    if (s.tag === "editing" && e.type === "START_EDIT") assert.equal(state, s, where);
    // UI-2: a rename effect is emitted only on COMMIT, only with a valid trimmed title, and leaves editing
    for (const eff of effects) {
      assert.equal(e.type, "COMMIT", where);
      assert.equal(eff.title, eff.title.trim(), where);
      assert.ok(eff.title.length > 0 && eff.title.length <= 200, where);
      assert.equal(state.tag, "viewing", where);
    }
    // UI-3: an invalid COMMIT stays in editing with an error and emits nothing
    if (s.tag === "editing" && e.type === "COMMIT" && effects.length === 0) {
      assert.equal(state.tag, "editing", where);
      assert.ok(state.tag === "editing" && state.error, where);
    }
    // Deleting the todo being edited always leaves editing
    if (s.tag === "editing" && e.type === "TODO_DELETED" && e.todo === s.todo) assert.equal(state.tag, "viewing", where);
  }
});

const syncStates: SyncState[] = [
  syncInitial, { tag: "offline" },
  { tag: "sending", msg: m1, attempt: 0 }, { tag: "sending", msg: m1, attempt: 3 },
  { tag: "backoff", msg: m1, attempt: 2 },
];
const syncEvents: SyncEvent[] = [
  { type: "OUTBOX_HEAD", msg: m1 }, { type: "OUTBOX_HEAD", msg: undefined },
  { type: "ACK", seq: 1 }, { type: "ACK", seq: 2 },
  { type: "SEND_FAILED" }, { type: "RETRY_TIMER" }, { type: "OFFLINE" },
  { type: "ONLINE", head: m2 }, { type: "ONLINE", head: undefined },
];

test("sync: every (state, event) pair keeps S-1..S-4", () => {
  for (const s of syncStates) for (const e of syncEvents) {
    const { state, effects } = sync(s, e);
    const where = `${JSON.stringify(s)} + ${JSON.stringify(e)}`;
    const sends = effects.filter((x) => x.type === "send");
    // S-1: at most one message in flight; a send always means we are now "sending" that message
    assert.ok(sends.length <= 1, where);
    if (sends.length) assert.ok(state.tag === "sending" && state.msg === sends[0]!.msg, where);
    // S-2: a resend keeps the same seq (the server dedupes on it)
    if (s.tag === "backoff" && e.type === "RETRY_TIMER") assert.equal(sends[0]!.msg.seq, s.msg.seq, where);
    // S-3: an ack is passed to the domain only for the message in flight, exactly once
    const acks = effects.filter((x) => x.type === "ack");
    if (acks.length) assert.ok((s.tag === "sending" || s.tag === "backoff") && e.type === "ACK" && e.seq === s.msg.seq, where);
    // S-4: nothing is sent while offline
    if (state.tag === "offline") assert.equal(sends.length, 0, where);
  }
});

test("sync: backoff grows and is capped", () => {
  for (let a = 1; a < 20; a++) {
    assert.ok(backoffMs(a) >= backoffMs(a - 1));
    assert.ok(backoffMs(a) <= MAX_BACKOFF_MS);
  }
});
