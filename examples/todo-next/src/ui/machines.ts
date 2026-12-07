// UI state machines as pure reducers: (state, event) -> { state, effects }.
// They hold no domain truth: titles are validated by the domain, and the list
// comes from ClientState. In the real app these would be XState v5 machines
// with the same states and events; plain reducers keep this example dependency-free.

import { validateTitle, type Msg, type Seq, type TodoId } from "../domain/todo.ts";

// ---- 1. Editor: at most one todo is being edited (spec UI-1) ---------------------
export type EditorState =
  | { readonly tag: "viewing" }
  | { readonly tag: "editing"; readonly todo: TodoId; readonly draft: string; readonly error?: "empty" | "too_long" };

export type EditorEvent =
  | { readonly type: "START_EDIT"; readonly todo: TodoId; readonly title: string }
  | { readonly type: "CHANGE"; readonly draft: string }
  | { readonly type: "COMMIT" }
  | { readonly type: "CANCEL" }
  | { readonly type: "TODO_DELETED"; readonly todo: TodoId }; // deleted by another tab or action

export type EditorEffect = { readonly type: "rename"; readonly todo: TodoId; readonly title: string };

export const editorInitial: EditorState = { tag: "viewing" };

export function editor(s: EditorState, e: EditorEvent): { state: EditorState; effects: EditorEffect[] } {
  const stay = { state: s, effects: [] as EditorEffect[] };
  switch (s.tag) {
    case "viewing":
      return e.type === "START_EDIT"
        ? { state: { tag: "editing", todo: e.todo, draft: e.title }, effects: [] }
        : stay; // every other event is ignored while viewing
    case "editing":
      switch (e.type) {
        case "START_EDIT":
          return stay; // must commit or cancel first (UI-1)
        case "CHANGE":
          return { state: { tag: "editing", todo: s.todo, draft: e.draft }, effects: [] };
        case "COMMIT": {
          const t = validateTitle(s.draft);
          if (!t.ok) return { state: { ...s, error: t.error }, effects: [] }; // stay editing, show error
          return { state: { tag: "viewing" }, effects: [{ type: "rename", todo: s.todo, title: t.title }] };
        }
        case "CANCEL":
          return { state: { tag: "viewing" }, effects: [] };
        case "TODO_DELETED":
          return e.todo === s.todo ? { state: { tag: "viewing" }, effects: [] } : stay;
      }
  }
}

// ---- 2. Sync: drains the outbox one message at a time (spec SEQUENCED: only the outbox head) ---------------
export type SyncState =
  | { readonly tag: "idle" }
  | { readonly tag: "sending"; readonly msg: Msg; readonly attempt: number }
  | { readonly tag: "backoff"; readonly msg: Msg; readonly attempt: number }
  | { readonly tag: "offline" };

export type SyncEvent =
  | { readonly type: "OUTBOX_HEAD"; readonly msg: Msg | undefined } // the outbox changed; here is its head
  | { readonly type: "ACK"; readonly seq: Seq }
  | { readonly type: "SEND_FAILED" } // network error or timeout: the outcome is unknown, so resend
  | { readonly type: "RETRY_TIMER" }
  | { readonly type: "OFFLINE" }
  | { readonly type: "ONLINE"; readonly head: Msg | undefined };

export type SyncEffect =
  | { readonly type: "send"; readonly msg: Msg }
  | { readonly type: "startTimer"; readonly ms: number }
  | { readonly type: "ack"; readonly seq: Seq }; // tell the domain to drop the op from the outbox

export const syncInitial: SyncState = { tag: "idle" };
export const MAX_BACKOFF_MS = 30_000;
export const backoffMs = (attempt: number) => Math.min(500 * 2 ** attempt, MAX_BACKOFF_MS);

export function sync(s: SyncState, e: SyncEvent): { state: SyncState; effects: SyncEffect[] } {
  const stay = { state: s, effects: [] as SyncEffect[] };
  const startSending = (msg: Msg | undefined): { state: SyncState; effects: SyncEffect[] } =>
    msg ? { state: { tag: "sending", msg, attempt: 0 }, effects: [{ type: "send", msg }] } : { state: { tag: "idle" }, effects: [] };

  if (e.type === "OFFLINE") return { state: { tag: "offline" }, effects: [] };

  switch (s.tag) {
    case "offline":
      return e.type === "ONLINE" ? startSending(e.head) : stay;
    case "idle":
      return e.type === "OUTBOX_HEAD" ? startSending(e.msg) : stay;
    case "sending":
      switch (e.type) {
        case "ACK":
          return e.seq === s.msg.seq
            ? { state: { tag: "idle" }, effects: [{ type: "ack", seq: e.seq }] } // the app then sends OUTBOX_HEAD
            : stay; // a late ack for an older op: already handled
        case "SEND_FAILED":
          return { state: { tag: "backoff", msg: s.msg, attempt: s.attempt + 1 }, effects: [{ type: "startTimer", ms: backoffMs(s.attempt + 1) }] };
        default:
          return stay;
      }
    case "backoff":
      switch (e.type) {
        case "RETRY_TIMER":
          return { state: { tag: "sending", msg: s.msg, attempt: s.attempt }, effects: [{ type: "send", msg: s.msg }] }; // same seq: the server dedupes
        case "ACK":
          return e.seq === s.msg.seq ? { state: { tag: "idle" }, effects: [{ type: "ack", seq: e.seq }] } : stay;
        default:
          return stay;
      }
  }
}
