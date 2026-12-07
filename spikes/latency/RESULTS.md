# Latency spike: Pi in a Durable Object, executor over a hibernatable WebSocket

**The main tables are local `wrangler dev` (workerd on one laptop) numbers, not production numbers.** Hosted numbers
(India → Cloudflare MRS) are in [Hosted results](#hosted-results-outbound-websocket). Real-model (Claude Haiku 5.5)
new-chat latency, spare vs cold, per-placement tool RTT and colos are in
[Hosted real-model run (2026-12-08)](#hosted-real-model-run-2026-12-08). The local runs used
loopback only. There was no TLS, no internet RTT, and no real edge placement. Durable Object storage was a local SQLite file
with no replication. Use them for relative costs ("what does pi-durable add per tool call", "what does a reconnect
cost beyond policy") and for failure *behavior*. Do not read them as user-visible latency. The section
[What moves in production](#what-moves-in-production-and-which-way) says which numbers will change and in which
direction. The local runs deployed nothing, created no tunnel, and did not run `cloudflared` against Cloudflare.

- Final run: `results/local-2026-12-03T17-00-07-860Z.json` (summary) and `.raw.json` (every sample).
- Earlier identical run (variance check): `results/local-2026-12-03T16-49-15-327Z.json`.
- T6-E/E2 (added later): `results/local-t6E-2026-12-03T17-34-22-739Z.json`; the first E attempt:
  `results/local-t6E-noretry-2026-12-03T17-15-41-870Z.json`.
- Environment: Apple M5 (10 cores), macOS (Darwin 27.0.0 arm64), Node v26.8.1, wrangler 4.169.1 (workerd 1.20261127.1),
  pi-durable / pi-ai / chord / pi-schema 1.6.1. N=30 unless stated.

## Results

Times are in ms, measured on the bench's `performance.now()` unless marked "DO clock". p50 / p95 / max over N.

### T1: cold request into a new ChatDO

| metric | n | p50 | p95 | max |
|---|---|---|---|---|
| Worker only, no DO (baseline for every row below) | 30 | 2.54 | 3.50 | 3.66 |
| New ChatDO id, trivial `fetch`, to first byte | 30 | **4.92** | 6.91 | 17.94 |
| Same ChatDO, warm, trivial `fetch` | 30 | 2.98 | 4.81 | 7.30 |
| New ChatDO id + `Harness.open` (SQLite schema) + `root()`, to first byte | 30 | **9.30** | 13.19 | 13.54 |
| First request after `wrangler dev` start (`/open` on a new chat), single sample | 1 | 66 | | |

So a brand-new DO costs about 2 ms over a warm one, and opening pi-durable on it (creating tables, the root
conversation) about 4 to 5 ms more. The "first request after start" sample is **not** a production isolate cold
start, because workerd had already loaded the script. The bundle is ~389 KiB minified (~118 KiB gzip, esbuild
estimate), and that drives the real isolate cold start.

### T2: new Pi session + first prompt (scripted model, no tools)

| metric | n | p50 | p95 | max |
|---|---|---|---|---|
| New chat: request to first response byte | 30 | 13.09 | 20.29 | 22.74 |
| New chat: to **first agent event** (`pi.live.generation` committed and streamed) | 30 | **14.44** | 21.77 | 24.72 |
| New chat: to **turn complete** (submission settled, answer committed) | 30 | **16.15** | 23.77 | 26.95 |
| Existing chat: to first agent event | 30 | 7.09 | 18.35 | 45.81 |
| Existing chat: to turn complete | 30 | 7.96 | 19.26 | 46.21 |

"First agent event" is the first streamed view in which the generation task is live, or an assistant entry or tool
slot exists. That is the earliest point a UI could show "thinking". The scripted model answers instantly. **Add real
LLM time-to-first-token on top of these numbers.**

### T3: tool round trip (ChatDO → ExecutorDO → WebSocket → daemon → back → Pi)

| metric | n | p50 | p95 | max |
|---|---|---|---|---|
| Direct executor call: bench → Worker → `ExecutorDO.call()` → WS → daemon `read_file` → back | 100 | **3.70** | 5.65 | 12.83 |
|  of which Worker-observed RPC (DO clock, 1 ms granularity) | 100 | 1 | 1 | 5 |
|  of which daemon execution | 100 | 0.07 | 0.18 | 0.33 |
| ChatDO-observed `Executor.call()` inside a Pi turn (DO clock) | 300 | **3** | 6 | 30 |
| Warm turn, 0 tools | 30 | 8.00 | 12.58 | 12.88 |
| Warm turn, 1 `read_file` | 30 | 15.71 | 27.69 | 43.35 |
| Warm turn, 10 sequential `read_file` | 30 | 95.02 | 156.13 | 228.44 |
| Gap between consecutive tool completions (DO clock) | 270 | 8 | 14 | 48 |

**Derived per-call cost inside Pi: 7.7 ms (from the 1-tool turn) to 8.7 ms (from the 10-tool turn), p50.** About 3 ms
of that is the executor hop. The other ~5 ms is pi-durable work per round: the tool task, the result entry, a new
generation task, a (scripted) model call, and the commits and watch fan-out between them. In the earlier run the same
derivation gave 6.4 / 7.1 ms.

### T4: daemon process start → connected and ready

| metric | n | p50 | p95 | max |
|---|---|---|---|---|
| `spawn()` → daemon `ready` (bench clock) | 30 | **47.27** | 140.37 | 218.13 |
| `spawn()` → Node `performance.timeOrigin` | 30 | 13.44 | 22.40 | 76.78 |
| Node time origin → daemon module body (Node boot + `ws` import) | 30 | 26.07 | 103.41 | 124.61 |
| WebSocket handshake (TCP + upgrade through Worker auth + ExecutorDO) | 30 | 6.43 | 10.91 | 12.68 |
| `hello` → `ready` round trip | 30 | 1.62 | 3.42 | 4.32 |

About 85% of the time is Node startup. The p95 tail is process startup under load, not the network. The earlier run
measured 40.5 ms p50.

### T5: reconnect until the next tool call succeeds

Daemon backoff in the bench: first retry immediately, then 100 ms × 2ⁿ (cap 2 s, ±20% jitter). Heartbeat: a `"ping"`
every 1 s, which the DO answers with `setWebSocketAutoResponse` without waking; the daemon terminates the socket after
1 s without a pong. "Queued call" means a `redeliver` call issued at the moment of the fault. It waits in the
ExecutorDO until a daemon says hello.

| fault | metric | n | p50 | p95 | max |
|---|---|---|---|---|---|
| a. abrupt socket kill (`ws.terminate()`, no close frame) | → daemon ready again | 30 | 8.23 | 39.48 | 42.22 |
| | → queued call succeeds | 30 | **12.42** | 84.82 | 86.92 |
| | → first OK when polling every 5 ms under `fail` | 30 | 30.61 | 90.16 | 92.14 |
| | calls that failed "offline" in that gap | 30 | 1 | 1 | 1 |
| b. daemon **process** SIGKILL, supervisor restarts it | → restarted daemon ready | 20 | 48.40 | 75.79 | 82.70 |
| | → queued call succeeds | 20 | **51.18** | 81.56 | 85.02 |
| c. ExecutorDO reset (`ctx.abort()`, what a deploy or eviction does) | → daemon ready again | 20 | 15.72 | 27.40 | 31.63 |
| | → queued call succeeds | 20 | **19.21** | 33.79 | 41.27 |
| d. **half-open** connection (TCP proxy blackholes both ways, nobody sees a close) | → daemon ready again | 10 | 1811.76 | 2014.63 | 2014.63 |
| | → queued call succeeds | 10 | **1820.35** | 2018.26 | 2018.26 |

The first three are dominated by reconnect mechanics and process start. **The half-open case is the realistic one
(laptop sleep, Wi-Fi change, NAT timeout). Detection there is bounded only by the heartbeat: ping interval + pong
timeout.** At 1 s + 1 s we measured ~1.8 s. With "polite" production values such as 15 s + 5 s, the bound is up to ~20 s.
The ExecutorDO never notices a half-open socket by itself. It learns only when the daemon reconnects and the newer
socket replaces the old one.

### T6: a tool call pending across a drop. Lost, duplicated, or recovered?

Setup: `slow_append` waits 400 ms, then appends one line to a file. It is non-idempotent on purpose, so the line count
is the ground truth for executions. The fault fires when the daemon reports `exec-start`. The scripted model retries
once after an error result, with a 1 s "think" delay, as a real model often would. 10 trials per cell, all 10 gave the
same outcome in every cell.

Two server policies (`src/executor.ts`):
- `fail`: the neander-2 MVP behavior. On a drop, the pending call immediately resolves as "disconnected, outcome
  unknown".
- `redeliver`: the call stays pending and is re-sent with the same call ID when a daemon says hello.

In both policies, the daemon journals every result by call ID and answers a repeated ID from the journal (or joins the
in-flight execution) instead of executing again. The call ID is `${chatDO id}:${pi tool taskId}`, which is stable
across pi-durable replays.

| scenario | `fail` (MVP) | `redeliver` |
|---|---|---|
| A. socket drop mid-execution | **duplicated** 10/10: daemon finished the effect, result had nowhere to go (10 orphaned results), agent saw an error, retried, effect ran again. p50 1486 ms | **exactly once** 10/10: re-sent on reconnect, daemon joined the in-flight execution, agent saw `ok` only. p50 445 ms |
| B. daemon killed before the effect, supervisor restarts it | exactly once **after an error result + model retry** 10/10. p50 1482 ms | **exactly once** 10/10, agent saw `ok` only. p50 507 ms |
| B2. daemon crashes **after** the effect, before journaling or replying | **duplicated** 10/10 (error, then retry). p50 1884 ms | **duplicated** 10/10, and the agent saw only `ok`, so it doesn't know it ran twice. p50 989 ms |
| C. **ChatDO reset** (`ctx.abort()`) mid-tool | **exactly once** 10/10: on restart pi-durable replayed the `replay: "safe"` tool task with the same task ID; the ExecutorDO joined the still-pending call (10 joins). p50 446 ms | same, 10/10. p50 448 ms |
| D. **half-open** mid-execution (blackhole) | **duplicated** 10/10: effect done, result blackholed; after heartbeat detection the newer socket replaced the old one, the call failed, model retried. p50 3114 ms | **exactly once** 10/10: re-sent on reconnect, answered from the daemon journal (10 dedup hits). p50 1089 ms |
| E. **ExecutorDO reset** mid-call (what a deploy does) | **duplicated** 10/10: the ChatDO's RPC threw (`Error: bench kick`), agent saw an error, retried under a *new* call ID. p50 1471 ms | **duplicated** 10/10, same reason: the pending call lived in the reset object's memory. p50 1468 ms |
| E2. same as E, with `DeviceExecutor` retrying the failed RPC under the **same** call ID (`rpcRetries: 3`, opt-in) | **exactly once** 10/10, but only because the daemon had reconnected (~15 ms) before the 50 ms retry. Had it not, `fail` returns "offline" and we are back to E. p50 441 ms | **exactly once** 10/10: the retry joins the in-flight execution. Not racy. p50 445 ms |

What actually happens:
1. **The MVP policy (`fail`) never loses a call. Instead it turns drops into duplicates**, whenever the effect had
   already happened (A, D) or the model retries a call it was told had an "unknown" outcome (B2, E). The original
   result does arrive, but the ExecutorDO has already failed the call and discards it (counted as orphaned).
2. **Recovery comes from a stable call ID used end to end**: the same ID through a ChatDO replay, an RPC retry, and a
   socket redelivery, with the daemon deduplicating on it. With `redeliver` + journal + same-ID RPC retry, every
   scenario except B2 was exactly once.
3. **B2 is the remaining hole.** A crash between the side effect and the journal write re-executes on redelivery, and
   the agent cannot tell. Closing it needs either effects that are idempotent by construction (write-to-temp + rename
   keyed by call ID, command wrappers that record "started"), or surfacing "the executor restarted mid-call" to the
   model instead of silently re-running.
4. **pi-durable's part works as documented.** A ChatDO reset mid-tool replays a `replay: "safe"` tool with the same task
   ID. Nothing is lost, provided something wakes the object. Here the bench's next request did that. In production the
   recovery alarm does it, and this spike arms it at most 60 s ahead while work is active (see `arm()` in
   `src/chat.ts`). The time from reset to recovery with no client request was **not measured**.
5. In the first E attempt, 2 of 20 trials took 91 s and 616 s with event sequences identical to the ~1.5 s trials. The
   E re-run (max 2.1 s) and E2 did not reproduce it. The cause is unexplained, most likely a host stall. Listed here
   for honesty.

### T7: ExecutorDO hibernation and wake

Local workerd **does** hibernate a DO whose only activity is hibernatable WebSockets. The 1 s heartbeat pings, answered
by the auto-response, did not keep it awake. In the earlier run, idle 5 s and 9 s never hibernated; idle 11 s always
did. So the local threshold is about 10 s. Hibernation was detected as a new constructor instance plus an incremented
construction counter in DO storage. The socket and its `serializeAttachment` state survived hibernation.

| condition | wake path | n | p50 | max |
|---|---|---|---|---|
| warm (DO in memory, no idle) | daemon WS probe → DO → daemon | 30 | 0.36 | 3.30 |
| warm | bench → Worker → `ExecutorDO.call` → daemon → back | 30 | 4.78 | 9.70 |
| idle 5 s, **not** hibernated | WS probe | 5 | 4.46 | 8.79 |
| idle 5 s, **not** hibernated | RPC call (client path re-warmed first) | 5 | 12.76 | 26.62 |
| idle 11 s, hibernated | WS probe (message wakes the DO) | 5 | 9.09 | 18.26 |
| idle 11 s, hibernated | RPC call | 5 | 20.25 | 33.79 |
| idle 30 s, hibernated | WS probe | 5 | 12.93 | 34.15 |
| idle 30 s, hibernated | RPC call | 5 | 26.43 | 40.45 |

Reading: on this machine, waking from hibernation adds roughly **5 to 15 ms** at p50 to the first message. But idle by
itself, without hibernation, already adds several ms (machine and runtime idle effects). The hibernation-specific cost
is therefore smaller than these deltas and can't be isolated cleanly at n=5. Treat T7 as "hibernation works and wake
costs about 10 ms here", not as a precise number.

## Hosted results (outbound WebSocket)

Run on 2026-12-03 by the main session with the user's approval: `scripts/bench-hosted.sh` with `TEARDOWN=yes`.
- **Worker:** `neander-latency-bench` on workers.dev, same code, N=30.
- **Teardown:** the main session reports the Worker deleted; `wrangler deployments list --name neander-latency-bench`
  returns 10007, "does not exist". The script's own `wrangler delete` printed scope errors (`containers:write`, KV
  `Authentication error [code: 10000]`), so the list check is the proof, not delete's exit code.
- **Client:** this laptop. `/cdn-cgi/trace` reported `loc=IN` (India) and `colo=MRS` (Marseille); TCP connect was
  ~126 ms.
- **Raw data:** `results/hosted-Garvs-MacBook-Pro-2026-12-03T17-39-53-253Z.json` and `results/hosted-run.log`. The
  bench token recorded in the JSON's `meta.command` has been redacted, and the bench now redacts it itself.

**Routing caveat.** India → Marseille is far from the nearest colo. Every hosted number includes that path. A user
near their colo, or an Indian ISP that routes to BOM/DEL/MAA, would see much smaller numbers. The DOs were created by
requests entering MRS, so they most likely run in Western Europe. Their actual location was not measured.

| metric | local p50 | hosted p50 | hosted p95 |
|---|---|---|---|
| T1 Worker only (**edge RTT floor**) | 2.54 | **138.1** | 179.5 |
| T1 new ChatDO, first byte | 4.92 | 447.7 | 600.4 |
| T1 warm ChatDO | 2.98 | 172.3 | 358.5 |
| T1 new ChatDO + `Harness.open` + `root()` | 9.30 | 523.0 | 694.7 |
| First request after start or deploy (n=1) | 66 | 848 | |
| T2 new chat: first agent event / turn complete | 14.4 / 16.2 | 492.3 / 492.3 | 632.8 / 632.9 |
| T2 warm chat: first agent event / turn complete | 7.1 / 8.0 | 210.0 / 210.0 | 245.0 / 246.4 |
| T3 direct executor call, client RTT | 3.70 | 316.8 | 353.8 |
| T3 direct executor call, Worker-measured RPC | 1 | 173 | 192 |
| T3 `Executor.call()` observed in ChatDO | 3 | **205** | 235 |
| T3 gap between consecutive tool completions | 8 | 205 | 224 |
| T3 warm turn: 0 / 1 / 10 tools | 8.0 / 15.7 / 95.0 | 230.4 / 406.8 / 2272.7 | 314.1 / 465.4 / 2395.7 |
| **Derived per tool call inside Pi** (from 1 / 10 tools) | 7.7 / 8.7 | **176.4 / 204.2** | |
| T4 daemon spawn → ready | 47.3 | 678.1 | 738.5 |
| T4 WebSocket handshake / hello→ready | 6.4 / 1.6 | 478.1 / 152.4 | 533.3 / 169.3 |
| T5a socket kill → queued call OK | 12.4 | 771.6 | 841.7 |
| T5b process kill + restart → call OK | 51.2 | 842.2 | 942.2 |
| T5c ExecutorDO reset → call OK | 19.2 | 929.2 | 994.2 |
| T5d half-open (1 s ping, 1 s timeout) → call OK | 1820 | 2264 | 2319 |
| T7 warm WS probe (device → DO → device) | 0.36 | 137.9 | 196.1 |

What the hosted numbers say:
1. **Edge RTT floor ≈ 138 ms.** That's `T1.worker_only`, and the warm WS probe also comes to 138 ms, i.e. one
   device↔edge↔DO round trip. Everything client-side sits on top of this.
2. **One tool call costs ≈ 205 ms inside the ChatDO, dominated by the device↔Cloudflare round trip.** The ChatDO's
   `Executor.call()` (205 ms) matches both the tool-to-tool gap (205 ms) and the client-derived per-call cost
   (204 ms). Of that:
   - ~138 ms is the India↔MRS path to the daemon and back.
   - The remaining ~35 to 65 ms is the edge-to-DO hop and the ChatDO→ExecutorDO RPC.
     `T3.direct.worker_rpc` = 173 ms is the Worker → ExecutorDO → WebSocket → daemon → back path.
   - pi-durable's per-round bookkeeping no longer shows up separately at this scale. Caveat: DO clocks don't advance
     during synchronous work, but the client-clock derivation agrees.
3. **There is a fixed cost per turn.** A warm no-tool turn takes 210 to 230 ms against a 138 ms floor. That's ~70 to
   90 ms of server time per turn, versus ~5 ms locally. Also, at p50 "first agent event" equals "turn complete": for
   an instant-model turn the whole stream arrived in one piece. That's consistent with output gates holding stream
   writes until each pi-durable commit is durable, but this run does not prove it. With a real LLM the events would
   spread over the generation, yet each streamed chunk still waits for its commit.
4. **Cold paths.** A new ChatDO costs +275 ms over a warm one, and opening the Pi session +75 ms more. The first
   request after deploy was 848 ms (one sample, including an isolate cold start).
5. **Device connection costs.**
   - The WebSocket handshake takes 478 ms: TCP + TLS + upgrade, about 3.5 RTT.
   - A reconnect costs 0.77 to 0.93 s (handshake + hello + call).
   - A half-open connection costs 2.26 s with the 1 s + 1 s heartbeat.
   - The ExecutorDO hibernates between 9 s and 11 s idle, same as local. Waking costs about +30 ms on the WS path
     (138 to 143 → 166 to 173 ms) and +40 ms on the RPC path (300 to 316 → 340 to 355 ms), p50 at n=3.

T6 hosted (10 trials per cell, same setup as local):

| scenario | `fail` (MVP) | `redeliver` |
|---|---|---|
| A socket drop mid-execution | duplicated 10/10 (p50 2254 ms) | **exactly once** 10/10, 10 journal dedups (p50 1343 ms) |
| B daemon killed before effect | exactly once after error + model retry 10/10 (p50 2331 ms) | **exactly once** 10/10 (p50 1886 ms) |
| B2 crash after effect, before journal | duplicated 10/10 | duplicated 10/10, agent saw only `ok` |
| C ChatDO reset mid-tool | **exactly once** 10/10, 10 joins | **exactly once** 10/10, 9 joins + 1 dedup |
| D half-open mid-execution | duplicated 10/10 (p50 4251 ms) | **exactly once** 10/10, 10 dedups (p50 3205 ms) |
| E ExecutorDO reset mid-call | duplicated 10/10 | duplicated 10/10 |
| E2 E + same-ID RPC retry | **duplicated** 10/10 (local: exactly once) | **exactly once** 10/10, 10 dedups |

The outcomes match local in every cell except **E2/`fail`**. Over this path the daemon needs ~600 to 900 ms to
reconnect after an ExecutorDO reset. The same-ID retries at 50/100/200 ms all landed before that and got "offline".
The model then retried under a new ID, which duplicated the effect. This was the race predicted from the local run. It
confirms the design conclusion: **`redeliver` (queue in the ExecutorDO) + same-ID RPC retry + daemon journal** is the
combination that survives drops. `fail` plus retries does not.

### Follow-up: DO placement with `locationHint`

With the device in India and the DOs probably in Western Europe, every tool call pays the India↔Europe path. Moving the
ChatDO toward the device cuts that cost, but it moves the ChatDO away from LLM providers, whose APIs are mostly in the
US. Each agent step pays both: **step ≈ (DO↔LLM RTT + model TTFT/stream) + (DO↔device RTT per tool call)**. Proposed
measurement:

1. Add an optional `?hint=` to the bench routes, passed as `getByName(id, { locationHint })` for both `CHATS` and
   `EXECUTORS`. A hint applies only when an ID is first created, so use fresh IDs per hint.
2. For each of `apac`, `weur`, `enam` and `wnam`, rerun T2 warm, T3 (`Executor.call()` in the ChatDO, the tool gap)
   and T7. Add an `llm_rtt` probe: from the ChatDO, N timed unauthenticated requests to the provider hosts we'd use
   (e.g. `api.anthropic.com`, `api.openai.com`), plus the Workers AI binding, to get the DO→LLM RTT per placement.
3. Rerun from India through a nearby colo (another ISP, or a VM in Mumbai), so routing and placement are measured
   separately. Compare per-step totals for a typical 10-tool turn. Expect `apac` to cut most of the ~140 ms per tool
   call and add roughly 150 to 250 ms per model request to US-hosted APIs. Which wins depends on the ratio of tool
   calls to model requests.

## Hosted real-model run (2026-12-08)

Run on 2026-12-08 (client clock; 2026-12-07 ~20:43–21:07 UTC) with the user's approval. The model was
**`claude-haiku-5-5` via Anthropic**. A first harness request verified the ID (HTTP 200, answer `ok`). OpenAI was not used.

- **Files.** Main run: `results/hosted-realmodel-2026-12-07T20-43-29-958Z.json` (summary, captured payload),
  `.raw.json` (every sample) and `.log`. Tool RTT: `results/hosted-realmodel-t3-2026-12-07T21-03-49-782Z.json`. Deploy
  and teardown output: `results/hosted-realmodel-ops-*.log`.
- **Code.**
  - `scripts/bench-realmodel-hosted.sh` deploys, sets the secrets and runs the bench. It always tears down from an
    EXIT trap.
  - `bench/realmodel-bench.mjs` is the bench. `src/model.ts` gained `realModel()`, and `src/chat.ts` gained per-chat
    model choice plus the `/payload`, `/direct` and `/where` routes. `src/trace.ts` is new.
  - `?hint=` on every route passes `locationHint`.
  - The scripted model is still the default: `bench/bench.mjs` was re-run locally after the change and works.
- **Teardown.** The Worker was deleted after each of the two deployments (below). `wrangler deployments list --name
  neander-latency-bench` returns `This Worker does not exist on your account. [code: 10007]`. As in the first hosted
  run, `wrangler delete` printed token-scope noise, so the list check is the proof.
- **Secrets.** `ANTHROPIC_API_KEY` was extracted from the env file in a shell pipeline and piped to `wrangler secret
  put`. It was also piped into the bench's stdin for the laptop control. It never appeared in an argument, a file or a
  log. Results and logs are scrubbed of the key and `BENCH_TOKEN`, and a scan found neither. The wrangler account email
  was redacted from the ops logs.
- **Cost.** About 520 model requests: 343 harness prompts, 116 DO-direct, 58 laptop-direct, plus 5 for verification and
  warm-up. Each was a ~1-message prompt with 3 tiny tool definitions, max_tokens 16 and thinking disabled. Estimated
  well under $0.10.

### Method

- **Client.** This laptop, running Node with undici. Keep-alive was long, so every measured request reused a warm
  connection (0 new connections across all samples), like a browser holding its edge connection. The connection used
  HTTP/1.1.
- **Ingress colo.** `/cdn-cgi/trace` from the client said `loc=IN`, `colo=MRS` (Marseille) at the start, middle and end
  of the run, as in the first hosted run. The laptop's direct path to `api.anthropic.com` entered Cloudflare at BLR (main
  run) and MAA (T3 run).
- **Prompt.** `Reply with the single word: ok`, every reply was `ok`. pi-ai's request was captured in the DO
  (`onPayload`), with `max_tokens` forced to 16. pi-durable's default `thinkingLevel: "off"` gave
  `thinking: {type: "disabled"}`. The body also carried the three bench tools and pi-ai's betas. Both direct-call
  controls replay **that exact captured body** with a raw streaming `fetch`. One difference: pi-ai adds
  `thread: {type: "create"}` (message-threads beta) after `onPayload`, so the harness requests carried it and the
  controls did not.
- **Arms** (fresh chat IDs per sample, so every hint takes effect):
  - **A, cold:** a new chat ID, created, opened and prompted in one request.
  - **B-short:** `/open` (DO created, `Harness.open`, `root()`), exactly 5.0 s of idle, then the prompt.
  - **B-long:** 120 spares (30 per hint) opened at the start and left untouched. Each was prompted only once its idle
    passed 10 min: actual idle 10.4–17.8 min, median 13.8. The Worker isolate stayed warm from the other traffic. Only
    the DO idled.
- **Interleaving.** 30 rounds were planned, each covering every hint in shuffled order. Per hint: open a spare, run arm
  A on a new chat, then run the DO-direct control in that same cold-arm DO while the spare idles, then prompt the spare at
  5 s. Each round also made two laptop-direct calls. From round 18 on, the long-idle spares were prompted as they came
  due, 9–10 per round.
- **Metrics.**
  - **receipt:** client time to the `submitted` NDJSON event. It is written after `root.submit()` commits, so the
    output gate holds it until the input is durable.
  - **first text:** client time to the first view that contains model text. With a 1-token answer this was always the
    committed answer entry, never a throttled partial.
  - **Overhead vs direct:** our first text minus the laptop's direct TTFT, as percentile differences (p50 − p50,
    p95 − p95). These are the gate metric.
  - **Non-provider time:** per sample, first text minus pi-ai's own provider time (DO clock, `onPayload` → first
    `text_delta`). It removes the provider's variance, which dominates the p95s. It is an *upper bound* on our overhead:
    a direct call pays some network time too.
