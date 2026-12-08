# v0 build plan: local-first, switchable to web

Status: living document, started 2026-12-08. The architecture is [`SYSTEM.md`](SYSTEM.md) v0.5 and decision [0003](decisions/0003-local-first-v0.md). Progress notes are in [`../app/docs/build-log.md`](../app/docs/build-log.md).

**Where the work lives.** Branch `v0-local-first` on the Mac mini. **Not pushed.** The app is in `../app/`. Tests are in `suite/` (the staging copy of `neander-spec`, PROCESS §1), and the app holds no tests. When `neander-spec` and the app repo exist, `app/` and `spec/` (with `suite/`) move there as they are.

## The shape

```
 browser (app/packages/web)
    │  contracts: hello · chats · submit{requestId} · stop · events (snapshot + deltas)
    ▼
 ┌────────────── v0: 127.0.0.1 ──────────────┐      later: the same contract through
 │ neander daemon (app/packages/host-node)   │      DeviceDO relay ◀── outbound WSS ── daemon
 │   session-core (platform-free) ── Pi      │
 │   SQLite per chat · Seatbelt env · keys   │      later: host-cloud runs session-core in a DO
 └───────────────────────────────────────────┘             for chats with placement: cloud
```

"Switchable to web" rests on three seams, each enforced from the first commit:

1. **`contracts`** is the only API a client knows. It contains no URLs, transports or host types. The web client takes a base URL and a credential.
2. **`session-core`** imports no `node:*` and no `cloudflare:*` (law 8 and its reverse half). It gets storage, the environment, models and a clock through `HostPorts`.
3. **`placement`** is stored per chat at creation. Exactly one host writes a chat (proposed law 16).

## Milestones

Each milestone ends with its acceptance tests green in `suite/` and a build-log entry.

### M0. Local slice (done 2026-12-08, except the F11 todo)

- `contracts`: types, validators and the protocol version for the endpoints above.
- `session-core`: `ChatSession` over a Pi `Harness`. It covers submit with a `requestId`, stop, a snapshot view, and watch, mapped to contract events.
- `host-node`, the `neander serve` daemon:
  - the chat directory (`node:sqlite`) and one Pi SQLite file per chat under `~/.neander`;
  - a token-protected HTTP API on `127.0.0.1`, with Host and Origin checks;
  - an NDJSON event stream;
  - a scripted model for tests, and Anthropic BYOK from the environment;
  - `SeatbeltExecutionEnv` for shell commands, and file tools confined to the workspace.
- `web`: a dependency-free page with a chat list, a message box and live events.
- `tools/check-boundaries.mjs`: the import-graph rule for the seams above, with a fixture that must fail.

**Acceptance (in `suite/v0/`; 16 pass, plus 1 recorded `todo`):**
- [x] create a chat, submit, get the answer;
- [x] a duplicate `requestId` makes one submission (law 10);
- [x] killing the daemon (`kill -9`) mid-tool, then restarting: the run ends, the interrupted call is reported as an error, the effect happened at most once, and no submission hangs (laws 1, 5, 10);
- [x] no token gives 401, and a foreign Host gives 403;
- [x] the sandbox denies outbound network, writes outside the workspace, and reads of `~/.ssh` and the daemon's `state/` and `chats/`;
- [x] the boundary check fails on a planted `node:` import in `session-core`.

### M1. A real coding loop on one Mac
- Pi's coding tools (`read`, `write`, `edit`, `bash`) through the Seatbelt environment; the workspace is a git checkout.
- Stop (law 11) in the UI. Keys in the Keychain (`security`), plus OpenRouter.
- Measure the local §8 gates: new-chat overhead and per-tool-call overhead.
- **Fix F11 first** (M0 finding 1): record each command's process group durably before launch, and reap or wait on startup. This turns the `todo` in `crash.test.ts` green.
- Dev servers that bind `0.0.0.0` under the Seatbelt profile (M0 finding 3).
- **F11 experiment:** find every descendant of a command on macOS (process groups, plus a `sandbox-exec` label or the `ps` session ID), including a crash between spawn and registration.

### M2. Workspace protocol, locally (laws 1–5)
- The workspace freeze on an unknown outcome, built on Pi's `beforeTool` gate (M0 finding 2), across the chats on that workspace; `needs_user` in the UI with a "check and settle" action.
- The runner fixture and crash gate (SYSTEM §9 rule 9), adapted to one process: kill after the claim, after the spawn and after the effect.
- Revisit the Quint fault set for a single-process host (0003 consequences).

### M3. Switch to web
- Google sign-in (device-code flow) and pairing (law 13).
- `DeviceDO`: the daemon dials out over WebSocket. It handles presence, the epoch and the revocation fence (law 9 as amended), and forwards `contracts` traffic.
- The web client served from the Worker uses the same `contracts`, with a relay base URL and a session credential.
- A read-only cloud copy of history (cursor plus idempotent append) for backup and the web view (law 16 and its mutant).

### M4. Git and models
- A GitLab credential broker (laws 6 and 7), a credential helper, and pinned push.
- ChatGPT sign-in on the device behind a flag (0003 decision item 5).

### After v0
- `host-cloud` (the same `session-core` in a DO) and the cloud-sandbox executor; web-only users.
- Publishing to Vercel, billing (PayerDO), and MCP.

## Ground rules for the build

- **Node 26 runs TypeScript directly** (type stripping), with no build step. `tsc --noEmit` typechecks, and `erasableSyntaxOnly` keeps the code strippable.
- **Pinned dependencies:** `@earendil-works/*` 1.6.1, the version the spec and the spike were measured on. An upgrade is its own change.
- **Lint is errors only** (PROCESS §5). Every boundary rule ships with a fixture that must fail.
- **No pushes.** Commits stay local on `v0-local-first` until the owner says otherwise.
