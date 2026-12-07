// Domain core for the todo app. Pure functions, no I/O, no clock, no randomness.
// Shared by the Next.js route handler (server) and the browser (client).
// Every function here maps to a definition or action in spec/todo.qnt.

export type TodoId = number;
export type OpId = number;
export type Todo = { readonly title: string; readonly done: boolean };
export type Todos = ReadonlyMap<TodoId, Todo>;

// spec: type Op = Add | Toggle | Rename | Delete
export type Op =
  | { readonly kind: "add"; readonly todo: TodoId; readonly title: string }
  | { readonly kind: "toggle"; readonly todo: TodoId }
  | { readonly kind: "rename"; readonly todo: TodoId; readonly title: string }
  | { readonly kind: "delete"; readonly todo: TodoId };
export type Msg = { readonly opId: OpId; readonly op: Op };

// ---- Titles (spec I1: validTitles) -------------------------------------------
export const MAX_TITLE = 200;
export type TitleResult = { ok: true; title: string } | { ok: false; error: "empty" | "too_long" };
export function validateTitle(raw: string): TitleResult {
  const title = raw.trim();
  if (title.length === 0) return { ok: false, error: "empty" };
  if (title.length > MAX_TITLE) return { ok: false, error: "too_long" };
  return { ok: true, title };
}

// ---- spec: pure def apply(todos, op) ----------------------------------------------
export function applyOp(todos: Todos, op: Op): Todos {
  const next = new Map(todos);
  switch (op.kind) {
    case "add":
      if (!next.has(op.todo)) next.set(op.todo, { title: op.title, done: false });
      return next;
    case "toggle": {
      const t = next.get(op.todo);
      if (t) next.set(op.todo, { ...t, done: !t.done });
      return next;
    }
    case "rename": {
      const t = next.get(op.todo);
      if (t) next.set(op.todo, { ...t, title: op.title });
      return next;
    }
    case "delete":
      next.delete(op.todo);
      return next;
    default: {
      const never: never = op;
      throw new Error(`unknown op ${JSON.stringify(never)}`);
    }
  }
}

// ---- Wire parsing: the server never trusts the client (spec R6) ----------------------
const isId = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) > 0;
export function parseMsg(raw: unknown): Msg | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { opId, op } = raw as { opId?: unknown; op?: Record<string, unknown> };
  if (!isId(opId) || typeof op !== "object" || op === null || !isId(op.todo)) return null;
  const keys = Object.keys(op).sort().join(",");
  switch (op.kind) {
    case "toggle":
    case "delete":
      return keys === "kind,todo" ? { opId, op: { kind: op.kind, todo: op.todo } } : null;
    case "add":
    case "rename": {
      if (keys !== "kind,title,todo" || typeof op.title !== "string") return null;
      const t = validateTitle(op.title);
      return t.ok ? { opId, op: { kind: op.kind, todo: op.todo, title: t.title } } : null;
    }
    default:
      return null;
  }
}

// ---- Server aggregate, as a decider (spec: serverReceive) -------------------------
export type ServerState = { readonly todos: Todos; readonly applied: ReadonlySet<OpId> };
export type ServerEvent =
  | { readonly type: "OpApplied"; readonly opId: OpId; readonly op: Op }
  | { readonly type: "OpDuplicate"; readonly opId: OpId };

export const initialServer: ServerState = { todos: new Map(), applied: new Set() };

export function decideServer(state: ServerState, msg: Msg, opts = { dedupe: true }): ServerEvent[] {
  if (opts.dedupe && state.applied.has(msg.opId)) return [{ type: "OpDuplicate", opId: msg.opId }];
  return [{ type: "OpApplied", opId: msg.opId, op: msg.op }];
}

export function evolveServer(state: ServerState, ev: ServerEvent): ServerState {
  switch (ev.type) {
    case "OpApplied":
      return { todos: applyOp(state.todos, ev.op), applied: new Set(state.applied).add(ev.opId) };
    case "OpDuplicate":
      return state; // already applied: the ack is sent again, nothing else changes
  }
}

// ---- Client: optimistic view + outbox (spec: userDoes, send, clientAck) -------------
export type ClientState = {
  readonly todos: Todos;
  readonly outbox: readonly Msg[];
  readonly usedIds: ReadonlySet<TodoId>;
  readonly nextOpId: OpId;
};
export const initialClient: ClientState = { todos: new Map(), outbox: [], usedIds: new Set(), nextOpId: 1 };

export type UserCommand =
  | { readonly kind: "add"; readonly todo: TodoId; readonly title: string }
  | { readonly kind: "toggle"; readonly todo: TodoId }
  | { readonly kind: "rename"; readonly todo: TodoId; readonly title: string }
  | { readonly kind: "delete"; readonly todo: TodoId };

export type Rejection = "unknown_todo" | "id_reused" | "empty" | "too_long";

// Validates a user command against the client view, then applies it optimistically.
export function userDoes(s: ClientState, cmd: UserCommand): { ok: true; state: ClientState } | { ok: false; error: Rejection } {
  let op: Op;
  switch (cmd.kind) {
    case "add": {
      if (s.usedIds.has(cmd.todo)) return { ok: false, error: "id_reused" };
      const t = validateTitle(cmd.title);
      if (!t.ok) return { ok: false, error: t.error };
      op = { kind: "add", todo: cmd.todo, title: t.title };
      break;
    }
    case "rename": {
      if (!s.todos.has(cmd.todo)) return { ok: false, error: "unknown_todo" };
      const t = validateTitle(cmd.title);
      if (!t.ok) return { ok: false, error: t.error };
      op = { kind: "rename", todo: cmd.todo, title: t.title };
      break;
    }
    case "toggle":
    case "delete":
      if (!s.todos.has(cmd.todo)) return { ok: false, error: "unknown_todo" };
      op = cmd;
      break;
  }
  return {
    ok: true,
    state: {
      todos: applyOp(s.todos, op),
      outbox: [...s.outbox, { opId: s.nextOpId, op }],
      usedIds: op.kind === "add" ? new Set(s.usedIds).add(op.todo) : s.usedIds,
      nextOpId: s.nextOpId + 1,
    },
  };
}

// spec IN_ORDER = true: only the head of the outbox may be sent.
export function nextToSend(s: ClientState): Msg | undefined {
  return s.outbox[0];
}

export function onAck(s: ClientState, opId: OpId): ClientState {
  return { ...s, outbox: s.outbox.filter((m) => m.opId !== opId) };
}

// ---- Invariants, as runtime-checkable predicates (spec: val inv) -----------------------
export function converged(c: ClientState, srv: ServerState): boolean {
  return c.outbox.length > 0 || sameTodos(c.todos, srv.todos);
}
export function outboxOrdered(c: ClientState): boolean {
  return c.outbox.every((m, i) => i === 0 || c.outbox[i - 1]!.opId < m.opId);
}
export function sameTodos(a: Todos, b: Todos): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    const w = b.get(k);
    if (!w || w.title !== v.title || w.done !== v.done) return false;
  }
  return true;
}
