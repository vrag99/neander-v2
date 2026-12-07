// Domain core for the todo app (v2: several devices). Pure functions: no I/O, no clock, no randomness.
// Used by the server (src/server) and the browser client (src/client).
// Each function implements an action of spec/todo.qnt; the simulation test checks it against the model.

export type ClientId = string;
export type TodoId = string;
export type Seq = number;
export type OpId = Seq; // kept for the UI machines
export type Todo = { readonly title: string; readonly done: boolean };
export type Todos = ReadonlyMap<TodoId, Todo>;

export type Op =
  | { readonly kind: "add"; readonly todo: TodoId; readonly title: string }
  | { readonly kind: "toggle"; readonly todo: TodoId }
  | { readonly kind: "rename"; readonly todo: TodoId; readonly title: string }
  | { readonly kind: "delete"; readonly todo: TodoId };
export type Msg = { readonly client: ClientId; readonly seq: Seq; readonly op: Op };
// What GET /api/state returns: the list, its version, and each device's last applied seq.
export type Snapshot = {
  readonly todos: readonly (readonly [TodoId, string, boolean])[];
  readonly version: number;
  readonly lastSeq: Readonly<Record<ClientId, Seq>>;
};

// A broken law found at runtime. Thrown, never caught by product code.
export class LawViolation extends Error {
  constructor(law: string, detail: string) {
    super(`law ${law} broken: ${detail}`);
    this.name = "LawViolation";
  }
}
export function check(cond: boolean, law: string, detail: () => string): asserts cond {
  if (!cond) throw new LawViolation(law, detail());
}

// ---- Titles -----------------------------------------------------------------------------
export const MAX_TITLE = 200;
export type TitleResult = { ok: true; title: string } | { ok: false; error: "empty" | "too_long" };
export function validateTitle(raw: string): TitleResult {
  const title = raw.trim();
  if (title.length === 0) return { ok: false, error: "empty" };
  if (title.length > MAX_TITLE) return { ok: false, error: "too_long" };
  return { ok: true, title };
}

// ---- spec: applyOp ------------------------------------------------------------------------
export function applyOp(todos: Todos, op: Op): Todos {
  const t = todos.get(op.todo);
  switch (op.kind) {
    case "add":
      return t ? todos : new Map(todos).set(op.todo, { title: op.title, done: false });
    case "toggle":
      return t ? new Map(todos).set(op.todo, { ...t, done: !t.done }) : todos;
    case "rename":
      return t ? new Map(todos).set(op.todo, { ...t, title: op.title }) : todos;
    case "delete": {
      if (!t) return todos;
      const next = new Map(todos);
      next.delete(op.todo);
      return next;
    }
  }
}
export const rebase = (base: Todos, outbox: readonly Msg[]): Todos => outbox.reduce((t, m) => applyOp(t, m.op), base);
export function sameTodos(a: Todos, b: Todos): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    const w = b.get(k);
    if (!w || w.title !== v.title || w.done !== v.done) return false;
  }
  return true;
}
export const todosFromRows = (rows: Snapshot["todos"]): Todos => new Map(rows.map(([id, title, done]) => [id, { title, done }]));
export const todosToRows = (t: Todos): Snapshot["todos"] => [...t].sort(([a], [b]) => (a < b ? -1 : 1)).map(([id, x]) => [id, x.title, x.done] as const);

// ---- Wire parsing: the server never trusts a client -----------------------------------------
const NAME = /^[A-Za-z0-9_-]{1,64}$/;
const isSeq = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) > 0;
export function parseMsg(raw: unknown): Msg | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { client, seq, op, ...rest } = raw as Record<string, unknown>;
  if (Object.keys(rest).length || typeof client !== "string" || !NAME.test(client) || !isSeq(seq)) return null;
  if (typeof op !== "object" || op === null) return null;
  const o = op as Record<string, unknown>;
  if (typeof o.todo !== "string" || !NAME.test(o.todo)) return null;
  const keys = Object.keys(o).sort().join(",");
  switch (o.kind) {
    case "toggle":
    case "delete":
      return keys === "kind,todo" ? { client, seq, op: { kind: o.kind, todo: o.todo } } : null;
    case "add":
    case "rename": {
      if (keys !== "kind,title,todo" || typeof o.title !== "string") return null;
      const t = validateTitle(o.title);
      return t.ok ? { client, seq, op: { kind: o.kind, todo: o.todo, title: t.title } } : null;
    }
    default:
      return null;
  }
}

// ---- Server aggregate, as a decider (spec: serverReceive) -------------------------------------
export type ServerState = { readonly todos: Todos; readonly version: number; readonly lastSeq: ReadonlyMap<ClientId, Seq> };
export type ServerEvent =
  | { readonly type: "OpApplied"; readonly msg: Msg }
  | { readonly type: "OpDuplicate"; readonly msg: Msg } // already applied: ack again, change nothing
  | { readonly type: "OpOutOfOrder"; readonly msg: Msg; readonly expected: Seq }; // a gap: refuse, no ack
export const initialServer: ServerState = { todos: new Map(), version: 0, lastSeq: new Map() };

