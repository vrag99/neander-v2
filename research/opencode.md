# OpenCode: lessons for neander-v2

I studied `/Users/garv/code/opencode` at commit `05099eaa0b` (Nov 2026, v2.2.5). Paths are relative to that repo.

**`packages/opencode` no longer exists.** V2 is split into layered packages:
- `schema` (contracts), `core` (behaviour and persistence), `protocol` (the HTTP API)
- `server`, `client` (generated), `sdk` (in-process host)
- `cli`, `tui`, `app` (web), `desktop` (Electron), and `ai` (their own LLM library)

The dependency direction is enforced (`AGENTS.md` top; `CONTRIBUTING.md` "Packages"). Everything is built on Effect v4 and Drizzle/SQLite.

**The most important finding:** OpenCode already boots its whole server and agent loop inside a Cloudflare Durable Object (section 5).

## 1. Client/server split

- **The contract is code.** Endpoints are Effect `HttpApiEndpoint`s in `packages/protocol/src/groups/*.ts`, with payloads from `packages/schema/src`. Server assembles them into one `HttpApi` (`packages/server/src/api.ts`).
- **Generated clients.** `packages/client/script/generate.ts` (their own `@opencode/httpapi-codegen`) emits Promise and Effect clients plus `packages/protocol/openapi.json`.
- **Drift fails CI** (`check:generated`, `.github/workflows/check-test.yml:140-148`). Generated files are never hand-edited, and renames get codegen-made deprecated aliases.
- **Experimental lane.** New endpoints start under `/api/experimental/<group>`, enforced by a test (`packages/protocol/test/experimental-identifiers.test.ts`).
- **Streaming.**
  - One global SSE endpoint, `GET /api/event`, is "volatile by contract" (`protocol/src/groups/event.ts`). Each event is encoded once, each connection has its own 4,096-frame dropping queue, and a slow client is cut off (`specs/v2/event-stream-architecture.md`, `server/src/event-feed.ts`).
  - The durable, replayable `sessions.log({after, follow})` subscribes before replaying, then emits a sync marker (`specs/v2/session.md`).
- **Attachment.** The TUI and desktop find one elected, version-checked local service and use Basic auth (`client/src/service.ts`). Pairing codes are one-time (`server/src/pairing.ts`). `@opencode/sdk` runs the same router in memory (`packages/sdk/README.md`).

## 2. Session and agent loop

**Event-sourced.**
- Durable events (`session.inbox.enqueued`, `session.step.*`, `session.tool.called/success/failed`, `session.compaction.*`, …) are versioned with a per-aggregate `seq` (`schema/src/session-event.ts`).
- `core/src/bus.ts:300-390` appends each event and runs its projectors in **one transaction**, and detects replay divergence.
- Projections: `session`, `session_message`, `session_part` (one row per part), `session_inbox` (`core/src/session/sql.ts`).
- Text, reasoning and tool-input deltas are live-only and never replayed.

**Messages** (`schema/src/session-message.ts`): assistant content is `text | reasoning | tool`. Tool state is the union `streaming → running → completed | error`. Messages carry the snapshot range, tokens, cost, error and retry.

**Admission is separate from execution** (`specs/v2/session.md`; `AGENTS.md` "Session Core").
- `prompt` writes an idempotent durable inbox row, then sends an advisory `wake`.
- `steer` delivers at the next safe step boundary, and `queue` delivers when the session is idle.
- Compaction and move are control items in the same inbox.

**There is no in-memory tool loop.** Each step is one `llm.stream` call over *reloaded* history (`core/src/session/runner/step.ts`).
- Tool calls are persisted before their side effects. They run concurrently, and terminal events publish in order.
- Retry is narrow: rate limits, provider-internal errors, undelivered transport and incomplete streams (`core/src/model-retry.ts`).

**Compaction** (`core/src/session/compaction.ts`). The runner estimates request size against the context window plus output headroom. Over budget, it stores a structured rolling summary plus recent context, and the full transcript stays durable. At most one overflow-triggered compaction runs per step, and only before durable output.

**Abort and resume.**
- `POST /api/session/:id/interrupt` uses Effect interruption (`protocol/src/groups/session.ts:672`).
- A write-ahead execution claim survives crashes. On boot, `resumeSuspendedSessions` fails orphaned running tools (never replaying them) and resumes with bounded attempts (`core/src/session/execution/restart.ts`).
- This is explicitly not exactly-once.

## 3. Tools and permissions

**Tool definition** (`specs/v2/tools.md`, `core/src/tool.ts`, `core/src/tool/runtime.ts:64-87`):
- One value holds `input`/`output` schemas (Effect, Standard Schema, or JSON Schema for MCP) and one `execute`.
- It returns `output` (machine value), `content` (what the model sees, stored durably) and `metadata` (UI).
- Invalid input never executes. `ToolFailure` is model-visible, but interruption and defects never become tool results, and `catchCause` is banned (`core/src/tool/AGENTS.md`).
- Each model request captures a snapshot of the scoped registrations.

