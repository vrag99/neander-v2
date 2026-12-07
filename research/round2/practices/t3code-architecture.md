# T3 Code architecture practices

**Checkout HEAD** `6a6c84f9906cbdfa7f533fecfc39ce18c2f4c273` · 2026-10-20 23:27:07 −07:00

Ranked for neander-v2. Paths are relative to T3 Code. Enforcement was inspected in source and CI configuration. Test execution, live branch protection, and Cloudflare behavior were unverified.

### 1. Commit order also governs publication — ADAPT

The command planner emits events and effect requests. The sink commits events, projections, receipt, and outbox together, then holds a publication permit across commit and notification. Without the permit a later sequence could reach the client first and the client would discard the earlier update. **Enforcement** is the SQLite transaction plus rollback and forced-interleaving CI tests. `6108ef3d3d` added the permit and concurrent-writer regression. Keep pure transitions per aggregate and commit Neander-owned state and tool intents in the owning DO. Test that reconnect recovers a committed update even if the DO dies before notifying. Leave Pi in charge of its conversation history. `apps/server/src/orchestration-v2/EventSink.ts:249,615` · `apps/server/src/orchestration-v2/FoundationPersistence.test.ts:1043,3051`.

### 2. Classify external work before offering retries — ADAPT

The outbox cancels process-bound work after process loss and requeues explicitly replay-safe work. The worker arms a cancellation signal, then rereads the claim before executing it. **Enforcement** is SQL state transitions and CI tests for crash reconciliation and cancellation at the claim boundary, introduced in `de34391427`. This prevents stale turns restarting or a cancelled claim launching. Use DO alarms to wake work, require an idempotency or reconciliation mechanism per retryable effect, and persist an explicit unknown outcome when device execution may already have happened. The Neander latency spike reproduced duplication in that window. `apps/server/src/orchestration-v2/EffectOutbox.ts:123,496` · `apps/server/src/orchestration-v2/EffectWorker.ts:723` · `apps/server/src/orchestration-v2/EffectWorker.test.ts:344` · `apps/server/src/orchestration-v2/FoundationPersistence.test.ts:2539`.

### 3. Command receipts survive changed state — ADAPT

T3 reserves a unique command ID inside the write transaction and consults the receipt before planning a retry. **Enforcement** is insert-if-absent, a thread-identity check, and regression tests. Duplicate requests can otherwise reapply intent or fail after the first request committed. `4fc80fcbdc` added a cross-aggregate test in v1. `27b708542c` added a test for retrying MCP thread creation after the provider was disabled. Bind Neander receipts to the authorized target, command kind, and canonical input digest. Return the original outcome on a matching retry and give completion its own state. `apps/server/src/orchestration-v2/EventSink.ts:620` · `apps/server/src/orchestration-v2/Orchestrator.ts:11541` · `apps/server/src/orchestration-v2/Orchestrator.control-reads.test.ts:1129`.

### 4. Make authorization exhaustive at the route boundary — ADOPT

The RPC middleware checks a server-owned scope table typed with `satisfies Readonly<Record<WsRpcMethod, AuthEnvironmentScope>>`. A CI test compares its keys against the actual RPC group. **Enforcement** combines a type, runtime middleware, CI tests, and lint for guarded client access and typed MCP registration. This catches missing declarations and registration bypasses. `28ce9d1c17` introduced the RPC lint rule, `2f85686d9d` added typed MCP registration and its lint rule, and `50647de014` tightened mutation-specific scopes with tests. Require the same inventory on Worker and device-facing APIs, including payload-dependent permission checks. `apps/server/src/auth/RpcAuthorization.ts:211,247,278` · `apps/server/src/auth/RpcAuthorization.test.ts:31` · `vite.config.ts:192,231,279`.

### 5. Separate compatibility from validation — ADOPT

The server and client runtime consume the same Effect Schema RPC contract, with branded ID codecs that prevent mixing thread, command, and run IDs. A decode-only union member accepts future tags while malformed payloads with known tags still fail. **Enforcement** is type checking, boundary codecs, and CI wire tests. `833b11fe0f` added an old-client test after new PR option values broke reads. `5c03ced3be` moved project-icon fallback to decode. In v1, `80d9c181da` added a fixture for legacy events missing `turnId` after those rows blocked startup. Use tolerant reads for additive display variants and explicit compatibility fixtures for device commands and persisted state. `packages/contracts/src/rpc.ts:2081` · `packages/client-runtime/src/rpc/session.ts:224` · `packages/contracts/src/baseSchemas.ts:163,258` · `packages/contracts/src/baseSchemas.test.ts:58` · `packages/contracts/src/pullRequest.test.ts:102`.

### 6. Encode resource ownership in Effect scopes — ADAPT

