#!/usr/bin/env node
// Tunnel-transport bench: compares, in ONE session against ONE Worker, the two device transports behind `Executor`:
//   ws     : Worker/ChatDO -> ExecutorDO -> outbound WebSocket -> daemon/daemon.mjs
//   tunnel : Worker/ChatDO -> TunnelExecutor -> (VPC binding -> cloudflared) -> daemon/http-daemon.mjs
//
// Local (default): spawns `wrangler dev` with TUNNEL_TARGET pointing straight at the HTTP daemon over plain HTTP. There
// is no cloudflared locally, so the "connector" that gets started/killed is the HTTP daemon process itself.
// Hosted (scripts/tunnel-hosted.sh): --url/--token/--tunnel-secret-file/--cloudflared-token-file; the connector is a
// local cloudflared process run with the tunnel token from a file.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { createClient, createRecorder, root, spawnNode, startWrangler } from "./lib.mjs";

const { values } = parseArgs({ options: {
  url: { type: "string" },
  token: { type: "string", default: process.env.BENCH_TOKEN },
  port: { type: "string", default: "8799" },
  "http-port": { type: "string", default: "7777" },
  "tunnel-secret-file": { type: "string" },
  "cloudflared-token-file": { type: "string" },
  "cloudflared-bin": { type: "string", default: "cloudflared" },
  "metrics-port": { type: "string", default: "20241" },
  n: { type: "string", default: "30" },
  "direct-n": { type: "string", default: "100" },
  "restart-n": { type: "string", default: "10" },
  "outage-ms": { type: "string", default: "5000" },
  "x6-n": { type: "string", default: "5" },
  label: { type: "string" },
} });

const N = Number(values.n);
const hosted = !!values.url;
const withCloudflared = !!values["cloudflared-token-file"];
const label = values.label ?? (hosted ? "hosted" : "local");
const run = new Date().toISOString().replace(/[:.]/g, "-");
const runDir = join(root, ".state", `tunnel-run-${run}`);
mkdirSync(runDir, { recursive: true });
const logFile = join(runDir, "bench.log");
const log = (...parts) => {
  const line = parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ");
  console.log(line);
  appendFileSync(logFile, line + "\n");
};
const { metrics, raw, record } = createRecorder(log);
const token = values.token ?? randomBytes(16).toString("hex");

let secretFile = values["tunnel-secret-file"];
if (!secretFile) {
  if (hosted) throw new Error("--tunnel-secret-file is required with --url (it must match the Worker's TUNNEL_SECRET).");
  secretFile = join(runDir, "tunnel-secret");
  writeFileSync(secretFile, randomBytes(24).toString("hex"), { mode: 0o600 });
}
const httpPort = Number(values["http-port"]);
const results = { meta: {}, metrics, derived: {}, failures: {}, x6: [], x6Summary: {} };
const cleanups = [];
const sleep = delay;

// ---------- processes ----------
const httpState = join(runDir, "http-daemon-state");
const workspaces = new Set();
let httpDaemon;
async function startHttpDaemon() {
  httpDaemon = spawnNode(join(root, "daemon/http-daemon.mjs"), ["--port", String(httpPort), "--secret-file", secretFile, "--state", httpState]);
  const ready = await httpDaemon.ready;
  workspaces.add(ready.workspace);
  return ready;
}
async function killHttpDaemon() {
  if (httpDaemon.child.exitCode === null && httpDaemon.child.signalCode === null) {
    httpDaemon.child.kill("SIGKILL");
    await httpDaemon.exited;
  }
}

let cloudflared;
const cfLog = join(runDir, "cloudflared.log"); // cloudflared never logs the token; keep the log out of results/
async function startCloudflared({ waitAll = false } = {}) {
  const t0 = performance.now();
  const child = spawn(values["cloudflared-bin"], [
    "tunnel", "--no-autoupdate", "--metrics", `127.0.0.1:${values["metrics-port"]}`, "run", "--token-file", values["cloudflared-token-file"],
  ], { stdio: ["ignore", "ignore", "pipe"] });
  child.stderr.on("data", (d) => appendFileSync(cfLog, d));
  const exited = new Promise((resolve) => child.once("exit", resolve));
  cloudflared = { child, exited };
  let readyMs;
  let allMs;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`cloudflared exited ${child.exitCode}; see ${cfLog}`);
    const r = await fetch(`http://127.0.0.1:${values["metrics-port"]}/ready`).catch(() => null);
    if (r?.status === 200) {
      const body = await r.json().catch(() => ({}));
      readyMs ??= performance.now() - t0;
      if (!waitAll || (body.readyConnections ?? 0) >= 4) { allMs = waitAll ? performance.now() - t0 : undefined; break; }
    }
    if (performance.now() - t0 > 30_000) break;
    await sleep(25);
  }
  return { t0, readyMs, allMs };
}
async function killCloudflared() {
  if (cloudflared && cloudflared.child.exitCode === null && cloudflared.child.signalCode === null) {
    cloudflared.child.kill("SIGKILL");
    await cloudflared.exited;
  }
}

