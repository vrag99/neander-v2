// Shared helpers for bench/tunnel-bench.mjs (bench/bench.mjs predates this and keeps its own copies).
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const root = dirname(dirname(fileURLToPath(import.meta.url)));

export function percentile(sorted, p) {
  if (!sorted.length) return NaN;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

export function createRecorder(log) {
  const metrics = {};
  const raw = {};
  const r = (x) => Math.round(x * 100) / 100;
  function record(key, desc, samples) {
    const sorted = samples.filter(Number.isFinite).sort((a, b) => a - b);
    metrics[key] = {
      desc, n: sorted.length, p50: r(percentile(sorted, 50)), p95: r(percentile(sorted, 95)), max: r(sorted.at(-1)),
      min: r(sorted[0]), mean: r(sorted.reduce((a, b) => a + b, 0) / sorted.length),
    };
    raw[key] = samples;
    log(`  ${key.padEnd(40)} n=${String(sorted.length).padStart(3)} p50=${metrics[key].p50} p95=${metrics[key].p95} max=${metrics[key].max}`);
  }
  return { metrics, raw, record };
}

export function startWrangler({ port, runDir, vars }) {
  const started = performance.now();
  const args = ["dev", "--port", String(port), "--ip", "127.0.0.1", "--persist-to", join(runDir, "wrangler")];
  for (const [key, value] of Object.entries(vars)) args.push("--var", `${key}:${value}`);
  const child = spawn(join(root, "node_modules/.bin/wrangler"), args, {
    cwd: root, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
  });
  const out = join(runDir, "wrangler.log");
  return new Promise((resolve, reject) => {
    child.stdout.on("data", (data) => {
      appendFileSync(out, data);
      if (data.toString().includes("Ready on")) {
        resolve({ child, readyMs: performance.now() - started, stop: () => { try { process.kill(-child.pid, "SIGTERM"); } catch {} } });
      }
    });
    child.stderr.on("data", (d) => appendFileSync(out, d));
    child.once("exit", (code) => reject(new Error(`wrangler exited ${code}; see ${out}`)));
  });
}

export function createClient(base, token) {
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  async function req(path, { method = "GET", body } = {}) {
    const t0 = performance.now();
    try {
      const res = await fetch(base + path, { method, headers, body: body && JSON.stringify(body) });
      const ttfb = performance.now() - t0;
      const text = await res.text();
      let json;
      try { json = JSON.parse(text); } catch { json = undefined; }
      return { status: res.status, ttfb, total: performance.now() - t0, json, text };
    } catch (error) {
      return { status: 0, ttfb: NaN, total: performance.now() - t0, json: undefined, text: String(error) };
    }
  }
  async function prompt(chatId, text, target) {
    const t0 = performance.now();
    const res = await fetch(`${base}/chat/${chatId}/prompt`, { method: "POST", headers, body: JSON.stringify({ text, target }) });
    if (res.status !== 200) throw new Error(`prompt -> ${res.status} ${await res.text()}`);
    const events = [];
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
    const settled = events.find((e) => e.ev === "settled");
    return { settled: settled?.ct, status: settled?.status, final: settled?.final, tools: events.filter((e) => e.ev === "tool"), events };
  }
  return { req, prompt };
}

/** Spawn a Node script with an IPC channel; `next(pred)` resolves on the next matching IPC message. */
export function spawnNode(script, args) {
  const spawnAt = performance.now();
  const child = spawn(process.execPath, [script, ...args], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const listeners = new Set();
  child.on("message", (m) => { m.recv = performance.now(); for (const l of [...listeners]) l(m); });
  const handle = {
    child, spawnAt,
    on: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
    next: (pred, timeout = 20_000) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => { off(); reject(new Error(`${script}: event timeout`)); }, timeout);
      const off = handle.on((m) => { if (pred(m)) { clearTimeout(timer); off(); resolve(m); } });
    }),
    exited: new Promise((resolve) => child.once("exit", resolve)),
    send: (command) => child.connected && child.send(command),
  };
  handle.ready = handle.next((m) => m.type === "ready");
  return handle;
}

/** Restart-on-exit wrapper (launchd/systemd stand-in). `start()` must return a spawnNode-like handle. */
export function supervise(start, { autoRestart = true } = {}) {
  const listeners = new Set();
  let current;
  let stopped = false;
  const boot = () => {
    current = start();
    current.on?.((m) => { for (const l of [...listeners]) l(m); });
    current.child.once("exit", () => {
      for (const l of [...listeners]) l({ type: "exited", recv: performance.now() });
      if (!stopped && autoRestart) boot();
    });
  };
  boot();
  const sup = {
    get current() { return current; },
    restart: () => boot(),
    on: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
    next: (pred, timeout = 20_000) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => { off(); reject(new Error("supervised event timeout")); }, timeout);
      const off = sup.on((m) => { if (pred(m)) { clearTimeout(timer); off(); resolve(m); } });
    }),
    stop: async () => { stopped = true; if (current.child.exitCode === null) { current.child.kill("SIGTERM"); await current.exited; } },
  };
  return sup;
}