- **Placement.** Every chat DO reported its egress colo by fetching `https://www.cloudflare.com/cdn-cgi/trace` from
  inside itself.

**Incident.** In round 30 a laptop→Anthropic `fetch` threw a network error (`fetch failed`). The bench did not catch it,
so the run ended before round 30 and before T3. Everything collected through round 29, plus all but 9 long-idle
spares, was written. The bench now records such a failure as a failed control and continues. T3 was then run in a
**second short deployment of the same Worker** (`T3_ONLY=yes`: scripted model, no model key uploaded, no model calls),
torn down and verified the same way. **N is therefore 29 per A/B-short cell, 27–28 per B-long cell, 58 laptop-direct
calls and 29 DO-direct calls per hint.** Wall time: ~18 min for the main run, ~4 min for T3.

### Controls: provider time to first token

| control | n | p50 | p95 |
|---|---|---|---|
| Laptop (India) → `api.anthropic.com`, direct streaming fetch | 58 | **1019** | 1832 |
| DO → provider, direct fetch, no hint (DO in CDG/MXP/MRS) | 29 | 896 | 1730 |
| DO → provider, `apac` (NRT/HKG/SIN/KIX/ICN) | 29 | 906 | 1597 |
| DO → provider, `weur` | 29 | 891 | 1466 |
| DO → provider, `enam` (IAD/EWR/ATL/ORD/MIA) | 29 | **786** | 1390 |
| In-harness provider time (pi-ai `onPayload` → first `text_delta`), A/B pooled per hint, p50 | | none 968–1031, apac 972–1057, weur 948–970, enam 860–891 | |

