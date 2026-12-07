#!/usr/bin/env node
// Hosted real-model latency run (see RESULTS.md, "Hosted real-model run"). Runs against an already-deployed Worker; it
// never deploys anything itself (scripts/bench-realmodel-hosted.sh does, and tears down).
//
//   BENCH_TOKEN=... node bench/realmodel-bench.mjs --url https://... --key-stdin < (one line: the Anthropic key)
//
// Questions: new-chat latency with a real model (arm A cold, arm B spare after short and long idle) per locationHint,
// direct-call controls (laptop -> provider, DO -> provider), tool RTT per hint, ingress and egress colos.
// The model key is read from stdin only (never argv, env, logs or results); results are scrubbed of it and of the
// bench token before they are written.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import diagnostics from "node:diagnostics_channel";
import os from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { createRequire } from "node:module";
import { percentile, root, spawnNode } from "./lib.mjs";

const { values } = parseArgs({ options: {
  url: { type: "string" },
  "key-stdin": { type: "boolean", default: false },
  n: { type: "string", default: "30" }, // rounds: samples per hint for arm A and arm B-short
  "long-n": { type: "string", default: "30" }, // long-idle spares per hint
  "long-idle-s": { type: "string", default: "600" },
  "short-idle-s": { type: "string", default: "5" },
  hints: { type: "string", default: "none,apac,weur,enam" },
  "t3-n": { type: "string", default: "10" }, // "read 10" turns per hint
  only: { type: "string" }, // e.g. "verify" to stop after the model check
  label: { type: "string", default: "hosted-realmodel" },
} });

const base = values.url?.replace(/\/$/, "");
if (!base) throw new Error("--url is required");
const token = process.env.BENCH_TOKEN;
if (!token) throw new Error("BENCH_TOKEN env is required");
let apiKey = "";
if (values["key-stdin"]) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  apiKey = Buffer.concat(chunks).toString("utf8").trim();
}
const N = Number(values.n);
const LONG_N = Number(values["long-n"]);
const LONG_IDLE_MS = Number(values["long-idle-s"]) * 1000;
const SHORT_IDLE_MS = Number(values["short-idle-s"]) * 1000;
const HINTS = values.hints.split(",");
const T3_N = Number(values["t3-n"]);
const PROMPT = "Reply with the single word: ok";

const run = new Date().toISOString().replace(/[:.]/g, "-");
const runDir = join(root, ".state", `realmodel-${run}`);
const workspace = join(runDir, "workspace");
mkdirSync(workspace, { recursive: true });
writeFileSync(join(workspace, "hello.txt"), "hello from the device workspace\n");
const resultsDir = join(root, "results");
const stem = join(resultsDir, `${values.label}-${run}`);

function scrub(text) {
  let out = text;
  for (const secret of [apiKey, token]) if (secret && secret.length >= 8) out = out.split(secret).join("<redacted>");
  return out;
}
const log = (...parts) => {
  const line = scrub(parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" "));
  console.log(line);
  appendFileSync(`${stem}.log`, line + "\n");
};

// ---------- HTTP: undici with long keep-alive, so idle gaps don't force new TLS handshakes (a browser keeps its
// connection to the edge; so would a local agent to the provider). New connections are counted per request.
const require = createRequire(join(root, "node_modules/.pnpm/undici@7.30.2/node_modules/undici/index.js"));
const undici = require("undici");
const dispatcher = new undici.Agent({ keepAliveTimeout: 900_000, keepAliveMaxTimeout: 900_000, connections: 8 });
let connects = 0;
diagnostics.subscribe("undici:client:connected", () => void connects++);
const ufetch = (url, init = {}) => undici.fetch(url, { ...init, dispatcher });

