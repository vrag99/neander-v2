// Executable model of the todo sync protocol (v2): two devices, one server, a lossy network.
//
// This is the TypeScript twin of spec/todo.qnt. It is written independently of src/domain
// and src/client/src/server on purpose: the model is the oracle the real code is checked
// against, so it must not share the code it checks.
//
// What it gives you:
//   successors(state)  every possible next state, labelled with the action that leads there
//                      (this is "predict the next state")
//   LAWS               the laws, as predicates over one state
//   WITNESSES          hard situations that must be reachable, so a pass means something
//   DESIGNS            the correct design plus six planted breaks (mutants)
//
// States are plain JSON with a canonical layout, so a state can be stored, hashed and diffed.

export type ClientId = string; // "A", "B"
export type TodoRow = readonly [id: string, title: string, done: boolean];
export type Todos = readonly TodoRow[]; // always sorted by id

export type Op =
  | { readonly kind: "add"; readonly todo: string; readonly title: string }
  | { readonly kind: "toggle"; readonly todo: string }
  | { readonly kind: "rename"; readonly todo: string; readonly title: string }
  | { readonly kind: "delete"; readonly todo: string };
export type Msg = { readonly client: ClientId; readonly seq: number; readonly op: Op };
export type Ack = { readonly client: ClientId; readonly seq: number };

export type ClientS = {
  readonly view: Todos; // what the user sees
  readonly base: Todos; // last server snapshot, plus own confirmed ops (persisted)
  readonly baseVersion: number; // server version of the last snapshot (persisted)
  readonly outbox: readonly Msg[]; // ops not yet confirmed, in user order (persisted)
  readonly nextSeq: number; // next op sequence number (persisted)
  readonly nextTodo: number; // next todo number for new ids (persisted)
};
export type ServerS = {
  readonly todos: Todos;
  readonly version: number; // +1 per applied op
  readonly applied: Readonly<Record<ClientId, readonly number[]>>; // applied seqs per client, sorted
};
// Ghost state: facts no real component can see, kept only so the laws can judge the truth.
export type Ghost = {
  readonly applyCount: Readonly<Record<string, number>>; // "A#1" -> times the server applied it
  readonly log: Readonly<Record<ClientId, readonly number[]>>; // order the server applied each client's ops
  readonly deleted: readonly string[]; // todo ids the server has deleted
  readonly addIgnored: boolean; // the server applied an add whose id already existed
  readonly opOnMissing: boolean; // the server applied toggle/rename/delete to a missing todo
  readonly reloadedWithPending: boolean; // a client reloaded while it had unsent work
};
export type State = {
  readonly clients: Readonly<Record<ClientId, ClientS>>;
  readonly server: ServerS;
  readonly requests: readonly Msg[]; // in flight to the server; a set: delivery may repeat or reorder
  readonly acks: readonly Ack[]; // in flight to clients; a set
  readonly ghost: Ghost;
};

// ---- Designs: the correct one, and planted breaks ---------------------------------------
export type Design = {
  readonly sequenced: boolean; // client sends only the head of its outbox; server applies seq = last+1 only
  readonly dedupe: boolean; // server ignores ops it already applied (and re-acks them)
  readonly persistOutbox: boolean; // the outbox survives a page reload
  readonly pullFilters: boolean; // on pull, drop outbox ops the snapshot says were applied
  readonly pullKeepsPending: boolean; // on pull, re-apply pending ops on top of the snapshot
  readonly scopedIds: boolean; // todo ids are prefixed with the client id
};
export const CORRECT: Design = {
  sequenced: true, dedupe: true, persistOutbox: true, pullFilters: true, pullKeepsPending: true, scopedIds: true,
};
export const DESIGNS: Readonly<Record<string, { design: Design; breaks: string; why: string }>> = {
  correct: { design: CORRECT, breaks: "", why: "" },
  noDedupe: { design: { ...CORRECT, dedupe: false }, breaks: "appliedOnce", why: "a redelivered op is applied twice" },
  noSequence: { design: { ...CORRECT, sequenced: false }, breaks: "perClientOrder", why: "ops from one device are applied out of order" },
  memoryOutbox: { design: { ...CORRECT, persistOutbox: false }, breaks: "noLostWrite", why: "a reload loses unsent work" },
  pullForgetsPending: { design: { ...CORRECT, pullKeepsPending: false }, breaks: "viewIsRebase", why: "a pull hides the user's own pending edits" },
  pullNoFilter: { design: { ...CORRECT, pullFilters: false }, breaks: "pullSkipsApplied", why: "a pull re-applies ops the server already has (a toggle flips twice)" },
  sharedIds: { design: { ...CORRECT, scopedIds: false }, breaks: "noAddIgnored", why: "two devices pick the same todo id" },
};

