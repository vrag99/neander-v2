// Chat flow over the contracts API against a real daemon process.
import assert from "node:assert/strict";
import { request } from "node:http";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { ChatEvent, Hello } from "../../../app/packages/contracts/src/index.ts";
import { boot, createChat, entriesOf, events, submit, type Daemon } from "./driver.ts";

let d: Daemon;
before(async () => (d = await boot()));
after(async () => d.stop());

test("hello names a device host and the protocol version", async () => {
  const res = await d.api<Hello>("GET", "/v0/hello");
  assert.equal(res.status, 200);
  assert.equal(res.body.host, "device");
  assert.equal(res.body.protocolVersion, 1);
  assert.ok(res.body.models.includes("scripted"));
});

test("a submitted input is answered and its submission settles done (law 10)", async () => {
  const chat = await createChat(d, { title: "t1" });
  assert.equal(chat.placement, "device");
  const watching = events(d, chat.id, (seen) => seen.some((e) => e.type === "settled"));
  await sleep(200);
  const { submissionId } = await submit(d, chat.id, "hello there", "req-1");
  const seen = await watching;
  const settled = seen.find((e): e is Extract<ChatEvent, { type: "settled" }> => e.type === "settled");
  assert.equal(settled?.submissionId, submissionId);
  assert.equal(settled?.end, "done");
  const entries = entriesOf(seen);
  assert.deepEqual(entries.filter((e) => e.kind === "user").map((e) => (e as { text: string }).text), ["hello there"]);
  assert.ok(entries.some((e) => e.kind === "assistant" && e.text === "echo: hello there"));
});

test("a retried requestId is the same submission and writes one user entry (law 10)", async () => {
  const chat = await createChat(d);
  const [a, b] = await Promise.all([submit(d, chat.id, "once", "dup-1"), submit(d, chat.id, "once", "dup-1")]);
  const c = await submit(d, chat.id, "once", "dup-1");
  assert.equal(a.submissionId, b.submissionId);
  assert.equal(a.submissionId, c.submissionId);
  const seen = await events(d, chat.id, (s) => entriesOf(s).some((e) => e.kind === "assistant") && !lastLive(s)?.running);
  assert.equal(entriesOf(seen).filter((e) => e.kind === "user").length, 1);
});

test("frames are closed and bounded (SYSTEM §6)", async () => {
  const chat = await createChat(d);
  const extra = await d.api("POST", `/v0/chats/${chat.id}/submit`, { requestId: "x", text: "hi", admin: true });
  assert.equal(extra.status, 400);
  const badId = await d.api("POST", `/v0/chats/${chat.id}/submit`, { requestId: "a b", text: "hi" });
  assert.equal(badId.status, 400);
  const big = await d.api("POST", `/v0/chats/${chat.id}/submit`, { requestId: "big", text: "x".repeat(70_000) });
  assert.equal(big.status, 400);
  const unknownChat = await d.api("POST", `/v0/chats/nope/submit`, { requestId: "x", text: "hi" });
  assert.equal(unknownChat.status, 404);
});

test("only a token holder on our own loopback origin may call the API (law 12, local form)", async () => {
  const noToken = await fetch(d.url("/v0/chats"));
  assert.equal(noToken.status, 401);
  const wrong = await d.api("GET", "/v0/chats", undefined, { authorization: "Bearer nope" });
  assert.equal(wrong.status, 401);
  // fetch() drops a custom Host header, so the DNS-rebinding case goes through node:http.
  const rebinding = await new Promise<number>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: d.port, path: "/v0/chats", headers: { host: "evil.example", authorization: `Bearer ${d.token}` } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(rebinding, 403);
  const crossSite = await d.api("GET", "/v0/chats", undefined, { origin: "https://evil.example" });
  assert.equal(crossSite.status, 403);
  const page = await fetch(d.url("/"));
  assert.equal(page.status, 200, "the page itself needs no token; the API does");
});

test("a workspace inside the daemon's own state is refused", async () => {
  const res = await d.api("POST", "/v0/chats", { workspace: `${d.home}/state` });
  assert.equal(res.status, 400);
});

function lastLive(seen: ChatEvent[]) {
  for (let i = seen.length - 1; i >= 0; i--) {
    const e = seen[i]!;
    if (e.type === "live" || e.type === "snapshot") return e.live;
  }
  return undefined;
}