const benchHeaders = { authorization: `Bearer ${token}`, "content-type": "application/json" };
async function req(path, { method = "GET", body } = {}) {
  const t0 = performance.now();
  const c0 = connects;
  const res = await ufetch(base + path, { method, headers: benchHeaders, body: body && JSON.stringify(body) });
  const ttfb = performance.now() - t0;
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: res.status, ttfb, total: performance.now() - t0, json, text, newConn: connects > c0 };
}
async function ok(path, options) {
  const r = await req(path, options);
  if (r.status !== 200) throw new Error(`${path} -> ${r.status} ${r.text.slice(0, 300)}`);
  return r;
}
const q = (hint, extra = {}) => {
  const params = new URLSearchParams(extra);
  if (hint && hint !== "none") params.set("hint", hint);
  const s = params.toString();
  return s ? `?${s}` : "";
};

/** Prompt a chat over the NDJSON stream. Client times (ct) are bench performance.now() deltas at chunk arrival. */
async function prompt(chatId, hint, { text = PROMPT, model = "real", target = { kind: "device", id: "none", policy: "fail" } } = {}) {
  const t0 = performance.now();
  const c0 = connects;
  const res = await ufetch(`${base}/chat/${chatId}/prompt${q(hint)}`, {
    method: "POST", headers: benchHeaders, body: JSON.stringify({ text, target, model }),
  });
  const ttfb = performance.now() - t0;
  if (res.status !== 200) throw new Error(`prompt ${chatId} -> ${res.status} ${await res.text()}`);
  const events = [];
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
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
  const find = (pred) => events.find(pred);
  const llm = (phase) => find((e) => e.ev === "llm" && e.phase === phase);
  const settled = find((e) => e.ev === "settled");
  return {
    ttfb, newConn: connects > c0,
    receipt: find((e) => e.ev === "submitted")?.ct,
    receiptSt: find((e) => e.ev === "submitted")?.st,
    firstText: find((e) => e.ev === "text")?.ct,
    firstTextSt: find((e) => e.ev === "text")?.st,
    textVia: find((e) => e.ev === "text")?.via,
    settled: settled?.ct, status: settled?.status, final: settled?.final,
    llmPayloadSt: llm("payload")?.dst, llmHeadersSt: llm("headers")?.dst, llmFirstTextSt: llm("first_text")?.dst,
    llmStatus: llm("headers")?.status,
    fresh: find((e) => e.ev === "start")?.fresh,
    error: find((e) => e.ev === "error")?.message,
    tools: events.filter((e) => e.ev === "tool"),
  };
}

/** Laptop -> provider control: same body the harness sent, raw streaming fetch, time to first text delta. */
async function laptopDirect(payload) {
  const { betas, ...rest } = payload;
  const headers = { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" };
  if (betas?.length) headers["anthropic-beta"] = betas.join(",");
  const t0 = performance.now();
  const c0 = connects;
  const res = await ufetch("https://api.anthropic.com/v1/messages?beta=true", {
    method: "POST", headers, body: JSON.stringify({ ...rest, stream: true }),
  });
  const headersMs = performance.now() - t0;
  if (!res.ok) return { ok: false, status: res.status, error: (await res.text()).slice(0, 300) };
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let firstTextMs;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let i;
    while ((i = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, i).trim();
      buffer = buffer.slice(i + 1);
      if (!line.startsWith("data:")) continue;
      let event;
      try { event = JSON.parse(line.slice(5)); } catch { continue; }
      if (event.type === "content_block_delta" && event.delta?.type === "text_delta" && event.delta.text) {
        firstTextMs ??= performance.now() - t0;
        text += event.delta.text;
      }
    }
  }
  return { ok: true, status: res.status, headersMs, firstTextMs, totalMs: performance.now() - t0, text, newConn: connects > c0 };
}

async function clientTrace() {
  const r = await ufetch(`${base}/cdn-cgi/trace`);
  const out = {};
  for (const line of (await r.text()).split("\n")) {
    const [k, v] = line.split("=");
    if (["colo", "loc", "http", "tls"].includes(k)) out[k] = v;
  }
  return out;
}
async function providerTrace() {
  // Which Cloudflare colo the laptop reaches for the provider host, if the provider is behind Cloudflare.
  try {
    const r = await ufetch("https://api.anthropic.com/cdn-cgi/trace");
    if (!r.ok) return { status: r.status };
    const out = {};
    for (const line of (await r.text()).split("\n")) {
      const [k, v] = line.split("=");
      if (["colo", "loc"].includes(k)) out[k] = v;
    }
    return out;
  } catch (error) {
    return { error: String(error) };
  }
}