For a one-word, no-thinking Haiku 5.5 reply, **the provider takes 0.8–1.0 s at p50 from anywhere.** Its p95 is 1.3–1.9 s,
and that tail is larger than every overhead below. Headers and the first text arrived together in every direct call.
Measured from a DO, the provider was ~100–230 ms faster at p50 than from the laptop, so placement barely matters for
provider time: `enam` is ~100 ms better than Europe or `apac`. Inside the harness, the provider leg was 74–151 ms slower
at p50 than the bare DO fetch from the same placement. That gap is pi-ai/SDK request building, and possibly the
thread-create field the controls lacked. Not separated.

### New chat: receipt and first text (ms, client clock)

| arm | hint | n | receipt p50 / p95 | first text p50 / p95 | **overhead vs laptop direct p50 / p95** | non-provider time p50 / p95 |
|---|---|---|---|---|---|---|
| A cold | none | 29 | 465 / 627 | 1460 / 1920 | **441** / 87 | 432 / 549 |
| B short (5 s) | none | 29 | 244 / 278 | 1158 / 1814 | **139** / −18 | 190 / 210 |
| B long (≥10 min) | none | 27 | 329 / 415 | 1262 / 1490 | **243** / −342 | 307 / 366 |
| A cold | apac | 29 | 781 / 951 | 1822 / 2504 | **803** / 672 | 762 / 926 |
| B short | apac | 29 | 423 / 524 | 1358 / 1775 | **339** / −57 | 374 / 466 |
| B long | apac | 28 | 451 / 549 | 1442 / 1856 | **423** / 24 | 436 / 508 |
| A cold | weur | 29 | 528 / 756 | 1493 / 2445 | **474** / 613 | 499 / 593 |
| B short | weur | 29 | 259 / 315 | 1159 / 1501 | **140** / −332 | 202 / 271 |
| B long | weur | 28 | 331 / 673 | 1259 / 1715 | **240** / −117 | 291 / 510 |
| A cold | enam | 29 | 506 / 781 | 1409 / 1873 | **390** / 41 | 450 / 714 |
| B short | enam | 29 | 336 / 411 | 1175 / 1735 | **156** / −98 | 281 / 316 |
| B long | enam | 28 | 425 / 602 | 1277 / 1464 | **258** / −368 | 392 / 538 |

