// Wire parsing: the server accepts only well-formed messages with valid titles.

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseMsg } from "../src/domain/todo.ts";

test("parseMsg accepts valid messages and normalises titles", () => {
  assert.deepEqual(parseMsg({ client: "A", seq: 1, op: { kind: "add", todo: "A1", title: "  milk " } }),
    { client: "A", seq: 1, op: { kind: "add", todo: "A1", title: "milk" } });
  assert.deepEqual(parseMsg({ client: "B", seq: 2, op: { kind: "toggle", todo: "A1" } }),
    { client: "B", seq: 2, op: { kind: "toggle", todo: "A1" } });
});

test("parseMsg rejects anything else", () => {
  const ok = { client: "A", seq: 1, op: { kind: "toggle", todo: "A1" } };
  const bad: unknown[] = [
    null, 42, "x", {}, { client: "A", seq: 1 },
    { ...ok, seq: 0 }, { ...ok, seq: 1.5 }, { ...ok, client: "" }, { ...ok, client: "a b" },
    { ...ok, extra: true },                                              // extra top-level field
    { ...ok, op: { kind: "toggle", todo: "" } },
    { ...ok, op: { kind: "explode", todo: "A1" } },                     // unknown kind
    { ...ok, op: { kind: "add", todo: "A1", title: "   " } },           // empty title
    { ...ok, op: { kind: "add", todo: "A1", title: "x".repeat(201) } },
    { ...ok, op: { kind: "add", todo: "A1" } },                         // missing title
    { ...ok, op: { kind: "toggle", todo: "A1", title: "x" } },          // extra op field
  ];
  for (const b of bad) assert.equal(parseMsg(b), null, JSON.stringify(b));
});
