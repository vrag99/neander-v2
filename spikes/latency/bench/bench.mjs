#!/usr/bin/env node
// Latency bench for the Cloudflare-first Neander runtime spike.
//
//   node bench/bench.mjs                       # spawns `wrangler dev` (local workerd) and runs everything
//   node bench/bench.mjs --url https://... --token ...   # runs against an existing server (hosted; see scripts/)
//
// Prints a table and writes results/<label>-<timestamp>.json (summary) and .raw.json (every sample).
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const { values } = parseArgs({ options: {
  url: { type: "string" },
  token: { type: "string", default: process.env.BENCH_TOKEN },
  port: { type: "string", default: "8799" },
  n: { type: "string", default: "30" },
  "t6-n": { type: "string", default: "10" },
  "t6-scenarios": { type: "string" }, // comma list of scenario-name prefixes, e.g. "A,E"
  "t7-idle": { type: "string", default: "15,70" },
  "t7-n": { type: "string", default: "3" },
  only: { type: "string" },
  label: { type: "string" },
  // Hosted: the half-open (T5d/T6-D) proxy still works, it just sits in front of the hosted URL.
} });

const N = Number(values.n);
const T6N = Number(values["t6-n"]);
const only = values.only ? new Set(values.only.split(",")) : undefined;
const enabled = (key) => !only || only.has(key);
const hosted = !!values.url;
const label = values.label ?? (hosted ? "hosted" : "local");
const token = values.token ?? randomBytes(16).toString("hex");
const run = new Date().toISOString().replace(/[:.]/g, "-");
const runDir = join(root, ".state", `run-${run}`);
const workspace = join(runDir, "workspace");
mkdirSync(join(workspace, "t6"), { recursive: true });
writeFileSync(join(workspace, "hello.txt"), "hello from the device workspace\n");
const logFile = join(runDir, "bench.log");
const log = (...parts) => {
  const line = parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ");
  console.log(line);
  appendFileSync(logFile, line + "\n");
};

// ---------- stats ----------
const metrics = {};
const raw = {};
function percentile(sorted, p) {
  if (!sorted.length) return NaN;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}
function record(key, desc, samples) {
  const sorted = samples.filter(Number.isFinite).sort((a, b) => a - b);
  const r = (x) => Math.round(x * 100) / 100;
  metrics[key] = {
    desc, n: sorted.length, p50: r(percentile(sorted, 50)), p95: r(percentile(sorted, 95)), max: r(sorted.at(-1)),
    min: r(sorted[0]), mean: r(sorted.reduce((a, b) => a + b, 0) / sorted.length),
  };
  raw[key] = samples;
  log(`  ${key.padEnd(34)} n=${String(sorted.length).padStart(3)} p50=${metrics[key].p50} p95=${metrics[key].p95} max=${metrics[key].max}`);
}

// ---------- server ----------
let base = values.url?.replace(/\/$/, "");
let wrangler;
async function startWrangler() {
  const started = performance.now();
  const child = spawn(join(root, "node_modules/.bin/wrangler"), [
    "dev", "--port", values.port, "--ip", "127.0.0.1",
    "--var", `BENCH_TOKEN:${token}`, "--persist-to", join(runDir, "wrangler"),
  ], { cwd: root, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, WRANGLER_SEND_METRICS: "false" } });
  const out = join(runDir, "wrangler.log");
  await new Promise((resolve, reject) => {
    const onData = (data) => {
      appendFileSync(out, data);
      if (data.toString().includes("Ready on")) resolve();
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", (d) => appendFileSync(out, d));
    child.once("exit", (code) => reject(new Error(`wrangler exited ${code}; see ${out}`)));
  });
  base = `http://127.0.0.1:${values.port}`;
  return { child, readyMs: performance.now() - started, stop: () => { try { process.kill(-child.pid, "SIGTERM"); } catch {} } };
}

const headers = () => ({ authorization: `Bearer ${token}`, "content-type": "application/json" });
async function req(path, { method = "GET", body } = {}) {
  const t0 = performance.now();
  const res = await fetch(base + path, { method, headers: headers(), body: body && JSON.stringify(body) });
  const ttfb = performance.now() - t0;
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: res.status, ttfb, total: performance.now() - t0, json, text };
}
async function ok(path, options) {
  const r = await req(path, options);
  if (r.status !== 200) throw new Error(`${path} -> ${r.status} ${r.text.slice(0, 300)}`);
  return r;
}