// The thing between the Worker and the executor that we start, kill, and restart.
const connector = withCloudflared
  ? { name: "cloudflared", start: (o) => startCloudflared(o), kill: killCloudflared }
  : { name: "http-daemon (local: no cloudflared)", start: async () => { const t0 = performance.now(); await startHttpDaemon(); return { t0, readyMs: performance.now() - t0 }; }, kill: killHttpDaemon };

const wsId = `ws-${run}`;
const wsWorkspace = mkdtempSync(join(os.tmpdir(), "neander-bench-ws-"));
writeFileSync(join(wsWorkspace, "hello.txt"), "hello from the device workspace\n");
let wsDaemon;
let base = values.url?.replace(/\/$/, "");
function startWsDaemon() {
  wsDaemon = spawnNode(join(root, "daemon/daemon.mjs"), [
    "--url", base, "--id", wsId, "--token", token, "--workspace", wsWorkspace, "--state", join(runDir, "ws-daemon-state"),
    "--ping-ms", "15000", "--pong-timeout-ms", "5000", "--backoff-base-ms", "100", "--backoff-max-ms", "2000",
  ]);
  return wsDaemon;
}
async function killWsDaemon() {
  if (wsDaemon.child.exitCode === null && wsDaemon.child.signalCode === null) { wsDaemon.child.kill("SIGKILL"); await wsDaemon.exited; }
}

