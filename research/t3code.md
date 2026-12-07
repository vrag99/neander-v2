# T3 Code engineering practices: research for neander-v2

Source: `/Users/garv/code/t3code`. Paths are relative to that repo.

## 1. Monorepo layout and package boundaries

- **Workspace:** pnpm (`pnpm-workspace.yaml`) with `apps/*` (server, web, desktop, mobile), `packages/*`, `infra/relay` (Cloudflare Workers and DOs via Alchemy), `oxlint-plugin-t3code`, and `scripts`. A `catalog:` plus `overrides` pins a single Effect copy (`effect: 4.0.5`). A comment in the file notes that schemas fail to decode under a second copy.
- **`packages/contracts`:** Effect `Schema` definitions only, and its only dependency is `effect`. Every RPC lives in `src/rpc.ts` (`WsRpcGroup`), so the server, web, mobile, and desktop compile against the same payload, success, and error schemas. AGENTS.md says: "Change the schema and the server, web, mobile, and desktop all follow."
- **`packages/shared`:** runtime utilities exposed through subpath exports with no barrel (`DrainableWorker.ts`, `KeyedLock.ts`, `nodeSqliteClient.ts`).
- **`packages/client-runtime`:** connection and state logic shared by web and mobile. A `no-restricted-imports` rule in `vite.config.ts` bans its root import.
- **Provider packages:** `packages/provider-core` holds the adapter interface and `ProviderHost`. Each driver has its own package (`provider-pi`, `provider-cursor`, and others), and `provider-testing` holds replay and fake-CLI helpers. Each driver package exports `./client` (browser- and React Native-safe), `./settings`, and `./server`, and never imports `apps/server` (`docs/internals/adding-a-provider.md`).
- **No build step:** internal packages export `.ts` source directly (`"import": "./src/index.ts"`).

## 2. Effect-TS usage

The rulebook is `docs/internals/effect-services.md`, re-checked on every PR by an AI reviewer (`.macroscope/check-run-agents/effect-service-conventions.md`).

- **Services:** each module has, in order, tagged errors, a `Context.Service` tag with its interface inline, a private `make`, and `layer = Layer.effect(Tag, make)`. Dependencies come from `yield*` and never from parameters, so the types show what a service requires. Modules are imported as namespaces. Moving a service leaves no re-export shims.
- **Thin transports:** a `ws.ts` handler decodes input, calls one service method, and maps errors. MCP tools, scheduled tasks, and the CLI reuse the same method.
- **Errors:** `Schema.TaggedError` with bounded structured attributes. Messages are never built from `cause`, and payloads and credentials stay out of attributes. Errors map to transport errors only at the transport. Code catches with `Effect.catchTags`.
- **Tracing:** `Effect.fn("Service.op")` creates a named span. `fnUntraced` is reserved for hot paths, with the reason written next to it.
- **Runtimes:** `ManagedRuntime` and `runPromise` appear only at framework edges.
- **Determinism via the type checker:** `tsconfig.base.json` raises these `@effect/language-service` diagnostics to errors: `globalDate`, `globalRandom`, `globalTimers`, `globalFetch`, `globalConsole`, `cryptoRandomUUID`, `leakingRequirements`, `missingEffectServiceDependency`, and `preferSchemaOverJson`.
- **Scope and concurrency:**
  - `ProviderAdapterV2.openSession` requires `Scope.Scope`, so closing the scope kills the session (`packages/provider-core/src/server/ProviderAdapter.ts`).
  - Fibers use `Effect.forkScoped`.
  - Shared primitives are `DrainableWorker` (`packages/shared/src/DrainableWorker.ts`: a TxQueue with an outstanding counter, whose finalizer drops queued items), `KeyedLock`, `KeyedCoalescingWorker`, `Semaphore`, and `PubSub` (`EventSink.ts`).
- **Swapping layers in tests:** `@effect/vitest` provides `it.effect` (TestClock) and `it.layer(...)`, which about 150 server test files use. The relay's Durable Object store runs on `@effect/sql-sqlite-do` in production, and its test provides `NodeSqliteClient.layer({ filename: ":memory:" })` instead (`infra/relay/src/hooks/HookInboxObject.ts`, `HookInboxStore.test.ts`).

## 3. Wire protocol