async function prompt(chatId, text, executorId, policy = "fail", rpcRetries = 0) {
  const t0 = performance.now();
  const res = await fetch(`${base}/chat/${chatId}/prompt`, {
    method: "POST", headers: headers(),
    body: JSON.stringify({ text, target: { kind: "device", id: executorId, policy, rpcRetries } }),
  });
  const ttfb = performance.now() - t0;
  const events = [];
  if (res.status !== 200) throw new Error(`prompt -> ${res.status} ${await res.text()}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const ct = performance.now() - t0;
      buffer += decoder.decode(value, { stream: true });
      let i;
      while ((i = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        if (line) events.push({ ...JSON.parse(line), ct });
      }
    }
  } catch (error) {
    events.push({ ev: "stream-error", message: String(error), ct: performance.now() - t0 });
  }
  const find = (pred) => events.find(pred);
  const firstAgent = find((e) => e.ev === "view" && (e.gen || e.kinds.includes("pi.assistant") || e.tools > 0));
  const settled = find((e) => e.ev === "settled");
  return {
    ttfb, firstAgent: firstAgent?.ct, settled: settled?.ct, status: settled?.status, final: settled?.final,
    error: find((e) => e.ev === "error" || e.ev === "stream-error"), tools: events.filter((e) => e.ev === "tool"), events,
  };
}

// ---------- daemons ----------
function spawnDaemon({ id, url = base, via, state, pingMs = 1000, pongTimeoutMs = 1000 }) {
  const spawnAt = performance.now();
  const spawnEpoch = performance.timeOrigin + spawnAt;
  const child = spawn(process.execPath, [
    join(root, "daemon/daemon.mjs"), "--url", url, "--id", id, "--token", token, "--workspace", workspace,
    "--state", state, "--ping-ms", String(pingMs), "--pong-timeout-ms", String(pongTimeoutMs),
    "--backoff-base-ms", "100", "--backoff-max-ms", "2000", ...(via ? ["--via", via] : []),
  ], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const listeners = new Set();
  child.on("message", (m) => { m.recv = performance.now(); for (const l of [...listeners]) l(m); });
  const d = {
    child, spawnAt, spawnEpoch,
    on: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
    next: (pred, timeout = 20_000) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => { off(); reject(new Error("daemon event timeout")); }, timeout);
      const off = d.on((m) => { if (pred(m)) { clearTimeout(timer); off(); resolve(m); } });
    }),
    exited: new Promise((resolve) => child.once("exit", resolve)),
    send: (command) => child.connected && child.send(command),
  };
  d.ready = d.next((m) => m.type === "ready");
  return d;
}

/** Restarts the daemon whenever it exits, like launchd/systemd would. Forwards events from whichever is current. */
function supervise(options) {
  const listeners = new Set();
  let current;
  let stopped = false;
  const start = () => {
    current = spawnDaemon(options);
    current.on((m) => { for (const l of [...listeners]) l(m); });
    current.child.once("exit", () => {
      if (stopped) return;
      for (const l of [...listeners]) l({ type: "exited", recv: performance.now() });
      start();
    });
    return current;
  };
  start();
  const sup = {
    get current() { return current; },
    on: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
    next: (pred, timeout = 20_000) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => { off(); reject(new Error("supervised event timeout")); }, timeout);
      const off = sup.on((m) => { if (pred(m)) { clearTimeout(timer); off(); resolve(m); } });
    }),
    stop: async () => { stopped = true; current.child.kill("SIGTERM"); await current.exited; },
  };
  return sup;
}

/** TCP proxy that can blackhole live connections: bytes stop flowing and the upstream is never closed (half-open). */
function startProxy(target) {
  const conns = new Set();
  const server = net.createServer((client) => {
    const upstream = net.connect(Number(target.port || (target.protocol === "https:" ? 443 : 80)), target.hostname);
    const c = { client, upstream, blackholed: false };
    conns.add(c);
    client.on("data", (d) => { if (!c.blackholed) upstream.write(d); });
    upstream.on("data", (d) => { if (!c.blackholed) client.write(d); });
    client.on("close", () => { if (!c.blackholed) upstream.destroy(); });
    upstream.on("close", () => { if (!c.blackholed) client.destroy(); });
    client.on("error", () => {});
    upstream.on("error", () => {});
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({
    via: `127.0.0.1:${server.address().port}`,
    blackholeAll() { for (const c of conns) if (!c.client.destroyed) c.blackholed = true; },
    close() { server.close(); for (const c of conns) { c.client.destroy(); c.upstream.destroy(); } },
  })));
}

const call = (executorId, policy = "fail", request = { op: "read_file", path: "hello.txt" }) =>
  req(`/executor/${executorId}/call`, { method: "POST", body: { req: request, policy } });

// ---------- the run ----------
const results = { meta: {}, metrics, derived: {}, t6: [], t6Summary: {}, t7: [] };
const cleanups = [];
try {
  results.meta = {
    run, label, hosted, base: hosted ? base : "wrangler dev (local workerd)", n: N, t6n: T6N,
    node: process.version, os: `${os.type()} ${os.release()} ${os.arch()}`, cpu: os.cpus()[0]?.model, cores: os.cpus().length,
    wrangler: JSON.parse(readFileSync(join(root, "node_modules/wrangler/package.json"), "utf8")).version,
    piDurable: JSON.parse(readFileSync(join(root, "node_modules/@earendil-works/pi-durable/package.json"), "utf8")).version,
    command: process.argv.slice(1).join(" ").replace(/(--token[ =])\S+/, "$1<redacted>"),
  };
  if (!hosted) {
    log(`starting wrangler dev on :${values.port} ...`);
    wrangler = await startWrangler();
    cleanups.push(() => wrangler.stop());
    log(`  wrangler ready in ${Math.round(wrangler.readyMs)} ms`);
  }
  // The very first request after the server came up: new isolate state in workerd is already loaded by wrangler, so
  // this is NOT a production isolate cold start. One sample only.
  {
    const first = await ok(`/chat/first-${run}/open`);
    results.derived.first_request_after_start_open_ms = Math.round(first.ttfb);
    log(`  first request after start (/open on new chat): ${Math.round(first.ttfb)} ms`);
  }

  const mainId = `main-${run}`;
  const main = supervise({ id: mainId, state: join(runDir, "daemon-main") });
  cleanups.push(() => main.stop());
  await main.next((m) => m.type === "ready");
  for (let i = 0; i < 5; i++) await call(mainId); // warm the executor path

  if (enabled("T1")) {
    log("T1 cold request into a new ChatDO id");
    const s = { worker: [], cold: [], warm: [], open: [] };
    for (let i = 0; i < 3; i++) { await req("/ping"); await ok(`/chat/warm-${run}/ping`); }
    for (let i = 0; i < N; i++) s.worker.push((await req("/ping")).ttfb);
    for (let i = 0; i < N; i++) s.cold.push((await ok(`/chat/t1-${run}-${i}/ping`)).ttfb);
    for (let i = 0; i < N; i++) s.warm.push((await ok(`/chat/warm-${run}/ping`)).ttfb);
    for (let i = 0; i < N; i++) s.open.push((await ok(`/chat/t1o-${run}-${i}/open`)).ttfb);
    record("T1.worker_only", "Worker /ping, no DO (baseline)", s.worker);
    record("T1.chatdo_cold_ttfb", "New ChatDO id, trivial fetch, to first byte", s.cold);
    record("T1.chatdo_warm_ttfb", "Same ChatDO, trivial fetch", s.warm);
    record("T1.chatdo_cold_open_harness", "New ChatDO id + Harness.open + root(), to first byte", s.open);
  }

  if (enabled("T2")) {
    log("T2 Pi session + first prompt (scripted model, no tools)");
    const cold = { ttfb: [], agent: [], done: [] };
    for (let i = 0; i < N; i++) {
      const r = await prompt(`t2-${run}-${i}`, "hello", mainId);
      if (r.status !== "done") throw new Error(`T2 prompt failed: ${JSON.stringify(r.error ?? r.events.at(-1))}`);
      cold.ttfb.push(r.ttfb); cold.agent.push(r.firstAgent); cold.done.push(r.settled);
    }
    record("T2.cold.ttfb", "New chat: request to first response byte", cold.ttfb);
    record("T2.cold.first_agent_event", "New chat: to first agent event (pi.live.generation)", cold.agent);
    record("T2.cold.turn_complete", "New chat: to submission settled (answer committed)", cold.done);
    const warm = { ttfb: [], agent: [], done: [] };
    const chat = `t2w-${run}`;
    for (let i = 0; i < 3; i++) await prompt(chat, "hello", mainId);
    for (let i = 0; i < N; i++) {
      const r = await prompt(chat, "hello", mainId);
      warm.ttfb.push(r.ttfb); warm.agent.push(r.firstAgent); warm.done.push(r.settled);
    }
    record("T2.warm.first_agent_event", "Existing chat: to first agent event", warm.agent);
    record("T2.warm.turn_complete", "Existing chat: to turn complete", warm.done);
  }

  if (enabled("T3")) {
    log("T3 tool round trip ChatDO -> ExecutorDO -> WS -> daemon -> back");
    const direct = { client: [], server: [], exec: [] };
    for (let i = 0; i < Math.max(100, N); i++) {
      const r = await call(mainId);
      if (!r.json?.ok) throw new Error(`direct call failed: ${r.text}`);
      direct.client.push(r.total); direct.server.push(r.json.serverMs); direct.exec.push(r.json.meta.execMs);
    }
    record("T3.direct.client_rtt", "Bench -> Worker -> ExecutorDO -> WS -> daemon -> back", direct.client);
    record("T3.direct.worker_rpc", "Worker-measured ExecutorDO.call() (DO clock, ms granularity)", direct.server);
    record("T3.direct.daemon_exec", "Daemon read_file execution", direct.exec);

    const chat = `t3-${run}`;
    for (let i = 0; i < 3; i++) await prompt(chat, "read 1 hello.txt", mainId);
    const hello = [];
    const one = [];
    const ten = [];
    const executorMs = [];
    const interTool = [];
    for (let i = 0; i < N; i++) hello.push((await prompt(chat, "hello", mainId)).settled);
    for (let i = 0; i < N; i++) {
      const r = await prompt(chat, "read 1 hello.txt", mainId);
      if (r.tools.length !== 1 || !r.tools[0].ok) throw new Error("read 1 failed");
      one.push(r.settled);
    }
    for (let i = 0; i < N; i++) {
      const r = await prompt(chat, "read 10 hello.txt", mainId);
      if (r.tools.length !== 10 || r.tools.some((t) => !t.ok)) throw new Error("read 10 failed");
      ten.push(r.settled);
      for (const t of r.tools) executorMs.push(t.executorMs);
      // DO clock: client chunk arrival coalesces lines, so client-side gaps understate the interval.
      for (let k = 1; k < r.tools.length; k++) interTool.push(r.tools[k].st - r.tools[k - 1].st);
    }
    record("T3.pi.turn_0_tools", "Warm chat turn, no tools (same chat as below)", hello);
    record("T3.pi.turn_1_tool", "Warm chat turn, 1 read_file", one);
    record("T3.pi.turn_10_tools", "Warm chat turn, 10 sequential read_file", ten);
    record("T3.pi.executor_call_in_chatdo", "ChatDO-observed Executor.call() (DO clock, ms granularity)", executorMs);
    record("T3.pi.tool_to_tool_interval", "DO-clock gap between consecutive tool completions (ms granularity)", interTool);
    const p50 = (k) => metrics[k].p50;
    results.derived.per_tool_call_ms_from_1 = Math.round((p50("T3.pi.turn_1_tool") - p50("T3.pi.turn_0_tools")) * 100) / 100;
    results.derived.per_tool_call_ms_from_10 = Math.round(((p50("T3.pi.turn_10_tools") - p50("T3.pi.turn_0_tools")) / 10) * 100) / 100;
    log(`  derived per-call cost: from 1-tool turn ${results.derived.per_tool_call_ms_from_1} ms, from 10-tool turn ${results.derived.per_tool_call_ms_from_10} ms`);
  }

  if (enabled("T4")) {
    log("T4 daemon spawn -> connected and ready");
    const s = { total: [], toProcess: [], boot: [], handshake: [], hello: [] };
    const id = `t4-${run}`;
    for (let i = 0; i < N; i++) {
      const d = spawnDaemon({ id, state: join(runDir, `daemon-t4`) });
      const m = await d.ready;
      s.total.push(m.recv - d.spawnAt);
      s.toProcess.push(m.timeOrigin - d.spawnEpoch);
      s.boot.push(m.bootMs);
      s.handshake.push(m.openMs - m.connectStartMs);
      s.hello.push(m.readyMs - m.openMs);
      d.child.kill("SIGTERM");
      await d.exited;
    }
    record("T4.spawn_to_ready", "spawn() to daemon ready (bench clock)", s.total);
    record("T4.breakdown.spawn_to_node_origin", "spawn() to Node's performance.timeOrigin", s.toProcess);
    record("T4.breakdown.node_boot_and_imports", "Node time origin to daemon module body", s.boot);
    record("T4.breakdown.ws_handshake", "WebSocket connect: TCP + upgrade via Worker auth + ExecutorDO", s.handshake);
    record("T4.breakdown.hello_to_ready", "hello -> ready round trip", s.hello);
  }

  if (enabled("T5")) {
    log("T5 reconnect after drop until next tool call succeeds");
    // a) client-side abrupt socket kill (ws.terminate(): no close frame)
    {
      const reconnect = [];
      const okQueued = [];
      const okPolling = [];
      const failedPolls = [];
      for (let i = 0; i < N; i++) {
        const t0 = performance.now();
        const ready = main.next((m) => m.type === "ready");
        main.current.send({ cmd: "drop" });
        const r = await call(mainId, "redeliver"); // queues in the ExecutorDO until a daemon says hello
        okQueued.push(performance.now() - t0);
        if (!r.json?.ok) throw new Error(`T5a queued call failed ${r.text}`);
        reconnect.push((await ready).recv - t0);
        await delay(50);
      }
      for (let i = 0; i < N; i++) {
        const t0 = performance.now();
        const ready = main.next((m) => m.type === "ready");
        main.current.send({ cmd: "drop" });
        let failures = 0;
        for (;;) {
          const r = await call(mainId, "fail");
          if (r.json?.ok) break;
          failures++;
          await delay(5);
        }
        okPolling.push(performance.now() - t0);
        failedPolls.push(failures);
        await ready;
        await delay(50);
      }
      record("T5a.socket_drop.to_reconnected", "Abrupt socket kill -> daemon ready again", reconnect);
      record("T5a.socket_drop.to_tool_ok_redeliver", "Abrupt socket kill -> queued call succeeds (redeliver)", okQueued);
      record("T5a.socket_drop.to_tool_ok_fail_polling", "Abrupt socket kill -> first OK when polling every 5 ms (fail)", okPolling);
      record("T5a.socket_drop.failed_calls_before_ok", "Calls that failed 'offline' during that gap (count)", failedPolls);
    }
    // b) daemon process SIGKILL; the supervisor restarts it at once
    {
      const toReady = [];
      const toOk = [];
      for (let i = 0; i < Math.min(N, 20); i++) {
        const t0 = performance.now();
        const ready = main.next((m) => m.type === "ready");
        main.current.child.kill("SIGKILL");
        const r = await call(mainId, "redeliver");
        toOk.push(performance.now() - t0);
        if (!r.json?.ok) throw new Error(`T5b call failed ${r.text}`);
        toReady.push((await ready).recv - t0);
        await delay(50);
      }
      record("T5b.process_kill.to_ready", "SIGKILL daemon -> restarted daemon ready", toReady);
      record("T5b.process_kill.to_tool_ok", "SIGKILL daemon -> queued call succeeds", toOk);
    }
    // c) server-side reset of the ExecutorDO (what a deploy or an eviction does to its sockets)
    {
      const toReady = [];
      const toOk = [];
      for (let i = 0; i < Math.min(N, 20); i++) {
        const t0 = performance.now();
        const ready = main.next((m) => m.type === "ready");
        await req(`/executor/${mainId}/kick`, { method: "POST" });
        const r = await call(mainId, "redeliver");
        toOk.push(performance.now() - t0);
        if (!r.json?.ok) throw new Error(`T5c call failed ${r.text}`);
        toReady.push((await ready).recv - t0);
        await delay(50);
      }
      record("T5c.executor_do_reset.to_ready", "ExecutorDO ctx.abort() -> daemon ready again", toReady);
      record("T5c.executor_do_reset.to_tool_ok", "ExecutorDO ctx.abort() -> queued call succeeds", toOk);
    }
    // d) half-open connection: packets silently dropped, nobody gets a close
    {
      const proxy = await startProxy(new URL(base));
      cleanups.push(() => proxy.close());
      const id = `bh-${run}`;
      const d = supervise({ id, via: proxy.via, state: join(runDir, "daemon-bh"), pingMs: 1000, pongTimeoutMs: 1000 });
      cleanups.push(() => d.stop());
      await d.next((m) => m.type === "ready");
      await call(id);
      const toReady = [];
      const toOk = [];
      for (let i = 0; i < Math.min(N, 10); i++) {
        const t0 = performance.now();
        const ready = d.next((m) => m.type === "ready");
        proxy.blackholeAll();
        const r = await call(id, "redeliver");
        toOk.push(performance.now() - t0);
        if (!r.json?.ok) throw new Error(`T5d call failed ${r.text}`);
        toReady.push((await ready).recv - t0);
        await delay(200);
      }
      await d.stop();
      record("T5d.half_open.to_ready", "Blackholed connection -> daemon ready (heartbeat 1s/1s)", toReady);
      record("T5d.half_open.to_tool_ok", "Blackholed connection -> queued call succeeds", toOk);
    }
  }

  if (enabled("T6")) {
    log("T6 tool call pending across a drop: lost, duplicated, or recovered?");
    const proxy = await startProxy(new URL(base));
    cleanups.push(() => proxy.close());
    const scenarios = {
      A_socket_drop: { via: "direct", act: (ctx) => ctx.sup.current.send({ cmd: "drop" }) },
      B_kill_before_effect: { via: "direct", act: (ctx) => ctx.sup.current.child.kill("SIGKILL") },
      B2_crash_after_effect: { via: "direct", crash: true, act: () => {} },
      C_chatdo_reset: { via: "direct", act: (ctx) => req(`/chat/${ctx.chat}/crash`, { method: "POST" }).catch(() => {}) },
      D_half_open: { via: "proxy", act: () => proxy.blackholeAll() },
      E_executordo_reset: { via: "direct", act: (ctx) => req(`/executor/${ctx.id}/kick`, { method: "POST" }).catch(() => {}) },
      // Same, with DeviceExecutor retrying the failed RPC under the same call ID (daemon journal dedups).
      E2_executordo_reset_rpc_retry: {
        via: "direct", rpcRetries: 3, act: (ctx) => req(`/executor/${ctx.id}/kick`, { method: "POST" }).catch(() => {}),
      },
    };
    const pick = values["t6-scenarios"]?.split(",");
    for (const [name, scenario] of Object.entries(scenarios)) {
      if (pick && !pick.some((prefix) => name.startsWith(`${prefix}_`))) continue;
      for (const policy of ["fail", "redeliver"]) {
        const id = `t6-${name}-${policy}-${run}`;
        const sup = supervise({
          id, via: scenario.via === "proxy" ? proxy.via : undefined, state: join(runDir, `daemon-${id}`), pingMs: 1000, pongTimeoutMs: 1000,
        });
        await sup.next((m) => m.type === "ready");
        for (let i = 0; i < T6N; i++) {
          const chat = `${id}-${i}`;
          const file = `t6/${name}-${policy}-${i}.txt`;
          const ctx = { sup, chat, id };
          const before = (await ok(`/executor/${id}/stats`)).json;
          let fired = false;
          const events = [];
          const off = sup.on((m) => {
            events.push(m.type);
            if (!fired && m.type === "exec-start" && m.op === "slow_append") { fired = true; scenario.act(ctx); }
          });
          const t0 = performance.now();
          let r = await prompt(chat, `append ${file} line-${i} 400${scenario.crash ? " crash" : ""}`, id, policy, scenario.rpcRetries ?? 0);
          let recoveredVia = "stream";
          if (r.status === undefined) {
            const w = await ok(`/chat/${chat}/wait`);
            r = { ...r, final: w.json.final, status: "done" };
            recoveredVia = "wait-after-chatdo-reset";
          }
          const ms = performance.now() - t0;
          off();
          // Let in-flight daemon work (400 ms append) and any late result land before counting.
          await delay(900);
          const path = join(workspace, file);
          const effects = existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).length : 0;
          let seen = [];
          try { seen = JSON.parse(r.final.replace(/^done /, "")); } catch {}
          const stats = (await ok(`/executor/${id}/stats`)).json;
          const lastOk = seen.length > 0 && !seen.at(-1).isError;
          const outcome = effects >= 2 ? `duplicated (${effects} effects)`
            : effects === 0 ? "lost: never executed, agent told it failed"
              : lastOk ? (seen.length === 1 ? "exactly once, success on first result" : "exactly once, after an error result + model retry")
                : "effect applied, but the agent was told it failed";
          const trial = {
            scenario: name, policy, i, effects, outcome, ms: Math.round(ms), recoveredVia,
            agentSaw: seen.map((x) => (x.isError ? `error: ${x.text}` : "ok")),
            sends: r.tools.map((t) => t.meta?.sends), dedup: r.tools.map((t) => t.meta?.dedup ?? false),
            orphanResults: stats.orphans - before.orphans, joinedPending: stats.joins - before.joins, daemonEvents: events,
          };
          results.t6.push(trial);
        }
        await sup.stop();
        const trials = results.t6.filter((t) => t.scenario === name && t.policy === policy);
        const counts = {};
        for (const t of trials) counts[t.outcome] = (counts[t.outcome] ?? 0) + 1;
        const times = trials.map((t) => t.ms).sort((a, b) => a - b);
        results.t6Summary[`${name}/${policy}`] = {
          outcomes: counts, p50_ms: times[Math.floor(times.length / 2)], max_ms: times.at(-1),
          example_agent_saw: trials[0]?.agentSaw, orphan_results: trials.reduce((a, t) => a + t.orphanResults, 0),
          joined_pending: trials.reduce((a, t) => a + t.joinedPending, 0),
          dedup_hits: trials.reduce((a, t) => a + t.daemonEvents.filter((e) => e === "dedup").length, 0),
        };
        log(`  ${`${name}/${policy}`.padEnd(32)} ${JSON.stringify(counts)} p50=${times[Math.floor(times.length / 2)]}ms`);
      }
    }
  }

  if (enabled("T7")) {
    log("T7 ExecutorDO hibernation and wake");
    const id = `hib-${run}`;
    const d = supervise({ id, state: join(runDir, "daemon-hib"), pingMs: 1000, pongTimeoutMs: 1000 });
    cleanups.push(() => d.stop());
    await d.next((m) => m.type === "ready");
    const probe = async () => {
      const p = d.next((m) => m.type === "probe");
      d.current.send({ cmd: "probe" });
      return p;
    };
    const warm = [];
    const warmCall = [];
    for (let i = 0; i < N; i++) warm.push((await probe()).rttMs);
    for (let i = 0; i < N; i++) warmCall.push((await call(id)).total);
    record("T7.warm.ws_probe_rtt", "Daemon -> ExecutorDO -> daemon, DO in memory", warm);
    record("T7.warm.rpc_call_rtt", "Bench -> Worker -> ExecutorDO.call -> daemon -> back", warmCall);
    let last = await probe();
    for (const idle of values["t7-idle"].split(",").map(Number)) {
      for (let k = 0; k < Number(values["t7-n"]); k++) {
        for (const wakeBy of ["ws_message", "rpc_call"]) {
          await delay(idle * 1000);
          // Re-warm the bench's HTTP connection and the Worker isolate without touching the ExecutorDO, so the RPC
          // sample measures the DO wake, not an idle client keep-alive reconnect.
          if (wakeBy === "rpc_call") await req("/ping");
          const t0 = performance.now();
          let rtt;
          if (wakeBy === "ws_message") rtt = (await probe()).rttMs;
          else rtt = (await call(id)).total;
          const after = await probe();
          const hibernated = after.instance !== last.instance;
          results.t7.push({ idleS: idle, wakeBy, rttMs: Math.round(rtt * 100) / 100, hibernated, wakes: after.wakes, wallMs: Math.round(performance.now() - t0) });
          log(`  idle ${idle}s wake by ${wakeBy}: rtt ${rtt.toFixed(2)} ms, new instance (hibernated/evicted): ${hibernated}, constructions so far ${after.wakes}`);
          last = after;
        }
      }
    }
  }
} finally {
  for (const cleanup of cleanups.reverse()) { try { await cleanup(); } catch {} }
}

// ---------- report ----------
mkdirSync(join(root, "results"), { recursive: true });
const outBase = join(root, "results", `${label}-${run}`);
writeFileSync(`${outBase}.json`, JSON.stringify(results, null, 2));
writeFileSync(`${outBase}.raw.json`, JSON.stringify(raw));
console.log("\n| metric | what | n | p50 ms | p95 ms | max ms |\n|---|---|---|---|---|---|");
for (const [key, m] of Object.entries(metrics)) console.log(`| ${key} | ${m.desc} | ${m.n} | ${m.p50} | ${m.p95} | ${m.max} |`);
console.log("\nderived:", JSON.stringify(results.derived));
if (Object.keys(results.t6Summary).length) console.log("\nT6:", JSON.stringify(results.t6Summary, null, 2));
console.log(`\nwrote ${outBase}.json`);
process.exit(0);
