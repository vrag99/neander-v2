// An executable model of one slice of Super Productivity's SuperSync protocol, written from its
// public design docs (docs/sync-and-op-log/*, issues #12203 and #12280). No code was copied from
// the app. Same method as examples/todo-next: state, actions, successors, laws.
//
// Slice: one task {title, notes, time}, three devices, the SuperSync server.
//   - Devices keep a vector clock, pending ops and a cursor (last server seq incorporated).
//   - A sync is atomic, as in their fuzz harness: download after the cursor, resolve conflicts,
//     apply, then upload pending ops; a rejected upload loops back to download (bounded).
//   - The server keeps an ordered log, rejects an op concurrent with the task's latest clock,
//     accepts full-state checkpoints (REPAIR, with the server seq it covers), and prunes the
//     history below the latest checkpoint (retention).
//   - Conflicts: ops on disjoint fields commute; time deltas commute with each other. Otherwise
//     last write wins by timestamp (tie: higher device id). A local winner is re-uploaded as a
//     whole-task snapshot ("replace").
// Not modelled: archive, delete, projects, tags, multi-entity ops, compaction of local history,
// encryption, the file-based providers, effects.

export type Dev = "A" | "B" | "C";
export const DEVS: Dev[] = ["A", "B", "C"];
export type Clock = Record<Dev, number>;
export type Task = { title: string; notes: string; time: number };
export type Body =
  | { k: "set"; f: "title" | "notes"; v: string }
  | { k: "track"; d: number } // a time delta ("sync time spent")
  | { k: "replace"; t: Partial<Task> }; // whole-task snapshot from a local LWW win
export type Op = { id: string; dev: Dev; body: Body; clock: Clock; ts: number };
export type Entry = { seq: number; op?: Op; fs?: { state: Task; clock: Clock; base: number } };
// `asking`: sync is stopped on a checkpoint until the user picks a side (the import conflict dialog).
export type Device = { task: Task; pending: Op[]; cursor: number; clock: Clock; n: number; asking?: Entry };
export type Server = { log: Entry[]; head: number; latest: Clock };
export type Write = { f: "title" | "notes"; v: string; ts: number; dev: Dev };
// `choseSide`: a user knowingly discarded one side in the dialog, so loss of that side is not silent.
export type Ghost = { writes: Write[]; tracked: number; used: Record<Dev, number>; checkpoints: number; choseSide?: boolean };
export type State = { devs: Record<Dev, Device>; server: Server; now: number; ghost: Ghost };

export type Design = {
  // #12203: what a device with pending edits does with an incoming checkpoint.
  //   "defer": skip it and move the cursor past it (SuperSync 20.2.0).
  //   "replay": adopt it as the new base and replay pending ops on top (proposed in the issue).
  //   "ask": skip it only if the device's vector clock already covers it; otherwise stop and ask
  //          the user to keep local or keep remote (the shipped fix, 826926e).
  checkpoint: "defer" | "replay" | "ask";
  // #12280: how a local LWW winner carries the task's time.
  //   "absolute": the snapshot holds the absolute time total (current behaviour).
  //   "delta": the snapshot omits time; unsynced time stays as pending deltas (the proposal).
  winnerTime: "absolute" | "delta";
  // Before LWW, apply the incoming op's fields that don't conflict ("disjoint-field merging").
  disjointMerge: boolean;
  // What a local winner re-uploads.
  //   "snapshot": the whole task (every field carries the winner's timestamp).
  //   "patch": only the fields the winning local ops actually wrote ("field patch").
  winnerShape: "snapshot" | "patch";
};
export const FIXED: Design = { checkpoint: "ask", winnerTime: "delta", disjointMerge: true, winnerShape: "patch" };
export const DESIGNS: Record<string, Design> = {
  fixed: FIXED,
  v20_2_checkpointDefer: { ...FIXED, checkpoint: "defer" },
  checkpointReplay: { ...FIXED, checkpoint: "replay" },
  absoluteWinnerTime: { ...FIXED, winnerTime: "absolute" },
  noDisjointMerge: { ...FIXED, disjointMerge: false },
  wholeTaskSnapshot: { ...FIXED, winnerShape: "snapshot" },
};

