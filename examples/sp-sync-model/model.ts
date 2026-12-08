// An executable model of one slice of Super Productivity's SuperSync protocol, written from its
// public design docs (docs/sync-and-op-log/*) and issue reports. No code was copied from the app.
// Same method as examples/todo-next: state, actions, successors, laws.
//
// Slice: one task, three devices, the SuperSync server.
//   - Devices keep a vector clock, pending ops, a cursor (last server seq incorporated), and a base
//     state plus an op log: a restart rebuilds the task by replaying the log over the base.
//   - A sync is atomic, as in their fuzz harness: download after the cursor, decide every incoming
//     op against the device's pending ops on the task (its "side"), apply the batch, build the
//     re-uploads, then upload pending ops; a rejected upload loops back to download (bounded).
//   - The server keeps an ordered log, rejects an op concurrent with the task's latest clock (time
//     deltas excepted: they commute), accepts full-state checkpoints and prunes history before one.
// Every behaviour a real fix changed is a design switch, so the scoreboard (issues.ts) runs the
// buggy and the fixed behaviour side by side.
// Not modelled: archive, projects as entities, tags, subtasks, multi-entity ops, local compaction,
// encryption, file-based providers, effects.

export type Dev = "A" | "B" | "C";
export const DEVS: Dev[] = ["A", "B", "C"];
export type Clock = Record<Dev, number>;
export type Task = {
  exists: boolean; title: string; notes: string; done: boolean; doneOn: number | null;
  today: boolean; project: string; time: number;
  p2: boolean; // whether project p2 exists (a separate entity; carried here for brevity)
};
export type Field = "exists" | "title" | "notes" | "done" | "today" | "project" | "time";
const ALL: Field[] = ["exists", "title", "notes", "done", "today", "project", "time"];
type W = Partial<Omit<Task, "p2">>; // doneOn travels with done: true; "undone" relies on the reducer to clear it
export type Body =
  // An edit. opaque: the conflict engine can't read which fields it writes. fts: per-field
  // timestamps of a resolution patch. overlay: fields copied verbatim, no reducer side effects.
  | { k: "patch"; w: W; opaque?: boolean; fts?: Partial<Record<Field, number>>; overlay?: Partial<Task> }
  | { k: "track"; d: number } // a time delta
  | { k: "delete"; snap: Task } // a delete carries the task it removed
  | { k: "deleteProject"; tasks: string[] }; // deletes p2; lists the tasks the deleter had in it
export type Op = { id: string; dev: Dev; body: Body; clock: Clock; ts: number; resolution?: boolean };
export type Entry = { seq: number; op?: Op; fs?: { state: Task; clock: Clock; base: number } };
export type Device = {
  task: Task; pending: Op[]; cursor: number; clock: Clock; n: number;
  base: Task; log: Op[]; // a restart replays log over base
  asking?: Entry; // sync stopped on a checkpoint until the user picks a side
  unflushed: number; // stopwatch time not yet written as an op (#11495)
};
export type Server = { log: Entry[]; head: number; latest: Clock };
export type Intent = "rename" | "notes" | "done" | "plan" | "move" | "track" | "delete" | "timer" | "tick" | "deleteProject";
export type Write = { f: Field; v: unknown; ts: number; dev: Dev };
export type Ghost = {
  writes: Write[]; tracked: number; used: Record<Dev, number>; checkpoints: number;
  choseSide?: boolean; deleted?: boolean; forced?: number;
};
export type State = { devs: Record<Dev, Device>; server: Server; now: number; ghost: Ghost };