export type Config = {
  readonly clients: readonly ClientId[];
  readonly titles: readonly string[];
  readonly maxOps: number | Readonly<Record<ClientId, number>>; // per client
  readonly maxTodos: number | Readonly<Record<ClientId, number>>; // per client
  readonly design: Design;
};
// Per-PR bounds: device A may make 2 edits, device B 1. Every law and witness is covered in ~1 s.
export const DEFAULT_CONFIG: Config = { clients: ["A", "B"], titles: ["milk", "eggs"], maxOps: { A: 2, B: 1 }, maxTodos: 1, design: CORRECT };
// Nightly bounds: 2 edits each, one title. 2.5 million states, about a minute.
export const NIGHTLY_CONFIG: Config = { clients: ["A", "B"], titles: ["milk"], maxOps: 2, maxTodos: 1, design: CORRECT };
export const bound = (v: number | Readonly<Record<ClientId, number>>, c: ClientId) => (typeof v === "number" ? v : v[c] ?? 0);

// ---- Pure helpers ------------------------------------------------------------------------
const byId = (a: TodoRow, b: TodoRow) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
const byMsg = (a: { client: string; seq: number }, b: { client: string; seq: number }) =>
  a.client < b.client ? -1 : a.client > b.client ? 1 : a.seq - b.seq;
const sameMsg = (a: { client: string; seq: number }, b: { client: string; seq: number }) => a.client === b.client && a.seq === b.seq;
const sortedRecord = <T>(r: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.keys(r).sort().map((k) => [k, r[k]!]));

export function applyOp(todos: Todos, op: Op): { todos: Todos; missing: boolean; addIgnored: boolean } {
  const i = todos.findIndex((t) => t[0] === op.todo);
  switch (op.kind) {
    case "add":
      if (i >= 0) return { todos, missing: false, addIgnored: true };
      return { todos: [...todos, [op.todo, op.title, false] as TodoRow].sort(byId), missing: false, addIgnored: false };
    case "toggle":
    case "rename": {
      if (i < 0) return { todos, missing: true, addIgnored: false };
      const t = todos[i]!;
      const row: TodoRow = op.kind === "toggle" ? [t[0], t[1], !t[2]] : [t[0], op.title, t[2]];
      return { todos: todos.map((x, j) => (j === i ? row : x)), missing: false, addIgnored: false };
    }
    case "delete":
      if (i < 0) return { todos, missing: true, addIgnored: false };
      return { todos: todos.filter((_, j) => j !== i), missing: false, addIgnored: false };
  }
}
export const rebase = (base: Todos, outbox: readonly Msg[]): Todos => outbox.reduce((t, m) => applyOp(t, m.op).todos, base);
export const lastSeq = (s: ServerS, c: ClientId): number => {
  const a = s.applied[c] ?? [];
  return a.length ? a[a.length - 1]! : 0;
};
export const isApplied = (s: ServerS, d: Design, c: ClientId, seq: number): boolean =>
  d.sequenced ? seq <= lastSeq(s, c) : (s.applied[c] ?? []).includes(seq);
const eqTodos = (a: Todos, b: Todos) => JSON.stringify(a) === JSON.stringify(b);

export function initState(cfg: Config = DEFAULT_CONFIG): State {
  const per = <T>(f: () => T) => Object.fromEntries(cfg.clients.map((c) => [c, f()]));
  return {
    clients: per<ClientS>(() => ({ view: [], base: [], baseVersion: 0, outbox: [], nextSeq: 1, nextTodo: 1 })),
    server: { todos: [], version: 0, applied: per<number[]>(() => []) },
    requests: [],
    acks: [],
    ghost: { applyCount: {}, log: per<number[]>(() => []), deleted: [], addIgnored: false, opOnMissing: false, reloadedWithPending: false },
  };
}

