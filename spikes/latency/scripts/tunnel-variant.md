# Tunnel transport variant

Status: **built and tested locally** (plain HTTP, no cloudflared). The hosted run (`scripts/tunnel-hosted.sh`) needs
the user's approval because it creates a tunnel, a VPC service and a Worker in their account and runs `cloudflared`.

What exists:
- `daemon/http-daemon.mjs`: the executor as an HTTP server. It binds 127.0.0.1 only and requires the
  `x-neander-bench-secret` header on every request (constant-time compare). It serves only `POST /exec` with the two
  bench ops plus `GET /health`. The workspace is always a fresh `mkdtemp` directory with no override flag, and paths
  are confined to it. Its journal and dedup by call ID work like the WebSocket daemon's (`dedup` for done, `joined` for
  in-flight).
- `TunnelExecutor` in `src/executor.ts` sits behind the same `Executor` interface. It calls
  `env.TUNNEL.fetch(TUNNEL_TARGET + "/exec")` (a Workers VPC service binding) when the binding exists, else plain
  `fetch(TUNNEL_TARGET)` (local). It can retry under the same call ID (`rpcRetries`). The transport is chosen per
  request (`transport: "tunnel"` on `/executor/:id/call`, `target.kind: "tunnel"` on chat prompts), so one deploy
  compares both.
- `bench/tunnel-bench.mjs`: one session, both transports. X1 interleaved direct calls, X2 Pi turns, X3 to X5 connector
  start / kill and restart / outage, the same for the WS daemon (W3 to W5), and X6 a call in flight when the
  connector dies.
- `scripts/tunnel-hosted.sh` is guarded and does the following:
  1. Creates the tunnel and the VPC service.
  2. Fetches the tunnel token into a 0600 file through the API, using wrangler's own OAuth token from a 0600 header
     file. wrangler has no `tunnel token` command.
  3. Deploys with a generated config holding the binding.
  4. Runs the bench, which starts and kills cloudflared with `--token-file`.
  5. Always tears down from an EXIT trap: Worker, VPC service, tunnel, local secrets dir and generated config.
  6. Verifies each deletion with `wrangler deployments list`, `wrangler vpc service list` and `wrangler tunnel list`.

## Local results (plain HTTP, no cloudflared)

Run: `node bench/tunnel-bench.mjs --label local` →
`results/tunnel-local-2026-12-03T18-08-13-629Z.json`. Both transports ran in the same session against one
`wrangler dev`. Values are p50 / p95 ms. Locally the "tunnel" path is Worker → `fetch` → 127.0.0.1:7777, so it
measures the HTTP executor and the Pi integration, **not cloudflared or Workers VPC**.

| metric | ws | tunnel (plain HTTP) |
|---|---|---|
| X1 direct call, client RTT (interleaved, n=100) | 5.90 / 10.90 | 5.42 / 9.27 |
| X2 ChatDO-observed `Executor.call()` (n=300) | 3 / 9 | 2 / 4 |
| X2 derived per tool call inside Pi (10-tool turn) | 12.7 | 9.2 |
| connector spawn → first OK call (n=10)¹ | 80.7 / 108.3 | 119.2 / 316.3 |
| SIGKILL + immediate restart → first OK (n=10)¹ | 72.8 / 112.9 | 64.7 / 83.2 |
| restart after 5 s down → first OK (n=5)¹ | 78.1 / 185.3 | 87.6 / 168.9 |
| latency of a call that fails while down | 12 / 24 ("executor is offline") | 11 / 22 ("unreachable; outcome unknown") |

¹ Locally the "connector" is the daemon process itself: the WS daemon versus the HTTP daemon. Hosted, the tunnel
connector is cloudflared, and its registration time is the open question.

X6, a tunnel call in flight when the connector is killed (before the effect; restarted after 1 s; n=5):
- `rpcRetries=0`: **lost** 5/5. The call and the model's retry 1 s later both failed "unreachable", and nothing ran.
- `rpcRetries=6` (same call ID, backoff 200 ms → 2 s): **exactly once** 5/5, after 4 sends.

The tunnel transport has no server-side queue, so a same-ID retry window that outlasts a connector restart is what
makes it safe. That matches the WebSocket finding: idempotency keys plus retry or redelivery decide correctness, not
the transport.

The ws per-call cost in this session (12.7 ms) is higher than in the earlier local runs (7.7 to 8.7 ms). Treat
session-to-session differences of a few ms as noise.

## What changes versus the measured design

| | Measured (WebSocket) | Tunnel variant |
|---|---|---|
| Who dials whom | Daemon dials `wss://…/executor/:id/socket`; the ExecutorDO holds the socket (hibernation API) | Daemon runs `cloudflared tunnel run --token …`; cloudflared keeps its own connections (4, to 2 colos) to the edge |
| How a tool call reaches the device | `ChatDO → ExecutorDO.call() RPC → ws.send()` | `ChatDO → fetch()` to the daemon's local HTTP server, through the tunnel |
| Addressing the device | One DO per device (`EXECUTORS.getByName(deviceId)`) | (a) a public hostname per device on a tunnel ingress rule, protected by Access service tokens or a shared secret, or (b) a Workers VPC binding |
| Presence / liveness | Socket in `ctx.getWebSockets()` + daemon heartbeats | cloudflared's edge connections; Worker learns "down" from an error status (Cloudflare 1033/530-class error) at call time |
| In-flight call on a drop | ExecutorDO policy (`fail` / `redeliver`) + daemon journal | Worker `fetch()` fails; no server-side queue unless one is added (keep the ExecutorDO as the queue/presence owner) |