export type Design = {
  checkpoint: "defer" | "replay" | "ask"; // #12203
  winnerTime: "absolute" | "delta"; // #12280: does a re-upload carry an absolute time total?
  disjointMerge: boolean; // apply the incoming op's fields the local side doesn't win
  // What a local winner re-uploads:
  //   preSnapshot: the whole task as it was before this batch (#11892, #10438, #10421)
  //   snapshot:    the whole task after the batch (#12280, notes half)
  //   patch:       the fields its side wrote, at the side's newest timestamp (#10422)
  //   fieldPatch:  only the fields it won, each at the timestamp of the op that wrote it (#10448)
  winner: "preSnapshot" | "snapshot" | "patch" | "fieldPatch";
  lww: "side" | "field"; // the side's newest op decides every field (#10437), or each field separately
  reject: "side" | "written"; // a remote win rejects every side op (#10408), or only what it overwrites
  opaque: { plan: boolean; move: boolean; timer: boolean }; // ops the conflict engine can't read (#11883, #11685, #12050)
  applyOrder: "server" | "winnersFirst"; // #10423
  deleteDecision: "perOp" | "perEntity"; // #10861
  recreate: "overlay" | "reducer"; // #10862: restore a deleted task by copying fields, or by replaying
  deleteSnapshot: "withUnflushed" | "flushedOnly"; // #11495: what a delete's restore snapshot holds
  rejectedDelta: "fold" | "rebase"; // #10614: a delta the server rejected becomes an absolute total, or is re-stamped
  afterUploadFailure: "continue" | "stop"; // #11256: keep uploading later batches after a transient failure?
  projectDelete: "receiverCascade" | "payloadCascade"; // #10744: whose view of p2's tasks the cascade uses
  forceUploadClock: "notStored" | "stored"; // #11651: is the force upload's clock tick kept for the next op?
};
export const FIXED: Design = {
  checkpoint: "ask", winnerTime: "delta", disjointMerge: true, winner: "fieldPatch", lww: "field",
  reject: "written", opaque: { plan: false, move: false, timer: false }, applyOrder: "server", deleteDecision: "perEntity", recreate: "reducer",
  deleteSnapshot: "flushedOnly", rejectedDelta: "rebase", afterUploadFailure: "stop", projectDelete: "payloadCascade",
  forceUploadClock: "stored",
};
export const DESIGNS: Record<string, Design> = {
  fixed: FIXED,
  v20_2_checkpointDefer: { ...FIXED, checkpoint: "defer" },
  checkpointReplay: { ...FIXED, checkpoint: "replay" },
  absoluteWinnerTime: { ...FIXED, winnerTime: "absolute" },
  noDisjointMerge: { ...FIXED, disjointMerge: false },
  wholeTaskSnapshot: { ...FIXED, winner: "snapshot" },
  preBatchSnapshot: { ...FIXED, winner: "preSnapshot" },
  sideTimestampPatch: { ...FIXED, winner: "patch", lww: "side" },
  sideLww: { ...FIXED, lww: "side" },
  rejectWholeSide: { ...FIXED, reject: "side" },
  opaquePlan: { ...FIXED, opaque: { plan: true, move: false, timer: true } },
  opaqueMove: { ...FIXED, opaque: { plan: false, move: true, timer: false } },
  opaqueTimerPlan: { ...FIXED, opaque: { plan: false, move: false, timer: true } },
  winnersFirst: { ...FIXED, applyOrder: "winnersFirst" },
  deletePerOp: { ...FIXED, deleteDecision: "perOp" },
  recreateOverlay: { ...FIXED, recreate: "overlay" },
  deleteSnapshotWithUnflushed: { ...FIXED, deleteSnapshot: "withUnflushed" },
  foldRejectedDelta: { ...FIXED, rejectedDelta: "fold" },
  uploadContinuesAfterFailure: { ...FIXED, afterUploadFailure: "continue" },
  receiverCascade: { ...FIXED, projectDelete: "receiverCascade" },
  forceUploadClockNotStored: { ...FIXED, forceUploadClock: "notStored" },
};

export type Config = {
  design: Design;
  maxOps: Record<Dev, number>;
  intents: Intent[] | Partial<Record<Dev, Intent[]>>;
  checkpoints: number;
  prune: boolean;
  flaky?: boolean; // syncs whose first upload fails transiently
  split?: boolean; // downloads and uploads as separate steps, so uploads can race
  forceUploads?: number; // "Force overwrite" actions anyone may take
};
const intentsOf = (cfg: Config, d: Dev): Intent[] => (Array.isArray(cfg.intents) ? cfg.intents : cfg.intents[d] ?? []);
const TRACK: Record<Dev, number> = { A: 1, B: 2, C: 4 };

// ---- vector clocks ----------------------------------------------------------------------------
const zero = (): Clock => ({ A: 0, B: 0, C: 0 });
const leq = (a: Clock, b: Clock) => DEVS.every((d) => a[d] <= b[d]);
const merge = (a: Clock, b: Clock): Clock => ({ A: Math.max(a.A, b.A), B: Math.max(a.B, b.B), C: Math.max(a.C, b.C) });
const tick = (c: Clock, d: Dev): Clock => ({ ...c, [d]: c[d] + 1 });