**Truncation** (`core/src/tool-output.ts`): limits are 2,000 lines and 50 KiB. The full output is spooled to `tool-output/tool_<id>` for 7 days, and the model gets a marker with the path. **The spec says head+tail, but the code keeps only the head.**

**Permissions** (`core/src/permission.ts`):
- A rule is `{action, resource, effect: allow|ask|deny}` with wildcards. The last match wins, and no match means `ask`.
- Configured agent and session denies win first. Saved "always" approvals come next, then the `permission.evaluate` hook, then unattended mode.
- An `ask` emits `permission.asked`. Clients reply at `POST /api/session/:id/permission/:requestID/reply` with `once | always | reject`. A reject with feedback becomes a `CorrectedError` and the model continues; a bare reject interrupts the step.
- Tools call `permission.assert` themselves. Paths outside the project need `external_directory` (`file-access.ts:86-136`).
- Shell commands go through a hand-written scanner with an arity table (`core/src/shell/scan.ts`, `parse.ts`).
- Org policy statements can only restrict (`specs/v2/provider-policy.md`).

**Gaps.**
- No OS sandbox.
- Formatters run on write (`file-write.ts:83-90`), but LSP diagnostics after edits are a TODO (`tool/plugin/edit.ts:257`).
- Verification means per-step git snapshots plus revert.

**Code Mode** (`packages/codemode`): a sandboxed JS-like interpreter that can only call host tools, behind one `execute` tool.

## 4. Provider abstraction

`packages/ai` **replaces the Vercel AI SDK**:
- Protocols (about 50) handle request bodies, framing and stream decoding into `LLMEvent`s.
- Routes combine a protocol with endpoint, auth and transport (HTTP or WebSocket). 73 providers are built from these.
- It also has typed `AIError.isRetryable`, a cache-breakpoint policy (`src/cache-policy.ts`) and `TestLLM` (`src/testing.ts`).

`@ai-sdk/*` remains bridged (`core/src/aisdk.ts`), and `aisdk-native.ts` rewrites it to native routes. The catalog is models.dev with a bundled snapshot floor (`core/src/models-dev.ts`). New providers go to models.dev, not into code (`CONTRIBUTING.md`).

## 5. Cloudflare

