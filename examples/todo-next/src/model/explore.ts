// Exhaustive explorer: visits EVERY reachable state of the model (breadth-first), checks every
// law in every state, records which witnesses are reached, and stores the state graph.
//
//   node src/model/explore.ts                      correct design, default bounds
//   node src/model/explore.ts --design=noDedupe    a planted break: prints the shortest counterexample
//   node src/model/explore.ts --tiny --out=viz/graph.json   small config, full graph exported
//
// Breadth-first order means the first violation found is a SHORTEST counterexample.

import { writeFileSync } from "node:fs";
import {
  DEFAULT_CONFIG, NIGHTLY_CONFIG, DESIGNS, LAWS, WITNESSES, initState, successors,
  type Config, type Law, type State, type Step,
} from "./model.ts";

export type Edge = { from: number; to: number; action: string; label: string };
export type Result = {
  states: number;
  edges: number;
  maxDepth: number;
  violation?: { law: string; trace: string[]; state: State };
  witnesses: Record<string, { reached: boolean; depth?: number; trace?: string[] }>;
  shape: Shape;
  graph?: { nodes: { id: number; depth: number; parent: number; state: State; broken: string[] }[]; edges: Edge[] };
};
// The answer to "is it a tree?"
export type Shape = {
  treeEdges: number; // edges that first discovered a state: these form the BFS spanning tree
  mergeEdges: number; // edges into a state already discovered by a different path (diamonds)
  mergeNodes: number; // states with more than one incoming edge
  cyclicNodes: number; // states on a cycle (you can leave and come back)
  cyclicEdges: number; // edges inside a cycle
  terminal: number; // states with no successor (nothing left to do)
  pathsByDepth: number[]; // number of distinct paths of each length = size of the unrolled execution tree, level by level
};

export function explore(cfg: Config, opts: { collect?: boolean; stopAtViolation?: boolean; maxStates?: number; extraLaws?: readonly Law[] } = {}): Result {
  const { collect = false, stopAtViolation = true, maxStates = 5_000_000 } = opts;
  const laws = [...LAWS, ...(opts.extraLaws ?? [])];
  const ids = new Map<string, number>();
  const states: State[] = [];
  const depth: number[] = [];
  const parent: number[] = [];
  const via: string[] = []; // label of the tree edge into each node
  const from: number[] = [];
  const to: number[] = [];
  const edgeMeta: { action: string; label: string }[] = [];
  const indeg: number[] = [];
  const outdeg: number[] = [];
  const witnesses: Result["witnesses"] = Object.fromEntries(WITNESSES.map((w) => [w.name, { reached: false }]));

  const trace = (n: number) => {
    const t: string[] = [];
    for (let x = n; x > 0; x = parent[x]!) t.unshift(via[x]!);
    return t;
  };
  const add = (s: State, d: number, p: number, label: string) => {
    const k = JSON.stringify(s);
    const have = ids.get(k);
    if (have !== undefined) return { id: have, fresh: false };
    const id = states.length;
    ids.set(k, id); states.push(s); depth.push(d); parent.push(p); via.push(label); indeg.push(0); outdeg.push(0);
    return { id, fresh: true };
  };

  add(initState(cfg), 0, -1, "init");
  let violation: Result["violation"];
  for (let head = 0; head < states.length; head++) {
    const s = states[head]!;
    const broken = laws.find((l) => !l.holds(s, cfg));
    if (broken) {
      violation ??= { law: broken.name, trace: trace(head), state: s };
      if (stopAtViolation) break;
      continue; // never expand a state that already broke a law
    }
    for (const w of WITNESSES)
      if (!witnesses[w.name]!.reached && w.reached(s, cfg)) witnesses[w.name] = { reached: true, depth: depth[head], trace: trace(head) };
    const succ: Step[] = successors(s, cfg);
    outdeg[head] = succ.length;
    for (const st of succ) {
      const { id } = add(st.next, depth[head]! + 1, head, st.label);
      from.push(head); to.push(id); indeg[id]!++;
      if (collect) edgeMeta.push({ action: st.action, label: st.label });
    }
    if (states.length > maxStates) throw new Error(`more than ${maxStates} states: shrink the bounds`);
  }

  const shape = analyse(states.length, from, to, parent, indeg, outdeg, depth);
  return {
    states: states.length,
    edges: from.length,
    maxDepth: depth.reduce((a, b) => Math.max(a, b), 0),
    violation,
    witnesses,
    shape,
    graph: collect
      ? {
          nodes: states.map((state, id) => ({ id, depth: depth[id]!, parent: parent[id]!, state, broken: laws.filter((l) => !l.holds(state, cfg)).map((l) => l.name) })),
          edges: from.map((f, i) => ({ from: f, to: to[i]!, ...edgeMeta[i]! })),
        }
      : undefined,
  };
}