// ---- ops ----------------------------------------------------------------------------------------
// The fields an op writes, as the conflict engine sees them; "delta" is an additive time change.
type F = Field | "delta";
function fieldsOf(b: Body): F[] {
  if (b.k === "track") return ["delta"];
  if (b.k === "deleteProject") return []; // declares only the project: no task conflict is ever detected
  if (b.k === "delete" || b.opaque) return [...ALL];
  return [...new Set(Object.keys(b.w).map((k) => (k === "doneOn" ? "done" : k)))] as Field[];
}
const asField = (x: F): Field => (x === "delta" ? "time" : x);
const clash = (x: F, y: F) => !(x === "delta" && y === "delta") && asField(x) === asField(y);
function overlap(a: Body, b: Body): Field[] {
  const out = new Set<Field>();
  for (const x of fieldsOf(a)) for (const y of fieldsOf(b)) if (clash(x, y)) out.add(asField(x));
  return [...out];
}
const strip = ({ p2: _, ...t }: Task): W => t;

// The reducer: what applying an op does, including derived fields (doneOn).
export function reduce(t: Task, b: Body, ts: number, D?: Design): Task {
  if (b.k === "track") return t.exists ? { ...t, time: t.time + b.d } : t;
  if (b.k === "deleteProject") {
    const n = { ...t, p2: false };
    if (!t.exists) return n;
    if (D?.projectDelete === "receiverCascade") return t.project === "p2" ? { ...n, exists: false } : n; // the receiver's own view
    if (b.tasks.includes("t")) return { ...n, exists: false }; // the tasks the deleter saw, by id, wherever they are now
    return t.project === "p2" ? { ...n, project: "p1" } : n; // moved in after the deleter looked: rescue to the inbox
  }
  if (b.k === "delete") return { ...t, exists: false };
  if (b.overlay) return { ...t, ...b.overlay }; // verbatim copy: no derived fields recomputed
  if (!t.exists && b.w.exists !== true) return t; // edits of a deleted task are ignored
  if (b.w.project === "p2" && !t.p2) {
    if (D?.projectDelete === "receiverCascade") return t; // the reducer throws on a missing project; the op is skipped
    b = { ...b, w: { ...b.w, project: "p1" } };
  }
  const n: Task = { ...t, ...b.w };
  if (b.w.done === false) n.doneOn = null; // reducer side effect of "undone"
  else if (b.w.done === true && b.w.doneOn === undefined) n.doneOn = ts;
  return n;
}
type Stamp = { ts: number; dev: Dev };
const wins = (a: Stamp, b: Stamp) => a.ts > b.ts || (a.ts === b.ts && a.dev > b.dev);
const tsOf = (op: Op, f: Field): number => (op.body.k === "patch" ? op.body.fts?.[f] : undefined) ?? op.ts;

// ---- state ---------------------------------------------------------------------------------------
export const BASE: Task = { exists: true, title: "t0", notes: "", done: false, doneOn: null, today: false, project: "p1", time: 0, p2: true };
const newDevice = (n = 0): Device => ({ task: { ...BASE }, pending: [], cursor: 0, clock: zero(), n, base: { ...BASE }, log: [], unflushed: 0 });
export function initState(): State {
  return {
    devs: { A: newDevice(), B: newDevice(), C: newDevice() },
    server: { log: [], head: 0, latest: zero() },
    now: 0,
    ghost: { writes: [], tracked: 0, used: { A: 0, B: 0, C: 0 }, checkpoints: 0 },
  };
}
const clone = <T>(x: T): T => structuredClone(x);
export const replay = (base: Task, log: Op[], D?: Design): Task => log.reduce((t, o) => reduce(t, o.body, o.ts, D), { ...base });