The `Executor` interface in `src/executor.ts` is the seam: add a `TunnelExecutor implements Executor` whose `call()` is a
`fetch()` with the call ID as an idempotency header (`x-neander-call-id`). The daemon's journal dedup stays the same.

### Workers VPC binding: what exists in this toolchain

Wrangler 4.169.1 (pinned here) has both:

- `vpc_services: [{ binding, service_id }]`, created with
  `wrangler vpc service create <name> --type http --tunnel-id <uuid> --ipv4 127.0.0.1 --http-port <port>`. The Worker then calls
  `env.<BINDING>.fetch("http://127.0.0.1:<port>/exec", …)`.
- `vpc_networks: [{ binding, tunnel_id }]` (or `network_id`).

Both are **deploy-time bindings to one tunnel or service**. One binding per user device does not scale to a multi-tenant
fleet unless a per-request target can be chosen at runtime. Check this first. If it cannot, the per-device path is
option (a), a public hostname per device. The VPC binding then fits only a fixed fleet (our own sandboxes or machines).

## Prerequisites (need approval)

1. A Cloudflare account with Zero Trust enabled, an API token with `Cloudflare Tunnel:Edit` (+ `DNS:Edit` on a test zone
   for option (a)), and a test zone, e.g. `bench.example.com`.
2. `cloudflared` on the device (locally installed here: `cloudflared version 2026.8.3`).
3. The hosted Worker from `scripts/bench-hosted.sh`, deployed with an added `TunnelExecutor` and a `vpc_services`
   binding for option (b).

## Manual setup commands (superseded by `scripts/tunnel-hosted.sh`; kept for reference)

```bash
# 1. Create a remotely managed tunnel for one "device" and get its token.
cloudflared tunnel login                          # or use the API with a scoped token
cloudflared tunnel create neander-bench-dev1      # prints the tunnel UUID
cloudflared tunnel token neander-bench-dev1 > .state/tunnel-token   # 0600; never commit

# 2a. Public-hostname path: route a hostname to the daemon's local HTTP server.
cloudflared tunnel route dns neander-bench-dev1 dev1.bench.example.com
#     ingress (remotely managed, via dashboard/API): dev1.bench.example.com -> http://127.0.0.1:7777
#     protect with an Access application + service token; the Worker sends CF-Access-Client-Id/Secret.

# 2b. Workers VPC path.
pnpm exec wrangler vpc service create neander-bench-dev1 --type http \
  --tunnel-id <TUNNEL_UUID> --ipv4 127.0.0.1 --http-port 7777
#     add to wrangler.jsonc: "vpc_services": [{ "binding": "DEV1", "service_id": "<SERVICE_ID>" }]

# 3. On the device: daemon HTTP mode + cloudflared (metrics endpoint gives readiness).
node daemon/daemon.mjs --http 127.0.0.1:7777 ...           # to be added: same journal, POST /exec {id, req}
cloudflared tunnel --no-autoupdate --metrics 127.0.0.1:20241 run --token "$(cat .state/tunnel-token)"
```

## What to measure (mirror of T3 to T6, same N, same stats)

| ID | Measurement | How |
|---|---|---|
| V1 | `cloudflared` spawn to tunnel ready | Bench spawns cloudflared, polls `http://127.0.0.1:20241/ready` (200 once ≥1 edge connection); also log time to all 4 "Registered tunnel connection" lines |
| V1b | Spawn to first successful Worker→device call | Poll `/executor/:id/call` (TunnelExecutor) until `ok` |
| V2 | Per-call round trip, warm | Same as `T3.direct`: N=100 `read_file` through (a) the public hostname and (b) the VPC binding; compare with the WebSocket path from the same client and colo |
| V3 | Pi per-tool overhead | Same as `T3.pi.*` (turns with 0, 1, 10 tools) with the TunnelExecutor swapped in |
| V4a | `cloudflared` SIGKILL + restart to first OK call | As T5b |
| V4b | Network blip | Block egress to the edge for 5 s / 30 s (macOS `pfctl` anchor on port 7844 TCP+UDP) and measure time to first OK call after unblocking; record whether cloudflared fell back from QUIC to HTTP/2 |
| V4c | Detection of "device down" from the Worker | With cloudflared stopped: latency and status of the Worker's `fetch()` (expect a fast Cloudflare 1033/530-class error, not a timeout); compare with ExecutorDO `offline` (immediate) |
| V5 | In-flight call across a drop (T6 matrix) | `slow_append` 400 ms; kill cloudflared mid-call; record effects/agent-saw/duplicates. Without an ExecutorDO queue expect the `fail` column of T6; with call-ID retries plus the daemon journal expect the `redeliver` column |
| V6 | Idle | First call after 1, 5, and 15 min of idle (tunnel connections idle, no DO hibernation involved) |

Report the same p50/p95/max table plus `colo` from `curl https://<worker>/cdn-cgi/trace` and cloudflared's
`connIndex`/`location` log lines, because tunnel latency depends on which colos cloudflared connected to versus where
the DO runs.

## Questions this variant must answer

1. Is a per-call tunnel hop faster or slower than the DO-held WebSocket, from the same colo? (The WS path cost
   ~4.7 ms p50 locally in `T3.direct.client_rtt`, which says nothing about edge-to-device latency.)
2. Can Workers VPC select the target tunnel at runtime (per device), or is it deploy-time only?
3. Who owns presence and the in-flight queue? Without the ExecutorDO, nothing holds a call across a tunnel blip.
   The T6 data says the queue and dedup are what make drops safe, not the transport.
4. Cost and ops: one tunnel per device (API rate limits, tunnel count limits, token rotation, revocation latency)
   versus one DO per device.
