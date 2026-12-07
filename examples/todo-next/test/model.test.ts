// The model on its own: every reachable state is checked (exhaustive, within bounds), every planted
// break is caught by the law it targets, every hard situation is reached, and next-state prediction
// is deterministic.

import { test } from "node:test";
import assert from "node:assert/strict";
import { explore, TINY } from "../src/model/explore.ts";
import * as M from "../src/model/model.ts";

test("correct design: every law holds in every reachable state, and every witness is reached", () => {
  const r = explore(M.DEFAULT_CONFIG);
  assert.equal(r.violation, undefined, r.violation && `${r.violation.law}: ${r.violation.trace.join(" -> ")}`);
  for (const [w, v] of Object.entries(r.witnesses)) assert.ok(v.reached, `witness ${w} never reached: the check would be vacuous`);
  assert.ok(r.states > 100_000, `only ${r.states} states: bounds too small to mean much`);
});

for (const [name, d] of Object.entries(M.DESIGNS)) {
  if (name === "correct") continue;
  test(`planted break ${name} is caught by ${d.breaks} (${d.why})`, () => {
    const r = explore({ ...M.DEFAULT_CONFIG, design: d.design });
    assert.ok(r.violation, `${name} survived: the laws cannot see this bug`);
    assert.equal(r.violation.law, d.breaks, `caught, but by ${r.violation.law}: ${r.violation.trace.join(" -> ")}`);
  });
}

// Lemma behind the equivalent mutant in test/simulation.test.ts: because only the outbox head is ever
// sent, an ack in flight never skips over a pending op. So cumulative and exact acks behave the same.
test("lemma: an ack in flight never skips a pending op (so cumulative acks are not load-bearing)", () => {
  const acksNeverSkip: M.Law = { name: "acksNeverSkip", says: "an ack in flight is never for an op after one still pending",
    holds: (s) => s.acks.every((a) => s.clients[a.client]!.outbox.every((m) => m.seq >= a.seq)) };
  const r = explore(M.DEFAULT_CONFIG, { extraLaws: [acksNeverSkip] });
  assert.equal(r.violation, undefined, r.violation && r.violation.trace.join(" -> "));
});

test("predicting the next state: init has exactly the four 'add' moves", () => {
  const labels = M.successors(M.initState(), M.DEFAULT_CONFIG).map((s) => s.label);
  assert.deepEqual(labels, ['A: add "milk" as A1', 'A: add "eggs" as A1', 'B: add "milk" as B1', 'B: add "eggs" as B1']);
});

test("the state space is a graph, not a tree: paths merge and loop", () => {
  const r = explore(TINY, { collect: true });
  assert.ok(r.shape.mergeEdges > 0 && r.shape.cyclicNodes > 0);
  assert.equal(r.shape.treeEdges, r.states - 1);
  assert.ok(r.shape.pathsByDepth.at(-1)! > r.states * 1000, "the unrolled tree dwarfs the graph");
});