// ---- user intents ----------------------------------------------------------------------------------
export function userDoes(s0: State, cfg: Config, d: Dev, intent: Intent): State {
  const s = clone(s0);
  const dv = s.devs[d];
  const t = dv.task;
  s.now += 1;
  const bodies: Body[] = [];
  const write = (f: Field, v: unknown) => s.ghost.writes.push({ f, v, ts: s.now, dev: d });
  switch (intent) {
    case "rename": bodies.push({ k: "patch", w: { title: `${d}${s.now}` } }); write("title", `${d}${s.now}`); break;
    case "notes": bodies.push({ k: "patch", w: { notes: `${d}${s.now}` } }); write("notes", `${d}${s.now}`); break;
    case "done": bodies.push({ k: "patch", w: t.done ? { done: false } : { done: true, doneOn: s.now } }); write("done", !t.done); break;
    case "plan": bodies.push({ k: "patch", w: { today: true }, opaque: cfg.design.opaque.plan }); write("today", true); break;
    case "move": {
      const p = t.project === "p1" ? "p2" : "p1";
      if (p === "p2" && !t.p2) return s0; // can't move into a project this device knows is gone
      // before #11687 a move carried the whole pre-move task and was unreadable to the engine
      bodies.push(cfg.design.opaque.move ? { k: "patch", w: { ...strip(t), project: p }, opaque: true } : { k: "patch", w: { project: p } });
      write("project", p);
      break;
    }
    case "track": bodies.push({ k: "track", d: TRACK[d] }); s.ghost.tracked += TRACK[d]; break;
    case "timer": // starting a timer plans the task for today and tracks time (#12050)
      bodies.push({ k: "patch", w: { today: true }, opaque: cfg.design.opaque.timer }, { k: "track", d: TRACK[d] });
      write("today", true); s.ghost.tracked += TRACK[d];
      break;
    case "delete": {
      // the snapshot a restore would use; before #11504 it included stopwatch time never written as an op
      const snap = { ...t, time: t.time + (cfg.design.deleteSnapshot === "withUnflushed" ? dv.unflushed : 0) };
      dv.unflushed = 0;
      bodies.push({ k: "delete", snap }); s.ghost.deleted = true;
      break;
    }
    case "tick": dv.unflushed += TRACK[d]; break; // the stopwatch runs; nothing is written yet
    case "deleteProject":
      bodies.push({ k: "deleteProject", tasks: t.exists && t.project === "p2" ? ["t"] : [] }); s.ghost.deleted = true;
      break;
  }
  for (const body of bodies) {
    dv.clock = tick(dv.clock, d);
    dv.n += 1;
    const op: Op = { id: `${d}${dv.n}`, dev: d, body, clock: { ...dv.clock }, ts: s.now };
    dv.task = reduce(dv.task, body, s.now, cfg.design);
    dv.pending.push(op);
    dv.log.push(op);
  }
  s.ghost.used[d] += 1;
  return s;
}

// ---- server ----------------------------------------------------------------------------------------
function download(sv: Server, cursor: number): Entry[] {
  const first = sv.log[0];
  if (first && first.seq > cursor + 1) return sv.log; // pruned: start from the covering checkpoint
  return sv.log.filter((e) => e.seq > cursor);
}
// Concurrent ops are rejected, time deltas included (the client then re-stamps or folds them).
// A project delete is another entity's op: never in conflict with the task.
const serverAccepts = (sv: Server, op: Op) => op.body.k === "deleteProject" || leq(sv.latest, op.clock);