Provider `openSession` requires a `Scope`. The manager forks a child scope, unwinds credentials and resources after failed or interrupted acquisition, and time-boxes its wait for finalizers. **Enforcement** is the scope requirement plus lifecycle tests. `4b5c604853` added tests for interrupted startup and stale attachment cleanup after a session leak. Map scopes to live DO requests, Pi resources, and device connections. Persist cancellation intent separately and test interruption before acquisition finishes. `packages/provider-core/src/server/ProviderAdapter.ts:658` · `apps/server/src/orchestration-v2/ProviderSessionManager.ts:958,2163` · `apps/server/src/orchestration-v2/ProviderSessionManager.test.ts:1066,1239`.

### 7. Turn package entry points into a dependency graph — ADAPT

Contracts depend on Effect only. Web and mobile use client-runtime subpaths, and provider packages expose distinct client, settings, and server entry points. **Enforcement** is package export resolution, manifests, and targeted lint. `e95b57dc26` added the root-import ban during the connection rewrite. Provider import direction is documented. A whole-repo graph gate was unverified. Add a resolved-import CI check so browser code cannot reach DO, device, or Node modules transitively and contracts cannot grow application dependencies. `packages/contracts/package.json:27` · `packages/client-runtime/package.json:5,62` · `packages/provider-pi/package.json:5` · `docs/internals/adding-a-provider.md:116` · `vite.config.ts:7,181`.

### 8. Convert Effect conventions into checks — ADOPT

Services expose typed dependencies through `Context.Service` and layers, and transport code maps tagged errors. **Enforcement** is mixed. CI type checking rejects leaked requirements and ambient clocks or randomness, and lint flags reusable generator wrappers that should be `Effect.fn`. Thin handlers and bounded public error fields remain documented conventions. `25b02f4ba2` tightened compiler diagnostics and `cfb602acaa` added the function lint with fixtures. This catches hidden dependencies and missing operation spans. Run diagnostics against Worker packages in CI and keep platform runtimes at composition boundaries. `docs/internals/effect-services.md:15,40,111,125` · `tsconfig.base.json:37` · `vite.config.ts:200` · `.github/workflows/ci.yml:99,141`.

### 9. Bound replay before decoding — ADAPT

Thread catch-up checks the row count and stored bytes before decoding, then checks the encoded projection separately. A snapshot takes over when a budget is exceeded. **Enforcement** is server logic and CI tests, including a raw 10 MiB replay whose projected form fits the wire budget. `7e460f429b` added a pre-decode bound to the earlier stream after large stored payloads exposed the limits of counting rows. Keep separate storage-read and wire budgets for DO reconnects, with an explicit snapshot cursor. `apps/server/src/ws.ts:550,895,935` · `apps/server/src/orchestration-v2/ThreadStream.test.ts:129,167`.

### 10. Replace sleeps with observable milestones — ADOPT

Raw provider transcript tests exercise the real orchestration and persistence, and tests await milestones or advance `TestClock`. **Enforcement** is CI tests and lint for real-clock waits and per-test retries, with a browser override for the wait rule. `31dcc7c513` fixed timing races and `bde62061d2` made real-clock waits a lint error. These checks prevent schedule-dependent results and tests that mix real and virtual time. Recreate the production layer over durable state in Pi and device restart tests. `docs/orchestration-v2/testing-strategy.md:9,105` · `apps/server/src/orchestration-v2/testkit/OrchestratorReplayRecovery.integration.test.ts:276` · `vite.config.ts:193,223`.

### 11. Verify actual React compilation — ADOPT

The web test runs the compiler transform and requires zero bailout diagnostics. Companion lint bans manual memo hooks and memoization directives in web source. **Enforcement** is CI lint and a compiler test. `f4da08069e` widened coverage across the web app, and `2fbd4318fc` added the `use memo` ban. This catches files that build successfully while silently foregoing optimization. Use the transform that ships with the Neander web build. `apps/web/src/reactCompilerCoverage.test.ts:13,25` · `vite.config.ts:387` · `oxlint-plugin-t3code/rules/no-manual-memo.ts:6,63`.

### Anti-practices

- **An I/O-heavy orchestrator presented as a pure decider.** The 12,247-line module reads projections and the clock inside command dispatch. Pass state and time into small transition functions. `apps/server/src/orchestration-v2/Orchestrator.ts:2417,2430,11240`.
- **Thread equality as receipt identity.** The replay branch checks the thread and returns stored events without comparing command kind or payload. Bind both to the command ID. `apps/server/src/orchestration-v2/Orchestrator.ts:271,11552`.
- **Separate retry allowlists that can omit a new variant.** `satisfies ReadonlyArray<…>` checks entries for valid spelling. Use one total policy map keyed by the effect union. `apps/server/src/orchestration-v2/EffectOutbox.ts:123`.
- **Warning-only checks for known patterns.** Inline schema compilation and polling-loop lint are configured as warnings. For rules Neander depends on, gate new instances in CI. T3's effective warning failure threshold was unverified. `vite.config.ts:185,191`.
- **Deleting a bug-linked fixture in a bulk test prune.** `05696c636e` removed the settings-save regression from `d65249074b`. Equivalent coverage at HEAD was unverified. Preserve the reproduction when consolidating tests. `apps/server/src/serverSettings.test.ts:1410` at `d65249074b`.
