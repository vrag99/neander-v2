# Neander baseline: MVP (neander-2) and production (neander_backend)

Paths are shortened: `mvp/` = `/Users/garv/code/rewrite/neander-2`, `prod/` = `/Users/garv/code/neander_backend`.

## 1. What the MVP proves, and the protocol model

**Topology.** Worker router (`mvp/worker/index.ts`); `ChatObject`, a SQLite DO per chat running Pi Durable (`worker/chat.ts`); `DeviceObject`, a DO per device holding the runner's hibernatable WebSocket (`worker/device.ts`); a Node runner (`runner/neander.mjs`, `runner/workspace.mjs`). Postgres/Drizzle holds users, devices and the chat index (`worker/schema.ts`); auth is better-auth Google limited to one email (`worker/auth.ts`).

**End-to-end evidence.** `test/chat.spec.mjs` runs under `scripts/verify.sh` with a real browser, a local Worker, Docker Postgres and a real runner subprocess. Only inference is scripted (`worker/fixture-model.ts`). The run covers:
- pairing by code;
- Pi calling `read_file`, then `edit_file`, then `run_command` over the WebSocket;
- independent checks of the file bytes and of a now-passing `node --test`;
- a dropped 202 response retried with the same `operationId`, which yields exactly one turn;
- reload restoring the transcript from the DO;
- revoke keeping chat history, returning 409 for new prompts, and returning the original receipt for a duplicate `operationId`.

Other tests: `pairing.spec.mjs` (single-use codes under concurrent approval, cross-owner isolation, origin check); `revoke.spec.mjs` (device fenced even when the Postgres `revoked_at` write fails); `runner.test.mjs` (reconnect after a 502 reuses the credential); `workspace.test.mjs` (path confinement, symlinks, `.env`, BOM/mode preservation, output bounds, process-group cancel). A live variant uses Workers AI Gemma (`NEANDER_VERIFY_LIVE=1`).

**`verification/model.mjs` is a protocol model.** It is a hand-written, explicit-state, breadth-first model checker: states are deduplicated by `JSON.stringify`, and the first violation is returned with the shortest trace. It is safety-only, bounded, and checks violations on transitions, not as state predicates. There are two models:
- **Pairing** (two claimants, ticks 0–3, code expires at tick 2). Invariant: a code is never assigned to more than one owner.
- **Broker** (revoke fence vs. Postgres projection, two socket generations, two call IDs, at most one pending call). Invariants:
  1. no socket is admitted after the durable fence;
  2. no dispatch happens after `revokedAt` is recorded, which forces fence-before-projection;
  3. a reply settles only a call from the same socket generation.

  Cancel, disconnect and fence settle the pending call as `unknown`, never as success, but that is modelled, not asserted.

**Negative controls.** Four mutants (`claim-twice`, `projection-first`, `accept-stale`, `reply-stale`) must each produce their counterexample (`test/model.test.mjs`).

**How the model maps to code.** The mapping is a prose table in `verification/README.md:30-35`. No trace or refinement check ties the model to the code. `verification/README.md:37` admits the model does not prove exactly-once execution.

## 2. MVP weaknesses the rewrite must fix

**Auth and pairing.**
- `POST /api/runner/register` is unauthenticated, limited only to 10 per minute per IP (`index.ts:51-75`, `wrangler.jsonc` ratelimits).
- The code is 40 bits (`randomHex(5)`). Approval binds a runner to whichever signed-in account types the code first. The user sees no confirmation of device name, directory or shell before binding (`index.ts:105-115`). Once there is more than one tenant, a leaked or phished code hands control of a victim's runner, including shell, to the attacker.
- The rewrite should bind the device to the user's Google identity on the device side, for example with an OAuth device flow or loopback PKCE. It should also show a confirm screen and issue short-lived, rotating, device-scoped credentials.
- Today the bearer token is permanent with no expiry or rotation, and is stored in plaintext in `~/.config/neander-mvp/runner/*.json` (mode 0600) (`neander.mjs:144-164`).
- The `NEANDER_DEV_AUTH_PROFILE=host` bypass (`auth.ts:19-21,43-47`) is a runtime env check. It should be excluded at build time.
- `withDatabase` opens a fresh Postgres connection on every request (`auth.ts:10-16`), with no Hyperdrive.
- `bootstrap` makes one DO RPC per device (`index.ts:132-135`).

**Runner sandboxing.**
- File tools confine paths and deny `.git` and `.env*`, but `run_command` is `/bin/sh -c` with the user's full OS permissions and network (`workspace.mjs:97-137`). The shell can read `.env` and anything else.
- Its only protections are a 60 s timeout, a pruned env and a process-group kill.
- Shell capability is self-reported by the runner at register (`index.ts:69`).
- A subprocess survives an abrupt runner exit (`verification/README.md:37`).