0 failures in 343 prompts. Negative p95 differences mean the cell's p95 landed below the laptop's p95: at n≈29 a
p95 is the second-largest sample, and the provider tail decides it. **Read the p95 column of "overhead" as noise.** The
non-provider p95 is the stable number.

Where the non-provider time goes, no hint, p50, DO clock where marked:
- DO work from request start to the provider dispatch reads 0 ms on the DO clock in every cell. The Workers clock
  doesn't advance in synchronous SQLite work, so this says only "no I/O wait".
- From the provider's first token to the committed answer showing in the stream: 5–7 ms (DO clock).
- The rest is the client↔edge↔DO path, plus DO creation and the open for a cold chat:
  - client time minus DO time at the text event is 425 ms for A cold, 183 ms for B-short and 299 ms for B-long;
  - the edge RTT floor is ~138 ms (first hosted run);
  - so **creating the DO and opening pi-durable costs ~240 ms**, close to the first hosted run (+275 new DO, +75 open).
  - After ≥10 min idle a spare has been evicted: it is reconstructed and pi-durable reopened from storage. That costs
    ~115 ms of the ~240 ms back.
- TTFB ≈ receipt in every cell: the response headers did not leave the DO before the submit commit was durable.

### Spare vs cold: gain on p95 (and p50), A minus B, ms

