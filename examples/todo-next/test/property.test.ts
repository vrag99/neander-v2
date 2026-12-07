// Property-based simulation of client + unreliable network + server, with a seeded
// PRNG (no dependencies). It checks the spec's invariants after every step, and
// convergence after the network heals. It also runs two broken designs (mutants),
// which the test MUST catch; otherwise it is too weak to trust.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  converged, decideServer, evolveServer, initialClient, initialServer, nextToSend, onAck,
  outboxOrdered, userDoes, validateTitle, type ClientState, type Msg, type ServerState,
} from "../src/domain/todo.ts";

function prng(seed: number) { // mulberry32
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Design = { dedupe: boolean; inOrder: boolean };
const TITLES = ["milk", "  eggs ", "", "x".repeat(201), "bread"]; // includes invalid titles

function run(seed: number, design: Design, steps = 60): string | null {
  const r = prng(seed);
  const pick = <T,>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
  let client: ClientState = initialClient;
  let server: ServerState = initialServer;
  let wire: Msg[] = []; // in flight; may duplicate, reorder, drop
  let acks: number[] = [];
  let nextTodo = 1;

  const deliver = (m: Msg) => {
    for (const ev of decideServer(server, m, { dedupe: design.dedupe })) server = evolveServer(server, ev);
    acks.push(m.opId);
  };
  const check = (where: string) => {
    for (const t of [...client.todos.values(), ...server.todos.values()])
      if (!validateTitle(t.title).ok || validateTitle(t.title).ok && t.title !== t.title.trim()) return `${where}: invalid title stored`;
    if (!outboxOrdered(client)) return `${where}: outbox out of order`;
    if (!converged(client, server)) return `${where}: outbox empty but client != server`;
    return null;
  };

  for (let i = 0; i < steps; i++) {
    const ids = [...client.todos.keys()];
    switch (Math.floor(r() * 7)) {
      case 0: { const res = userDoes(client, { kind: "add", todo: nextTodo, title: pick(TITLES) }); if (res.ok) { client = res.state; nextTodo++; } break; }
      case 1: if (ids.length) { const res = userDoes(client, { kind: "toggle", todo: pick(ids) }); if (res.ok) client = res.state; } break;
      case 2: if (ids.length) { const res = userDoes(client, { kind: "rename", todo: pick(ids), title: pick(TITLES) }); if (res.ok) client = res.state; } break;
      case 3: if (ids.length) { const res = userDoes(client, { kind: "delete", todo: pick(ids) }); if (res.ok) client = res.state; } break;
      case 4: { // send (or resend after a timeout)
        const m = design.inOrder ? nextToSend(client) : (client.outbox.length ? pick(client.outbox) : undefined);
        if (m) wire.push(m);
        break;
      }
      case 5: if (wire.length) { // deliver any in-flight message; it may stay on the wire (duplicate)
        const k = Math.floor(r() * wire.length); const m = wire[k]!;
        if (r() < 0.5) wire.splice(k, 1);
        deliver(m);
      } break;
      case 6: // ack arrives, or the network drops something
        if (acks.length && r() < 0.7) { const a = acks.shift()!; client = onAck(client, a); }
        else if (wire.length) wire.splice(Math.floor(r() * wire.length), 1);
        break;
    }
    const bad = check(`seed ${seed} step ${i}`);
    if (bad) return bad;
  }

  // Heal the network: resend the head until the outbox is empty. Stale duplicates may still arrive.
  for (let guard = 0; client.outbox.length && guard < 500; guard++) {
    if (wire.length && r() < 0.3) deliver(wire.shift()!);
    const m = nextToSend(client)!;
    deliver(m);
    while (acks.length) client = onAck(client, acks.shift()!);
    const bad = check(`seed ${seed} heal`);
    if (bad) return bad;
  }
  while (wire.length) { deliver(wire.shift()!); while (acks.length) client = onAck(client, acks.shift()!); }
  return check(`seed ${seed} after stale deliveries`);
}

const SEEDS = 3000;

test("correct design: invariants hold on every seed", () => {
  for (let s = 1; s <= SEEDS; s++) {
    const bad = run(s, { dedupe: true, inOrder: true });
    assert.equal(bad, null, bad ?? "");
  }
});

for (const [name, design] of [
  ["mutant noDedupe", { dedupe: false, inOrder: true }],
  ["mutant outOfOrder", { dedupe: true, inOrder: false }],
] as const) {
  test(`${name}: the property test catches it (negative control)`, () => {
    let caught: string | null = null;
    for (let s = 1; s <= SEEDS && !caught; s++) caught = run(s, design);
    assert.ok(caught, `${name} was not caught: the test is too weak`);
    console.log(`   ${name} caught -> ${caught}`);
  });
}