// ---- Transitions ---------------------------------------------------------------------------
export type Step = {
  readonly action: string; // the spec action name, as in spec/todo.qnt
  readonly picks: Readonly<Record<string, unknown>>; // the nondeterministic choices
  readonly label: string; // human-readable
  readonly next: State;
};

const withClient = (s: State, c: ClientId, cs: ClientS): State => ({ ...s, clients: { ...s.clients, [c]: cs } });

function userOp(s: State, cfg: Config, c: ClientId, op: Op): State {
  const cs = s.clients[c]!;
  const msg: Msg = { client: c, seq: cs.nextSeq, op };
  return withClient(s, c, {
    ...cs,
    view: applyOp(cs.view, op).todos,
    outbox: [...cs.outbox, msg],
    nextSeq: cs.nextSeq + 1,
    nextTodo: op.kind === "add" ? cs.nextTodo + 1 : cs.nextTodo,
  });
}

export const todoIdFor = (cfg: Config, c: ClientId, n: number) => (cfg.design.scopedIds ? `${c}${n}` : `${n}`);

export const userAdd = (s: State, cfg: Config, c: ClientId, title: string) =>
  userOp(s, cfg, c, { kind: "add", todo: todoIdFor(cfg, c, s.clients[c]!.nextTodo), title });
export const userToggle = (s: State, cfg: Config, c: ClientId, todo: string) => userOp(s, cfg, c, { kind: "toggle", todo });
export const userRename = (s: State, cfg: Config, c: ClientId, todo: string, title: string) =>
  userOp(s, cfg, c, { kind: "rename", todo, title });
export const userDelete = (s: State, cfg: Config, c: ClientId, todo: string) => userOp(s, cfg, c, { kind: "delete", todo });

// The client puts outbox[i] on the wire. Sequenced clients may only send the head.
export function send(s: State, cfg: Config, c: ClientId, i: number): State {
  const m = s.clients[c]!.outbox[i]!;
  if (s.requests.some((r) => sameMsg(r, m))) return s;
  return { ...s, requests: [...s.requests, m].sort(byMsg) };
}

// The server receives a request. The request stays in flight: it may arrive again.
export function serverReceive(s: State, cfg: Config, m: Msg): State {
  const d = cfg.design;
  const srv = s.server;
  const last = lastSeq(srv, m.client);
  const seen = isApplied(srv, d, m.client, m.seq);
  let apply: boolean;
  if (d.sequenced) apply = d.dedupe ? m.seq === last + 1 : m.seq <= last + 1;
  else apply = !(d.dedupe && seen);
  const ack = (st: State): State =>
    st.acks.some((a) => sameMsg(a, m)) ? st : { ...st, acks: [...st.acks, { client: m.client, seq: m.seq }].sort(byMsg) };
  if (!apply) return seen ? ack(s) : s; // duplicate: ack again; a gap: reject
  const r = applyOp(srv.todos, m.op);
  const key = `${m.client}#${m.seq}`;
  const g = s.ghost;
  const applied = [...new Set([...(srv.applied[m.client] ?? []), m.seq])].sort((a, b) => a - b);
  return ack({
    ...s,
    server: { todos: r.todos, version: srv.version + 1, applied: { ...srv.applied, [m.client]: applied } },
    ghost: {
      ...g,
      applyCount: sortedRecord({ ...g.applyCount, [key]: (g.applyCount[key] ?? 0) + 1 }),
      log: { ...g.log, [m.client]: [...(g.log[m.client] ?? []), m.seq] },
      deleted: m.op.kind === "delete" && !r.missing ? [...new Set([...g.deleted, m.op.todo])].sort() : g.deleted,
      addIgnored: g.addIgnored || r.addIgnored,
      opOnMissing: g.opOnMissing || r.missing,
    },
  });
}

export const dropRequest = (s: State, m: Msg): State => ({ ...s, requests: s.requests.filter((r) => !sameMsg(r, m)) });
export const dropAck = (s: State, a: Ack): State => ({ ...s, acks: s.acks.filter((x) => !sameMsg(x, a)) });