| hint | first text, short idle | first text, long idle | non-provider, short idle | non-provider, long idle |
|---|---|---|---|---|
| none | 105 (302) | 430 (199) | 339 (242) | **183** (125) |
| apac | 729 (464) | 648 (380) | 461 (388) | 419 (326) |
| weur | 945 (334) | 730 (235) | 322 (297) | **82** (208) |
| enam | 138 (234) | 409 (132) | 399 (169) | **177** (58) |

### Tool RTT per placement (T3 rerun, local daemon connected, scripted model)

The daemon runs on this laptop and reaches the ExecutorDO through MRS. Each hint got its own ExecutorDO, created with
the hint before the daemon dialled in, and its own ChatDO with the same hint. Second deployment, ~20 min after the main
run. One DO pair per hint, so each row is one colo pair.

| hint | ExecutorDO / ChatDO colo | `Executor.call()` in ChatDO p50 / p95 (n=100) | gap between tool completions p50 / p95 (n=90) | Worker→ExecutorDO→daemon RPC p50 (n=30) | 10-tool turn p50 (n=10) |
|---|---|---|---|---|---|
| none | MXP / CDG | **180** / 202 | 180 / 187 | 153 | 2012 |
| apac | ICN / SIN | **437** / 450 | 436 / 450 | 532 | 4666 |
| weur | CDG / LIS | **197** / 243 | 197 / 202 | 156 | 2200 |
| enam | EWR / ORD | **326** / 370 | 325 / 337 | 380 | 3559 |

