#!/usr/bin/env node
// Tunnel-transport daemon: a local HTTP server that cloudflared (or, for local tests, the Worker directly) reaches.
//
// Exposure is deliberately minimal, because a tunnel makes it reachable from Cloudflare:
// - binds 127.0.0.1 only;
// - every request must carry `x-neander-bench-secret` (constant-time compared);
// - serves only POST /exec with the two bench ops (`read_file`, `slow_append`) and GET /health;
// - the workspace is ALWAYS a fresh `mkdtemp` directory seeded with hello.txt; there is no flag to point it elsewhere,
//   and paths are confined to it (no absolute paths, no `..`, symlinks resolved and re-checked).
//
// Idempotency matches the WebSocket daemon: results are journaled by call ID; a repeated ID is answered from the
// journal (`dedup`) or joins the in-flight execution (`joined`) instead of running again.
const bootMs = performance.now();
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: {
  port: { type: "string", default: "7777" },
  "secret-file": { type: "string" },
  // Journal directory. Pass a stable one to keep dedup across restarts; default is a fresh temp dir.
  state: { type: "string" },
} });

const secretText = values["secret-file"] ? readFileSync(values["secret-file"], "utf8").trim() : process.env.BENCH_TUNNEL_SECRET;
if (!secretText || secretText.length < 16) {
  console.error("Pass --secret-file (or BENCH_TUNNEL_SECRET) with at least 16 characters.");
  process.exit(1);
}
const secret = Buffer.from(secretText);
const daemonId = randomUUID();
const workspace = realpathSync(mkdtempSync(join(tmpdir(), "neander-bench-ws-")));
writeFileSync(join(workspace, "hello.txt"), "hello from the device workspace\n");
mkdirSync(join(workspace, "t6"));
const stateDir = values.state ?? mkdtempSync(join(tmpdir(), "neander-bench-state-"));
mkdirSync(stateDir, { recursive: true });
const journalFile = join(stateDir, "journal.jsonl");
const journal = new Map();
if (existsSync(journalFile)) {
  for (const line of readFileSync(journalFile, "utf8").split("\n")) {
    if (!line) continue;
    try { const { id, result } = JSON.parse(line); journal.set(id, result); } catch { /* torn tail line */ }
  }
}
const inflight = new Map();
const report = (event) => (process.send ? process.send({ ...event, at: performance.now() }) : console.log(JSON.stringify(event)));

function inside(path) {
  if (typeof path !== "string" || !path || path.length > 512 || isAbsolute(path)) throw new Error("Use a relative path.");
  const full = resolve(workspace, path);
  const check = (p) => {
    const rel = relative(workspace, p);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error("Path outside the workspace.");
  };
  check(full);
  if (existsSync(full)) check(realpathSync(full));
  else check(join(realpathSync(resolve(full, "..")), "x"));
  return full;
}

async function execute(id, req) {
  switch (req?.op) {
    case "read_file":
      return { ok: true, output: (await readFile(inside(req.path), "utf8")).slice(0, 24_000) };
    case "slow_append": {
      await delay(Math.min(10_000, Math.max(0, Number(req.delayMs) || 0)));
      const file = inside(req.path);
      const line = String(req.line ?? "").slice(0, 200).replace(/\n/g, " ");
      const marker = join(stateDir, `crashed-${encodeURIComponent(`${req.path}:${line}`)}`);
      if (req.crashAfterEffect && !existsSync(marker)) {
        writeFileSync(marker, "");
        appendFileSync(file, `${line}\n`);
        process.kill(process.pid, "SIGKILL"); // test hook: die after the effect, before journaling/replying
      }
      appendFileSync(file, `${line}\n`);
      return { ok: true, output: `appended to ${req.path}` };
    }
    default:
      return { ok: false, output: "Unsupported operation." };
  }
}

function run(id, req) {
  if (journal.has(id)) return Promise.resolve({ ...journal.get(id), dedup: true });
  const pending = inflight.get(id);
  if (pending) return pending.then((result) => ({ ...result, joined: true }));
  report({ type: "exec-start", id, op: req?.op });
  const started = performance.now();
  const promise = execute(id, req)
    .catch((error) => ({ ok: false, output: String(error?.message ?? error) }))
    .then((result) => {
      const done = { ...result, execMs: performance.now() - started };
      journal.set(id, done);
      appendFileSync(journalFile, JSON.stringify({ id, result: done }) + "\n");
      inflight.delete(id);
      report({ type: "exec-end", id, op: req?.op, ok: done.ok });
      return done;
    });
  inflight.set(id, promise);
  return promise;
}

function authorized(request) {
  const given = Buffer.from(String(request.headers["x-neander-bench-secret"] ?? ""));
  return given.length === secret.length && timingSafeEqual(given, secret);
}

const send = (response, status, body) => {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
};

const server = createServer((request, response) => {
  if (!authorized(request)) return send(response, 401, { error: "unauthorized" });
  if (request.method === "GET" && request.url === "/health") return send(response, 200, { ok: true, daemonId });
  if (request.method !== "POST" || request.url !== "/exec") return send(response, 404, { error: "not found" });
  let size = 0;
  const chunks = [];
  request.on("data", (chunk) => {
    size += chunk.length;
    if (size > 64 * 1024) request.destroy();
    else chunks.push(chunk);
  });
  request.on("end", async () => {
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return send(response, 400, { error: "bad json" }); }
    if (typeof body?.id !== "string" || !body.id || body.id.length > 256) return send(response, 400, { error: "bad id" });
    const result = await run(body.id, body.req);
    send(response, 200, { id: body.id, daemonId, ...result });
  });
});
server.keepAliveTimeout = 65_000; // outlive cloudflared's idle pooling
server.listen(Number(values.port), "127.0.0.1", () => {
  report({ type: "ready", daemonId, port: server.address().port, workspace, bootMs, timeOrigin: performance.timeOrigin, readyMs: performance.now() });
});
server.on("error", (error) => { console.error(String(error)); process.exit(1); });

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => { server.close(); setTimeout(() => process.exit(0), 50).unref(); });
}