// ---------- recording ----------
const samples = []; // one object per measured prompt / control
const shuffle = (a) => { const b = [...a]; for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; } return b; };
const r2 = (x) => Math.round(x * 10) / 10;
function stats(xs) {
  const s = xs.filter(Number.isFinite).sort((a, b) => a - b);
  if (!s.length) return { n: 0 };
  return { n: s.length, p50: r2(percentile(s, 50)), p95: r2(percentile(s, 95)), min: r2(s[0]), max: r2(s.at(-1)), mean: r2(s.reduce((a, b) => a + b, 0) / s.length) };
}

let payload;
async function where(kind, id, hint) {
  const r = await req(`/${kind}/${id}/where${q(hint)}`);
  return r.json?.colo;
}

async function armPrompt(arm, hint, chatId, extra = {}) {
  const r = await prompt(chatId, hint);
  const ok = r.status === "done" && r.firstText !== undefined;
  const sample = {
    kind: "arm", arm, hint, chatId, ok, ...extra,
    ttfb: r2(r.ttfb), receipt: r.receipt && r2(r.receipt), firstText: r.firstText && r2(r.firstText), settled: r.settled && r2(r.settled),
    receiptSt: r.receiptSt, firstTextSt: r.firstTextSt, textVia: r.textVia,
    llmPayloadSt: r.llmPayloadSt, llmHeadersSt: r.llmHeadersSt, llmFirstTextSt: r.llmFirstTextSt, llmStatus: r.llmStatus,
    fresh: r.fresh, final: r.final, newConn: r.newConn, error: r.error, at: Date.now(),
  };
  sample.colo = await where("chat", chatId, hint);
  samples.push(sample);
  if (!ok) log(`  ! ${arm}/${hint} ${chatId} failed: ${r.status} ${r.error ?? ""} final=${JSON.stringify(r.final)}`);
  return sample;
}

async function doDirect(hint, chatId) {
  const r = await req(`/chat/${chatId}/direct${q(hint)}`, { method: "POST", body: { payload } });
  const s = { kind: "do_direct", hint, chatId, ok: !!r.json?.ok, status: r.json?.status, headersMs: r.json?.headersMs, firstTextMs: r.json?.firstTextMs, totalMs: r.json?.totalMs, text: r.json?.text, error: r.json?.error, at: Date.now() };
  samples.push(s);
  if (!s.ok) log(`  ! do_direct/${hint} failed: ${s.status} ${s.error}`);
  return s;
}
async function doLaptop(tag) {
  // A network error on the laptop's own path is recorded as a failed control, not a crash of the run.
  const r = await laptopDirect(payload).catch((error) => ({ ok: false, status: 0, error: String(error?.cause ?? error) }));
  const s = { kind: "laptop_direct", tag, ...r, headersMs: r2(r.headersMs ?? NaN), firstTextMs: r.firstTextMs && r2(r.firstTextMs), totalMs: r.totalMs && r2(r.totalMs), at: Date.now() };
  samples.push(s);
  if (!r.ok) log(`  ! laptop_direct failed: ${r.status} ${r.error}`);
  return s;
}