**Reconnect.**
- The runner retries on a fixed 2 s delay with no backoff, jitter or heartbeat (`neander.mjs:166-174`).
- Socket close aborts the running tool (`neander.mjs:127-129`), so a network blip kills a test run.
- The DO settles the pending call with an "unknown" error (`device.ts:119-125`), and results that arrive after reconnect are dropped (`device.ts:91-93`).

**Tool-call idempotency.**
- Call IDs are stable (`${ctx.id}:${taskId}`, `chat.ts:164`), but the runner keeps no ledger, so it cannot dedupe or return a stored result.
- Mutating tools default to `replay: "unsafe"`.
- Only one pending call is allowed per device (`device.ts:54-56`), so two chats on one device fail each other.
- There is no streamed output (`api.output()` is unused).

**DO eviction mid-turn.**
- `ChatObject` awaits a live DO RPC for up to 70 s (`device.ts:59-61`).
- `DeviceObject.pending` and its timer live only in memory (`device.ts:12`).
- A deploy or eviction loses the correlation. Pi then reports `interrupted` while the runner may still be mutating files.
- The intended Pi pattern is described in §3: durable dispatch, then a parked tool, then `harness.signal()` with the result.

**Schema and contract drift.**
- `src/shared.ts` is TypeScript-only. The runner is untyped `.mjs`.
- WebSocket frames (`tool`, `cancel`, `revoked`, `{id, ok, output}`) have no version, schema or handshake, and the runner does not validate them.
- `chat-view.ts` casts Pi-internal `docs["pi.live"]`.
- Pi is pinned at 1.6.1. It is experimental, and its storage format is roll-forward-only according to the agents docs.
- There is no Drizzle schema-vs-migration check.

**Test gaps.** Open per `verification/README.md:9-16`: hosted OAuth and Neon, Worker restart mid-run, Stop after dispatch, code collision, rate-limit exhaustion, network partitions. Also:
- The coverage gate covers only `runner/workspace.mjs`. There are no Worker unit tests (e.g. vitest-pool-workers).
- Specs write rows directly into the shared Postgres (`history.spec.mjs`, `pairing.spec.mjs`).
- The reconnect fault is a hand-rolled fake server. prod's rules forbid that and require Toxiproxy.
- The model omits eviction, submit idempotency and multi-chat concurrency.

## 3. Pi Durable integration surface

**APIs used** (`worker/chat.ts`, `chat-view.ts`, `fixture-model.ts`):
- `agents/harness/pi`: `new PiHarness({ defaults: { model, maxTurns: 16 }, harness: ({ storage, context, onWake }) => Harness.open(storage, { models, registry, onWake, settings: { toolExecution: "sequential" } }, context) })`.
- `agents/lifecycle`: `Lifecycle.install(this).use(this.harness)`. This handles the alarm and wake after eviction.
- `agents/models/pi-ai`: `createAI({ binding: env.AI })`, then `ai.provider` and `ai(modelId)`.
- `@earendil-works/pi-ai/models`: `createModels().setProvider()`.
- `@earendil-works/pi-ai/providers/faux`: `fauxProvider`, `fauxToolCall`, `fauxAssistantMessage`.
- `@earendil-works/pi-durable`:
  - `createRegistry().install({ name, sections, tools })`
  - `defineTool({ name, description, parameters, replay, execute(args, api, context) })`, which uses `api.taskId` and `context.abortSignal`
  - `Harness`, `ConversationBusy`
  - the types `ConversationView` and `LiveState`
- `@earendil-works/pi-schema`: `obj`, `str`.
- `@earendil-works/chord/context`: `BACKGROUND_CONTEXT`.
- PiHarness calls:
  - `session()`, `conversation(id)`, `storage().submissionByRequest(...)`, used for the receipt-after-revoke path, which reaches into internals
  - `submit(text, { operationId, whenBusy: "reject" })`, `abort()`
  - `session().watch({ min: 40, max: 60 })` with `.value`, `.start`, `.stop` and `.closed`, streamed as SSE

**The seam.** Today the agent loop hands off to the executor at `defineTool.execute`, then `ChatObject.runOnDevice` (`chat.ts:156-173`), then the `DeviceObject.invoke` RPC, then the WebSocket, then `executeWorkspaceTool`.

Pi offers better hooks, per `node_modules/@earendil-works/pi-durable/README.md` and `node_modules/agents/docs/harnesses/pi.md`:
- **Parked tools.** `execute` memoizes a dispatch ID (`api.memo`), durably enqueues the call to the device, and returns `{ kind: "sleep", signals: [Result.key(callId)], until }`. The device DO delivers the result with `harness.signal(taskId, …)`, which reports `duplicate` or `closed` to retries. `cancel()` runs when the parked call is aborted. Mark the tool `replay: "safe"` with device-side dedupe. While parked, the DO can be evicted or hibernate.
- **The `env` ExecutionEnv option** (FileSystem plus Shell, about 25 methods; `dist/env/index.d.ts:166-304`). It would enable the built-in `CodingTools` (`read`, `write`, `edit`, `bash`), but it is chatty over a tunnel. Coarse remote tools are the likely better choice.
- **`beforeTool` gates** that park, for approvals; **`afterRun` and `hookTask`**, for post-edit tests and verification (directly useful for making agent code verifiable); and `settings.restartLimit`, `onReport`, `api.output()` streaming, and `ConversationTranscript` for paging.