// ---- one atomic sync of device d --------------------------------------------------------------------
// phase: "both" is the atomic sync; "download" and "upload" let other devices act in between.
export function sync(s0: State, cfg: Config, d: Dev, opts: { failFirstUpload?: boolean; phase?: "both" | "download" | "upload" } = {}): State {
  const phase = opts.phase ?? "both";
  const s = clone(s0);
  const dv = s.devs[d];
  if (dv.asking) return s0;
  const sv = s.server;
  const D = cfg.design;
  // Move pending ops past what was incorporated, in place: other devices' entries only.
  const rebasePending = (c: Clock) => { for (const p of dv.pending) p.clock = { ...merge(p.clock, c), [d]: p.clock[d] }; };
  const drop = (ops: Op[]) => { dv.pending = dv.pending.filter((p) => !ops.includes(p)); };
  const reject = (ops: Op[]) => { drop(ops); dv.log = dv.log.filter((p) => !ops.includes(p)); }; // never uploaded, never replayed
  const issue = (body: Body, ts: number): Op => {
    dv.clock = tick(dv.clock, d);
    dv.n += 1;
    const op: Op = { id: `${d}${dv.n}`, dev: d, body, clock: { ...dv.clock }, ts, resolution: true };
    dv.pending.push(op);
    return op;
  };

  // Stopwatch time is written as a delta before syncing.
  if (dv.unflushed > 0 && dv.task.exists) {
    dv.clock = tick(dv.clock, d); dv.n += 1;
    const op: Op = { id: `${d}${dv.n}`, dev: d, body: { k: "track", d: dv.unflushed }, clock: { ...dv.clock }, ts: s.now };
    dv.task = reduce(dv.task, op.body, op.ts, D);
    dv.pending.push(op); dv.log.push(op);
    s.ghost.tracked += dv.unflushed;
    dv.unflushed = 0;
  }
  let failNext = !!opts.failFirstUpload;
  for (let round = 0; round < 6; round++) {
    const entries = phase === "upload" ? [] : download(sv, dv.cursor);
    const pre: Task = { ...dv.task };
    type Apply = { op: Op; body: Body; winner: boolean };
    const applies: Apply[] = [];
    const reuploads: { op: Op; fields: Field[]; srcTs: Partial<Record<Field, number>>; pendingDelta: number }[] = [];
    const incoming = entries.flatMap((e) => (e.op && !leq(e.op.clock, dv.clock) ? [e.op] : []));
    const newestIncoming = incoming.reduce<Op | null>((m, o) => (!m || wins(o, m) ? o : m), null);

    for (const e of entries) {
      if (e.fs) {
        const covered = leq(e.fs.clock, dv.clock);
        if (dv.pending.length === 0) {
          dv.task = { ...e.fs.state }; dv.base = { ...e.fs.state }; dv.log = []; applies.length = 0;
        } else if (D.checkpoint === "defer" || covered) {
          // skip: the device claims it already has everything the checkpoint holds
        } else if (D.checkpoint === "ask") {
          dv.asking = e;
          return s;
        } else { // replay pending work over the checkpoint
          dv.base = { ...e.fs.state }; dv.log = [...dv.pending];
          dv.task = replay(dv.base, dv.log, D);
          rebasePending(e.fs.clock);
        }
        dv.clock = merge(dv.clock, e.fs.clock);
        dv.cursor = e.seq;
        continue;
      }
      const r = e.op!;
      dv.cursor = e.seq;
      if (leq(r.clock, dv.clock)) continue; // already incorporated (own ops included)
      dv.clock = merge(dv.clock, r.clock);
      const side = dv.pending;
      const F = [...new Set(side.flatMap((p) => overlap(p.body, r.body)))];
      if (F.length === 0) {
        applies.push({ op: r, body: r.body, winner: false });
        rebasePending(r.clock);
        continue;
      }
      // Decide, per conflicting field, which side wins.
      const del = side.find((p) => p.body.k === "delete");
      const remoteStamp = (f: Field): Stamp =>
        (del || r.body.k === "delete") && D.deleteDecision === "perEntity" && newestIncoming
          ? newestIncoming
          : { ts: r.body.k === "patch" ? r.body.fts?.[f] ?? r.ts : r.ts, dev: r.dev };
      const sideTop = side.reduce((a, b) => (wins(b, a) ? b : a));
      const localStamp = (f: Field): Stamp => {
        if (D.lww === "side") return sideTop;
        const writers = side.filter((p) => fieldsOf(p.body).some((x) => asField(x) === f));
        const top = writers.reduce((a, b) => (wins({ ts: tsOf(b, f), dev: b.dev }, { ts: tsOf(a, f), dev: a.dev }) ? b : a));
        return { ts: tsOf(top, f), dev: top.dev };
      };
      const localWins = F.filter((f) => wins(localStamp(f), remoteStamp(f)));
      const remoteWins = F.filter((f) => !localWins.includes(f));

      if (localWins.length === 0) {
        if (del && r.body.k !== "delete") {
          // an edit beats a local delete: restore the task, then apply the winner
          const { p2: _p2, ...snap } = (del.body as { snap: Task }).snap; // the task only, not other entities
          const restored = { ...snap, exists: true };
          applies.push({ op: r, body: { k: "patch", w: { exists: true }, overlay: restored }, winner: true });
          if (D.recreate === "overlay" && r.body.k === "patch") applies.push({ op: r, body: { k: "patch", w: {}, overlay: r.body.w }, winner: true });
          else applies.push({ op: r, body: r.body, winner: true });
          reject([del]);
        } else {
          applies.push({ op: r, body: r.body, winner: true });
          const rWritesTime = fieldsOf(r.body).includes("time");
          const lost = D.reject === "side" || r.body.k === "delete"
            ? [...side]
            : side.filter((p) => fieldsOf(p.body).every((x) => (x === "delta" ? rWritesTime : remoteWins.includes(x as Field))));
          reject(lost);
        }
        rebasePending(r.clock);
        continue;
      }
      // The local side wins at least one field: take the incoming op's other fields, then re-upload.
      if (D.disjointMerge && r.body.k === "patch" && !r.body.opaque) {
        const w: W = {};
        for (const [k, v] of Object.entries(r.body.w)) if (!localWins.includes((k === "doneOn" ? "done" : k) as Field)) (w as any)[k] = v;
        if (Object.keys(w).length) applies.push({ op: r, body: { k: "patch", w }, winner: true });
      }
      if (del) { // the local delete wins: re-issue it
        drop([del]);
        issue(del.body, del.ts);
        rebasePending(dv.clock);
        continue;
      }
      const writtenBySide = [...new Set(side.flatMap((p) => fieldsOf(p.body)).map(asField))];
      const recreating = r.body.k === "delete"; // an edit beats an incoming delete: re-create the task everywhere
      let fields: Field[] =
        recreating || D.winner === "preSnapshot" || D.winner === "snapshot" ? [...ALL] : D.winner === "patch" ? writtenBySide : writtenBySide.filter((f) => !remoteWins.includes(f));
      // Time travels as deltas, except in a re-creation (it must arrive with the task) or when the
      // op being superseded already carries an absolute time (a re-creation from earlier in this batch).
      const carriesAbsoluteTime = side.some((p) => p.body.k === "patch" && p.body.w.time !== undefined);
      if (D.winnerTime === "delta" && !recreating && !carriesAbsoluteTime) fields = fields.filter((f) => f !== "time");
      else if (side.some((p) => p.body.k === "track") && !fields.includes("time")) fields.push("time");
      const srcTs: Partial<Record<Field, number>> = {};
      for (const f of fields) {
        const writers = side.filter((p) => fieldsOf(p.body).some((x) => asField(x) === f));
        // A field this side never wrote is re-sent as it was, not as a new write: it keeps an old
        // timestamp (0 = older than any edit), so a newer edit elsewhere still wins it.
        srcTs[f] = writers.length ? Math.max(...writers.map((p) => tsOf(p, f))) : D.winner === "fieldPatch" ? 0 : sideTop.ts;
      }
      // superseded ops stay applied locally; deltas are folded only when the re-upload carries time
      drop(side.filter((p) => p.body.k !== "track" || fields.includes("time")));
      const pendingDelta = 0;
      // Provisional body: the fields and timestamps are known now, so later ops of this batch
      // conflict with it; the values are filled in after the batch is applied.
      const provisional: W = {};
      for (const f of fields) { (provisional as any)[f] = dv.task[f]; if (f === "done") provisional.doneOn = dv.task.doneOn; }
      if (provisional.time !== undefined) provisional.time -= pendingDelta;
      const rep = issue(D.winner === "fieldPatch" ? { k: "patch", w: provisional, fts: srcTs } : { k: "patch", w: provisional, opaque: D.winner !== "patch" }, sideTop.ts);
      reuploads.push({ op: rep, fields, srcTs, pendingDelta });
      rebasePending(dv.clock);
    }

    // Apply the batch, then log it in server order (what a restart replays).
    const order = D.applyOrder === "server" ? applies : [...applies.filter((a) => a.winner), ...applies.filter((a) => !a.winner)];
    for (const a of order) dv.task = reduce(dv.task, a.body, a.op.ts, D);
    for (const a of applies) dv.log.push({ ...a.op, body: a.body });
    // Fill the re-uploads now that the batch is applied (from before it, for preSnapshot).
    for (const { op, fields, srcTs, pendingDelta } of reuploads) {
      if (!dv.pending.includes(op)) continue; // lost to a later op of the same batch
      const src = D.winner === "preSnapshot" ? pre : dv.task;
      const w: W = {};
      for (const f of fields) { (w as any)[f] = src[f]; if (f === "done") w.doneOn = src.doneOn; }
      if (w.time !== undefined) w.time -= pendingDelta;
      if (!Object.keys(w).length) { drop([op]); continue; }
      op.body = D.winner === "fieldPatch" ? { k: "patch", w, fts: srcTs } : { k: "patch", w, opaque: D.winner !== "patch" };
      dv.log.push(op);
    }

    if (phase === "download") break;
    // Upload pending ops in order; stop at the first rejection and download again.
    let rejected = false;
    let i = 0;
    while (i < dv.pending.length) {
      const op = dv.pending[i]!;
      if (failNext) { // a transient server error on this upload
        failNext = false;
        if (D.afterUploadFailure === "stop") break;
        i++;
        continue;
      }
      if (!serverAccepts(sv, op)) {
        rejected = true;
        if (op.body.k === "track" && D.rejectedDelta === "fold") {
          // fold every pending delta into one absolute time total
          const tracks = dv.pending.filter((p) => p.body.k === "track");
          drop(tracks);
          // before #10671: a whole-task row with the absolute time, stamped with the deltas' newest time
          issue({ k: "patch", w: { ...strip(dv.task) }, opaque: true }, Math.max(...tracks.map((p) => p.ts)));
          dv.log.push(dv.pending[dv.pending.length - 1]!);
        }
        break;
      }
      const caughtUp = dv.cursor === sv.head; // nothing else landed since this device last read
      sv.head += 1;
      sv.log.push({ seq: sv.head, op });
      if (op.body.k !== "track" && op.body.k !== "deleteProject") sv.latest = merge(sv.latest, op.clock);
      dv.pending.splice(i, 1);
      if (caughtUp && i === 0) dv.cursor = sv.head;
    }
    if (!rejected || phase === "upload") break;
  }
  return s;
}

