// Quint <-> TypeScript model: replay every trace from spec/todo.qnt through src/model/model.ts
// and compare the WHOLE state (ghost included) after every step.
// If this passes, the exhaustive explorer (which runs on the TS model) is exploring the same
// machine the Quint spec describes.  Regenerate traces: npm run spec:traces

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as M from "../src/model/model.ts";

let cfg: M.Config = M.DEFAULT_CONFIG; // set per trace from the Quint module name (correct, noDedupe, ...)
const dir = join(import.meta.dirname, "..", "spec", "traces");

// ---- ITF -> plain JS --------------------------------------------------------------------
function dec(v: any): any {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(dec);
  if ("#bigint" in v) return Number(v["#bigint"]);
  if ("#set" in v) return v["#set"].map(dec);
  if ("#map" in v) return v["#map"].map(([k, x]: any) => [dec(k), dec(x)]);
  if ("#tup" in v) return v["#tup"].map(dec);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, dec(x)]));
}
const tid = (t: [string, number]) => `${t[0]}${t[1]}`;
const todos = (m: [any, any][]): M.Todos =>
  m.map(([k, v]) => [tid(k), v.title, v.done] as M.TodoRow).sort((a, b) => (a[0] < b[0] ? -1 : 1));
function op(o: any): M.Op {
  switch (o.tag) {
    case "Add": return { kind: "add", todo: tid(o.value.todo), title: o.value.title };
    case "Toggle": return { kind: "toggle", todo: tid(o.value) };
    case "Rename": return { kind: "rename", todo: tid(o.value.todo), title: o.value.title };
    case "Delete": return { kind: "delete", todo: tid(o.value) };
  }
  throw new Error(`unknown op ${o.tag}`);
}
const msg = (m: any): M.Msg => ({ client: m.client, seq: m.seq, op: op(m.op) });
const bySeq = (a: any, b: any) => (a.client < b.client ? -1 : a.client > b.client ? 1 : a.seq - b.seq);
function toState(raw: any, ns: string): M.State {
  const g = (k: string) => dec(raw[`${ns}::${k}`]);
  const clients = Object.fromEntries(g("clients").map(([c, s]: any) => [c, {
    view: todos(s.view), base: todos(s.base), baseVersion: s.baseVersion, outbox: s.outbox.map(msg), nextSeq: s.nextSeq, nextTodo: s.nextTodo,
  }]));
  const srv = g("server");
  const gh = g("ghost");
  return {
    clients,
    server: { todos: todos(srv.todos), version: srv.version, applied: Object.fromEntries(srv.applied.map(([c, s]: any) => [c, [...s].sort((a: number, b: number) => a - b)])) },
    requests: g("requests").map(msg).sort(bySeq),
    acks: g("acks").sort(bySeq),
    ghost: {
      applyCount: Object.fromEntries(gh.applyCount.map(([[c, q], n]: any) => [`${c}#${q}`, n]).sort((a: any, b: any) => (a[0] < b[0] ? -1 : 1))),
      log: Object.fromEntries(gh.log),
      deleted: gh.deleted.map(tid).sort(),
      addIgnored: gh.addIgnored, opOnMissing: gh.opOnMissing, reloadedWithPending: gh.reloadedWithPending,
    },
  };
}
// Compare as sorted-key JSON, so field order never matters.
const canon = (x: any): any => (Array.isArray(x) ? x.map(canon) : x && typeof x === "object"
  ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, canon(x[k])])) : x);
const same = (a: M.State, b: M.State) => assert.deepEqual(canon(a), canon(b));

// ---- Replay -----------------------------------------------------------------------------
function stepTs(s: M.State, action: string, p: Record<string, any>): M.State {
  switch (action) {
    case "userAdd": return M.userAdd(s, cfg, p.c, p.t);
    case "userToggle": return M.userToggle(s, cfg, p.c, tid(p.id));
    case "userRename": return M.userRename(s, cfg, p.c, tid(p.id), p.t);
    case "userDelete": return M.userDelete(s, cfg, p.c, tid(p.id));
    case "send": return M.send(s, cfg, p.c, p.i);
    case "pull": return M.pull(s, cfg, p.c);
    case "reload": return M.reload(s, cfg, p.c);
    case "serverReceive": return M.serverReceive(s, cfg, msg(p.m));
    case "dropRequest": return M.dropRequest(s, msg(p.m));
    case "clientAck": return M.clientAck(s, cfg, p.a);
    case "dropAck": return M.dropAck(s, p.a);
  }
  throw new Error(`unmapped spec action ${action}`);
}

const files = readdirSync(dir).filter((f) => f.endsWith(".itf.json"));
test("there are Quint traces to replay", () => assert.ok(files.length >= 10, "run npm run spec:traces"));

for (const f of files) {
  test(`Quint trace ${f} matches the TypeScript model step by step`, () => {
    const itf = JSON.parse(readFileSync(join(dir, f), "utf8"));
    const ns = itf.vars.find((v: string) => v.endsWith("::clients")).replace(/::clients$/, "");
    const design = ns.split("::")[0];
    cfg = { ...M.DEFAULT_CONFIG, design: M.DESIGNS[design]!.design };
    let s = M.initState(cfg);
    same(s, toState(itf.states[0], ns));
    for (let i = 1; i < itf.states.length; i++) {
      const raw = itf.states[i];
      const picks = Object.fromEntries(Object.entries(dec(raw["mbt::nondetPicks"])).filter(([, v]: any) => v.tag === "Some").map(([k, v]: any) => [k, v.value]));
      s = stepTs(s, raw["mbt::actionTaken"], picks);
      try { same(s, toState(raw, ns)); } catch (e) { throw new Error(`step ${i} (${raw["mbt::actionTaken"]} ${JSON.stringify(picks)}): ${(e as Error).message}`); }
      if (design === "correct") assert.deepEqual(M.brokenLaws(s, cfg), [], `laws broken at step ${i}`);
    }
  });
}