export type Config = {
  design: Design;
  maxOps: Record<Dev, number>; // user intents per device
  intents: ("rename" | "notes" | "track")[];
  checkpoints: number; // full-state checkpoints anyone may upload
  prune: boolean;
};
const TRACK: Record<Dev, number> = { A: 1, B: 2, C: 4 }; // distinct, so a sum says which were kept

// ---- vector clocks ----------------------------------------------------------------------------
const zero = (): Clock => ({ A: 0, B: 0, C: 0 });
const leq = (a: Clock, b: Clock) => DEVS.every((d) => a[d] <= b[d]);
const merge = (a: Clock, b: Clock): Clock => ({ A: Math.max(a.A, b.A), B: Math.max(a.B, b.B), C: Math.max(a.C, b.C) });
const tick = (c: Clock, d: Dev): Clock => ({ ...c, [d]: c[d] + 1 });

// ---- ops ----------------------------------------------------------------------------------------
type Field = "title" | "notes" | "time" | "delta";
function fields(b: Body): Field[] {
  if (b.k === "set") return [b.f];
  if (b.k === "track") return ["delta"];
  return Object.keys(b.t) as Field[];
}
// Two ops conflict if order matters: they write the same field, or one sets time absolutely
// while the other adds to it. Two deltas commute.
function conflicts(a: Body, b: Body): boolean {
  const fa = fields(a), fb = fields(b);
  for (const x of fa) for (const y of fb) {
    if (x === "delta" && y === "delta") continue;
    if (x === y || (x === "time" && y === "delta") || (x === "delta" && y === "time")) return true;
  }
  return false;
}
export function apply(t: Task, b: Body): Task {
  if (b.k === "set") return { ...t, [b.f]: b.v };
  if (b.k === "track") return { ...t, time: t.time + b.d };
  return { ...t, ...b.t };
}
// The part of an incoming op that does not conflict with any of the given local ops.
function disjointPart(r: Body, locals: Op[]): Body | null {
  if (r.k !== "replace") return null;
  const keep: Partial<Task> = {};
  for (const [k, v] of Object.entries(r.t) as [keyof Task, any][]) {
    const probe: Body = { k: "replace", t: { [k]: v } };
    if (!locals.some((l) => conflicts(probe, l.body))) (keep as any)[k] = v;
  }
  return Object.keys(keep).length ? { k: "replace", t: keep } : null;
}
const wins = (a: { ts: number; dev: Dev }, b: { ts: number; dev: Dev }) => a.ts > b.ts || (a.ts === b.ts && a.dev > b.dev);

// ---- state ---------------------------------------------------------------------------------------
export const BASE: Task = { title: "t0", notes: "", time: 0 };
export function initState(): State {
  const dev = (): Device => ({ task: { ...BASE }, pending: [], cursor: 0, clock: zero(), n: 0 });
  return {
    devs: { A: dev(), B: dev(), C: dev() },
    server: { log: [], head: 0, latest: zero() },
    now: 0,
    ghost: { writes: [], tracked: 0, used: { A: 0, B: 0, C: 0 }, checkpoints: 0 },
  };
}
const clone = <T>(x: T): T => structuredClone(x);

// ---- user intents ----------------------------------------------------------------------------------
export function userDoes(s0: State, d: Dev, intent: "rename" | "notes" | "track"): State {
  const s = clone(s0);
  const dv = s.devs[d];
  s.now += 1;
  const body: Body =
    intent === "track" ? { k: "track", d: TRACK[d] } : { k: "set", f: intent === "rename" ? "title" : "notes", v: `${d}${s.now}` };
  dv.clock = tick(dv.clock, d);
  dv.n += 1;
  const op: Op = { id: `${d}${dv.n}`, dev: d, body, clock: { ...dv.clock }, ts: s.now };
  dv.task = apply(dv.task, body);
  dv.pending.push(op);
  s.ghost.used[d] += 1;
  if (body.k === "track") s.ghost.tracked += body.d;
  else if (body.k === "set") s.ghost.writes.push({ f: body.f, v: body.v, ts: s.now, dev: d });
  return s;
}

// ---- server ----------------------------------------------------------------------------------------
// Download after `cursor`. If retention removed seqs the device still needs, the server starts
// from the checkpoint that covers them (the log then begins with that checkpoint): gap = false.
function download(sv: Server, cursor: number): Entry[] {
  const first = sv.log[0];
  if (first && first.seq > cursor + 1) return sv.log;
  return sv.log.filter((e) => e.seq > cursor);
}
function serverAccepts(sv: Server, op: Op): boolean {
  // Time deltas commute, so the server does not reject them for concurrency.
  return op.body.k === "track" || leq(sv.latest, op.clock);
}