// A synced device publishes a full-state checkpoint (REPAIR) covering everything up to head.
export function checkpoint(s0: State, d: Dev): State {
  const s = clone(s0);
  const dv = s.devs[d];
  s.server.head += 1;
  s.server.log.push({ seq: s.server.head, fs: { state: { ...dv.task }, clock: { ...dv.clock }, base: s.server.head - 1 } });
  s.server.latest = merge(s.server.latest, dv.clock);
  dv.cursor = s.server.head;
  s.ghost.checkpoints += 1;
  return s;
}
// The user answers the dialog. Keep remote: drop pending work and take the checkpoint.
// Keep local: publish this device's state as a new checkpoint that replaces the server's.
// "Force overwrite": publish this device's state as a checkpoint that replaces the server's.
export function forceUpload(s0: State, cfg: Config, d: Dev): State {
  const s = clone(s0);
  const dv = s.devs[d];
  const c = tick(dv.clock, d);
  s.server.head += 1;
  s.server.log.push({ seq: s.server.head, fs: { state: { ...dv.task }, clock: { ...c }, base: s.server.head - 1 } });
  s.server.latest = merge(s.server.latest, c);
  if (dv.cursor === s.server.head - 1) dv.cursor = s.server.head;
  if (cfg.design.forceUploadClock === "stored") dv.clock = c; // else the next op reuses this counter
  dv.pending = [];
  dv.base = { ...dv.task };
  dv.log = [];
  s.ghost.choseSide = true;
  s.ghost.forced = (s.ghost.forced ?? 0) + 1;
  return s;
}
export function answer(s0: State, d: Dev, keep: "local" | "remote"): State {
  const s = clone(s0);
  const dv = s.devs[d];
  const e = dv.asking!;
  delete dv.asking;
  s.ghost.choseSide = true;
  dv.clock = merge(dv.clock, e.fs!.clock);
  dv.pending = [];
  if (keep === "remote") {
    dv.task = { ...e.fs!.state };
    dv.cursor = e.seq;
  } else {
    dv.clock = tick(dv.clock, d);
    s.server.head += 1;
    s.server.log.push({ seq: s.server.head, fs: { state: { ...dv.task }, clock: { ...dv.clock }, base: s.server.head - 1 } });
    s.server.latest = merge(s.server.latest, dv.clock);
    dv.cursor = s.server.head;
  }
  dv.base = { ...dv.task };
  dv.log = [];
  return s;
}
// Retention removes every entry before the latest checkpoint.
export function prune(s0: State): State {
  const s = clone(s0);
  const i = s.server.log.map((e) => !!e.fs).lastIndexOf(true);
  s.server.log = s.server.log.slice(i);
  return s;
}