The no-hint number matches the first hosted run (205 ms). From this client, **`apac` costs 2.4× per tool call** and
`enam` 1.8×: the device's socket enters at MRS, and `apac` placed the DOs in East Asia, not India.

### Colos

- **Client ingress:** MRS at every check, `loc=IN`. The laptop reached the provider host via BLR, and later MAA.
- **DO egress, per hint, all 343 measured chats** (count of chats per colo):
  - **none:** CDG 35, MXP 33, MRS 17. The default placement is Western Europe, next to the ingress colo.
  - **apac:** HKG 24, NRT 22, SIN 21, KIX 12, ICN 7. **No placement in India**: `apac` spreads over East and Southeast
    Asia.
  - **weur:** CDG 31, MRS 22, AMS 9, LIS 9, MAD 8, LHR 7.
  - **enam:** IAD 22, ATL 19, EWR 19, ORD 14, MIA 12.
- One hint spreads new objects over 5–6 colos, so per-chat placement within a region is not stable.

### Conclusions against the gates

**(a) Fable: first-token overhead ≤ 300 ms p50 and ≤ 600 ms p95 versus a direct call.**
- **Cold, chat created on submit: FAIL at every placement on p50.** Overhead is 441 ms with no hint, 390 `enam`, 474
  `weur` and 803 `apac`. The p95 also fails for `apac` (672) and `weur` (613).