- **Transport:** Effect RPC over WebSocket with JSON serialization (`RpcSerialization.layerJson` at `apps/server/src/ws.ts:3214` and `packages/client-runtime/src/rpc/session.ts`). Each method is `Rpc.make(name, {payload, success, error, stream?})`, so payloads are schema-validated on both sides.
- **Authorization:** `RpcScopeAuthorization` middleware authorizes every call on the group. A connected socket is not a grant. Clients mirror scopes through `CLIENT_GUARDED_RPC_SCOPES` (`packages/contracts/src/clientRpcPermissions.ts`), but the server stays authoritative.
- **Versioning without a version number:**
  - Capability flags in the environment descriptor (`ExecutionEnvironmentCapabilities` in `contracts/src/environment.ts`; `docs/internals/overview.md`).
  - Opt-in request flags, for example `acceptBoundedSnapshot`.
  - `ForwardCompatibleUnion` (`contracts/src/baseSchemas.ts:163`): unknown tags decode to `UnknownUnionMember` and are dropped, while known tags must decode fully.
  - Persisted events must remain decodable on replay.
- **Reconnect and replay:**
  - Subscriptions take `afterSequence`. Snapshots return `snapshotSequence`, and the client resumes from that sequence.
  - Catch-up replays at most 128 events or 1 MiB, then falls back to a bounded snapshot (`docs/internals/performance-regressions.md`).
  - One supervisor per environment owns retries, using jittered exponential backoff capped at 5 minutes (`client-runtime/src/connection/supervisor.ts`).
  - Subscriptions follow replacement sessions. Mutations are never replayed automatically, because idempotency belongs to the operation (`docs/internals/connection-runtime.md`).
  - Large tool bodies are omitted at the wire boundary.

## 4. Provider abstraction

- **The adapter:** `ProviderAdapterV2` has `getCapabilities`, `planSelectionTransition`, and a scoped `openSession`. That call returns a `SessionRuntime`:
  - `events: Stream<ProviderAdapterV2Event>`.
  - Required operations: `ensureThread`, `resumeThread`, `startTurn`, `steerTurn`, `interruptTurn`, `respondToRuntimeRequest`, `readThreadSnapshot`, `rollbackThread`, `forkThread`.
  - Optional operations: `compactThread`, `stopSubagent`, `injectHistory`, `mcpApps`, `hasPendingBackgroundWork`.
  - Each failure has its own tagged error.
- **Event normalization:** a Schema union of entity upserts (`provider_thread.updated`, `provider_turn.updated`, `node.updated`, `subagent.updated`, `message.updated`, `turn_item.updated`, `runtime_request.updated`, `plan.updated`), plus `turn.terminal` (with status, classified failure, and `threadDisposition`). There is also a never-persisted `command_output.delta`.
- **Invariants** (`docs/orchestration-v2/README.md`):
  - "App ids are primary. Provider ids are refs."
  - Child completion never closes the parent run.
  - Behavior is driven by capability flags, never by the provider's name. A capability that is advertised but fails is a bug.
  - A permission mode is offered only if the provider enforces it natively.
- **Instances and Pi:** a driver kind is separate from an instance, so two accounts never share state (`docs/internals/providers.md`). Pi runs as a subprocess in RPC mode (`packages/provider-pi/src/server/rpc.ts`).
- **Known traps:** `adding-a-provider.md` lists traps several adapters hit, each of which needs a replay fixture: stop before turn start, settings written before they are advertised, the "default" model sentinel, work after the turn settles, and symlinked cwd.

## 5. Orchestration and persistence

- **Pure decider:** `apps/server/src/orchestration-v2/Orchestrator.ts` serializes commands and decides events with no I/O. It is 12k lines, which you should not copy.
- **One transaction:** `EventSink.ts` commits events, projections, the command receipt, and outbox rows in a single SQLite transaction. Subscribers see events only after the commit.
- **Idempotency:** each command carries a `CommandId`. `CommandReceiptStore.insertIfAbsent` returns the original receipt on retry. A payload mismatch raises `OrchestratorCommandIdConflictError`, and a previously rejected command raises `OrchestratorCommandPreviouslyRejectedError`. An acknowledgement means the intent committed, not that the work finished.
- **Outbox:** `EffectOutbox.ts` uses lease claims (`attempt_count`, `lease_owner`, `lease_expires_at`). `EffectWorker.ts` executes the effects and feeds results back as commands.
- **Crash recovery:** `reconcileAfterProcessLoss` requeues `REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS` (cleanup, checkpoint, detach) and cancels `PROCESS_BOUND_EFFECT_TYPES` (turn start, interrupt, steer, respond). `ProviderRuntimeRecoveryService.ts` retires orphaned work before admitting new work.
- **Storage:** `effect/sql` over a `node:sqlite` client, in WAL mode with `synchronous=NORMAL` (`apps/server/src/persistence/Sqlite.ts`). Migrations are numbered, and some have dedicated tests (`Migrations/016_*.test.ts`).
- **Checkpoints:** hidden git refs (`checkpointing/CheckpointStore.ts`). Revert is rejected before touching files if the provider cannot roll back.

