#!/usr/bin/env node
// Tells a Quint ITF trace of workspace.qnt (v2) as plain steps. Usage: node explain.mjs trace.itf.json
// Needs traces produced with `quint run --mbt` (for the action name of each step).
import { readFileSync } from "node:fs";

const plain = (v) => {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(plain);
  if ("#bigint" in v) return Number(v["#bigint"]);
  if ("#set" in v) return v["#set"].map(plain);
  if ("#map" in v) return Object.fromEntries(v["#map"].map(([k, x]) => [plain(k), plain(x)]));
  if ("#tup" in v) return v["#tup"].map(plain);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
};
const trace = JSON.parse(readFileSync(process.argv[2], "utf8"));
const states = trace.states.map((raw) => {
  const out = {};
  for (const [key, value] of Object.entries(raw)) out[key.split("::").pop()] = plain(value);
  return out;
});
const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
const changed = (a, b) => Object.keys(b).find((k) => !same(a[k], b[k]));
const msg = (m) => `"${m.outcome}" for call ${m.id} (reported in epoch ${m.epoch}, says it was claimed in epoch ${m.launchEpoch})`;
const gone = (a, b) => a.net.find((x) => !b.net.some((y) => same(x, y)));
const applied = (s, intent) => Object.keys(s.cloud).filter((j) => s.cloud[j].intent === intent).reduce((n, j) => n + s.ghost.effects[j], 0);
const what = (kind) => (kind === "file" ? "a file edit" : "a command with an effect outside the checkout");

const tell = (action, a, b) => {
  switch (action) {
    case "Propose": { const c = changed(a.prop, b.prop); const p = b.prop[c]; return `${c} checks the workspace, finds it free, and prepares change ${p.intent} as call ${p.id} (${what(p.kind)}, arguments ${p.digest}).`; }
    case "Admit": { const c = changed(a.prop, b.prop); const p = a.prop[c]; return same(a.cloud, b.cloud) ? `The dispatcher refuses ${c}'s call ${p.id}.` : `The dispatcher admits ${c}'s call ${p.id}.`; }
    case "ResendChanged": { const i = changed(a.cloud, b.cloud); return i ? `Call ${i} is sent again with different arguments (${b.cloud[i].digest}); the dispatcher overwrites the admitted ones.` : `A call is sent again with different arguments; the dispatcher refuses it.`; }
    case "Claim": { const i = changed(a.journal, b.journal); return `The runner journals a claim for call ${i} (arguments ${b.journal[i].digest}, epoch ${b.journal[i].epoch}).`; }
    case "Spawn": { const i = changed(a.tree, b.tree); return `The runner spawns the command for call ${i} with arguments ${b.ghost.launchedDigest[i]} (launch #${b.ghost.launches[i]} of that ID).`; }
    case "Register": return `The runner journals the child's pid for call ${changed(a.journal, b.journal)}.`;
    case "ParentExit": { const i = changed(a.tree, b.tree); return `The command for call ${i} takes effect and its parent process exits${b.tree[i].child ? ", leaving a child process running" : ""}. Change ${b.cloud[i].intent} has now been applied ${applied(b, b.cloud[i].intent)} time(s).`; }
    case "ChildExit": return `The leftover child of call ${changed(a.tree, b.tree)} exits.`;
    case "KillTree": return `The runner kills what is left of call ${changed(a.tree, b.tree)}'s process tree.`;
    case "Receipt": return `The runner journals "done" for call ${changed(a.journal, b.journal)} and sends the receipt.`;
    case "Crash": { const lost = Object.keys(b.journal).filter((j) => b.journal[j].state === "unknown" && a.journal[j].state !== "unknown"); return `The runner crashes and restarts as epoch ${b.runnerEpoch}.${lost.length ? ` Call ${lost.join(", ")} had a claim and no receipt, so its journal entry becomes "unknown".` : ""}`; }
    case "Hello": return `The restarted runner connects; the dispatcher now trusts epoch ${b.cloudEpoch}.`;
    case "Report": { const m = b.net.find((x) => !a.net.some((y) => same(x, y))); return `The runner sends ${msg(m)}.`; }
    case "Drop": return `The network loses ${msg(gone(a, b))}.`;
    case "Deliver": { const m = gone(a, b); const i = changed(a.cloud, b.cloud); return i ? `The dispatcher receives ${msg(m)} and records call ${i} as "${b.cloud[i].status}" (was "${a.cloud[i].status}").` : `The dispatcher receives ${msg(m)} and rejects it.`; }
    case "Reconcile": { const i = changed(a.journal, b.journal); const alive = b.tree[i].parent === "running" || b.tree[i].child; return `The runner sees no live process for call ${i}${alive ? " (one is in fact still running)" : ""}, sees the checkout ${b.fileChanged[i] ? "changed" : "unchanged"}, and settles call ${i} as "${b.journal[i].state}".`; }
    case "UserDecides": return `The user is shown call ${changed(a.cloud, b.cloud)} as undecided and resolves it.`;
    case "LearnDecision": return `The runner learns the user's decision for call ${changed(a.journal, b.journal)} and unfreezes.`;
    default: return `(${action})`;
  }
};
states.slice(1).forEach((b, n) => console.log(`${n + 1}. ${tell(b.actionTaken, states[n], b)}`));