- **With a spare: PASS for no hint, `weur` and `enam`, at both idle lengths.** p50 overhead is 139–156 ms after 5 s idle
  and 240–258 ms after ≥10 min. The p95 differences are within the bound, though dominated by noise. The non-provider
  p95 stays ≤ 538 ms there.
- **`apac` fails even with a spare:** 339 / 423 ms p50.
- So the gate holds only if a pre-opened ChatDO is waiting near the ingress colo. The no-hint default does that from
  here.
- Caveat: the "direct call" baseline is this laptop's own path to Anthropic, 1019 ms p50. That is 113–233 ms slower
  than the same call from a DO, which flatters our numbers by about that much. Measured against the DO-direct control
  from the same placement instead, the spare's p50 overhead is 262–389 ms after 5 s idle and 366–491 ms after
  ≥10 min. **On that stricter baseline, (a) fails at p50 except for 5 s spares with no hint or `weur`** (262 / 268 ms).

**(b) Astra: a spare is worth building only if it cuts p95 submit → first text by ≥ 200 ms, long idle included.**
- **Taken literally on first-text p95, it passes for long idle at every hint** (409–730 ms). The same metric gives only
  105 ms (none) and 138 ms (enam) for *short* idle, which is impossible on the mechanics: a 5 s spare can't be slower
  than a 13 min one. At n≈29 the first-text p95 measures the provider's tail, not the spare.
- **On non-provider time, where the provider's variance is removed per sample, a long-idle spare saves 183 ms (none),
  82 ms (weur) and 177 ms (enam) at p95, and 58–208 ms at p50. That is under the 200 ms bar.** It passes only for
  `apac` (419), where cold is the most expensive.
- **Verdict: not met for the placements that pass (a).** After ≥10 min of idle a spare has been evicted, and reopening
  it gives back about half of what it saved.
- A spare kept warm (B-short-like) saves 322–461 ms at p95, but that needs keep-alive traffic. This run deliberately
  excluded it, and it was not costed.

**Other findings.**
- The provider's own TTFT (0.8–1.0 s p50, 1.3–1.9 s p95 for one word) is 2–4× larger than anything we add.
- Placement changes provider time by ≤ ~100 ms (`enam` best) and tool calls by 150–250 ms each (`apac`/`enam` worse,
  from this client).
- Default placement (none ≈ `weur`) is the best overall for an India client routed to MRS.
- The bundle grew to 1.66 MiB (336 KiB gzip) with pi-ai's Anthropic SDK. Wrangler reported 56 ms Worker startup.

### Not measured

- Round 30 and the last 9 long-idle spares (see Incident). T3 came from a separate short deployment, with one DO pair
  per hint.
- `wnam` and the other hints. The OpenAI control (optional; skipped).
- Any client other than this laptop through MRS: no nearby-colo client, no real browser, no HTTP/2, no
  cold-connection (TLS) cost. Every measured request reused a warm connection.
- Isolate cold start: the isolate stayed warm throughout, and only DO idle was tested. Idle beyond ~18 min.
- Streaming cadence of longer answers. The 1-token answer always arrived as the committed entry, so the 100 ms
  partial throttle and per-chunk commit cost were not exercised. Real-model tool calls (T3 used the scripted model).
  Thinking enabled. Prompt caching (prompt below the minimum).
- Whether the thread-create field explains the 74–151 ms gap between the in-harness provider leg and the bare DO fetch.
- That `submitted` reached the client only after a durable commit was inferred (output gates, TTFB ≈ receipt), not
  proven.
- Concurrency, and cost of keeping spares warm.

## Method

- **Worker** (`src/`): `ChatDO` hosts pi-durable **directly**, without the `agents` wrapper that neander-2 uses.
  It runs `openDurableObjectSqliteStorage(ctx.storage)`, `Harness.open`, and the README's `onWake` → alarm pattern,
  with `toolExecution: "sequential"`. The model is pi-ai's faux provider with a scripted response factory
  (`src/model.ts`) and no token pacing. Tools call only the **`Executor` interface** (`src/executor.ts`). `ExecutorDO`
  (`src/executor-do.ts`) accepts the device socket with `ctx.acceptWebSocket`, answers `"ping"` with
  `setWebSocketAutoResponse`, keeps `serializeAttachment` state, and turns `call()` RPCs into socket messages under a
  drop policy. One bearer token (`BENCH_TOKEN`) authenticates both the device socket and the bench routes.
- **Executor seam**: `ChatDO` → `executorFor(env, target).call(callId, request)`. `DeviceExecutor` is the only
  implementation. A sandbox or tunnel executor would implement the same interface. pi-durable's own `ExecutionEnv`
  (`env` option) is the other place this seam could live. That would make the built-in read/write/edit/bash tools
  remote, at the cost of implementing its larger surface.
- **Daemon** (`daemon/daemon.mjs`): Node + `ws`. It dials out (no inbound ports), sends `hello`, runs heartbeats,
  reconnects with backoff, journals results by call ID in `<state>/journal.jsonl`, and dedups or joins repeated IDs.
  When spawned by the bench it reports lifecycle events over IPC.
- **Bench** (`bench/bench.mjs`): spawns `wrangler dev` with a fresh `--persist-to`, and supervises daemons (restarts
  them on exit, like launchd/systemd). It puts a TCP proxy in front for the half-open cases and drives everything over
  HTTP and NDJSON streaming. Client times use the bench's `performance.now()`. "First byte" means response headers
  received (`fetch` resolution). DO-clock values are coarse: Workers clocks only advance across I/O, and they are
  ms-granular. Every metric prints p50 (nearest rank), p95, and max. Raw samples are in `results/*.raw.json`.
- Sequential, one request in flight. **No concurrency or contention was measured.**

## Reproduce