// The client receives an ack: confirmed ops move from the outbox into its base.
export function clientAck(s: State, cfg: Config, a: Ack): State {
  const cs = s.clients[a.client]!;
  const confirmed = cs.outbox.filter((m) => (cfg.design.sequenced ? m.seq <= a.seq : m.seq === a.seq));
  const outbox = cs.outbox.filter((m) => !confirmed.includes(m));
  const base = rebase(cs.base, confirmed);
  return withClient(dropAck(s, a), a.client, { ...cs, base, outbox, view: rebase(base, outbox) });
}

// The client fetches a snapshot of the server (an atomic read; see SPEC.md assumptions).
export function pull(s: State, cfg: Config, c: ClientId): State {
  const d = cfg.design;
  const cs = s.clients[c]!;
  const outbox = d.pullFilters ? cs.outbox.filter((m) => !isApplied(s.server, d, c, m.seq)) : cs.outbox;
  const base = s.server.todos;
  return withClient(s, c, { ...cs, base, baseVersion: s.server.version, outbox, view: d.pullKeepsPending ? rebase(base, outbox) : base });
}

// The page reloads: in-memory state and the connection are lost; persisted state survives.
export function reload(s: State, cfg: Config, c: ClientId): State {
  const cs = s.clients[c]!;
  const outbox = cfg.design.persistOutbox ? cs.outbox : [];
  return withClient(
    { ...s, acks: s.acks.filter((a) => a.client !== c), ghost: { ...s.ghost, reloadedWithPending: s.ghost.reloadedWithPending || cs.outbox.length > 0 } },
    c,
    { ...cs, outbox, view: rebase(cs.base, outbox) },
  );
}

const key = (s: State) => JSON.stringify(s);
const msgLabel = (m: { client: string; seq: number }) => `${m.client}#${m.seq}`;
const opLabel = (op: Op) =>
  op.kind === "add" ? `add ${op.todo} "${op.title}"` : op.kind === "rename" ? `rename ${op.todo} "${op.title}"` : `${op.kind} ${op.todo}`;

// Every possible next state. Steps that change nothing (stuttering) are left out.
export function successors(s: State, cfg: Config = DEFAULT_CONFIG): Step[] {
  const out: Step[] = [];
  const k0 = key(s);
  const push = (action: string, picks: Record<string, unknown>, label: string, next: State) => {
    if (key(next) !== k0) out.push({ action, picks, label, next });
  };
  for (const c of cfg.clients) {
    const cs = s.clients[c]!;
    if (cs.nextSeq <= bound(cfg.maxOps, c)) {
      if (cs.nextTodo <= bound(cfg.maxTodos, c))
        for (const t of cfg.titles) push("userAdd", { c, t }, `${c}: add "${t}" as ${todoIdFor(cfg, c, cs.nextTodo)}`, userAdd(s, cfg, c, t));
      for (const [id, title] of cs.view) {
        push("userToggle", { c, id }, `${c}: toggle ${id}`, userToggle(s, cfg, c, id));
        for (const t of cfg.titles)
          if (t !== title) push("userRename", { c, id, t }, `${c}: rename ${id} to "${t}"`, userRename(s, cfg, c, id, t));
        push("userDelete", { c, id }, `${c}: delete ${id}`, userDelete(s, cfg, c, id));
      }
    }
    const idx = cfg.design.sequenced ? (cs.outbox.length ? [0] : []) : cs.outbox.map((_, i) => i);
    for (const i of idx) push("send", { c, i }, `${c}: send ${msgLabel(cs.outbox[i]!)} (${opLabel(cs.outbox[i]!.op)})`, send(s, cfg, c, i));
    push("pull", { c }, `${c}: pull snapshot v${s.server.version}`, pull(s, cfg, c));
    push("reload", { c }, `${c}: reload page`, reload(s, cfg, c));
  }
  for (const m of s.requests) {
    push("serverReceive", { m }, `server: receive ${msgLabel(m)}`, serverReceive(s, cfg, m));
    push("dropRequest", { m }, `net: drop request ${msgLabel(m)}`, dropRequest(s, m));
  }
  for (const a of s.acks) {
    push("clientAck", { a }, `${a.client}: receive ack ${msgLabel(a)}`, clientAck(s, cfg, a));
    push("dropAck", { a }, `net: drop ack ${msgLabel(a)}`, dropAck(s, a));
  }
  return out;
}

