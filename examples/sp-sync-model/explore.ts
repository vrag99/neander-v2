// Breadth-first search over every reachable state of the SuperSync slice. At every state the
// laws are checked on the healed outcome ("if everyone synced now, would we be fine?"), so the
// first violation found for each law has the shortest possible trace.
//
//   node examples/sp-sync-model/explore.ts                       all designs, default bounds
//   node examples/sp-sync-model/explore.ts --design=fixed --checkpoint
import { createHash } from "node:crypto";
import { brokenLaws, DESIGNS, initState, key as fullKey, successors, type Config, type State } from "./model.ts";

// States are remembered by a hash of their JSON (SHA-1; a collision is negligible at these sizes).
const key = (s: State) => createHash("sha1").update(fullKey(s)).digest("base64");

export type Found = { law: string; detail: string; trace: string[] };
export function explore(cfg: Config, maxStates = 2_000_000) {
  const start = initState();
  const seen = new Map<string, { parent: string | null; label: string }>([[key(start), { parent: null, label: "start" }]]);
  const queue: State[] = [start];
  const found = new Map<string, Found>();
  const traceTo = (k: string) => {
    const t: string[] = [];
    for (let c: string | null = k; c; c = seen.get(c)!.parent) t.unshift(seen.get(c)!.label);
    return t.slice(1);
  };
  let edges = 0;
  for (let i = 0; i < queue.length && seen.size < maxStates; i++) {
    const s = queue[i]!;
    const k = key(s);
    for (const v of brokenLaws(s, cfg)) if (!found.has(v.law)) found.set(v.law, { ...v, trace: [...traceTo(k), "(then everyone syncs: A, B, C, repeated)"] });
    for (const st of successors(s, cfg)) {
      edges++;
      const nk = key(st.next);
      if (!seen.has(nk)) { seen.set(nk, { parent: k, label: st.label }); queue.push(st.next); }
    }
  }
  return { states: seen.size, edges, complete: seen.size < maxStates, found: [...found.values()] };
}

export const BOUNDS = {
  // #12280 shape: three devices crossing note edits and tracked time
  time: { maxOps: { A: 2, B: 1, C: 1 }, intents: ["notes", "track"], checkpoints: 0, prune: false },
  // #12203 shape: an offline edit, a remote edit, a checkpoint, retention
  checkpoint: { maxOps: { A: 1, B: 1, C: 0 }, intents: ["rename", "notes"], checkpoints: 1, prune: true },
  // everything at once, smaller
  mixed: { maxOps: { A: 1, B: 1, C: 1 }, intents: ["rename", "notes", "track"], checkpoints: 1, prune: true },
} as const satisfies Record<string, Omit<Config, "design">>;

// Larger bounds, run on FIXED only (`--combined`, ~6 min, needs a big heap): every intent at once,
// so fixes that each hold alone are also checked against one another's mechanisms.
const ALL = ["rename", "notes", "done", "plan", "move", "track", "delete", "timer", "tick", "deleteProject"] as const;
export const COMBINED = {
  allIntents: { maxOps: { A: 1, B: 1, C: 1 }, intents: [...ALL], checkpoints: 0, prune: false },
  deletesAndCheckpoint: { maxOps: { A: 1, B: 1, C: 1 }, intents: ["rename", "notes", "track", "delete"], checkpoints: 1, prune: true },
} satisfies Record<string, Omit<Config, "design">>;

if (import.meta.main && process.argv.includes("--combined")) {
  for (const [b, bounds] of Object.entries(COMBINED)) {
    const t0 = Date.now();
    const r = explore({ ...bounds, design: DESIGNS.fixed! });
    console.log(`\n== combined ${b}, design fixed: ${r.states} states${r.complete ? "" : " (CAPPED)"}, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
    if (!r.found.length) console.log("   all laws hold in every reachable state");
    for (const f of r.found) console.log(`   BROKEN ${f.law}: ${f.detail}\n     ${f.trace.join(" → ")}`);
  }
} else if (import.meta.main) {
  const arg = (k: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.split("=")[1];
  const designs = arg("design") ? [arg("design")!] : Object.keys(DESIGNS);
  const bounds = arg("bounds") ? [arg("bounds") as keyof typeof BOUNDS] : (Object.keys(BOUNDS) as (keyof typeof BOUNDS)[]);
  for (const b of bounds) for (const d of designs) {
    const t0 = Date.now();
    const r = explore({ ...BOUNDS[b], intents: [...BOUNDS[b].intents], design: DESIGNS[d]! });
    console.log(`\n== bounds ${b}, design ${d}: ${r.states} states, ${r.edges} edges${r.complete ? "" : " (CAPPED)"}, ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    if (!r.found.length) console.log("   all laws hold in every reachable state");
    for (const f of r.found) console.log(`   BROKEN ${f.law}: ${f.detail}\n     ${f.trace.map((x, i) => `${i + 1}. ${x}`).join("\n     ")}`);
  }
}
