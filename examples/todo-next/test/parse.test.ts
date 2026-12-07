// Wire parsing (spec R6): the server accepts only well-formed messages with valid titles.

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseMsg } from "../src/domain/todo.ts";

test("parseMsg accepts valid messages and normalises titles", () => {
  assert.deepEqual(parseMsg({ opId: 1, op: { kind: "add", todo: 1, title: "  milk " } }),
    { opId: 1, op: { kind: "add", todo: 1, title: "milk" } });
  assert.deepEqual(parseMsg({ opId: 2, op: { kind: "toggle", todo: 1 } }),
    { opId: 2, op: { kind: "toggle", todo: 1 } });
});

test("parseMsg rejects anything else", () => {
  const bad: unknown[] = [
    null, 42, "x", {}, { opId: 1 },
    { opId: 0, op: { kind: "toggle", todo: 1 } },            // opId must be positive
    { opId: 1.5, op: { kind: "toggle", todo: 1 } },          // and an integer
    { opId: 1, op: { kind: "toggle", todo: -1 } },
    { opId: 1, op: { kind: "explode", todo: 1 } },           // unknown kind
    { opId: 1, op: { kind: "add", todo: 1, title: "   " } },  // empty title
    { opId: 1, op: { kind: "add", todo: 1, title: "x".repeat(201) } },
    { opId: 1, op: { kind: "add", todo: 1 } },               // missing title
    { opId: 1, op: { kind: "toggle", todo: 1, title: "x" } }, // extra field
    { opId: 1, op: { kind: "add", todo: 1, title: "a", done: true } },
  ];
  for (const b of bad) assert.equal(parseMsg(b), null, JSON.stringify(b));
});