## 4. Production feature surface to eventually cover

Paths below are relative to `prod/backend/modules/` unless noted. The backend has 65 routers, about 300 routes and 50 `include_router` calls in `prod/backend/main.py`.

**Auth** (`auth/`): Google and GitHub OAuth (production bearers are Google Identity Platform ID tokens); MCP, Centrifugo and NATS tokens; renewable sidecar/VM runtime JWTs (`execution_placement/runtime_token.py`). No org/team model; sharing is per-conversation invites (`chat/collaboration_service.py`).

**Projects and workspaces:** `project/`, `project_management/`, `workspace/`, `tasks/`, `starter_templates/`, plus checkout bindings and worktrees.

**Chat:** `chat/`, about 12.6k lines covering conversations, messages, search, attachments on GCS with retention, and Gotenberg document previews.

**Durable agent state:** `conversation_actor/` (single-owner actor: mailbox, snapshots, recovery, funding); `agents/actor_controller.py` (1,888 lines, ~30 routes); child conversations in `delegation/`.

**Agent runtime:**
- The loop runs on the device or cloud host in the Python sidecar (`prod/agent/neander_sidecar/server.py`). It uses `prod/agent-runtime/`, which is LangChain/LangGraph plus litellm.
- Tools run in-process. The tools include `project_shell`, file tools, `search_code`, 16 `browser_*` tools, `preview_*`, `repository`, `delegated_code` (Claude SDK or Codex CLI), skills, todos, deploy, handoff and memory.
- Permission modes are `ask_first`, `project_access` and `full_access`, with scoped grants (`prod/agent/neander_tools/permissions_models.py`).
- Local sandboxing uses macOS Seatbelt and Landlock.

**Devices and sidecar:** Electron↔sidecar gRPC on a Unix socket (`prod/proto/neander/local_runtime.proto`, 27 RPCs); sidecar↔backend HTTPS with 15 s leases fenced by `runtime_generation`/`process_epoch`; mailbox polled every 500 ms (`server.py:107-111`).

**Cloud hosts:**
- Hosts are GCE VMs (legacy) or Daytona sandboxes and shared containers, run by `prod/neander-cloud-host` as a systemd Node supervisor.
- Desktop-to-cloud handoff state machine: `runtime_handoff/executor.py`, `prod/docs/trds/desktop-to-cloud-actor-handoff.md`.
- Previews run under bubblewrap, served through the backend preview gateway.

**Model routing:** managed gateway for `/v1/responses`, `/v1/messages`, `/v1/chat/completions` (`managed_inference/gateway.py`); BYOK for OpenAI/Anthropic/OpenRouter plus ChatGPT sign-in (`cloud_credentials/`); Auto routing (`model_routing/`, `prod/model-route/`); payer order ChatGPT plan → credits → BYOK (`managed_inference/payer_policy.py:9-10`).

**Billing:** Stripe and Metronome, allowances and wallet, coupons, entitlements, and LaunchDarkly flags.

**Git:** GitHub App and webhooks, repository credentials, and a self-hosted Forgejo forge (`forge_proxy/`, `forge_provisioning/`).

**Deployments** (the largest module at 21.5k lines): Cloud Run, Neon, custom domains, GCLB edge, and Temporal.

**MCP server:** `mcp_server/` and `mcp_oauth/`.

**Realtime:** Centrifugo and NATS.

**Infrastructure:** Mongo, Redis, NATS, Centrifugo, Temporal, Pub/Sub, GCS, Gotenberg, Langfuse and Terraform. There are about 438 settings (`prod/backend/config/settings.py`).

## 5. Production pain points and what NOT to carry over

**Duplicated runtimes.**
- There are three agent loops plus a CLI:
  - the LangChain parent loop, in `framework/conversational.py` (979 lines) and `delegated_code/handler.py` (1,739);
  - the Claude SDK loop in `agent/neander_tools/agent_tools.py` (1,019);
  - the Codex loop in `codex_tools.py` (1,048);
  - `neander_cli`.
- Git logic exists in TS (`neander-sidecar-runtime/src/repository/*`, about 2.7k lines, and `neander-cloud-host/src/project-git*.ts`, about 1.3k) with Python forwarders.
- Cloud identity and storage are implemented twice, in Python and TS (`neander-cloud/`), and kept in step by a parity test.
- `neander-cloud-host/src/host.ts` mirrors Electron's initialization.
- The retired stdio tool server is still present (`agent/neander_tools/stdio_wire.py`, `proto/neander/stdio.proto`).