// ---------- main ----------
try {
  results.meta = {
    run, label, hosted, withCloudflared, connector: connector.name, base: hosted ? base : "wrangler dev (local workerd)",
    node: process.version, os: `${os.type()} ${os.release()} ${os.arch()}`, cpu: os.cpus()[0]?.model,
    command: process.argv.slice(1).join(" ").replace(/(--token[ =])\S+/, "$1<redacted>"),
  };
  await startHttpDaemon(); // the executor always runs on this machine; cloudflared fronts it when hosted
  if (!hosted) {
    log(`starting wrangler dev on :${values.port} (TUNNEL_TARGET -> 127.0.0.1:${httpPort}, plain HTTP)`);
    const wrangler = await startWrangler({
      port: values.port, runDir,
      vars: { BENCH_TOKEN: token, TUNNEL_TARGET: `http://127.0.0.1:${httpPort}`, TUNNEL_SECRET: readFileSync(secretFile, "utf8").trim() },
    });
    cleanups.push(() => wrangler.stop());
    base = `http://127.0.0.1:${values.port}`;
  } else {
    const trace = await fetch(`${base}/cdn-cgi/trace`).then((r) => r.text()).catch(() => "");
    results.meta.edge = Object.fromEntries(trace.split("\n").filter((l) => /^(colo|loc|http|tls)=/.test(l)).map((l) => l.split("=")));
    log("edge:", results.meta.edge);
  }
  cleanups.push(() => killHttpDaemon());
  const { req, prompt } = createClient(base, token);
  const call = (transport, extra = {}) => req(`/executor/${wsId}/call`, {
    method: "POST", body: { req: { op: "read_file", path: "hello.txt" }, transport, policy: "fail", ...extra },
  });
  async function untilOk(transport, failures, timeoutMs = 60_000) {
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      if (performance.now() > deadline) throw new Error(`${transport}: no successful call within ${timeoutMs} ms`);
      const r = await call(transport);
      if (r.json?.ok) return r;
      failures?.push({ ms: Math.round(r.total), status: r.status, output: String(r.json?.output ?? r.text).slice(0, 160) });
      await sleep(100);
    }
  }

  if (withCloudflared) {
    log("X3 cloudflared start -> tunnel ready -> first OK call (first start)");
    const first = await connector.start({ waitAll: true });
    const ok = await untilOk("tunnel");
    log(`  first start: ready ${Math.round(first.readyMs)} ms, 4 connections ${Math.round(first.allMs ?? NaN)} ms, first OK ${Math.round(performance.now() - first.t0)} ms (call ${Math.round(ok.total)} ms)`);
    results.derived.cloudflared_first_start = { readyMs: first.readyMs, allConnectionsMs: first.allMs };
  }
  startWsDaemon();
  await wsDaemon.ready;
  cleanups.push(() => killWsDaemon());
  for (let i = 0; i < 5; i++) { await untilOk("ws"); await untilOk("tunnel"); }

  // X1: direct per-call round trip, interleaved so both transports see the same conditions.
  log("X1 direct per-call round trip (interleaved)");
  {
    const s = { ws: [], tunnel: [], wsServer: [], tunnelServer: [] };
    for (let i = 0; i < Number(values["direct-n"]); i++) {
      for (const transport of i % 2 ? ["ws", "tunnel"] : ["tunnel", "ws"]) {
        const r = await call(transport);
        if (!r.json?.ok) throw new Error(`${transport} call failed: ${r.text}`);
        s[transport].push(r.total);
        s[`${transport}Server`].push(r.json.serverMs);
      }
    }
    record("X1.ws.client_rtt", "bench -> Worker -> ExecutorDO -> WS -> daemon -> back", s.ws);
    record("X1.tunnel.client_rtt", "bench -> Worker -> TunnelExecutor -> HTTP daemon -> back", s.tunnel);
    record("X1.ws.worker_side", "Worker-measured executor call, ws (ms granularity)", s.wsServer);
    record("X1.tunnel.worker_side", "Worker-measured executor call, tunnel (ms granularity)", s.tunnelServer);
  }

  // X2: inside Pi.
  log("X2 Pi turns per transport");
  for (const transport of ["ws", "tunnel"]) {
    const target = transport === "ws" ? { kind: "device", id: wsId, policy: "fail" } : { kind: "tunnel", id: wsId };
    const chat = `x2-${transport}-${run}`;
    for (let i = 0; i < 3; i++) await prompt(chat, "read 1 hello.txt", target);
    const zero = [];
    const one = [];
    const ten = [];
    const exec = [];
    for (let i = 0; i < N; i++) zero.push((await prompt(chat, "hello", target)).settled);
    for (let i = 0; i < N; i++) {
      const r = await prompt(chat, "read 1 hello.txt", target);
      if (r.tools.length !== 1 || !r.tools[0].ok) throw new Error(`${transport} read 1 failed ${JSON.stringify(r.tools)}`);
      one.push(r.settled);
    }
    for (let i = 0; i < N; i++) {
      const r = await prompt(chat, "read 10 hello.txt", target);
      if (r.tools.length !== 10 || r.tools.some((t) => !t.ok)) throw new Error(`${transport} read 10 failed`);
      ten.push(r.settled);
      for (const t of r.tools) exec.push(t.executorMs);
    }
    record(`X2.${transport}.turn_0_tools`, "warm turn, no tools", zero);
    record(`X2.${transport}.turn_1_tool`, "warm turn, 1 read_file", one);
    record(`X2.${transport}.turn_10_tools`, "warm turn, 10 read_file", ten);
    record(`X2.${transport}.executor_call_in_chatdo`, "ChatDO-observed Executor.call() (DO clock)", exec);
    const p50 = (k) => metrics[`X2.${transport}.${k}`].p50;
    results.derived[`${transport}_per_tool_call_ms_from_10`] = Math.round(((p50("turn_10_tools") - p50("turn_0_tools")) / 10) * 100) / 100;
    log(`  derived per-call cost (${transport}): ${results.derived[`${transport}_per_tool_call_ms_from_10`]} ms`);
  }

  // X3-X5: connector start, kill+restart, outage. Same for the WS daemon, same session.
  const restartN = Number(values["restart-n"]);
  const outageMs = Number(values["outage-ms"]);
  async function lifecycle(name, kill, start, transport) {
    const startReady = [];
    const startOk = [];
    const restartOk = [];
    const outageAfterRestart = [];
    const failures = [];
    for (let i = 0; i < restartN; i++) {
      await kill();
      await sleep(1000);
      const t0 = performance.now();
      const s = await start();
      startReady.push(s.readyMs);
      await untilOk(transport);
      startOk.push(performance.now() - t0);
    }
    for (let i = 0; i < restartN; i++) {
      const t0 = performance.now();
      await kill();
      await start();
      await untilOk(transport, failures);
      restartOk.push(performance.now() - t0);
    }
    for (let i = 0; i < Math.min(restartN, 5); i++) {
      await kill();
      const downUntil = performance.now() + outageMs;
      while (performance.now() < downUntil) {
        const r = await call(transport);
        failures.push({ ms: Math.round(r.total), status: r.status, output: String(r.json?.output ?? r.text).slice(0, 160), during: "outage" });
        await sleep(250);
      }
      const t0 = performance.now();
      await start();
      await untilOk(transport);
      outageAfterRestart.push(performance.now() - t0);
    }
    record(`${name}.start_to_ready`, "process spawn -> ready (cloudflared: metrics /ready; daemon: hello/ready or listening)", startReady);
    record(`${name}.start_to_first_ok`, "process spawn -> first OK call through the Worker", startOk);
    record(`${name}.kill_restart_to_first_ok`, "SIGKILL, restart at once -> first OK call", restartOk);
    record(`${name}.outage_restart_to_first_ok`, `after ${outageMs} ms down: restart -> first OK call`, outageAfterRestart);
    record(`${name}.failed_call_latency`, "latency of calls that failed while down (how fast 'down' is reported)", failures.map((f) => f.ms));
    const kinds = {};
    for (const f of failures) kinds[`${f.status} ${f.output.slice(0, 90)}`] = (kinds[`${f.status} ${f.output.slice(0, 90)}`] ?? 0) + 1;
    results.failures[name] = kinds;
  }
  log(`X3-X5 ${connector.name}: start, kill+restart, ${outageMs} ms outage`);
  await lifecycle("X345.tunnel", connector.kill, () => connector.start(), "tunnel");
  log(`W3-W5 ws daemon: start, kill+restart, ${outageMs} ms outage`);
  await lifecycle("W345.ws", killWsDaemon, async () => {
    const t0 = performance.now();
    await startWsDaemon().ready;
    return { readyMs: performance.now() - t0 };
  }, "ws");

  // X6: a tunnel call in flight when the connector dies.
  log("X6 tunnel call in flight when the connector is killed (restarted after 1 s)");
  for (const retries of [0, 6]) {
    for (let i = 0; i < Number(values["x6-n"]); i++) {
      const file = `t6/x6-r${retries}-${i}.txt`;
      let fired = false;
      const watch = () => httpDaemon.on((m) => {
        if (!fired && m.type === "exec-start" && m.op === "slow_append") {
          fired = true;
          void (async () => { await connector.kill(); await sleep(1000); await connector.start(); })();
        }
      });
      const off = watch();
      const t0 = performance.now();
      const r = await prompt(`x6-r${retries}-${i}-${run}`, `append ${file} line-${i} 400`, { kind: "tunnel", id: wsId, rpcRetries: retries });
      const ms = performance.now() - t0;
      off();
      await sleep(1500);
      await untilOk("tunnel");
      let effects = 0;
      for (const ws of workspaces) {
        const path = join(ws, file);
        if (existsSync(path)) effects += readFileSync(path, "utf8").split("\n").filter(Boolean).length;
      }
      let seen = [];
      try { seen = JSON.parse(r.final.replace(/^done /, "")); } catch {}
      const lastOk = seen.length > 0 && !seen.at(-1).isError;
      const outcome = effects >= 2 ? `duplicated (${effects} effects)`
        : effects === 0 ? "lost: never executed"
          : lastOk ? (seen.length === 1 ? "exactly once, success on first result" : "exactly once, after an error result + model retry")
            : "effect applied, but the agent was told it failed";
      results.x6.push({ retries, i, effects, outcome, ms: Math.round(ms), agentSaw: seen.map((x) => (x.isError ? `error: ${x.text}` : "ok")), sends: r.tools.map((t) => t.meta?.sends), dedup: r.tools.map((t) => t.meta?.dedup ?? false) });
    }
    const trials = results.x6.filter((t) => t.retries === retries);
    const counts = {};
    for (const t of trials) counts[t.outcome] = (counts[t.outcome] ?? 0) + 1;
    results.x6Summary[`rpcRetries=${retries}`] = { outcomes: counts, p50_ms: trials.map((t) => t.ms).sort((a, b) => a - b)[Math.floor(trials.length / 2)], example_agent_saw: trials[0]?.agentSaw };
    log(`  rpcRetries=${retries}: ${JSON.stringify(counts)}`);
  }
} finally {
  await killCloudflared().catch(() => {});
  for (const cleanup of cleanups.reverse()) { try { await cleanup(); } catch {} }
}

mkdirSync(join(root, "results"), { recursive: true });
const outBase = join(root, "results", `tunnel-${label}-${run}`);
writeFileSync(`${outBase}.json`, JSON.stringify(results, null, 2));
writeFileSync(`${outBase}.raw.json`, JSON.stringify(raw));
console.log("\n| metric | what | n | p50 ms | p95 ms | max ms |\n|---|---|---|---|---|---|");
for (const [key, m] of Object.entries(metrics)) console.log(`| ${key} | ${m.desc} | ${m.n} | ${m.p50} | ${m.p95} | ${m.max} |`);
console.log("\nderived:", JSON.stringify(results.derived));
console.log("failures while down:", JSON.stringify(results.failures, null, 2));
console.log("X6:", JSON.stringify(results.x6Summary, null, 2));
console.log(`\nwrote ${outBase}.json`);
process.exit(0);
