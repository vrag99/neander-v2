// Deterministic simulation of the REAL code (src/server + two src/client sync clients) over a
// seeded, faulty network: requests and acks can be dropped, delivered twice or reordered, and a
// device can reload at any moment.
//
// After every step the model PREDICTS the possible next states (successors) and the simulator
// checks that the real system landed on one of them (trace validation). The model's laws are then
// checked on that state. Same seed = same run, so any failure replays exactly.
//
//   node src/sim/simulator.ts --seeds=2000 --steps=120
//   node src/sim/simulator.ts --seed=1234 --verbose        replay one run, printing every step

import * as M from "../model/model.ts";
import { createServer, type Decide } from "../server/server.ts";
import { createSyncClient, memoryStorage, type ClientDomain, type Storage, type SyncClient } from "../client/sync.ts";
import { todosToRows, type ClientState, type Msg } from "../domain/todo.ts";

export type Faults = { decide?: Decide; domain?: ClientDomain; storage?: () => Storage };
export type SimResult =
  | { ok: true; steps: number; trace: string[] }
  | { ok: false; seed: number; step: number; reason: string; trace: string[] };

export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CLIENTS = ["A", "B"] as const;
// Same laws and protocol as the model, with bounds large enough never to bind.
const CFG: M.Config = { clients: [...CLIENTS], titles: ["milk", "eggs"], maxOps: 1e9, maxTodos: 1e9, design: M.CORRECT };