## 6. Testing strategy

- **Principle** (`docs/orchestration-v2/testing-strategy.md`): a few high-value integration tests. The path is command → real Orchestrator → real adapter → replayed provider transport → real sink and projections. Doubles are allowed only at process, network, clock, id, and filesystem boundaries. Mocking the orchestrator, adapter, normalizer, or projector is forbidden, and so is feeding pre-normalized events.
- **Replay fixtures:**
  - Raw recorded NDJSON (`expect_outbound`, `emit_inbound`, `runtime_exit`), one transcript per provider per scenario, across 92 scenarios (`orchestration-v2/testkit/fixtures/simple/pi_transcript.ndjson` and others).
  - Recorders live at `apps/server/scripts/record-*-replay-fixture.ts`.
  - Outbound assertions prove that the app sent the right frames.
- **Determinism:** `testkit/DeterministicRuntime.ts` provides `TestClock` and `Random.withSeed`. Tests drain the worker or await a `Deferred` or persisted event, and never sleep. The root `vite.config.ts` sets `retry: 0` ("Flaky tests are fixed, not retried"), fakes all timers, and disables `allowOnly` in CI.
- **Restart tests:** these rebuild the outermost layer against the same SQLite file (`testkit/OrchestratorReplayRecovery.integration.test.ts`). There are no restart-only production methods.
- **Performance budgets as tests:** `vp run test:perf:v2-wire`.
- **Gaps:** there are no coverage gates and no property-based or simulation tests beyond replay plus `TestClock`.
- **CI** (`.github/workflows/ci.yml`):
  - Affected-job detection.
  - Lint, `knip:check`, generated-code `--check`, and `vp check`.
  - Build and typecheck.
  - Server tests sharded by measured weights (`scripts/update-test-shard-weights.ts`).
  - Playwright browser tests and release smoke.
  - Separately: `windows-tests.yml` and `pr-size.yml`.

## 7. Code-quality enforcement

**Custom oxlint rules** (`oxlint-plugin-t3code/rules/`, each with its own test, wired in `vite.config.ts`):

- **Test determinism:**
  - `no-wall-clock-in-tests`: bans `Date.now` and `performance.now`.
  - `no-real-time-wait-in-tests`: requires awaiting a milestone or using `TestClock`.
  - `no-polling-loop-in-tests`: bans spin loops.
  - `no-test-timeout-or-unreasoned-skip`: bans timeouts and retries; a skip needs `// quarantine: #issue`.
  - `no-test-in-loop`: use `it.each`.
  - `no-manual-effect-runtime-in-tests`: requires `@effect/vitest`.
  - `no-dom-test-environment`.
  - Browser-test rules: `require-disposable-render` and `no-frame-waits-in-browser-tests`.
- **Effect style:**
  - `prefer-effect-fn`: named spans.
  - `prefer-catch-tags`.
  - `no-inline-schema-compile`: hoist decoders to module scope for performance.
- **Security boundaries:**
  - `no-rpc-permission-bypass`: raw RPC clients only inside `rpc/`.
  - `no-raw-mcp-registration`: every MCP tool declares `McpToolAccess`.
- **Portability:** `namespace-node-imports` and `no-global-process-runtime`.
- **Hygiene:**
  - `require-suppression-reason`: every disable directive says why.
  - `no-low-value-comments`: rejects comments that restate code.
- **UI and mobile:** about ten rules, not relevant to neander.

**Other enforcement:**