export function decideServer(s: ServerState, msg: Msg): ServerEvent[] {
  const last = s.lastSeq.get(msg.client) ?? 0;
  if (msg.seq <= last) return [{ type: "OpDuplicate", msg }];
  if (msg.seq !== last + 1) return [{ type: "OpOutOfOrder", msg, expected: last + 1 }];
  return [{ type: "OpApplied", msg }];
}
export function evolveServer(s: ServerState, e: ServerEvent): ServerState {
  if (e.type !== "OpApplied") return s;
  return { todos: applyOp(s.todos, e.msg.op), version: s.version + 1, lastSeq: new Map(s.lastSeq).set(e.msg.client, e.msg.seq) };
}
export const snapshotOf = (s: ServerState): Snapshot => ({
  todos: todosToRows(s.todos), version: s.version, lastSeq: Object.fromEntries([...s.lastSeq].sort()),
});

// ---- Client: optimistic view + persisted outbox ------------------------------------------------
// Everything except `view` is persisted; `view` is always rebase(base, outbox).
export type Persisted = {
  readonly base: Snapshot["todos"];
  readonly baseVersion: number;
  readonly outbox: readonly Msg[];
  readonly nextSeq: Seq;
  readonly nextTodo: number;
};
export type ClientState = {
  readonly client: ClientId;
  readonly view: Todos;
  readonly base: Todos;
  readonly baseVersion: number;
  readonly outbox: readonly Msg[];
  readonly nextSeq: Seq;
  readonly nextTodo: number;
};
export const newClient = (client: ClientId): ClientState =>
  ({ client, view: new Map(), base: new Map(), baseVersion: 0, outbox: [], nextSeq: 1, nextTodo: 1 });
export const persist = (s: ClientState): Persisted =>
  ({ base: todosToRows(s.base), baseVersion: s.baseVersion, outbox: s.outbox, nextSeq: s.nextSeq, nextTodo: s.nextTodo });
export function restore(client: ClientId, p: Persisted | undefined): ClientState {
  if (!p) return newClient(client);
  const base = todosFromRows(p.base);
  return { client, base, baseVersion: p.baseVersion, outbox: p.outbox, nextSeq: p.nextSeq, nextTodo: p.nextTodo, view: rebase(base, p.outbox) };
}

export type UserCommand =
  | { readonly kind: "add"; readonly title: string }
  | { readonly kind: "toggle"; readonly todo: TodoId }
  | { readonly kind: "rename"; readonly todo: TodoId; readonly title: string }
  | { readonly kind: "delete"; readonly todo: TodoId };
export type Rejection = "unknown_todo" | "empty" | "too_long" | "unchanged";

// spec: userAdd / userToggle / userRename / userDelete
export function userDoes(s: ClientState, cmd: UserCommand): { ok: true; state: ClientState; op: Op } | { ok: false; error: Rejection } {
  let op: Op;
  switch (cmd.kind) {
    case "add": {
      const t = validateTitle(cmd.title);
      if (!t.ok) return { ok: false, error: t.error };
      op = { kind: "add", todo: `${s.client}${s.nextTodo}`, title: t.title }; // ids are scoped by device
      break;
    }
    case "rename": {
      const cur = s.view.get(cmd.todo);
      if (!cur) return { ok: false, error: "unknown_todo" };
      const t = validateTitle(cmd.title);
      if (!t.ok) return { ok: false, error: t.error };
      if (t.title === cur.title) return { ok: false, error: "unchanged" };
      op = { kind: "rename", todo: cmd.todo, title: t.title };
      break;
    }
    case "toggle":
    case "delete":
      if (!s.view.has(cmd.todo)) return { ok: false, error: "unknown_todo" };
      op = cmd;
      break;
  }
  return {
    ok: true,
    op,
    state: {
      ...s,
      view: applyOp(s.view, op),
      outbox: [...s.outbox, { client: s.client, seq: s.nextSeq, op }],
      nextSeq: s.nextSeq + 1,
      nextTodo: op.kind === "add" ? s.nextTodo + 1 : s.nextTodo,
    },
  };
}

// spec: send. Only the head of the outbox is ever sent.
export const head = (s: ClientState): Msg | undefined => s.outbox[0];

// spec: clientAck. Acks are cumulative: the server applies a device's ops strictly in order.
export function onAck(s: ClientState, seq: Seq): ClientState {
  const confirmed = s.outbox.filter((m) => m.seq <= seq);
  if (confirmed.length === 0) return s; // late or repeated ack
  const outbox = s.outbox.slice(confirmed.length);
  const base = rebase(s.base, confirmed);
  return { ...s, base, outbox, view: rebase(base, outbox) };
}

// spec: pull. Take the server's list, drop what it already applied, re-apply what is still pending.
export function onSnapshot(s: ClientState, snap: Snapshot): ClientState {
  const applied = snap.lastSeq[s.client] ?? 0;
  const outbox = s.outbox.filter((m) => m.seq > applied);
  const base = todosFromRows(snap.todos);
  return { ...s, base, baseVersion: snap.version, outbox, view: rebase(base, outbox) };
}

// Runtime check of the client-side laws (spec: viewIsRebase, outbox order).
export function checkClient(s: ClientState): void {
  check(sameTodos(s.view, rebase(s.base, s.outbox)), "viewIsRebase", () => `client ${s.client}`);
  check(s.outbox.every((m, i) => i === 0 || m.seq === s.outbox[i - 1]!.seq + 1), "outboxOrdered", () => `client ${s.client}`);
}
