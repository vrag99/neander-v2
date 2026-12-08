// The scoreboard: real Super Productivity sync bugs, each expressed as
//   - the design that has the bug, which the exhaustive search must catch with the named law;
//   - the design with the shipped (or proposed) fix, which must hold every law under the same bounds.
//
//   node examples/sp-sync-model/issues.ts            print the scoreboard
import { explore, BOUNDS } from "./explore.ts";
import { DESIGNS, FIXED, type Config, type Design } from "./model.ts";

export type Issue = {
  n: number;
  status: "open" | "closed";
  title: string;
  bounds: Omit<Config, "design">;
  buggy: Design; // reproduces the bug
  law: string; // the law that must catch it
  fixed: Design; // the shipped fix, or our proposal for an open issue
  // When the buggy design combines several switches: the same design with only this issue's
  // switch flipped to the fixed behaviour. The law must hold there, or the catch isn't this bug's.
  control?: Design;
  caveat?: string; // where our model and the project's own observations disagree
  fix: string;
};
const b = (k: keyof typeof BOUNDS): Omit<Config, "design"> => ({ ...BOUNDS[k], intents: [...BOUNDS[k].intents] });

export const ISSUES: Issue[] = [
  {
    n: 12203, status: "closed", title: "a device with offline edits silently skips a checkpoint over a pruned prefix",
    bounds: b("checkpoint"), buggy: DESIGNS.v20_2_checkpointDefer!, law: "latestWriteWins(title)", fixed: FIXED,
    fix: "826926e: skip only when the device's clock covers the checkpoint, otherwise ask",
  },
  {
    n: 12280, status: "open", title: "a local winner's absolute time total overwrites another device's unsynced time",
    bounds: b("time"), buggy: DESIGNS.absoluteWinnerTime!, law: "timePreserved", fixed: FIXED,
    fix: "proposed: winners never carry absolute time; unsynced time stays as deltas",
  },
  {
    n: 12280.1, status: "open", title: "a whole-task winner snapshot reverts a notes edit it never made",
    bounds: b("mixed"), buggy: DESIGNS.wholeTaskSnapshot!, law: "latestWriteWins(notes)", fixed: FIXED,
    fix: "winners re-upload only the fields their own ops wrote (field patch)",
  },
  // ---- per-field decisions and what gets re-sent ------------------------------------------------
  {
    n: 10437, status: "open", title: "an older notes edit beats a newer one because the same device tracked time afterwards",
    bounds: { maxOps: { A: 2, B: 0, C: 1 }, intents: { A: ["notes", "track"], C: ["notes"] }, checkpoints: 0, prune: false },
    buggy: DESIGNS.sideLww!, law: "latestWriteWins(notes)", fixed: FIXED,
    fix: "proposed: decide each field by the timestamp of the op that wrote it, not the side's newest op",
  },
  {
    n: 10422, status: "closed", title: "a re-sent patch carries the loser's older fields at the winner's time and beats a third device",
    bounds: { maxOps: { A: 2, B: 1, C: 1 }, intents: { A: ["notes", "rename"], B: ["rename"], C: ["notes"] }, checkpoints: 0, prune: false },
    buggy: DESIGNS.sideTimestampPatch!, law: "latestWriteWins(notes)", fixed: FIXED,
    fix: "679e1ca (#10448): re-send only fields the side won, each at the timestamp of the op that wrote it",
  },
  {
    n: 10408, status: "closed", title: "tracked time never reaches other devices when a concurrent edit wins elsewhere",
    bounds: { maxOps: { A: 1, B: 2, C: 0 }, intents: { A: ["notes", "done"], B: ["track", "done"] }, checkpoints: 0, prune: false },
    buggy: DESIGNS.rejectWholeSide!, law: "timePreserved", fixed: FIXED,
    fix: "cf20b80/00a8aaf: a remote win rejects only the ops it overwrites; a time delta stays pending",
  },
  // ---- snapshots read before the batch -------------------------------------------------------------
  {
    n: 10438, status: "closed", title: "one batch resolves a task as both a local and a remote win; one device keeps a title nobody else has",
    bounds: { maxOps: { A: 2, B: 0, C: 1 }, intents: { A: ["rename", "track"], C: ["rename"] }, checkpoints: 0, prune: false },
    buggy: DESIGNS.preBatchSnapshot!, law: "convergence", fixed: FIXED,
    fix: "e71a06e (#10463): the re-upload reflects the task after the batch, not before it",
  },
  {
    n: 10421, status: "open", title: "a pre-batch re-upload reverts incoming edits; live state and a restart disagree",
    bounds: { maxOps: { A: 2, B: 0, C: 2 }, intents: { A: ["notes", "track"], C: ["notes", "done"] }, checkpoints: 0, prune: false },
    buggy: DESIGNS.preBatchSnapshot!, law: "restartAgrees", fixed: FIXED,
    fix: "proposed: re-upload a post-batch field patch",
  },
  {
    n: 11892, status: "open", title: "an unsynced time delta beside another device's whole-task row overwrites that device's edits",
    bounds: { maxOps: { A: 2, B: 0, C: 2 }, intents: { A: ["rename", "move"], C: ["done", "track"] }, checkpoints: 0, prune: false },
    buggy: { ...DESIGNS.preBatchSnapshot!, opaque: { plan: false, move: true, timer: false }, winnerTime: "absolute" }, law: "latestWriteWins(title)", fixed: FIXED,
    control: { ...FIXED, opaque: { plan: false, move: true, timer: false }, winnerTime: "absolute" },
    fix: "proposed: readable rows, post-batch field patches, time only as deltas",
  },
  // ---- ops the conflict engine can't read ---------------------------------------------------------
  {
    n: 11883, status: "closed", title: "done vs \"add to Today\" loses one edit",
    bounds: { maxOps: { A: 1, B: 1, C: 0 }, intents: { A: ["done"], B: ["plan"] }, checkpoints: 0, prune: false },
    buggy: { ...DESIGNS.opaquePlan!, winner: "snapshot" }, law: "latestWriteWins(done)", fixed: FIXED,
    control: { ...FIXED, winner: "snapshot" },
    fix: "2d7ac63 (#12036): a single-task plan commutes with edits of other fields",
  },
  {
    n: 12050, status: "open", title: "done vs a timer start (plan + time) still conflict",
    bounds: { maxOps: { A: 1, B: 1, C: 0 }, intents: { A: ["done"], B: ["timer"] }, checkpoints: 0, prune: false },
    buggy: { ...DESIGNS.opaqueTimerPlan!, winner: "snapshot" }, law: "latestWriteWins(done)", fixed: FIXED,
    control: { ...FIXED, winner: "snapshot" },
    fix: "proposed: the plan a timer emits is readable too, so it commutes like a plain plan",
  },
  {
    n: 11685, status: "closed", title: "a move to another project beside a rename or tracked time loses the move, the rename or the time",
    bounds: { maxOps: { A: 1, B: 1, C: 0 }, intents: { A: ["move"], B: ["track", "rename"] }, checkpoints: 0, prune: false },
    buggy: { ...DESIGNS.opaqueMove!, winner: "snapshot" }, law: "latestWriteWins(project)", fixed: FIXED,
    control: { ...FIXED, winner: "snapshot" },
    fix: "b653fc8 (#11687): a single-task move is read as the field write {projectId}",
  },
  // ---- delete and recreate -------------------------------------------------------------------------
  {
    n: 10861, status: "open", title: "a delete that beats an older edit but loses to a newer one stays on the deleting device only",
    bounds: { maxOps: { A: 1, B: 2, C: 0 }, intents: { A: ["delete"], B: ["track"] }, checkpoints: 0, prune: false },
    buggy: DESIGNS.deletePerOp!, law: "convergence", fixed: FIXED,
    fix: "proposed: decide a delete once per task against the batch's newest op",
  },
  {
    n: 10862, status: "open", title: "recreating a deleted task copies fields, so derived values (doneOn) go stale",
    bounds: { maxOps: { A: 1, B: 2, C: 0 }, intents: { A: ["delete"], B: ["done"] }, checkpoints: 0, prune: false },
    buggy: DESIGNS.recreateOverlay!, law: "doneOnConsistent", fixed: FIXED,
    fix: "proposed: rebuild through the reducer",
  },
  // ---- order inside a batch ------------------------------------------------------------------------
  {
    n: 10423, status: "closed", title: "an incoming edit is applied after the newer row that superseded it",
    bounds: { maxOps: { A: 1, B: 1, C: 1 }, intents: { A: ["notes"], B: ["track"], C: ["notes"] }, checkpoints: 0, prune: false },
    buggy: { ...DESIGNS.winnersFirst!, winner: "snapshot", winnerTime: "absolute" }, law: "convergence", fixed: FIXED,
    control: { ...FIXED, winner: "snapshot", winnerTime: "absolute" },
    fix: "00a8aaf (#10432): apply winners in server order with everything else",
  },
  // ---- deletes, local state and other entities --------------------------------------------------------
  {
    n: 11495, status: "closed", title: "a running stopwatch deleted while renamed elsewhere comes back with time never synced",
    bounds: { maxOps: { A: 2, B: 1, C: 0 }, intents: { A: ["tick", "delete"], B: ["rename"] }, checkpoints: 0, prune: false },
    buggy: DESIGNS.deleteSnapshotWithUnflushed!, law: "convergence", fixed: FIXED,
    fix: "6433723 (#11504): a delete's snapshot holds only flushed time",
  },
  {
    n: 10744, status: "open", title: "a task moved into a project another device deletes ends up deleted on the moving device only",
    bounds: { maxOps: { A: 1, B: 1, C: 0 }, intents: { A: ["deleteProject"], B: ["move"] }, checkpoints: 0, prune: false },
    buggy: DESIGNS.receiverCascade!, law: "convergence", fixed: FIXED,
    fix: "proposed: the delete lists the tasks it removes; anything moved in later is rescued to the inbox, on every device",
  },
  // ---- what happens to rejected and failed uploads ----------------------------------------------------
  {
    n: 10614, status: "closed", title: "a rejected time delta folded into an absolute total overrides other devices' time",
    bounds: { maxOps: { A: 1, B: 1, C: 1 }, intents: { A: ["rename"], B: ["track"], C: ["track"] }, checkpoints: 0, prune: false, split: true },
    buggy: DESIGNS.foldRejectedDelta!, law: "timePreserved", fixed: FIXED,
    fix: "28b118c (#10671): re-stamp the rejected delta in place instead of folding it",
  },
  {
    n: 11256, status: "open", title: "upload keeps sending batches after one fails, so the failed ops are later superseded",
    bounds: { maxOps: { A: 2, B: 0, C: 0 }, intents: { A: ["rename", "notes"] }, checkpoints: 0, prune: false, flaky: true },
    buggy: DESIGNS.uploadContinuesAfterFailure!, law: "settles", fixed: FIXED,
    fix: "proposed: stop uploading after a batch with a transient error (master instead repairs it with a superseded-op resolver)",
  },
  {
    n: 11651, status: "closed", title: "the first change after \"Force overwrite\" is silently skipped on another device",
    bounds: { maxOps: { A: 0, B: 0, C: 1 }, intents: { C: ["rename"] }, checkpoints: 0, prune: false, forceUploads: 1 },
    buggy: DESIGNS.forceUploadClockNotStored!, law: "convergence", fixed: FIXED,
    fix: "keep the force upload's clock tick, so the next op gets a fresh counter",
    caveat: "the report reproduces this on file sync only and says SuperSync replays were clean; our SuperSync model predicts the failure there too. Unresolved: check against the real code",
  },
];