- **TypeScript:** `tsconfig.base.json` sets `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `verbatimModuleSyntax`, and `erasableSyntaxOnly`. Typechecking uses TS 7 via `tsc-rs`.
- **knip:** `knip.jsonc` and `knip:check` run per workspace with `--exports`, so an unused export fails CI. A custom Schema preprocessor lives at `scripts/knip-schemas.ts`.
- **Formatting and hooks:** `vp fmt` (oxfmt) with `sortPackageJson`. The pre-commit hook `.vite-hooks/pre-commit` runs `vp staged`, which formats staged files. Lint runs with `--report-unused-disable-directives`.
- **Review policy:** `.macroscope/approvability.md` makes any PR that adds a suppression or changes a product default require human review.

## 8. Agent-facing conventions

These come from `AGENTS.md`; `CLAUDE.md` is just `@AGENTS.md`.

- A glossary pins the vocabulary.
- **"Three ways to hurt yourself":** never kill a process by pattern match, never write to the live DB, and never bake origins into the bundle. Worktrees get isolated state and derived ports. `migrate-dev-db` seeds from a read-only copy of real data.
- **"Hit every surface" checklist:** clients, providers, MCP and agents, contracts, reverse states ("a one-way door is a bug"), connection modes, and docs.
- **Verification:** the smallest proof, never repo-wide checks ("CI owns the full suite"). Backend changes ship with focused tests. The drain-not-sleep rules are listed alongside the lint rules that enforce them.
- **Taste:** "Complexity belongs at the adapter boundary. Orchestration stays pure, UI stays dumb." Comments explain why. A rule that fights the task needs loud human sign-off.
- **Docs:** `docs/internals/` records decisions and traps only. Plans and scratch notes are never committed.
- **Vendored references:** `.repos/` holds read-only upstream source (`effect-smol/LLMS.md`, `alchemy-effect`) so agents copy real APIs.
- **Setup:** `t3.json` runs worktree setup automatically. Skills live in `.claude/skills/`.

## Verdict: top 10 to adopt

1. **A Schema-only `contracts` package with Effect RPC groups and auth middleware.** It covers the client and device tool-execution protocols, and is exported as source.
2. **A pure decider plus a single-transaction sink** (events, projections, receipt, and outbox). A DO's single-threaded actor plus `transactionSync` on its SQLite maps onto this directly.
3. **`CommandId` receipts** (insert-if-absent, with a conflict error). This is essential for retrying devices and clients.
4. **An outbox with a replay-safe vs process-bound split** for recovery, driven by DO alarms. A device tool call whose device disconnected is process-bound: retire it, do not replay it.
5. **`afterSequence` subscriptions** with bounded catch-up and snapshot fallback, `ForwardCompatibleUnion`, and capability flags instead of version numbers.
6. **A normalized adapter event union (entity upserts plus terminal) and a capability struct**, with Pi as the first adapter.
7. **Replay-transcript integration tests:** record raw Pi and device frames, assert outbound frames, and run the real decider and projections. Add what T3 lacks: fast-check over command sequences, and kill or restart the DO between steps.
8. **Determinism enforced by tooling:** language-service `global*` diagnostics as errors, `TestClock` and seeded `Random`, `retry: 0`, and ports of the test lint rules.
9. **Service conventions:** thin transports, `Context.Service` + `make` + `layer`, bounded `TaggedError`s, `Effect.fn` spans, and `catchTags`, mirrored in an AI review check.
10. **Agent scaffolding:** an AGENTS.md (glossary, hazards, every-surface checklist, smallest proof), `require-suppression-reason`, strict tsconfig, `knip --exports` in CI, and `.repos/` references for Effect and Pi.

## Avoid or adapt (desktop and local specifics)

- **Process management:** subprocess provider CLIs, `node-pty`, process-group kills, and installer and update logic (`providerMaintenance.ts`). Pi runs in-process in the DO, and devices own processes.
- **Checkpoints:** hidden-git-ref checkpoints on the local filesystem. In neander, checkpoints belong on the device or in R2.
- **Storage and workers:** one global `node:sqlite` DB in WAL mode, plus a lease-polling global worker. Use per-thread DO SQLite and alarms, and D1 only for cross-DO indexes.
- **Local-app specifics:** Electron, Expo, Hermes, and UI lint rules; worktree port derivation; live-DB hazards; and tailnet sharing.
- **The 12k-line orchestrator:** split deciders per aggregate.
- **Workers limits:** build layers per isolate or DO, bound `PubSub` fan-out, use hibernatable WebSockets, and design for DO message and CPU limits early. T3's wire-omission budgets are a good model.
