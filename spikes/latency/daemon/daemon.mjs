#!/usr/bin/env node
// Minimal device daemon: dials the ExecutorDO over an outbound WebSocket (no inbound ports), executes tool calls in a
// workspace, keeps the connection alive with heartbeats, and reconnects with backoff.
//
// Idempotency: every executed call's result is journaled (append-only JSONL) under its call ID. A call that arrives
// again (redelivery after a drop, or a pi-durable replay after a ChatDO reset) is answered from the journal instead of
// running twice. The one window left: a crash after the side effect but before the journal write (see T6/B2).
//
// When spawned with an IPC channel (the bench), it reports lifecycle events and accepts test commands.
const bootMs = performance.now(); // ms since this process's time origin: Node startup + loading this module
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, relative, resolve, isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { randomUUID } from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import WebSocket from "ws";

const { values } = parseArgs({ options: {
  url: { type: "string", default: "http://127.0.0.1:8799" },
  id: { type: "string", default: "dev" },
  token: { type: "string", default: process.env.BENCH_TOKEN },
  workspace: { type: "string", default: process.cwd() },
  state: { type: "string", default: join(process.cwd(), ".state", "daemon") },
  "ping-ms": { type: "string", default: "15000" },
  "pong-timeout-ms": { type: "string", default: "5000" },
  "backoff-base-ms": { type: "string", default: "250" },
  "backoff-max-ms": { type: "string", default: "10000" },
  // Test only: dial host:port instead of the URL's host (TLS SNI and Host header stay the URL's). Used by the bench to
  // put a blackholing proxy in front of local or hosted servers.
  via: { type: "string" },
} });

const daemonId = randomUUID();
const workspace = resolve(values.workspace);
const pingMs = Number(values["ping-ms"]);
const pongTimeoutMs = Number(values["pong-timeout-ms"]);
const backoffBase = Number(values["backoff-base-ms"]);
const backoffMax = Number(values["backoff-max-ms"]);
const report = (event) => (process.send ? process.send({ ...event, at: performance.now() }) : console.log(JSON.stringify(event)));

mkdirSync(values.state, { recursive: true });
const journalFile = join(values.state, "journal.jsonl");
const journal = new Map();
if (existsSync(journalFile)) {
  for (const line of readFileSync(journalFile, "utf8").split("\n")) {
    if (!line) continue;
    try { const { id, result } = JSON.parse(line); journal.set(id, result); } catch { /* torn tail line */ }
  }
}
const inflight = new Map(); // id -> Promise<result>
const deliveredOn = new Map(); // id -> socket the result was last sent on

let current; // the socket we consider live
let attempt = 0;
let stopping = false;

function inside(path) {
  const full = resolve(workspace, path);
  const rel = relative(workspace, full);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error("Path outside the workspace.");
  return full;
}

async function execute(id, req) {
  switch (req.op) {
    case "read_file":
      return { ok: true, output: await readFile(inside(req.path), "utf8") };
    case "slow_append": {
      await delay(Math.max(0, Number(req.delayMs) || 0));
      const file = inside(req.path);
      // Crash once per (path, line), not per call ID, so a model retry (a new call ID) runs normally.
      const marker = join(values.state, `crashed-${encodeURIComponent(`${req.path}:${req.line}`)}`);
      if (req.crashAfterEffect && !existsSync(marker)) {
        writeFileSync(marker, "");
        appendFileSync(file, `${req.line}\n`);
        process.kill(process.pid, "SIGKILL"); // dies after the effect, before journaling or replying
      }
      appendFileSync(file, `${req.line}\n`);
      return { ok: true, output: `appended to ${req.path}` };
    }
    default:
      return { ok: false, output: `Unknown op ${req.op}` };
  }
}

function deliver(id, result) {
  const socket = current;
  if (!socket || socket.readyState !== WebSocket.OPEN || deliveredOn.get(id) === socket) return;
  deliveredOn.set(id, socket);
  socket.send(JSON.stringify({ type: "result", id, daemonId, ...result }));
}