// ---- Laws: must hold in every reachable state ------------------------------------------------
export type Law = { readonly name: string; readonly says: string; readonly holds: (s: State, cfg: Config) => boolean };
export const LAWS: readonly Law[] = [
  { name: "appliedOnce", says: "the server applies each op at most once",
    holds: (s) => Object.values(s.ghost.applyCount).every((n) => n <= 1) },
  { name: "noLostWrite", says: "every op a user made is either applied on the server or still in their outbox",
    holds: (s, cfg) => cfg.clients.every((c) => {
      const cs = s.clients[c]!;
      for (let q = 1; q < cs.nextSeq; q++) if (!isApplied(s.server, cfg.design, c, q) && !cs.outbox.some((m) => m.seq === q)) return false;
      return true;
    }) },
  { name: "perClientOrder", says: "the server applies each device's ops in the order the user made them",
    holds: (s, cfg) => cfg.clients.every((c) => (s.ghost.log[c] ?? []).every((q, i, a) => i === 0 || q > a[i - 1]!)) },
  { name: "ackedMeansApplied", says: "an ack in flight means the server really applied that op",
    holds: (s, cfg) => s.acks.every((a) => isApplied(s.server, cfg.design, a.client, a.seq)) },
  { name: "noResurrection", says: "a todo the server deleted never exists on the server again",
    holds: (s) => s.server.todos.every(([id]) => !s.ghost.deleted.includes(id)) },
  { name: "noAddIgnored", says: "an add never lands on a todo that already exists",
    holds: (s) => !s.ghost.addIgnored },
  { name: "viewIsRebase", says: "each user sees their base with their own pending ops applied on top",
    holds: (s, cfg) => cfg.clients.every((c) => { const cs = s.clients[c]!; return eqTodos(cs.view, rebase(cs.base, cs.outbox)); }) },
  { name: "pullSkipsApplied", says: "right after a pull, the outbox holds no op the server already applied",
    holds: (s, cfg) => cfg.clients.every((c) => {
      const cs = s.clients[c]!;
      return cs.baseVersion !== s.server.version || cs.outbox.every((m) => !isApplied(s.server, cfg.design, c, m.seq));
    }) },
  { name: "convergence", says: "a device with nothing pending and an up-to-date snapshot shows exactly the server's list",
    holds: (s, cfg) => cfg.clients.every((c) => {
      const cs = s.clients[c]!;
      return cs.outbox.length > 0 || cs.baseVersion !== s.server.version || eqTodos(cs.view, s.server.todos);
    }) },
];
export const brokenLaws = (s: State, cfg: Config) => LAWS.filter((l) => !l.holds(s, cfg)).map((l) => l.name);

// ---- Witnesses: hard situations that must be reachable -----------------------------------------
export const WITNESSES: readonly { name: string; says: string; reached: (s: State, cfg: Config) => boolean }[] = [
  { name: "duplicateInFlight", says: "an op the server already applied is on the wire again",
    reached: (s, cfg) => s.requests.some((m) => isApplied(s.server, cfg.design, m.client, m.seq)) },
  { name: "ackLost", says: "the server applied an op but the device still has it pending",
    reached: (s, cfg) => cfg.clients.some((c) => s.clients[c]!.outbox.some((m) => isApplied(s.server, cfg.design, c, m.seq))
      && !s.acks.some((a) => a.client === c)) },
  { name: "editOfDeletedTodo", says: "the server received an edit for a todo another device deleted",
    reached: (s) => s.ghost.opOnMissing },
  { name: "bothPending", says: "both devices have unsent work at the same time",
    reached: (s, cfg) => cfg.clients.length > 1 && cfg.clients.every((c) => s.clients[c]!.outbox.length > 0) },
  { name: "seesOtherDevicesTodo", says: "a device shows a todo created on the other device",
    reached: (s, cfg) => cfg.clients.some((c) => s.clients[c]!.view.some(([id]) => !id.startsWith(c))) },
  { name: "reloadWithPending", says: "a device reloaded with unsent work",
    reached: (s) => s.ghost.reloadedWithPending },
  { name: "allConverged", says: "after activity, every device shows the server's non-empty list, nothing in flight",
    reached: (s, cfg) => s.server.todos.length > 0 && s.requests.length === 0 && s.acks.length === 0
      && cfg.clients.every((c) => s.clients[c]!.outbox.length === 0 && eqTodos(s.clients[c]!.view, s.server.todos)) },
];