export function simulate(seed: number, opts: { steps?: number; faults?: Faults; verbose?: boolean } = {}): SimResult {
  const steps = opts.steps ?? 80;
  const f = opts.faults ?? {};
  const rand = rng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;

  // ---- The real system --------------------------------------------------------------------
  const server = createServer({ decide: f.decide });
  let requests: Msg[] = []; // network: in flight to the server (a set)
  let acks: M.Ack[] = []; // network: in flight to devices (a set)
  const has = (xs: { client: string; seq: number }[], x: { client: string; seq: number }) => xs.some((y) => y.client === x.client && y.seq === x.seq);
  const storages = Object.fromEntries(CLIENTS.map((c) => [c, f.storage ? f.storage() : memoryStorage()]));
  const clients: Record<string, SyncClient> = {};
  const make = (c: string) =>
    createSyncClient({
      client: c, storage: storages[c]!, domain: f.domain,
      transport: {
        send: (m) => { if (!has(requests, m)) requests = [...requests, m]; },
        pull: () => clients[c]!.receiveSnapshot(server.snapshot()), // atomic read (spec assumption)
      },
    });
  for (const c of CLIENTS) clients[c] = make(c);

  // ---- Abstraction: real system -> model state (ghost comes from the model) ------------------
  const absClient = (s: ClientState): M.ClientS => ({
    view: todosToRows(s.view) as M.Todos, base: todosToRows(s.base) as M.Todos, baseVersion: s.baseVersion,
    outbox: s.outbox as M.Msg[], nextSeq: s.nextSeq, nextTodo: s.nextTodo,
  });
  const bySeq = (a: { client: string; seq: number }, b: { client: string; seq: number }) => (a.client < b.client ? -1 : a.client > b.client ? 1 : a.seq - b.seq);
  const abstract = (ghost: M.Ghost): M.State => {
    const srv = server.state();
    return {
      clients: Object.fromEntries(CLIENTS.map((c) => [c, absClient(clients[c]!.state())])),
      server: {
        todos: todosToRows(srv.todos) as M.Todos, version: srv.version,
        applied: Object.fromEntries(CLIENTS.map((c) => [c, Array.from({ length: srv.lastSeq.get(c) ?? 0 }, (_, i) => i + 1)])),
      },
      requests: [...requests].sort(bySeq) as M.Msg[],
      acks: [...acks].sort(bySeq),
      ghost,
    };
  };
  const canon = (x: any): any => (Array.isArray(x) ? x.map(canon) : x && typeof x === "object" ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, canon(x[k])])) : x);
  const key = (s: M.State) => JSON.stringify(canon({ ...s, ghost: null }));

  let model = M.initState(CFG);
  const trace: string[] = [];
  const fail = (step: number, reason: string): SimResult => ({ ok: false, seed, step, reason, trace });

  // Run one real action, then check the model predicted it.
  function act(step: number, action: string, label: string, run: () => void): SimResult | null {
    trace.push(label);
    if (opts.verbose) console.log(`${step}. ${label}`);
    try { run(); } catch (e) { return fail(step, `the code's own law check fired: ${(e as Error).message}`); }
    const predicted = M.successors(model, CFG).filter((st) => st.action === action);
    const real = abstract(model.ghost);
    const k = key(real);
    const match = predicted.find((st) => key(st.next) === k);
    if (match) model = match.next;
    else if (k !== key(model)) {
      const options = predicted.map((st) => `    ${st.label}`).join("\n") || "    (none)";
      return fail(step, `the real system left the model.\n  did: ${label}\n  model predicted one of:\n${options}\n  real state: ${k}\n  model state: ${key(model)}`);
    }
    const broken = M.brokenLaws(model, CFG);
    return broken.length ? fail(step, `laws broken: ${broken.join(", ")}`) : null;
  }

  // ---- The run ------------------------------------------------------------------------------
  for (let i = 1; i <= steps; i++) {
    const c = pick(CLIENTS);
    const cl = clients[c]!;
    const view = [...cl.state().view];
    const choices: (() => SimResult | null)[] = [];
    const t = pick(CFG.titles);
    if (rand() < 0.35) {
      choices.push(() => act(i, "userAdd", `${c}: add "${t}"`, () => cl.do({ kind: "add", title: t })));
      if (view.length) {
        const [id, todo] = pick(view);
        choices.push(() => act(i, "userToggle", `${c}: toggle ${id}`, () => cl.do({ kind: "toggle", todo: id })));
        choices.push(() => act(i, "userDelete", `${c}: delete ${id}`, () => cl.do({ kind: "delete", todo: id })));
        const nt = CFG.titles.find((x) => x !== todo.title)!;
        choices.push(() => act(i, "userRename", `${c}: rename ${id} to "${nt}"`, () => cl.do({ kind: "rename", todo: id, title: nt })));
      }
    } else {
      if (cl.state().outbox.length) choices.push(() => act(i, "send", `${c}: send head`, () => cl.flush()));
      choices.push(() => act(i, "pull", `${c}: pull`, () => cl.pull()));
      if (rand() < 0.1) choices.push(() => act(i, "reload", `${c}: reload page`, () => { acks = acks.filter((a) => a.client !== c); clients[c] = make(c); }));
      if (requests.length) {
        const m = pick(requests);
        choices.push(() => act(i, "serverReceive", `server: receive ${m.client}#${m.seq}`, () => {
          const r = server.receive(m);
          if (r.status === 200 && !has(acks, { client: m.client, seq: r.ack })) acks = [...acks, { client: m.client, seq: r.ack }];
        }));
        choices.push(() => act(i, "dropRequest", `net: drop ${m.client}#${m.seq}`, () => { requests = requests.filter((x) => x !== m); }));
      }
      if (acks.length) {
        const a = pick(acks);
        choices.push(() => act(i, "clientAck", `${a.client}: ack ${a.client}#${a.seq}`, () => { acks = acks.filter((x) => x !== a); clients[a.client]!.receiveAck(a.seq); }));
        choices.push(() => act(i, "dropAck", `net: drop ack ${a.client}#${a.seq}`, () => { acks = acks.filter((x) => x !== a); }));
      }
    }
    if (!choices.length) continue;
    const r = pick(choices)();
    if (r) return r;
  }

  // ---- Heal the network, then everyone must converge (eventual consistency) -------------------
  let n = steps;
  for (let round = 0; round < 50; round++) {
    let busy = false;
    for (const c of CLIENTS) if (clients[c]!.state().outbox.length) { busy = true; const r = act(++n, "send", `${c}: send head (healing)`, () => clients[c]!.flush()); if (r) return r; }
    for (const m of [...requests]) {
      const r = act(++n, "serverReceive", `server: receive ${m.client}#${m.seq} (healing)`, () => {
        const res = server.receive(m);
        if (res.status === 200 && !has(acks, { client: m.client, seq: res.ack })) acks = [...acks, { client: m.client, seq: res.ack }];
      });
      if (r) return r;
      const d = act(++n, "dropRequest", `net: request ${m.client}#${m.seq} done`, () => { requests = requests.filter((x) => x !== m); });
      if (d) return d;
    }
    for (const a of [...acks]) { const r = act(++n, "clientAck", `${a.client}: ack ${a.client}#${a.seq} (healing)`, () => { acks = acks.filter((x) => x !== a); clients[a.client]!.receiveAck(a.seq); }); if (r) return r; }
    if (!busy && !requests.length && !acks.length) break;
  }
  for (const c of CLIENTS) { const r = act(++n, "pull", `${c}: pull (healing)`, () => clients[c]!.pull()); if (r) return r; }
  const srv = JSON.stringify(todosToRows(server.state().todos));
  for (const c of CLIENTS) {
    const v = JSON.stringify(todosToRows(clients[c]!.state().view));
    if (v !== srv || clients[c]!.state().outbox.length) return fail(n, `device ${c} did not converge after healing: ${v} vs server ${srv}`);
  }
  return { ok: true, steps: n, trace };
}

if (import.meta.main) {
  const arg = (k: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.split("=")[1];
  const steps = Number(arg("steps") ?? 80);
  const one = arg("seed");
  const seeds = one ? [Number(one)] : Array.from({ length: Number(arg("seeds") ?? 1000) }, (_, i) => i + 1);
  let total = 0;
  for (const s of seeds) {
    const r = simulate(s, { steps, verbose: process.argv.includes("--verbose") });
    if (!r.ok) { console.log(`seed ${s} FAILED at step ${r.step}: ${r.reason}\nreplay: node src/sim/simulator.ts --seed=${s} --verbose`); process.exit(1); }
    total += r.steps;
  }
  console.log(`${seeds.length} seeds, ${total} steps: the real code matched the model's prediction at every step, no law broken, every run converged`);
}