function onTool({ id, req }) {
  if (journal.has(id)) {
    report({ type: "dedup", id });
    deliveredOn.delete(id);
    deliver(id, { ...journal.get(id), dedup: true });
    return;
  }
  if (inflight.has(id)) return; // still running; its completion is sent on whatever socket is current then
  report({ type: "exec-start", id, op: req.op });
  const started = performance.now();
  const run = execute(id, req)
    .catch((error) => ({ ok: false, output: String(error?.message ?? error) }))
    .then((result) => {
      const done = { ...result, execMs: performance.now() - started };
      journal.set(id, done);
      appendFileSync(journalFile, JSON.stringify({ id, result: done }) + "\n");
      inflight.delete(id);
      report({ type: "exec-end", id, op: req.op, ok: done.ok });
      deliver(id, done);
    });
  inflight.set(id, run);
}

function connect() {
  const url = new URL(`/executor/${encodeURIComponent(values.id)}/socket`, values.url);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const connectStart = performance.now();
  const options = { headers: { authorization: `Bearer ${values.token}` }, handshakeTimeout: 10_000 };
  if (values.via) {
    const [host, port] = [values.via.slice(0, values.via.lastIndexOf(":")), Number(values.via.slice(values.via.lastIndexOf(":") + 1))];
    options.createConnection = (o) => (url.protocol === "wss:"
      ? tls.connect({ ...o, path: undefined, host, port, servername: url.hostname })
      : net.connect({ ...o, path: undefined, host, port }));
  }
  const socket = new WebSocket(url, options);
  current = socket;
  let openAt;
  let heartbeat;
  let pongTimer;

  socket.on("open", () => {
    openAt = performance.now();
    socket.send(JSON.stringify({ type: "hello", daemonId, pid: process.pid }));
    heartbeat = setInterval(() => {
      if (socket.readyState !== WebSocket.OPEN) return;
      socket.send("ping");
      pongTimer ??= setTimeout(() => {
        report({ type: "heartbeat-timeout" });
        socket.terminate();
      }, pongTimeoutMs);
    }, pingMs);
  });

  socket.on("message", (data, isBinary) => {
    if (isBinary) return;
    const text = data.toString();
    if (text === "pong") {
      clearTimeout(pongTimer);
      pongTimer = undefined;
      return;
    }
    let message;
    try { message = JSON.parse(text); } catch { return; }
    if (message.type === "ready") {
      attempt = 0;
      report({
        type: "ready", daemonId, bootMs, timeOrigin: performance.timeOrigin,
        connectStartMs: connectStart, openMs: openAt, readyMs: performance.now(),
        instance: message.instance, wakes: message.wakes,
      });
    } else if (message.type === "tool") {
      onTool(message);
    } else if (message.type === "probe-ack") {
      probes.get(message.seq)?.(message);
    }
  });

  socket.on("error", () => { /* "close" follows */ });
  socket.on("close", (code) => {
    clearInterval(heartbeat);
    clearTimeout(pongTimer);
    if (current === socket) current = undefined;
    report({ type: "disconnected", code });
    if (stopping) return;
    const wait = attempt === 0 ? 0 : Math.min(backoffMax, backoffBase * 2 ** (attempt - 1)) * (0.8 + Math.random() * 0.4);
    attempt++;
    setTimeout(connect, wait);
  });
}

// Bench-only test commands.
const probes = new Map();
let probeSeq = 0;
process.on("message", (command) => {
  if (command?.cmd === "drop") current?.terminate(); // abrupt: no close frame
  if (command?.cmd === "probe") {
    const seq = ++probeSeq;
    const sent = performance.now();
    probes.set(seq, (ack) => {
      probes.delete(seq);
      report({ type: "probe", seq, rttMs: performance.now() - sent, instance: ack.instance, wakes: ack.wakes, constructedAt: ack.constructedAt });
    });
    current?.send(JSON.stringify({ type: "probe", seq }));
  }
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    stopping = true;
    current?.close(1000, "daemon stopping");
    setTimeout(() => process.exit(0), 50).unref();
  });
}

if (!values.token) {
  console.error("Pass --token or set BENCH_TOKEN.");
  process.exit(1);
}
connect();