// ---- one atomic sync of device d --------------------------------------------------------------------
export function sync(s0: State, cfg: Config, d: Dev): State {
  const s = clone(s0);
  const dv = s.devs[d];
  const sv = s.server;
  const design = cfg.design;
  // Move pending ops past what was just incorporated, in place: merge the other devices' entries
  // only. An op keeps its own counter, so it never claims to cover this device's later ops.
  const rebasePending = (c: Clock) => { for (const p of dv.pending) p.clock = { ...merge(p.clock, c), [d]: p.clock[d] }; };

  if (dv.asking) return s0; // blocked until the user answers
  for (let round = 0; round < 4; round++) {
    // 1. download and apply in server order
    for (const e of download(sv, dv.cursor)) {
      if (e.fs) {
        const covered = leq(e.fs.clock, dv.clock);
        if (dv.pending.length === 0) {
          dv.task = { ...e.fs.state };
        } else if (design.checkpoint === "defer" || covered) {
          // skip: the device claims it already has what the checkpoint holds
        } else if (design.checkpoint === "ask") {
          dv.asking = e;
          return s;
        } else {
          // adopt the checkpoint as the new base, then replay pending ops on top
          dv.task = dv.pending.reduce((t, p) => apply(t, p.body), { ...e.fs.state });
          rebasePending(e.fs.clock);
        }
        dv.clock = merge(dv.clock, e.fs.clock);
        dv.cursor = e.seq;
        continue;
      }
      const r = e.op!;
      dv.cursor = e.seq;
      if (leq(r.clock, dv.clock)) continue; // already incorporated (own ops included)
      const clash = dv.pending.filter((p) => conflicts(p.body, r.body));
      if (clash.length === 0) {
        dv.task = apply(dv.task, r.body);
        dv.clock = merge(dv.clock, r.clock);
        rebasePending(r.clock);
        continue;
      }
      const local = clash.reduce((a, b) => (wins(b, a) ? b : a));
      if (!wins(local, r)) {
        // remote wins: apply it, reject the clashing local ops
        dv.task = apply(dv.task, r.body);
        dv.pending = dv.pending.filter((p) => !clash.includes(p));
        dv.clock = merge(dv.clock, r.clock);
        rebasePending(r.clock);
      } else {
        // local wins: keep the incoming op's non-conflicting fields, then re-upload the
        // local state as a snapshot that dominates both sides
        if (design.disjointMerge) {
          const part = disjointPart(r.body, clash);
          if (part) dv.task = apply(dv.task, part);
        }
        dv.clock = tick(merge(dv.clock, r.clock), d);
        const written = new Set(clash.flatMap((p) => fields(p.body)).map((f) => (f === "delta" ? "time" : f)));
        const snap: Partial<Task> =
          design.winnerShape === "snapshot" ? { ...dv.task } : Object.fromEntries(Object.entries(dv.task).filter(([k]) => written.has(k as Field)));
        if (design.winnerTime === "absolute" && dv.pending.some((p) => p.body.k === "track")) snap.time = dv.task.time;
        let dropped = clash;
        if (design.winnerTime === "delta") {
          delete snap.time; // time travels only as deltas
          dropped = clash.filter((p) => p.body.k !== "track");
        } else {
          dropped = [...clash, ...dv.pending.filter((p) => p.body.k === "track")]; // folded into the absolute total
        }
        dv.n += 1;
        const replacement: Op = { id: `${d}${dv.n}`, dev: d, body: { k: "replace", t: snap }, clock: { ...dv.clock }, ts: local.ts };
        dv.pending = [...dv.pending.filter((p) => !dropped.includes(p)), replacement];
        rebasePending(dv.clock);
      }
    }
    // 2. upload pending ops in order; stop at the first rejection and download again
    let rejected = false;
    while (dv.pending.length) {
      const op = dv.pending[0]!;
      if (!serverAccepts(sv, op)) { rejected = true; break; }
      sv.head += 1;
      sv.log.push({ seq: sv.head, op });
      if (op.body.k !== "track") sv.latest = merge(sv.latest, op.clock);
      dv.pending.shift();
      dv.cursor = sv.head; // nothing else arrived in between: the sync is atomic
    }
    if (!rejected) break;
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
export function answer(s0: State, d: Dev, keep: "local" | "remote"): State {
  const s = clone(s0);
  const dv = s.devs[d];
  const e = dv.asking!;
  delete dv.asking;
  s.ghost.choseSide = true;
  dv.clock = merge(dv.clock, e.fs!.clock);
  if (keep === "remote") {
    dv.task = { ...e.fs!.state };
    dv.pending = [];
    dv.cursor = e.seq;
    return s;
  }
  dv.pending = [];
  dv.cursor = s.server.head;
  dv.clock = tick(dv.clock, d);
  s.server.head += 1;
  s.server.log.push({ seq: s.server.head, fs: { state: { ...dv.task }, clock: { ...dv.clock }, base: s.server.head - 1 } });
  s.server.latest = merge(s.server.latest, dv.clock);
  dv.cursor = s.server.head;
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
    if (s.ghost.used[d] < cfg.maxOps[d]) for (const i of cfg.intents) out.push({ label: `${d}: ${i}`, next: userDoes(s, d, i) });
    out.push({ label: `${d}: sync`, next: sync(s, cfg, d) });
    if (s.ghost.checkpoints < cfg.checkpoints && synced(s, d)) out.push({ label: `${d}: upload checkpoint`, next: checkpoint(s, d) });
    if (s.devs[d].asking) for (const k of ["local", "remote"] as const) out.push({ label: `${d}: user answers "keep ${k}"`, next: answer(s, d, k) });
  }
  if (cfg.prune && s.server.log.findIndex((e) => !!e.fs) > 0) out.push({ label: "server: prune history before checkpoint", next: prune(s) });
  return out.filter((st) => key(st.next) !== key(s));
}
export const key = (s: State) => JSON.stringify(s);

// ---- laws, checked after healing ------------------------------------------------------------------
// Heal: everyone syncs, in order A, B, C, until nothing changes. Then a fresh device joins.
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
  probe.devs.A = { task: { ...BASE }, pending: [], cursor: 0, clock: zero(), n: 99 };
  return sync(probe, cfg, "A").devs.A.task;
}
function latestWrite(g: Ghost, f: "title" | "notes"): string {
  const ws = g.writes.filter((w) => w.f === f);
  if (!ws.length) return BASE[f];
  return ws.reduce((a, b) => (wins(b, a) ? b : a)).v;
}
export type Verdict = { law: string; detail: string };
export function brokenLaws(s: State, cfg: Config): Verdict[] {
  const h = heal(s, cfg);
  const out: Verdict[] = [];
  // A device that stopped to ask the user has surfaced the conflict: not a silent failure.
  // The answers are explored as ordinary steps, and their outcomes are checked in turn.
  if (DEVS.some((d) => h.devs[d].asking)) return out;
  const views = DEVS.map((d) => JSON.stringify(h.devs[d].task));
  if (DEVS.some((d) => h.devs[d].pending.length || h.devs[d].cursor !== h.server.head))
    out.push({ law: "settles", detail: "after healing, a device still has pending ops or is behind" });
  if (new Set(views).size > 1) out.push({ law: "convergence", detail: `devices differ: ${DEVS.map((d, i) => `${d}=${views[i]}`).join(" ")}` });
  const fresh = JSON.stringify(freshView(h, cfg));
  if (fresh !== views[0]) out.push({ law: "freshDeviceAgrees", detail: `a new device sees ${fresh}, A sees ${views[0]}` });
  if (h.ghost.choseSide) return out.filter((v, i) => out.findIndex((w) => w.law === v.law) === i);
  for (const d of DEVS) {
    const t = h.devs[d].task;
    if (t.time !== h.ghost.tracked) out.push({ law: "timePreserved", detail: `${d} shows time ${t.time}, users tracked ${h.ghost.tracked}` });
    for (const f of ["title", "notes"] as const) {
      const want = latestWrite(h.ghost, f);
      if (t[f] !== want) out.push({ law: `latestWriteWins(${f})`, detail: `${d} shows ${f}=${JSON.stringify(t[f])}, latest write was ${JSON.stringify(want)}` });
    }
  }
  // one verdict per law is enough for a counterexample
  return out.filter((v, i) => out.findIndex((w) => w.law === v.law) === i);
}
