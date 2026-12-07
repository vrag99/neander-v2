# External research for the Neander v2 backend

Compiled 2026-12-03. Local sources are the READMEs under `/Users/garv/code/rewrite/neander-2/node_modules` (`@earendil-works/*` 1.6.1, `agents` 0.34.1). Web pages are linked inline, with dates where the page gives one.

## 1. Pi

**What it is.** Pi is Mario Zechner's minimal terminal coding agent ([post, 2025-11-30](https://mariozechner.at/posts/2025-11-30-pi-coding-agent/)). The official repo is now `earendil-works/pi`, previously `badlogic/pi-mono`. The packages moved from `@mariozechner/*` to `@earendil-works/*`: pi-ai, agent-core, coding-agent, tui, durable, env, schema and chord. A secondary source says Zechner joined Earendil (Armin Ronacher's company) in April 2026 ([summary](https://agentic-ai.readthedocs.io/en/latest/AgentHarness/pi-dev/)).

**Design philosophy:**
- Four tools: read, write, edit and bash.
- System prompt plus tool definitions under about 1k tokens.
- No plan mode; a `PLAN.md` file does that job.
- No built-in sub-agents ("black box within a black box").
- No permission system ("YOLO"); sandboxing is left to containers.
- Full observability and control of the context.
- "If I don't need it, it won't be built."
- Extensions add what's missing. MCP was refused early on, but extensions can now register MCP servers ([extensions.md](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md)).

**CLI concepts:**
- **Session tree.** Sessions are stored as JSONL entry trees.
  - `/tree` switches branches in place.
  - `/fork` starts a new session from an earlier message.
  - `/clone` copies the active branch.
  - An abandoned branch can be summarized, and the model sees only the active branch ([sessions.md](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sessions.md)).
- **Skills.** Pi follows the Agent Skills spec: `SKILL.md` plus scripts and references. The model sees only the description until the skill is loaded ([skills.md](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/skills.md)).
- **Extensions.** These are in-process TypeScript with full OS permissions. They can add tools, intercept tool calls, change compaction, and add commands, UI, persistent entries and providers.

**pi-durable** (local README) is experimental, and its API changes between minor releases. It is the harness the MVP uses.
- **Model.** Every entry, task checkpoint and document is committed before it is shown.
  - Conversations are immutable entry logs that can be forked or reset with a handoff.
  - Generation and each tool call run as durable tasks.
  - An inbox holds steers and follow-ups.
  - Watches stream ops to UIs.
- **Extensions.** `defineExtension({tools, sections, hooks, wraps, tasks})`, with hooks such as `beforeTool`, `onYield` and `afterRun`. The registry is per process and hot-swappable.
- **Skills.** pi-durable has no skills loader of its own. `agents/harness/pi`'s `skills()` adds `activate_skill` and `read_skill_resource` tools.
- **Hosting on DOs.**
  - `openDurableObjectSqliteStorage(ctx.storage)` stores the session in the DO's SQLite.
  - With `onWake`, Pi arms no timers. The host keeps a DO alarm at the earliest sleep, plus a 60 s heartbeat while work runs.
  - `PiHarness` with `Lifecycle` from `agents` does this for you ([changelog, 2026-10-02](https://developers.cloudflare.com/changelog/post/2026-10-02-pi-harness/)).
  - `agents` pins one Pi minor version. A newer Pi's storage format blocks rollback, so you must roll forward ([Pi 1.4 changelog](https://developers.cloudflare.com/changelog/post/2026-10-22-pi-harness-pi-1-4/)).
- **Crash semantics.**
  - An interrupted model request counts as a failed retry, and its partial answer is kept.
  - Streamed output is persisted about every 1 s.
  - Interrupted tools rerun only if `replay: "safe"`; otherwise the model sees `interrupted`.
  - `restartLimit` (default 5) stops crash loops.

**Remote-executor seams:**
1. **`ExecutionEnv`** (the Harness `env` option) is built per call. A custom one can stand in for a container or a machine.
2. **`@earendil-works/pi-env`.**
   - A Rust daemon serves file and exec operations over a framed protocol.
   - `RemoteExecutionEnv` matches `NodeExecutionEnv` semantics.
   - `Connection({transport})` accepts any byte stream, including a WebSocket relay ([README](https://raw.githubusercontent.com/earendil-works/pi/main/packages/env/README.md)).
   - Earendil's own `pi-env agent` **dials an outbound WebSocket** to `radius.pi.dev`. It enrolls by **OAuth device flow** or a code, uses rotating refresh tokens, revokes by removing the machine, and backs off 1 s to 30 s when reconnecting ([agent.md](https://raw.githubusercontent.com/earendil-works/pi/main/packages/env/docs/agent.md)).
   - Caveat: the daemon **kills its processes after 30 s of silence**, and handles do not survive a reconnect ([protocol.md](https://raw.githubusercontent.com/earendil-works/pi/main/packages/env/docs/protocol.md)).
3. **Parking tools** (Pi 1.6).
   - `execute()` returns `{kind:"sleep", signals:[…]}`, and the result arrives later through `harness.signal(taskId, …)`.
   - While parked, the call holds no invocation, so the DO can be evicted.
   - The MVP's `DeviceObject.invoke` instead holds an in-memory promise with a 70 s timer.

**Limitations:**
- The API is experimental; 1.6.0 and 1.6.1 both broke it.
- One writer per storage.
- A storage error closes the Harness.
- No sandbox.
- A Cloudflare write-up of running Pi adds: no tenant isolation, streams can't resume after a DO restart, and no POSIX shell in-Worker ([dev.to](https://dev.to/cloudflare/how-i-run-the-pi-coding-agent-on-cloudflare-ld5)).

## 2. Cloudflare primitives

**Durable Objects** ([limits, 2026-11-13](https://developers.cloudflare.com/durable-objects/platform/limits/)):
- 10 GB of SQLite per object.
- Rows up to 8 MB.
- CPU: 30 s per event by default, configurable to 5 min with `limits.cpu_ms`. Each event resets the budget.
- Wall clock: unlimited while an RPC or HTTP caller stays connected. **Alarms get 15 min.**
- About 1,000 requests/s per object.
- 128 MB isolate memory.

Eviction happens after about 70–140 s idle, on deploys and runtime restarts ("1–2x/day"), and on alarm timeout (local `agents/docs/durable-execution.md`).

**Hibernatable WebSockets** ([guide, 2026-11-18](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)):
- `ctx.acceptWebSocket()` lets the DO sleep with clients still connected.
- Pings are answered automatically without waking the DO.
- Attachments are limited to 16 KiB.
- Forced updates disconnect sockets.
- **Outbound sockets opened by a DO never hibernate**, so the device should dial in.

**What happens to an in-flight LLM stream on eviction:**
- The provider connection is lost.
- Pi keeps the persisted part and retries after backoff when the alarm fires.
- Tokens already generated are billed again.

The Agents SDK `keepAlive()` (a 30 s heartbeat) reduces idle eviction.

**Agents SDK** ([limits, 2026-10-27](https://developers.cloudflare.com/agents/platform/limits/)):
- It provides `Agent` (state sync, `@callable`, scheduling, SQL), Lifecycle capabilities (PiHarness, Think, Browser), sub-agents, MCP, codemode and skills.
- The page lists 1 GB per agent, which conflicts with the DO page's 10 GB.

**Workflows** ([limits, 2026-11-10](https://developers.cloudflare.com/workflows/reference/limits/)):
- 10k–25k steps.
- 30 s to 5 min of CPU per step, with unlimited wall clock.
- 1 MiB per step result.
- `step.sleep` up to 365 days, and `waitForEvent`.

Pi's tasks already make the loop durable, so use Workflows for side jobs such as verification and maintenance.

**Containers and Sandbox:**
- Instances range from 1/16 vCPU with 256 MiB up to 4 vCPU with 12 GiB and 20 GB disk ([limits, 2026-11-30](https://developers.cloudflare.com/containers/platform-details/limits/)).
- The Sandbox SDK is a DO-driven container with exec, files, previews and terminals ([Sandbox](https://developers.cloudflare.com/sandbox/)).
- **Files are lost on sleep** unless backed up to R2 ([backups](https://developers.cloudflare.com/sandbox/sdk/guides/backup-restore/)).
- A sandbox plugs in as an `ExecutionEnv`, which fits a later cloud-workspace tier.

## 3. Device connectivity

| | (a) cloudflared + Access | (b) Outbound WSS to a per-device DO | (c) WARP / Mesh |
|---|---|---|---|
| NAT | Outbound QUIC or HTTP/2 on port 7844. Strict networks may block it. | Outbound 443. Works almost everywhere. | VPN client |
| Direction | DO calls a per-device hostname with `CF-Access-Client-Id/Secret` service-token headers | Device dials the DO; the DO pushes calls | Worker reaches the device's IP through a Workers VPC Network binding |
| Security | Google IdP protects browsers, but the DO uses a shared service token. The origin should still check `Cf-Access-Jwt-Assertion`. A long-lived tunnel token sits on the device. | Auth is ours: device-code pairing, short-lived and rotating tokens, per-call checks in the DO. No local listener. | Device posture checks, but every user joins *our* Zero Trust org |
| Latency | DO → edge → tunnel | DO → socket (one hop) | Similar |
| Reconnect / presence | cloudflared reconnects, but the DO only sees 502/530 errors and has no presence signal | We define it: `getWebSockets()` presence, backoff, call IDs, acked results | Same as (a) |
| Install | cloudflared plus the runner, and per-device API setup (tunnel, DNS, Access app) | One script: show a code, approve in a browser signed in with Google | WARP client and org enrollment |
| Revocation | Delete the tunnel or change the policy | Revoked flag plus closing the socket (the MVP has this), and revoking refresh tokens | Revoke the device |
| Cost and scale | 1,000 tunnels free, then $4.50 per tunnel per month ([Tunnels for Platforms, 2026-10-16](https://developers.cloudflare.com/tunnel/features/tunnels-for-platforms/)) | Near zero while hibernated | Seats. Workers VPC and Mesh are **beta** ([VPC](https://developers.cloudflare.com/workers-vpc/), [Mesh](https://blog.cloudflare.com/mesh/)) |

(a) references: [Access JWT validation](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/), [Workers and Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/).

**Prior art:**
- **Earendil** built `pi-env agent` on design (b).
- **T3 Code** routes over LAN, Tailscale, SSH or a **T3 Connect** relay. Pairing uses one-time links or QR codes, approval codes and scoped tokens. Sessions expire after 30 days, and `t3 auth session revoke` revokes them ([remote-access.md](https://github.com/pingdotgg/t3code/blob/main/docs/user/remote-access.md)).
- **OpenCode** uses `opencode serve` with password basic auth, and `pair --remote` goes through a relay ([server docs](https://opencode.ai/docs/server)).

All three choose an **outbound connection to a relay plus pairing**.

**Recommendation for the MVP: (b).** "Through a Cloudflare tunnel" then means a WebSocket that terminates in a DO, with no cloudflared. Hardening steps:
1. Use device-code pairing with Google sign-in through Better Auth (it has a device-authorization plugin), with rotating refresh tokens.
2. Use call IDs equal to Pi task IDs, with a runner-side job journal and acked results.
3. Move tools to **parking tools** that are woken by `harness.signal()`.
4. Consider pi-env's protocol or daemon behind a custom `transport`, but relax its 30 s kill-on-silence rule.

Revisit (a) for customers who already run Zero Trust, and (c) for enterprise fleets.

## 4. gstack (Garry Tan)

[github.com/garrytan/gstack](https://github.com/garrytan/gstack) has about 143k stars. It was pushed on 2026-12-03 at v1.106.4.0. It is a pack of `SKILL.md` slash commands plus hooks: "Ship agent-written code you can trust."

**Workflow:** Think → Plan → Build → Review → Test → Ship → Reflect.
- **Think:** `/office-hours` challenges the framing and writes a design doc.
- **Plan:**
  - `/autoplan` runs the reviews that apply.
  - `/plan-ceo-review` rethinks the product.
  - `/plan-eng-review` locks the architecture and test plan.
  - `/plan-design-review` is opt-in.
- **Review:** `/review` looks for bugs that pass CI but break production.
- **Test:** `/qa` reproduces bugs, fixes them and adds tests in a real browser. `/browse` and `/build-check` are opt-in.
- **Ship:** `/gstack-ship` runs tests and a reviewer panel, optionally with a second model, and opens a PR with evidence. `/land-and-deploy` is opt-in.
- **Reflect:** `/retro`.
- **Guards:** `/careful` (a default PreToolUse hook), `/guard` and `/freeze`.
- **Parallel crews:** `/captain` and Capy.

Self-reported evals from November 2026: the ship panel caught 78.9% of planted bugs versus 42.2% for a plain read.

**Install:**
- Claude Code (clone): `git clone --depth 1 https://github.com/garrytan/gstack ~/.claude/skills/gstack && cd $_ && ./setup`
- Claude Code (plugin): `/plugin marketplace add garrytan/gstack`
- Codex: `./setup --host codex`, then call skills as `$review`.
- Requirements: Bun 1.4.2 or later.

**Use as Neander's development workflow:**
- Run `/office-hours` and `/autoplan` for each feature.
- Run `/review` and `/gstack-ship` on each PR.
- Run `/qa` next to the MVP's Playwright `verify`.
- Keep the destructive guard on around Wrangler.
- The skills use the same `SKILL.md` format that Pi and the Agents SDK load.

**Identification:** "P-Stack skills by Lauren Dan" → "gstack skills by Garry Tan" is **plausible**. The product names differ by one consonant, and the person names share their rhythm and their "-an" endings.

## 5. "Electron Starter Kit by Grogbot"

**Not identified with confidence.**
- **Garry Tan:** none of his public repos, checked through the GitHub API, is an Electron or app starter. Neither is anything in the gstack tree. The "Lauren" template is therefore unconfirmed.
- **"Grogbot":** most likely "**Grok Bot**", a closed Electron desktop agent launched 2026-08-11 ([docs](https://docs.x.ai/grok-bot/get-started)). It has no official starter.

| Candidate | What it offers |
|---|---|
| [b-nnett/grok-bot-0.18-reconstructed](https://github.com/b-nnett/grok-bot-0.18-reconstructed) (3.6k stars) | **Best name match.** A TypeScript reconstruction of Grok Bot covering the Electron main process, a narrow preload/RPC bridge, the host, a coordinator and a local-exec daemon. Ad-hoc signing; updater disabled; tests. **No license**, so use it as a reference only. |
| [LuanRoger/electron-shadcn](https://github.com/LuanRoger/electron-shadcn) (801 stars, MIT) | Electron 45, Forge 8 and Vite. **Typed IPC with oRPC and Zod**, context isolation, and **Vitest and Playwright** in CI. Signing and updates are configured through Forge. |
| [electron/forge](https://github.com/electron/forge) (official) | Templates, makers and publishers. macOS sign and notarize plus Windows signing, Fuses, and update.electronjs.org auto-update. |
| [alex8088/electron-vite](https://github.com/alex8088/electron-vite) (5.6k stars) | Builds main, preload and renderer separately, with HMR and bytecode protection. Uses electron-builder for packaging and updates. |
| [electron-react-boilerplate](https://github.com/electron-react-boilerplate/electron-react-boilerplate) (24k stars) | electron-builder, electron-updater, Jest, and an untyped preload. |
| [pingdotgg/t3code](https://github.com/pingdotgg/t3code) (MIT) and [emdash](https://github.com/generalaction/emdash) | Shipping agent desktop apps that can serve as references. T3 Code covers remote pairing. |
| [Learn with Hasan template](https://learnwithhasan.com/boilerplates/electron-starter-template/) (paid) | Marketed as "built for Claude Code": Electron 41 with agent rules files. |

For a desktop runner, start from electron-shadcn, add Forge signing, and borrow T3 Code's pairing approach. Ask the user for the link that names "Grogbot".