// ---------- the run ----------
const results = { meta: {}, traces: {}, summary: {}, t3: {} };
const children = [];
try {
  results.meta = {
    run, label: values.label, base, n: N, longN: LONG_N, longIdleMs: LONG_IDLE_MS, shortIdleMs: SHORT_IDLE_MS, hints: HINTS, t3n: T3_N,
    prompt: PROMPT, node: process.version, os: `${os.type()} ${os.release()} ${os.arch()}`, host: os.hostname(),
    piDurable: JSON.parse(readFileSync(join(root, "node_modules/@earendil-works/pi-durable/package.json"), "utf8")).version,
    command: scrub(process.argv.slice(1).join(" ")),
  };
  results.traces.client_start = await clientTrace();
  results.traces.provider_from_laptop = await providerTrace();
  log("client trace", results.traces.client_start, "provider host trace", results.traces.provider_from_laptop);

  if (values.only !== "t3") {
  // 1. Verify the model with one real request through the harness, then capture its exact payload.
  log("verify model");
  const verify = await prompt(`verify-${run}`, "none");
  log("  verify:", { status: verify.status, final: verify.final, llmStatus: verify.llmStatus, error: verify.error, firstText: verify.firstText });
  if (verify.status !== "done" || !verify.final) throw new Error(`model verification failed: ${verify.status} ${verify.error ?? ""}`);
  payload = (await ok(`/chat/verify-${run}/payload`)).json.payload;
  if (!payload) throw new Error("no payload captured");
  if (apiKey && JSON.stringify(payload).includes(apiKey)) throw new Error("payload unexpectedly contains the key");
  results.payload = payload;
  log("  payload:", { model: payload.model, max_tokens: payload.max_tokens, thinking: payload.thinking, betas: payload.betas, tools: payload.tools?.map((t) => t.name), systemChars: JSON.stringify(payload.system ?? "").length, messages: payload.messages?.length });
  const v2 = await doDirect("none", `verify-${run}`);
  const v3 = apiKey ? await doLaptop("verify") : undefined;
  log("  controls ok:", { do: v2.ok && v2.text, laptop: v3?.ok && v3.text });
  if (!v2.ok || (apiKey && !v3.ok)) throw new Error("direct control failed");
  if (values.only === "verify") throw new Error("stopping after verify (--only verify)");
  for (let i = 0; i < 2; i++) await doLaptop("warmup");
  samples.length = 0; // verify/warmup samples are not data

  // 2. Long-idle spares: opened now, prompted only after LONG_IDLE_MS, with no traffic to them in between.
  log(`open ${LONG_N} long-idle spares per hint`);
  const longQueue = [];
  for (let i = 0; i < LONG_N; i++) {
    for (const hint of shuffle(HINTS)) {
      const chatId = `bl-${hint}-${run}-${i}`;
      const r = await ok(`/chat/${chatId}/open${q(hint, { model: "real" })}`);
      longQueue.push({ hint, chatId, openedAt: performance.now(), openMs: r.ttfb });
    }
  }
  log(`  opened ${longQueue.length} in ${Math.round(performance.now() - longQueue[0].openedAt)} ms`);

  async function drainLong(budget) {
    let done = 0;
    while (longQueue.length && done < budget) {
      const next = longQueue[0];
      const idle = performance.now() - next.openedAt;
      if (idle < LONG_IDLE_MS) return done;
      longQueue.shift();
      await armPrompt("B_long", next.hint, next.chatId, { idleMs: Math.round(idle), openMs: r2(next.openMs) });
      done++;
    }
    return done;
  }

  // 3. Interleaved rounds: per hint, open a spare, run the cold arm (+ DO-direct control) while it idles, prompt the
  // spare at SHORT_IDLE_MS. Two laptop-direct controls per round. Long-idle spares are drained as they come due.
  for (let round = 0; round < N; round++) {
    const t = performance.now();
    await doLaptop(`r${round}a`);
    for (const [k, hint] of shuffle(HINTS).entries()) {
      const spareId = `bs-${hint}-${run}-${round}`;
      const open = await ok(`/chat/${spareId}/open${q(hint, { model: "real" })}`);
      const openedAt = performance.now();
      const coldId = `a-${hint}-${run}-${round}`;
      await armPrompt("A_cold", hint, coldId);
      await doDirect(hint, coldId);
      const wait = SHORT_IDLE_MS - (performance.now() - openedAt);
      if (wait > 0) await delay(wait);
      await armPrompt("B_short", hint, spareId, { idleMs: Math.round(performance.now() - openedAt), openMs: r2(open.ttfb) });
      if (k === 1) await doLaptop(`r${round}b`);
    }
    const roundsLeft = N - round;
    const drained = await drainLong(Math.ceil(longQueue.length / Math.max(1, roundsLeft - 0)));
    log(`round ${round + 1}/${N} ${Math.round((performance.now() - t) / 1000)} s, long drained ${drained}, left ${longQueue.length}`);
  }
  while (longQueue.length) {
    const wait = LONG_IDLE_MS - (performance.now() - longQueue[0].openedAt);
    if (wait > 0) { log(`waiting ${Math.round(wait / 1000)} s for long-idle spares`); await delay(wait); }
    await drainLong(longQueue.length);
  }
  results.traces.client_mid = await clientTrace();
  } // end of the real-model phases (skipped with --only t3)

  // 4. T3 per hint: scripted model, local daemon connected to a hinted ExecutorDO, ChatDO with the same hint.
  for (const hint of HINTS) {
    log(`T3 hint=${hint}`);
    const execId = `t3x-${hint}-${run}`;
    await ok(`/executor/${execId}/stats${q(hint)}`); // creates the ExecutorDO with the hint before the daemon dials in
    const daemon = spawnNode(join(root, "daemon/daemon.mjs"), [
      "--url", base, "--id", execId, "--workspace", workspace, "--state", join(runDir, `daemon-${hint}`),
      "--ping-ms", "1000", "--pong-timeout-ms", "1000", "--backoff-base-ms", "100", "--backoff-max-ms", "2000",
    ]);
    children.push(daemon);
    await daemon.ready;
    const execColo = await where("executor", execId, hint);
    const direct = { client: [], server: [] };
    for (let i = 0; i < 30; i++) {
      const r = await req(`/executor/${execId}/call`, { method: "POST", body: { req: { op: "read_file", path: "hello.txt" }, policy: "fail" } });
      if (!r.json?.ok) throw new Error(`direct call failed: ${r.text}`);
      direct.client.push(r.total); direct.server.push(r.json.serverMs);
    }
    const chatId = `t3c-${hint}-${run}`;
    const target = { kind: "device", id: execId, policy: "fail" };
    for (let i = 0; i < 3; i++) await prompt(chatId, hint, { text: "read 1 hello.txt", model: "scripted", target });
    const chatColo = await where("chat", chatId, hint);
    const executorMs = [];
    const gaps = [];
    const turns = [];
    for (let i = 0; i < T3_N; i++) {
      const r = await prompt(chatId, hint, { text: "read 10 hello.txt", model: "scripted", target });
      if (r.tools.length !== 10 || r.tools.some((x) => !x.ok)) throw new Error(`T3 read 10 failed (${hint})`);
      turns.push(r.settled);
      for (const x of r.tools) executorMs.push(x.executorMs);
      for (let k = 1; k < r.tools.length; k++) gaps.push(r.tools[k].st - r.tools[k - 1].st);
    }
    results.t3[hint] = {
      execColo, chatColo,
      direct_client_rtt: stats(direct.client), direct_worker_rpc: stats(direct.server),
      executor_call_in_chatdo: stats(executorMs), tool_to_tool_gap: stats(gaps), turn_10_tools: stats(turns),
      raw: { executorMs, gaps, turns, directClient: direct.client.map(r2), directServer: direct.server },
    };
    log(`  colos exec=${execColo} chat=${chatColo} executor.call p50=${results.t3[hint].executor_call_in_chatdo.p50} p95=${results.t3[hint].executor_call_in_chatdo.p95} gap p50=${results.t3[hint].tool_to_tool_gap.p50} direct rpc p50=${results.t3[hint].direct_worker_rpc.p50}`);
    daemon.send({ cmd: "exit" });
    daemon.child.kill("SIGTERM");
    await daemon.exited;
  }
  results.traces.client_end = await clientTrace();
} catch (error) {
  results.error = String(error?.stack ?? error);
  log("ERROR", results.error);
} finally {
  for (const c of children) try { c.child.kill("SIGKILL"); } catch {}
  // ---------- summary ----------
  const arms = ["A_cold", "B_short", "B_long"];
  const laptop = samples.filter((s) => s.kind === "laptop_direct" && s.ok);
  const lap = { ttft: stats(laptop.map((s) => s.firstTextMs)), headers: stats(laptop.map((s) => s.headersMs)), newConn: laptop.filter((s) => s.newConn).length };
  results.summary.laptop_direct = lap;
  results.summary.do_direct = {};
  results.summary.arms = {};
  results.summary.colos = {};
  for (const hint of HINTS) {
    const dd = samples.filter((s) => s.kind === "do_direct" && s.hint === hint && s.ok);
    results.summary.do_direct[hint] = { ttft: stats(dd.map((s) => s.firstTextMs)), headers: stats(dd.map((s) => s.headersMs)) };
    for (const arm of arms) {
      const xs = samples.filter((s) => s.kind === "arm" && s.arm === arm && s.hint === hint);
      const good = xs.filter((s) => s.ok);
      const ft = stats(good.map((s) => s.firstText));
      const cell = {
        n: good.length, failed: xs.length - good.length,
        receipt: stats(good.map((s) => s.receipt)), first_text: ft, settled: stats(good.map((s) => s.settled)),
        idle: arm === "A_cold" ? undefined : stats(good.map((s) => s.idleMs)),
        // our overhead vs the laptop's direct call: percentile differences (the gate metric)
        overhead_vs_laptop: { p50: r2(ft.p50 - lap.ttft.p50), p95: r2(ft.p95 - lap.ttft.p95) },
        // server-side decomposition (DO clock, ms granularity)
        do_submitted: stats(good.map((s) => s.receiptSt)),
        do_dispatch: stats(good.map((s) => s.llmPayloadSt)),
        do_provider_ttft: stats(good.map((s) => s.llmFirstTextSt - s.llmPayloadSt)),
        do_token_to_text_event: stats(good.map((s) => s.firstTextSt - s.llmFirstTextSt)),
        client_minus_do_text: stats(good.map((s) => s.firstText - s.firstTextSt)),
        text_via: Object.fromEntries(["partial", "entry"].map((v) => [v, good.filter((s) => s.textVia === v).length])),
        new_conn: good.filter((s) => s.newConn).length,
      };
      const ddTtft = results.summary.do_direct[hint].ttft;
      cell.overhead_vs_do_direct = { p50: r2(ft.p50 - ddTtft.p50), p95: r2(ft.p95 - ddTtft.p95) };
      results.summary.arms[`${arm}.${hint}`] = cell;
    }
    const colos = {};
    for (const s of samples.filter((s) => s.kind === "arm" && s.hint === hint)) colos[s.colo ?? "?"] = (colos[s.colo ?? "?"] ?? 0) + 1;
    results.summary.colos[hint] = colos;
  }
  // gate (b): spare worth it only if p95 first text improves by >= 200 ms vs cold, long idle included
  results.summary.spare_gain = {};
  for (const hint of HINTS) {
    const a = results.summary.arms[`A_cold.${hint}`]?.first_text;
    const bs = results.summary.arms[`B_short.${hint}`]?.first_text;
    const bl = results.summary.arms[`B_long.${hint}`]?.first_text;
    results.summary.spare_gain[hint] = {
      short: { p50: r2(a?.p50 - bs?.p50), p95: r2(a?.p95 - bs?.p95) },
      long: { p50: r2(a?.p50 - bl?.p50), p95: r2(a?.p95 - bl?.p95) },
    };
  }
  results.llm_requests = samples.filter((s) => s.kind !== "arm").length + samples.filter((s) => s.kind === "arm").length;
  writeFileSync(`${stem}.json`, scrub(JSON.stringify(results, null, 2)));
  writeFileSync(`${stem}.raw.json`, scrub(JSON.stringify(samples, null, 1)));
  log(`wrote ${stem}.json and .raw.json`);
  log(JSON.stringify(results.summary, null, 1));
  await dispatcher.close().catch(() => {});
  process.exit(results.error ? 1 : 0);
}
