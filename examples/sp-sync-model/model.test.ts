// node --test examples/sp-sync-model/
import { test } from "node:test";
import assert from "node:assert/strict";
import { explore, BOUNDS } from "./explore.ts";
import { brokenLaws, checkpoint, DESIGNS, FIXED, initState, prune, sync, userDoes, type Config, type Design, type State } from "./model.ts";

const cfg = (b: keyof typeof BOUNDS, design: Design): Config => ({ ...BOUNDS[b], intents: [...BOUNDS[b].intents], design });

for (const b of Object.keys(BOUNDS) as (keyof typeof BOUNDS)[]) {
  test(`the fixed design holds every law in every reachable state (bounds ${b})`, () => {
    const r = explore(cfg(b, FIXED));
    assert.ok(r.complete);
    assert.deepEqual(r.found, [], JSON.stringify(r.found, null, 2));
  });
}

// Each known-bad design must be caught, by the law that describes its bug, under some bounds.
const CAUGHT: Record<string, { bounds: keyof typeof BOUNDS; law: string; issue: string }> = {
  v20_2_checkpointDefer: { bounds: "checkpoint", law: "latestWriteWins(title)", issue: "#12203" },
  checkpointReplay: { bounds: "checkpoint", law: "latestWriteWins(title)", issue: "the fix proposed in #12203" },
  absoluteWinnerTime: { bounds: "time", law: "timePreserved", issue: "#12280 (time loss)" },
  wholeTaskSnapshot: { bounds: "mixed", law: "latestWriteWins(notes)", issue: "#12280 (note edit lost)" },
};
for (const [name, c] of Object.entries(CAUGHT)) {
  test(`design ${name} (${c.issue}) is caught by ${c.law}`, () => {
    const r = explore(cfg(c.bounds, DESIGNS[name]!));
    const f = r.found.find((x) => x.law === c.law);
    assert.ok(f, `not caught; found: ${r.found.map((x) => x.law).join(", ") || "nothing"}`);
    console.log(`  ${name}: ${f.detail}\n    ${f.trace.join(" → ")}`);
  });
}

// The #12203 reproduction, step for step: A has an offline edit, B's rename reaches the server,
// B publishes a checkpoint, retention prunes the rename, A reconnects.
function issue12203(design: Design): State {
  const c: Config = { ...cfg("checkpoint", design) };
  let s = initState();
  s = userDoes(s, "A", "notes"); // offline edit on A, pending
  s = userDoes(s, "B", "rename");
  s = sync(s, c, "B");
  s = checkpoint(s, "B");
  s = prune(s);
  return sync(s, c, "A");
}
test("#12203 replay: 20.2.0 silently keeps the old title; the shipped fix asks the user", () => {
  const old = issue12203(DESIGNS.v20_2_checkpointDefer!);
  assert.equal(old.devs.A.task.title, "t0"); // the remote rename is gone
  assert.equal(old.devs.A.asking, undefined); // and nothing told the user
  assert.ok(brokenLaws(old, cfg("checkpoint", DESIGNS.v20_2_checkpointDefer!)).length > 0);
  const fixed = issue12203(FIXED);
  assert.ok(fixed.devs.A.asking, "the fixed design stops and asks");
});
