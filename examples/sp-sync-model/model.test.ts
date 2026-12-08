// node --test examples/sp-sync-model/      (~6 min: every issue is explored three times)
import { test } from "node:test";
import assert from "node:assert/strict";
import { explore, BOUNDS } from "./explore.ts";
import { brokenLaws, checkpoint, DESIGNS, FIXED, initState, prune, sync, userDoes, type Config, type Design, type State } from "./model.ts";
import { ISSUES, score } from "./issues.ts";

const cfg = (b: keyof typeof BOUNDS, design: Design): Config => ({ ...BOUNDS[b], intents: [...BOUNDS[b].intents], design });

for (const b of Object.keys(BOUNDS) as (keyof typeof BOUNDS)[]) {
  test(`the fixed design holds every law in every reachable state (bounds ${b})`, () => {
    const r = explore(cfg(b, FIXED));
    assert.ok(r.complete);
    assert.deepEqual(r.found, [], JSON.stringify(r.found, null, 2));
  });
}

// The scoreboard: each issue's buggy design is caught by its law, the fix holds every law under
// the same bounds, and (where given) the control shows the catch belongs to this issue's switch.
for (const issue of ISSUES) {
  test(`#${issue.n}: ${issue.title}`, () => {
    const s = score(issue);
    assert.ok(s.caught, `the bug was not caught by ${issue.law}`);
    assert.ok(s.fixedHolds, `the fix breaks a law:\n${s.fixedBroken}`);
    assert.notEqual(s.controlHolds, false, "the control still breaks the law: the catch is not this issue's mechanism");
  });
}

// The #12203 reproduction, step for step: A has an offline edit, B's rename reaches the server,
// B publishes a checkpoint, retention prunes the rename, A reconnects.
function issue12203(design: Design): State {
  const c: Config = { ...cfg("checkpoint", design) };
  let s = initState();
  s = userDoes(s, c, "A", "notes"); // offline edit on A, pending
  s = userDoes(s, c, "B", "rename");
  s = sync(s, c, "B");
  s = checkpoint(s, "B");
  s = prune(s);
  return sync(s, c, "A");
}
test("#12203 replay: 20.2.0 silently keeps the old title; the shipped fix asks the user", () => {
  const old = issue12203(DESIGNS.v20_2_checkpointDefer!);
  assert.equal(old.devs.A.task.title, "t0");
  assert.equal(old.devs.A.asking, undefined);
  assert.ok(brokenLaws(old, cfg("checkpoint", DESIGNS.v20_2_checkpointDefer!)).length > 0);
  assert.ok(issue12203(FIXED).devs.A.asking, "the fixed design stops and asks");
});
