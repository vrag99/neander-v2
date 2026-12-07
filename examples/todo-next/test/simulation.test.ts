// Deterministic simulation of the real server and clients, checked against the model's predictions
// at every step (src/sim/simulator.ts). Then the negative controls: CODE mutants, each a plausible
// bug planted in the real code, which the simulation must catch.

import { test } from "node:test";
import assert from "node:assert/strict";
import { simulate, type Faults } from "../src/sim/simulator.ts";
import { onAck, onSnapshot, rebase, todosFromRows } from "../src/domain/todo.ts";
import { memoryStorage, realDomain } from "../src/client/sync.ts";
import { applyOp, type Op } from "../src/domain/todo.ts";

const SEEDS = 300;

test(`real code matches the model on ${SEEDS} seeded runs with drops, duplicates, reorders and reloads`, () => {
  for (let seed = 1; seed <= SEEDS; seed++) {
    const r = simulate(seed, { steps: 100 });
    assert.ok(r.ok, r.ok ? "" : `seed ${seed}: ${r.reason}\nreplay: node src/sim/simulator.ts --seed=${seed} --verbose`);
  }
});

const CODE_MUTANTS: Record<string, Faults> = {
  // Server re-applies an op it has already applied.
  serverNoDedupe: {
    decide: (s, m) => {
      const last = s.lastSeq.get(m.client) ?? 0;
      return m.seq <= last + 1 ? [{ type: "OpApplied", msg: m }] : [{ type: "OpOutOfOrder", msg: m, expected: last + 1 }];
    },
  },
  // On pull, keep ops the snapshot says were already applied (they get applied twice in the view).
  snapshotNoFilter: {
    domain: {
      ...realDomain,
      onSnapshot: (s, snap) => {
        const base = todosFromRows(snap.todos);
        return { ...s, base, baseVersion: snap.version, view: rebase(base, s.outbox) };
      },
    },
  },
  // On pull, show the server's list and forget the user's pending edits on screen.
  snapshotHidesPending: {
    domain: { ...realDomain, onSnapshot: (s, snap) => ({ ...onSnapshot(s, snap), view: todosFromRows(snap.todos) }) },
  },
  // Todo ids come from a local counter with no device prefix: two devices both create "1".
  unscopedTodoIds: {
    domain: {
      ...realDomain,
      userDoes: (s, cmd) => {
        const r = realDomain.userDoes(s, cmd);
        if (!r.ok || r.op.kind !== "add") return r;
        const op: Op = { ...r.op, todo: String(s.nextTodo) };
        const outbox = [...s.outbox, { client: s.client, seq: s.nextSeq, op }];
        return { ...r, op, state: { ...r.state, outbox, view: applyOp(s.view, op) } };
      },
    },
  },
  // The outbox is not saved, so a reload loses unsent work.
  outboxNotPersisted: {
    storage: () => {
      const inner = memoryStorage();
      return { load: inner.load, save: (p) => inner.save({ ...p, outbox: [] }) };
    },
  },
};

for (const [name, faults] of Object.entries(CODE_MUTANTS)) {
  test(`code mutant ${name} is caught by the simulation`, () => {
    for (let seed = 1; seed <= 1000; seed++) {
      const r = simulate(seed, { steps: 100, faults });
      if (!r.ok) {
        console.log(`  ${name}: caught at seed ${seed}, step ${r.step}: ${r.reason.split("\n")[0]}`);
        return;
      }
    }
    assert.fail(`${name} survived 1000 seeds: the simulation cannot see this bug`);
  });
}

// An EQUIVALENT mutant: it changes the code but not the behaviour, so no test can or should catch it.
// Acks are cumulative in the spec, but the client only ever sends its outbox head, so an ack for a
// later op can never arrive while an earlier one is pending. Exact acks behave identically here.
// Keeping this test documents that finding; if it ever starts failing, the sending rule changed.
test("equivalent mutant ackNotCumulative survives, as predicted", () => {
  const faults: Faults = {
    domain: {
      ...realDomain,
      onAck: (s, seq) => {
        const done = s.outbox.filter((m) => m.seq === seq);
        if (!done.length) return s;
        const outbox = s.outbox.filter((m) => m.seq !== seq);
        const base = rebase(s.base, done);
        return { ...s, base, outbox, view: rebase(base, outbox) };
      },
    },
  };
  for (let seed = 1; seed <= 100; seed++) assert.ok(simulate(seed, { steps: 100, faults }).ok, `seed ${seed}`);
});