function analyse(n: number, from: number[], to: number[], parent: number[], indeg: number[], outdeg: number[], depth: number[]): Shape {
  // Strongly connected components (iterative Tarjan) to find cycles.
  const adj: number[][] = Array.from({ length: n }, () => []);
  for (let i = 0; i < from.length; i++) adj[from[i]!]!.push(to[i]!);
  const index = new Int32Array(n).fill(-1), low = new Int32Array(n), comp = new Int32Array(n).fill(-1);
  const onStack = new Uint8Array(n), stack: number[] = [], compSize: number[] = [];
  let next = 0;
  for (let r = 0; r < n; r++) {
    if (index[r] !== -1) continue;
    const work: [number, number][] = [[r, 0]];
    while (work.length) {
      const top = work[work.length - 1]!;
      const [v, i] = top;
      if (i === 0) { index[v] = low[v] = next++; stack.push(v); onStack[v] = 1; }
      if (i < adj[v]!.length) {
        top[1]++;
        const w = adj[v]![i]!;
        if (index[w] === -1) work.push([w, 0]);
        else if (onStack[w]) low[v] = Math.min(low[v]!, index[w]!);
      } else {
        work.pop();
        if (work.length) { const u = work[work.length - 1]![0]; low[u] = Math.min(low[u]!, low[v]!); }
        if (low[v] === index[v]) {
          const c = compSize.length; let size = 0, w: number;
          do { w = stack.pop()!; onStack[w] = 0; comp[w] = c; size++; } while (w !== v);
          compSize.push(size);
        }
      }
    }
  }
  let cyclicNodes = 0, cyclicEdges = 0;
  for (let v = 0; v < n; v++) if (compSize[comp[v]!]! > 1) cyclicNodes++;
  for (let i = 0; i < from.length; i++) if (comp[from[i]!] === comp[to[i]!]) cyclicEdges++;

  // Paths of each length from init: the unrolled execution tree, level by level (capped at 30 levels).
  const maxD = Math.min(30, depth.reduce((a, b) => Math.max(a, b), 0) + 6);
  let cur = new Float64Array(n); cur[0] = 1;
  const pathsByDepth = [1];
  for (let d = 1; d <= maxD; d++) {
    const nxt = new Float64Array(n);
    for (let i = 0; i < from.length; i++) nxt[to[i]!] += cur[from[i]!]!;
    const total = nxt.reduce((a, b) => a + b, 0);
    if (total === 0) break;
    pathsByDepth.push(total); cur = nxt;
  }
  const treeEdges = n - 1;
  return {
    treeEdges,
    mergeEdges: from.length - treeEdges,
    mergeNodes: indeg.filter((d) => d > 1).length,
    cyclicNodes,
    cyclicEdges,
    terminal: outdeg.filter((d, v) => d === 0 && parent[v] !== undefined).length,
    pathsByDepth,
  };
}

export const TINY: Config = { clients: ["A"], titles: ["milk", "eggs"], maxOps: 2, maxTodos: 1, design: DESIGNS.correct!.design };

// ---- CLI ---------------------------------------------------------------------------------------
if (import.meta.main) {
  const arg = (k: string) => process.argv.find((a) => a.startsWith(`--${k}`))?.split("=")[1] ?? (process.argv.includes(`--${k}`) ? "true" : undefined);
  const name = arg("design") ?? "correct";
  const base = arg("tiny") ? TINY : arg("nightly") ? NIGHTLY_CONFIG : DEFAULT_CONFIG;
  const cfg: Config = { ...base, design: DESIGNS[name]!.design };
  const t0 = performance.now();
  const r = explore(cfg, { collect: !!arg("out"), stopAtViolation: name !== "correct" || !arg("out") });
  const ms = Math.round(performance.now() - t0);
  console.log(`design=${name} clients=${cfg.clients.join(",")} maxOps=${JSON.stringify(cfg.maxOps)} maxTodos=${JSON.stringify(cfg.maxTodos)} titles=${cfg.titles.length}`);
  console.log(`explored ${r.states} states, ${r.edges} transitions, depth ${r.maxDepth}, in ${ms} ms`);
  if (r.violation) {
    console.log(`\nVIOLATION of ${r.violation.law} (shortest trace, ${r.violation.trace.length} steps):`);
    r.violation.trace.forEach((l, i) => console.log(`  ${i + 1}. ${l}`));
  } else console.log("all laws hold in every reachable state");
  console.log("\nwitnesses:");
  for (const [w, v] of Object.entries(r.witnesses)) console.log(`  ${v.reached ? "reached " : "MISSING "} ${w}${v.reached ? ` (depth ${v.depth})` : ""}`);
  const sh = r.shape;
  console.log(`\nshape: tree edges ${sh.treeEdges}, merge edges ${sh.mergeEdges} (into ${sh.mergeNodes} states), cyclic states ${sh.cyclicNodes}, terminal states ${sh.terminal}`);
  console.log(`unrolled execution tree, paths per depth: ${sh.pathsByDepth.map((p) => p.toExponential(2)).join(" ")}`);
  const out = arg("out");
  if (out && r.graph) { writeFileSync(out, JSON.stringify({ config: { ...cfg, designName: name }, shape: sh, witnesses: r.witnesses, ...r.graph })); console.log(`graph written to ${out}`); }
}