**Complexity hot spots.**
Handoff spans `execution_placement/handoff`, `runtime_handoff`, `cloud_start` and `neander_cloud`; deployments run on a legacy worker and Temporal; ~20 startup background loops plus startup Mongo migrations in `main.py`; `remote_api.py` is 2,126 lines; `prod/start.sh` is 1,843 lines with a GitHub-webhook tunnel broker; 47 CI workflows (~17k YAML lines).

**Test infrastructure weight.**
- 856 backend test files hold about 8.9k tests, and the test code (about 275k lines) is about twice the size of the non-test backend code.
- The root conftest mocks Mongo with `MagicMock`. 74 files use mongomock, 52 use real Mongo, and only 4 carry `integration` marks.

**Recovery gap.** `prod/docs/turn-network-recovery-policy.md` admits that tool calls have no durable effect ledger. A crash inside a tool can repeat it.

**Do not carry over:** the Python/Node split and LangChain/LangGraph; the loop-on-device polling mailbox; the 27-RPC gRPC sidecar surface; Mongo, Redis, NATS, Centrifugo, Temporal and Pub/Sub (DOs, DO SQLite and Workflows replace them); GCE, Daytona and Forgejo; settings sprawl and dead-path flags; old-desktop compat shims; mock-heavy tests; drifting docs (`backend/CLAUDE.md` cites a deleted `chat_websocket_handler.py`). Defer deployments, billing, forge and MCP until the core loop is solid.

## 6. Good practices in neander_backend worth keeping

**`nv` verification CLI and protocol** (`prod/nv-protocol/src/*.ts`, 329 lines; `prod/tools/nv/README.md`; `prod/verification/AGENTS.md`).
- **Protocol:**
  - versioned hello before any invoke, and a default-deny capability registry;
  - closed JSON schemas (Ajv strict, `additionalProperties: false`) and `schemaHash`/`version` rediscovery (`registry.ts`);
  - an effect class (`read`, `mutating`, `destructive`) and a completion type (`immediate` or `accepted`);
  - bounded frames and queues (`framing.ts`);
  - a lost mutation reply returns `outcome_unknown` and is never re-sent.
- **Recipes** import only the public SDK, drive an already-built app, need an observed postcondition read by exact command ID, never repeat a mutation to poll, and isolate fixtures per run.
- **Evidence:** `prod/verification/nv-v0-acceptance.md` is a model evidence ledger. Port this pattern as an `nv`-style public verification API over the Worker.

**Toxiproxy-only transport faults** (`prod/AGENTS.md`, "Network fault tests"; `prod/docs/failure-injection.md`).
- Every new network path needs a real-client fault test plus negative cases. Lost replies after `mark_processing`, `commit_terminal` and `consume_cancel` must not double-run.
- Missing Toxiproxy fails setup and is never faked.
- The matrix in `turn-network-recovery-policy.md` sets the acceptance target: a turn belongs to its command, not its connection; there is no turn deadline; reconcile before retrying an effect; show an explicit uncertain state.

**Test placement rules** (`prod/AGENTS.md`; `prod/docs/testing/electron-test-boundaries.md`): cheapest test that proves the behavior; headless for policy/protocol; end-to-end/native only for boundaries nothing else proves; map old assertions and keep a retirement ledger before deleting tests.

**Contract drift checks.**
- One `proto/` source with Buf lint and `breaking: FILE` (`prod/buf.yaml`).
- `make proto-check` regenerates into a temp dir and diffs (`prod/scripts/proto-codegen.sh`).
- The same pattern is used for `make product-config-check` and `mcp-catalog-check`.
- In a TS-only rewrite, keep one schema source (pi-schema / JSON Schema) for HTTP, WebSocket and tool payloads, with a CI regeneration diff.

**Boundary import tests** (`prod/docs/architecture/agent-runtime-boundary.md`): the runtime may not import host roots, and a test enforces it.

**Fencing and receipts:** generation/epoch leases, terminal receipts fsynced before remote commit, payload-fenced replay-safe replies (`prod/agent/neander_sidecar/remote_api.py`).

**CI hygiene** (`prod/docs/testing/ci-suites.md`): each collected test belongs to exactly one suite; unexpected skips fail CI; a flaky test needs an issue, owner and restore date.

**Permission and sandbox model:** the modes and grants, and Seatbelt, Landlock and bubblewrap, are a reference for runner containment.

**Keep from the MVP:** the BFS model with mutant controls, fence-before-projection revoke, `operationId` submit idempotency, atomic CAS edits preserving mode/BOM, and the `pnpm verify` evidence directory.