// ---- successors --------------------------------------------------------------------------------------
export type Step = { label: string; next: State };
const synced = (s: State, d: Dev) => s.devs[d].pending.length === 0 && s.devs[d].cursor === s.server.head;
export function successors(s: State, cfg: Config): Step[] {
  const out: Step[] = [];
  for (const d of DEVS) {
    if (s.ghost.used[d] < cfg.maxOps[d] && s.devs[d].task.exists)
      for (const i of intentsOf(cfg, d)) out.push({ label: `${d}: ${i}`, next: userDoes(s, cfg, d, i) });
    out.push({ label: `${d}: sync`, next: sync(s, cfg, d) });
    if ((s.ghost.forced ?? 0) < (cfg.forceUploads ?? 0) && synced(s, d)) out.push({ label: `${d}: force overwrite`, next: forceUpload(s, cfg, d) });
    if (cfg.split) {
      out.push({ label: `${d}: download only`, next: sync(s, cfg, d, { phase: "download" }) });
      if (s.devs[d].pending.length) out.push({ label: `${d}: upload only`, next: sync(s, cfg, d, { phase: "upload" }) });
    }
    if (cfg.flaky && s.devs[d].pending.length >= 2) out.push({ label: `${d}: sync, first upload fails`, next: sync(s, cfg, d, { failFirstUpload: true }) });
    if (s.ghost.checkpoints < cfg.checkpoints && synced(s, d)) out.push({ label: `${d}: upload checkpoint`, next: checkpoint(s, d) });
    if (s.devs[d].asking) for (const k of ["local", "remote"] as const) out.push({ label: `${d}: user answers "keep ${k}"`, next: answer(s, d, k) });
  }
  if (cfg.prune && s.server.log.findIndex((e) => !!e.fs) > 0) out.push({ label: "server: prune history before checkpoint", next: prune(s) });
  return out.filter((st) => key(st.next) !== key(s));
}
export const key = (s: State) => JSON.stringify(s);