**Infra** (SST v4 with `home: "cloudflare"`; `sst.config.ts`, `infra/*`) is thin:
- an `Api` Worker (`packages/function/src/api.ts`), Astro docs and a static web app (`infra/webapp.ts`);
- a `Share` Worker that now only says sharing is discontinued; the v1 share/sync DO was deleted (#57548);
- many legacy adoptions, such as Pulumi aliases and unused `ZenData` buckets.

**The workerd profile is the real asset.** `packages/server/src/workerd.ts` and `packages/sdk/src/workerd.ts` boot the **full core inside a Durable Object**.
- `core/src/database/sqlite.workerd.ts` puts an Effect SqlClient over `ctx.storage.sql`. Its rules: no BEGIN/COMMIT/SAVEPOINT (use `storage.transaction`), no nested transactions, no pragmas, foreign keys always on, at most 100 bindings.
- Local services are swapped through a layer replacement graph:
  - FileSystem and Pty "die until a remote sandbox backs them";
  - Npm returns a typed failure;
  - Snapshot and Vcs are no-ops;
  - plugins are precompiled only.
- Lessons in the comments:
  - Build the layer **eagerly**, because an aborted lazy first request wedges workerd (`server/src/fetch.ts`).
  - Keep one host per DO.
  - Event persistence is mandatory, because eviction mid-turn is recovered by the boot-time resume sweep.
- Tests use a bun:sqlite `DurableObjectStorage` emulator (`core/test/fixture/durable-object-storage.ts`, `server/test/workerd.test.ts`). `server/script/workerd-probe.ts` fails if `bun:` imports leak into the workerd bundle.

## 6. Remote execution

The seam exists, but no implementation ships yet.
- A `Location` is `{directory, workspaceID?}` (`schema/src/location.ts`). Runner, tools, permissions and filesystem are Location-scoped, and execution is keyed by session ID.
- `WorkspaceDriver` (`core/src/workspace/driver.ts`) has `create` (idempotent per workspace), `connect`, `suspendForIdle` and `destroy`.
  - It persists an opaque JSON `binding`.
  - `connect` returns an `EnvironmentDriver`: a process `spawner` plus optional file overrides.
- If only a spawner is supplied, file operations become shell scripts with exit-code results 44/45/46 (`core/src/environment/exec-defaults.ts`).
- The registry ships empty.
- Sessions can *move* between Locations through an inbox control item.
- `packages/process-daemon` (Rust) is a PTY daemon with authenticated ownership and handoff.

## 7. Testing, CI, lint, types and specs

**Tests.**
- About 1,500 test files, run per package; running from the root is blocked.
- `core/test/lib/effect.ts`: `it.effect` (TestClock), `it.live`, and `refuseNetwork`.
- `packages/http-recorder` provides provider cassettes; a missing cassette fails in CI.
- `packages/simulation` provides a scripted provider on an in-memory network.
- There are fast-check property tests. Mocks are discouraged, and test skills live in `.opencode/skills`.

**CI.**
- `check-test.yml`: turbo `--affected` tests on Linux and Windows, generated-code drift checks, build smoke tests, and sharded Playwright with a `@quarantine` tag.
- `check.yml`: lint, then `tsc`.
- Husky pre-push runs `bun run check`.

**Lint and types.**
- oxlint has all default categories off. They rely instead on custom "anti-slop" plugins (`script/oxlint/`) and ast-grep rules with snapshot tests (`script/ast-grep/`).
- The base config is strict, but core disables `noUncheckedIndexedAccess`.
- `bun check` runs locally, while `tsc` 7.1 in CI is authoritative.

**Specs** (`specs/v2/README.md`):
- "Current contracts" (session, tools) state cross-module laws. There are also decision records (event stream, provider policy) and historical documents.
- Authority is per concern, and backlogs are banned.
- This documents invariants. It is not spec-driven development, and it drifts.

## 8. AGENTS.md conventions

- **Process:** regenerate the client after API changes, keep the dependency direction, short branch names, conventional commits.
- **Style:** no `else`, no destructuring, no import aliases or star imports, `const` only, validate at the boundary, no speculative helpers, avoid try/catch and `any`.
- **Flags:** feature flags (`packages/schema/src/config/flag.ts`) are on in dev and off in release, and are deleted on ship. The server never waits for plugins.
- **Session Core invariants:** "no in-memory tool loop", "a step is one LLM call".
- **Nested guidance:** 15 nested `AGENTS.md` files (for example `core/src/tool/AGENTS.md`).

## Verdict: top 10 to adopt

1. **Event-sourced sessions.** Store versioned durable events with a per-aggregate sequence, and run the projector in the same transaction (`core/src/bus.ts`). Deltas stay live-only. This fits DO SQLite.
2. **A durable inbox separate from execution.** Idempotent IDs, an advisory wake, and steer/queue delivery. A DO alarm then just drains.
3. **No in-memory tool loop.** Each step is one LLM call over reloaded history, and each tool call is persisted before its side effects. Wrap Pi at step granularity.
4. **A write-ahead execution claim plus a boot-time resume sweep** that fails orphaned tools and never replays them. Build eagerly and keep one host per DO (`server/src/workerd.ts`, `fetch.ts`).
5. **The DO SQLite adapter rules and test harness.** Use `storage.transaction`, no nesting, no pragmas, at most 100 bindings. Test with a bun:sqlite emulator and a bundle probe.
6. **A narrow remote-execution seam.** Our device tunnel is a `WorkspaceDriver`/`EnvironmentDriver`: idempotent connect, an opaque persisted binding, and a spawner plus file operations.
7. **An API contract defined in code.** Generate the clients and OpenAPI, fail CI on drift, and keep a test-enforced experimental lane.
8. **A three-value tool result** (`output`, `content`, `metadata`). Validate both directions, spool oversized output (to R2 for us), and never treat interruption as a tool result.
9. **Last-match-wins permissions.** Deny wins, replies are once/always/reject, a reject can carry feedback, and org policy can only restrict.
10. **Executable conventions.** AST lint rules with tests, `refuseNetwork`, provider cassettes, a scripted fake LLM, and flags deleted on ship.

## Anti-patterns to avoid

- **Unchecked spec drift.** The truncation spec and code disagree. Bind specs to tests.
- **Weak edit verification.** No sandbox, LSP diagnostics are a TODO, and snapshots need git. Verification is Neander's differentiator.
- **Scope creep and v1 baggage.** `v1/` translators, 19 patched dependencies, and voice, image, schedules and artifacts all live in core.
- **Infra fossils.** Alias hacks, retained dead buckets, and a hard-coded account ID.
- **Weakened strictness.** `noUncheckedIndexedAccess` is off, and two typecheckers disagree.
- **An overloaded AGENTS.md.** Dense jargon; keep invariants short.
- **Effect lock-in.** It needs lint suites to police misuse. Adopt Effect deliberately or not at all.
- **The elected local-service model.** Don't port it; a DO is already a single writer.
