// Exports small state graphs (small enough to draw) plus shape statistics for the real bounds,
// for viz/index.html.   node src/model/export-viz.ts
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { explore, TINY } from "./explore.ts";
import { CORRECT, DEFAULT_CONFIG, DESIGNS, LAWS, WITNESSES, type Config } from "./model.ts";

const graphs: Record<string, { title: string; cfg: Config }> = {
  oneDevice: { title: "One device, one edit", cfg: { clients: ["A"], titles: ["milk"], maxOps: 1, maxTodos: 1, design: CORRECT } },
  twoDevices: { title: "Two devices, A makes one edit, B can pull and reload", cfg: { clients: ["A", "B"], titles: ["milk"], maxOps: { A: 1, B: 0 }, maxTodos: 1, design: CORRECT } },
  noDedupe: { title: "Planted break: the server does not dedupe", cfg: { clients: ["A"], titles: ["milk"], maxOps: 1, maxTodos: 1, design: DESIGNS.noDedupe!.design } },
};
const out: any = { generated: new Date().toISOString().slice(0, 10), laws: LAWS.map(({ name, says }) => ({ name, says })), witnesses: WITNESSES.map(({ name, says }) => ({ name, says })), graphs: {}, sizes: [] };
for (const [k, g] of Object.entries(graphs)) {
  const r = explore(g.cfg, { collect: true, stopAtViolation: false });
  out.graphs[k] = { title: g.title, config: g.cfg, states: r.states, edges: r.edges, shape: r.shape, nodes: r.graph!.nodes, links: r.graph!.edges };
}
for (const [name, cfg] of [["one device, one edit", graphs.oneDevice!.cfg], ["one device, two edits (TINY)", TINY], ["two devices, A 2 edits, B 1 (per-PR test)", DEFAULT_CONFIG]] as const) {
  const r = explore(cfg as Config);
  out.sizes.push({ name, states: r.states, edges: r.edges, shape: r.shape });
}
// Measured once (about a minute, 8 GB heap): node --max-old-space-size=8000 src/model/explore.ts --nightly
out.sizes.push({ name: "two devices, 2 edits each, 1 title (nightly)", states: 2512609, edges: 26605034, shape: null });
mkdirSync(join(import.meta.dirname, "..", "..", "viz"), { recursive: true });
const vizDir = join(import.meta.dirname, "..", "..", "viz");
writeFileSync(join(vizDir, "data.json"), JSON.stringify(out));
// viz/index.html = viz/page.html with the data inlined (JSON in a script tag; "<" escaped so it cannot close the tag).
const page = readFileSync(join(vizDir, "page.html"), "utf8");
writeFileSync(join(vizDir, "index.html"), page.replace("__DATA__", () => JSON.stringify(out).replace(/</g, "\\u003c")));
console.log(Object.fromEntries(Object.entries(out.graphs).map(([k, g]: any) => [k, `${g.states} states, ${g.edges} edges`])), out.sizes.map((s: any) => `${s.name}: ${s.states}`));