// ---- laws, checked after healing ------------------------------------------------------------------
export function heal(s0: State, cfg: Config): State {
  let s = s0;
  for (let round = 0; round < 6; round++) {
    const before = key(s);
    for (const d of DEVS) s = sync(s, cfg, d);
    if (key(s) === before) break;
  }
  return s;
}
function freshView(s: State, cfg: Config): Task {
  const probe = clone(s);
  probe.devs.A = newDevice(99);
  return sync(probe, cfg, "A").devs.A.task;
}
function latestWrite(g: Ghost, f: Field): unknown {
  const ws = g.writes.filter((w) => w.f === f);
  if (!ws.length) return BASE[f];
  return ws.reduce((a, b) => (wins(b, a) ? b : a)).v;
}
const view = (t: Task) => JSON.stringify(t.exists ? t : { exists: false });
export type Verdict = { law: string; detail: string };
const dedupe = (out: Verdict[]) => out.filter((v, i) => out.findIndex((w) => w.law === v.law) === i);
export function brokenLaws(s: State, cfg: Config): Verdict[] {
  const h = heal(s, cfg);
  const out: Verdict[] = [];
  if (DEVS.some((d) => h.devs[d].asking)) return out; // surfaced to the user: not silent
  const views = DEVS.map((d) => view(h.devs[d].task));
  if (DEVS.some((d) => h.devs[d].pending.length || h.devs[d].cursor !== h.server.head))
    out.push({ law: "settles", detail: "after healing, a device still has pending ops or is behind" });
  if (new Set(views).size > 1) out.push({ law: "convergence", detail: `devices differ: ${DEVS.map((d, i) => `${d}=${views[i]}`).join(" ")}` });
  const fresh = view(freshView(h, cfg));
  if (fresh !== views[0]) out.push({ law: "freshDeviceAgrees", detail: `a new device sees ${fresh}, A sees ${views[0]}` });
  for (const d of DEVS) {
    const t = h.devs[d].task;
    const restarted = view(replay(h.devs[d].base, h.devs[d].log, cfg.design));
    if (restarted !== view(t)) out.push({ law: "restartAgrees", detail: `${d} shows ${view(t)}, after a restart ${restarted}` });
    if (t.exists && t.done !== (t.doneOn !== null)) out.push({ law: "doneOnConsistent", detail: `${d} has done=${t.done} but doneOn=${t.doneOn}` });
  }
  if (h.ghost.choseSide || h.ghost.deleted) return dedupe(out); // a user chose a side, or a delete ran: no LWW obligations
  for (const d of DEVS) {
    const t = h.devs[d].task;
    if (t.time !== h.ghost.tracked) out.push({ law: "timePreserved", detail: `${d} shows time ${t.time}, users tracked ${h.ghost.tracked}` });
    for (const f of ["title", "notes", "done", "today", "project"] as const) {
      const want = latestWrite(h.ghost, f);
      if (t[f] !== want) out.push({ law: `latestWriteWins(${f})`, detail: `${d} shows ${f}=${JSON.stringify(t[f])}, latest write was ${JSON.stringify(want)}` });
    }
  }
  return dedupe(out);
}