export type Score = { issue: Issue; caught: boolean; trace?: string[]; detail?: string; fixedHolds: boolean; fixedBroken?: string; states: number; controlHolds?: boolean };
export function score(issue: Issue): Score {
  const bad = explore({ ...issue.bounds, design: issue.buggy });
  const hit = bad.found.find((f) => f.law === issue.law);
  const good = explore({ ...issue.bounds, design: issue.fixed });
  const control = issue.control && !explore({ ...issue.bounds, design: issue.control }).found.some((f) => f.law === issue.law);
  return {
    controlHolds: control,
    issue, caught: !!hit, trace: hit?.trace, detail: hit?.detail,
    fixedHolds: good.found.length === 0, fixedBroken: good.found.map((f) => `${f.law}: ${f.detail}\n      ${f.trace.join(" → ")}`).join("\n    "),
    states: good.states,
  };
}

if (import.meta.main) {
  const only = process.argv.find((a) => a.startsWith("--issue="))?.split("=")[1];
  let pass = 0;
  const list = ISSUES.filter((i) => !only || String(i.n) === only);
  for (const i of list) {
    const s = score(i);
    const ok = s.caught && s.fixedHolds && s.controlHolds !== false;
    if (ok) pass++;
    console.log(`${ok ? (i.caveat ? "⚠" : "✔") : "✖"} #${i.n} [${i.status}] ${i.title}`);
    if (i.caveat) console.log(`    caveat: ${i.caveat}`);
    console.log(`    bug caught by ${i.law}: ${s.caught ? "yes" : "NO"}${s.trace ? `, ${s.trace.length - 1} steps: ${s.trace.join(" → ")}` : ""}`);
    if (s.detail) console.log(`    ${s.detail}`);
    if (s.controlHolds !== undefined) console.log(`    control (only this issue's switch flipped back) clears the law: ${s.controlHolds ? "yes" : "NO"}`);
    console.log(`    fix (${i.fix}) holds every law in ${s.states} states: ${s.fixedHolds ? "yes" : `NO\n    ${s.fixedBroken}`}`);
  }
  console.log(`\n${pass}/${list.length} issues: bug caught and fix verified`);
}