```bash
cd spikes/latency
pnpm install                    # same pinned versions as neander-2 (pi-* 1.6.1, wrangler 4.169.1)
pnpm exec tsc -p tsconfig.json  # typecheck the Worker
# full local run (~15 min; T6 ~5 min, T7 ~8 min). Spawns `wrangler dev` on :8799 itself.
node bench/bench.mjs --n 30 --t6-n 10 --t7-idle 5,11,30 --t7-n 5 --label local
# the T6 deploy-reset scenarios
node bench/bench.mjs --n 5 --t6-n 10 --only T6 --t6-scenarios E,E2 --label local-t6E
# subsets: --only T1,T2,T3,T4,T5,T6,T7
# manual: pnpm dev  (wrangler dev --port 8799 --var BENCH_TOKEN:<t>) and
#         node daemon/daemon.mjs --url http://127.0.0.1:8799 --id dev --token <t> --workspace <dir>
```

Output: a table on stdout, `results/<label>-<ts>.json`, `.raw.json`, and per-run logs in `.state/run-<ts>/`
(`bench.log`, `wrangler.log`).

Prepared but **not run** (they need approval):
- `scripts/bench-hosted.sh` deploys `neander-latency-bench`, sets a random `BENCH_TOKEN` secret, and runs the same bench
  against the workers.dev URL. It refuses to run without `CONFIRM_HOSTED_DEPLOY=yes`.
- `scripts/tunnel-variant.md` is the plan for the cloudflared transport. It covers the public hostname per device and
  the Workers VPC `vpc_services` / `vpc_networks` bindings, which exist in this wrangler.

## What moves in production, and which way

| number | local | production direction | why |
|---|---|---|---|
| Everything client-measured | loopback | **up by the client↔edge RTT** (1 RTT per request, more for new connections: TCP + TLS) | Use `T1.worker_only` from the hosted run as the floor to subtract |
| T1 new-DO and Harness.open | 5 / 9 ms | **up** | Real DO creation and placement, and SQLite on durable, replicated storage. Isolate cold start (not measured here) scales with the ~389 KiB bundle |
| T2/T3 pi-durable overhead (~5 ms per tool round) | ~8 ms per call | **up, likely the largest relative change** | pi-durable commits several times per turn. In production, output gates hold every outgoing message (stream chunks, RPCs) until the preceding write is durably confirmed, which happens at each commit. Locally that's a local file. `settings.progress` intervals and fewer commits per round may matter more than anything else here |
| T3 executor hop (~3 to 4 ms) | loopback | **up by the edge↔device RTT** (home broadband or Wi-Fi: typically tens of ms) **+ ChatDO↔ExecutorDO distance** | The two DOs are placed near where each was first accessed (the user's browser vs. the device). For the same person in the same region they are likely close. Across regions, every tool call pays the gap |
| T4 daemon ready (~47 ms) | Node boot dominates | **up modestly** | Node boot is device-local. Handshake adds DNS + TCP + TLS + upgrade ≈ 2 to 3 RTTs to the edge, plus a possible ExecutorDO cold start |
| T5a/b/c reconnect | 12 to 51 ms | **up by ~2 to 3 RTTs** | T5c (DO reset) is what **every deploy** does to every connected device at once. Expect a reconnect wave, so the jittered backoff matters |
| T5d half-open | 1.8 s at 1 s + 1 s heartbeat | **set by configuration, not the platform** | At 15 s + 5 s it's up to ~20 s. Heartbeat pings through auto-response don't wake the DO (verified locally), so frequent pings cost no DO duration |
| T6 outcomes | behavior | **same behavior** (the logic is ours), timings move with RTT | The production questions are how often each fault happens, and whether Cloudflare's own resets (deploys, migrations) behave like `ctx.abort()` |
| T7 hibernation | ~10 s threshold, ~10 ms wake | **probably similar threshold, wake likely slower** | In production a hibernated or evicted DO may be rebuilt on a different machine. Must be measured |

## What the hosted run must answer

1. **Real floor.** Client↔edge RTT (`T1.worker_only`) and which colo, from a laptop on home Wi-Fi and from a cloud VM.
2. **Pi overhead under output gates.** Does the ~5 ms per tool round of pi-durable bookkeeping stay single-digit ms,
   or does it multiply with durable commit latency? Same T2/T3 rows. If it grows, test larger `progress` intervals.
3. **Executor hop with a real device.** `T3.direct.client_rtt` minus `T1.worker_only`, and the ChatDO-observed
   `Executor.call()` with the ChatDO and ExecutorDO first touched from different places (do they land in different
   colos, and what does that cost per call?).
4. **Cold paths.** First request after deploy (isolate cold start with this bundle), a new-DO first byte, and
   `Harness.open` on production storage.
5. **Deploy behavior.** Does a `wrangler deploy` disconnect every device socket, with which close code, how fast do
   daemons come back (T5c at fleet scale), and does a pending tool call behave like T6-E (lost from memory)?
   Same-ID RPC retry (E2) should be confirmed against a real deploy reset, not just `ctx.abort()`.
6. **Hibernation in production.** Idle threshold, wake latency after 11 s / 30 s / 5 min / 1 h, and whether the
   attachment and socket survive moves between machines.
7. **Half-open in the wild.** Close a laptop lid or switch Wi-Fi networks. How long until the DO side sees anything,
   and does an edge-side idle timeout ever close a healthy socket that is quiet except for auto-response pings?
8. **ChatDO recovery with no client.** After a ChatDO reset mid-turn, how long until the alarm resumes the run? Not
   measured locally. The bound is the alarm heartbeat (60 s in this spike).
9. **Tunnel variant** (see `scripts/tunnel-variant.md`): per-call cost through cloudflared vs. the DO-held WebSocket,
   and whether Workers VPC can choose the tunnel per device at runtime.

## Not measured locally (stated plainly)

- Production isolate cold start, edge/colo placement, inter-DO network latency, durable-storage commit latency.
- Concurrency: many chats per device, many devices, deploy-time reconnect storms.
- ChatDO recovery driven only by its alarm (no client request).
- Real LLM latency. The scripted model is instant, except for the 1 s retry delay in T6.
- Anything over TLS or the internet, including all tunnel/cloudflared paths.
