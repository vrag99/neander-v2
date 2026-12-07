// The todo server: parse → decide → evolve → commit → log → ack. No business logic here; it lives in
// src/domain. The store and the logger are injected, so tests and the simulator run the real code.

import {
  check, decideServer, evolveServer, initialServer, parseMsg, snapshotOf,
  type Msg, type ServerEvent, type ServerState, type Snapshot,
} from "../domain/todo.ts";

// The store must commit a whole new state atomically (in a database: one transaction that writes
// the list, the version and the device's lastSeq together).
export type Store = { load(): ServerState; commit(next: ServerState): void };
export const memoryStore = (): Store => {
  let s = initialServer;
  return { load: () => s, commit: (n) => { s = n; } };
};
// One structured event per spec action, written after the commit. These lines are what a
// production monitor replays against the model (research/verification-at-scale.md, P4-P5).
export type LogLine = { event: "todo.server.applied" | "todo.server.duplicate" | "todo.server.out_of_order"; client: string; seq: number; version: number };
export type Logger = (line: LogLine) => void;

export type Decide = (s: ServerState, m: Msg) => ServerEvent[];
export type OpResult = { status: 200; ack: number } | { status: 400; error: "invalid_op" } | { status: 409; error: "out_of_order"; expected: number };

export function createServer(opts: { store?: Store; log?: Logger; decide?: Decide } = {}) {
  const store = opts.store ?? memoryStore();
  const log = opts.log ?? (() => {});
  const decide = opts.decide ?? decideServer;

  function receive(raw: unknown): OpResult {
    const msg = parseMsg(raw);
    if (!msg) return { status: 400, error: "invalid_op" };
    const before = store.load();
    let next = before;
    const events = decide(before, msg);
    for (const e of events) next = evolveServer(next, e);
    // Pair assertions: what must be true of the write, checked before committing it.
    check(next.version - before.version <= 1, "appliedOnce", () => `${msg.client}#${msg.seq} applied ${next.version - before.version} times`);
    check((next.lastSeq.get(msg.client) ?? 0) >= (before.lastSeq.get(msg.client) ?? 0), "perClientOrder", () => `${msg.client} lastSeq went backwards`);
    store.commit(next);
    const e = events[0]!;
    const event = e.type === "OpApplied" ? "todo.server.applied" : e.type === "OpDuplicate" ? "todo.server.duplicate" : "todo.server.out_of_order";
    log({ event, client: msg.client, seq: msg.seq, version: next.version });
    if (e.type === "OpOutOfOrder") return { status: 409, error: "out_of_order", expected: e.expected };
    return { status: 200, ack: msg.seq }; // duplicates are acked again: the device may have lost the first ack
  }

  const snapshot = (): Snapshot => snapshotOf(store.load());

  // The HTTP surface, as standard Request/Response (what a Next.js route handler receives).
  async function http(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === "POST" && url.pathname === "/api/ops") {
      const r = receive(await req.json().catch(() => null));
      return Response.json(r.status === 200 ? { ack: r.ack } : r, { status: r.status });
    }
    if (req.method === "GET" && url.pathname === "/api/state") return Response.json(snapshot());
    return new Response("not found", { status: 404 });
  }

  return { receive, snapshot, http, state: () => store.load() };
}
export type TodoServer = ReturnType<typeof createServer>;
