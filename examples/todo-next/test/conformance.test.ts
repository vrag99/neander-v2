// Model -> code conformance: replay every Quint trace in spec/traces/ through the
// TypeScript domain and compare state after EVERY step.
// Regenerate traces:  npm run spec:traces

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  decideServer, evolveServer, initialClient, initialServer, nextToSend, onAck, userDoes,
  type ClientState, type Msg, type Op, type ServerState, type Todos,
} from "../src/domain/todo.ts";

// ---- Decode the Informal Trace Format (ITF) -------------------------------------
type Itf = any;
function decode(v: Itf): any {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(decode);
  if ("#bigint" in v) return Number(v["#bigint"]);
  if ("#set" in v) return new Set(v["#set"].map(decode));
  if ("#map" in v) return new Map(v["#map"].map(([k, x]: [Itf, Itf]) => [decode(k), decode(x)]));
  if ("tag" in v && "value" in v) return { tag: v.tag, value: decode(v.value) };
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decode(x)]));
}
const field = (state: Record<string, Itf>, name: string) =>
  decode(state[Object.keys(state).find((k) => k.endsWith(`::${name}`) || k === name)!]);

function toOp(v: { tag: string; value: any }): Op {
  switch (v.tag) {
    case "Add": return { kind: "add", todo: v.value.todo, title: v.value.title };
    case "Toggle": return { kind: "toggle", todo: v.value };
    case "Rename": return { kind: "rename", todo: v.value.todo, title: v.value.title };
    case "Delete": return { kind: "delete", todo: v.value };
  }
  throw new Error(`unknown op tag ${v.tag}`);
}
const toMsg = (m: any): Msg => ({ opId: m.opId, op: toOp(m.op) });
const plain = (t: Todos) => [...t].sort(([a], [b]) => a - b).map(([k, v]) => [k, v.title, v.done]);

// ---- Replay ----------------------------------------------------------------------------
const dir = join(import.meta.dirname, "../spec/traces");
const files = readdirSync(dir).filter((f) => f.endsWith(".itf.json"));

test("traces exist", () => assert.ok(files.length > 0, "run `npm run spec:traces` first"));

for (const file of files) {
  test(`conforms to model trace ${file}`, () => {
    const trace = JSON.parse(readFileSync(join(dir, file), "utf8"));
    let client: ClientState = initialClient;
    let server: ServerState = initialServer;
    const toServer = new Map<number, Msg>();
    const acks = new Set<number>();

    trace.states.forEach((st: Record<string, Itf>, i: number) => {
      const action: string = st["mbt::actionTaken"];
      const picks: Record<string, any> = {};
      for (const [k, v] of Object.entries(decode(st["mbt::nondetPicks"] ?? {}) as Record<string, any>)) {
        if (v.tag === "Some") picks[k] = v.value;
      }
      const user = (cmd: Parameters<typeof userDoes>[1]) => {
        const r = userDoes(client, cmd);
        assert.ok(r.ok, `step ${i}: model allowed ${action} but code rejected it: ${!r.ok && r.error}`);
        client = r.state;
      };

      switch (action) {
        case "init": break;
        case "userAdd": user({ kind: "add", todo: picks.id, title: picks.t }); break;
        case "userToggle": user({ kind: "toggle", todo: picks.id }); break;
        case "userRename": user({ kind: "rename", todo: picks.id, title: picks.t }); break;
        case "userDelete": user({ kind: "delete", todo: picks.id }); break;
        case "send": {
          assert.equal(picks.i, 0, "IN_ORDER: only the head is sent");
          const m = nextToSend(client)!;
          toServer.set(m.opId, m);
          break;
        }
        case "serverReceive": {
          const m = toMsg(picks.m);
          for (const ev of decideServer(server, m)) server = evolveServer(server, ev);
          acks.add(m.opId);
          break;
        }
        case "dropRequest": toServer.delete(picks.m.opId); break;
        case "clientAck": client = onAck(client, picks.a); acks.delete(picks.a); break;
        default: assert.fail(`step ${i}: unmapped model action "${action}"`);
      }

      // State comparison after every step
      assert.deepEqual(plain(client.todos), plain(field(st, "clientTodos")), `step ${i} ${action}: clientTodos`);
      assert.deepEqual(plain(server.todos), plain(field(st, "serverTodos")), `step ${i} ${action}: serverTodos`);
      assert.deepEqual(client.outbox.map((m) => m.opId), field(st, "outbox").map((m: any) => m.opId), `step ${i} ${action}: outbox`);
      assert.deepEqual([...server.applied].sort(), [...field(st, "applied")].sort(), `step ${i} ${action}: applied`);
      assert.deepEqual([...toServer.keys()].sort(), [...field(st, "toServer")].map((m: any) => m.opId).sort(), `step ${i} ${action}: toServer`);
    });
  });
}
