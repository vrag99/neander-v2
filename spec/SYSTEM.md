# Neander v2 system specification

Status: **draft v0.3**, 2026-12-08. This is the source of truth for the architecture. Code, models and tests conform to it. A change to anything in sections 2, 3, 5 or 6 needs a human-reviewed diff to this file; those sections are meant to be `CODEOWNERS`-protected. How to change this file, and when a change is required: [`PROCESS.md`](PROCESS.md).

Sources: `research/README.md` (working decisions), `research/astra-round1.md` (review), `research/verification.md` (ladder), `research/billing.md` (ledger), `research/frontend-and-state-machines.md` (deciders, XState), `spikes/latency/RESULTS.md` (measurements). Where this spec and a research file disagree, the spec wins and the research file is historical.

## 0. Why this spec exists, and what is formal

Neander is a complex system, but not an algorithmically complex one. Its risk is in how components that each own some state interact under failure: eviction, deploys, dropped sockets, device crashes. Published evidence says that is where design-level formal methods pay off:
- AWS's TLA+ models found DynamoDB bugs needing 35-step traces ([CACM 2015](https://cacm.acm.org/magazines/2015/4/184701-how-amazon-web-services-uses-formal-methods/fulltext)).
- Ordinary production failures, by contrast, come mostly from untested error handling. 92% of catastrophic failures in the study were mishandled signalled errors ([Yuan et al., OSDI 2014](https://www.eecg.utoronto.ca/~stumm/Papers/Yuan-OSDI-14.pdf)).
- Even verified systems fail in the unverified glue between components ([Fonseca et al., EuroSys 2017](https://www.cs.purdue.edu/homes/pfonseca//papers/eurosys2017-dsbugs.pdf)).

So:

| Part | How it is specified | How it is checked |
|---|---|---|
| ToolCall + Device + Session under the failure model (§4, §5) | **Quint model** (`spec/quint/`, to be written) | `quint run` on PR, `quint verify` nightly, traces replayed into the deciders |
| Ledger (§5.4) | **Quint model** | Same, plus property tests on `PayerDO`'s core |
| Each component's behaviour (ExecutorDO, SessionDO, daemon journal, PayerDO) | An **executable TypeScript reference model** (`packages/domain/<aggregate>/model.ts`) that doubles as the unit-test fake, as in S3 ShardStore | fast-check `commands` comparing the model with the real DO under `vitest-pool-workers`, with eviction injected |
| Other aggregates (Pairing, Turn) | Decider types + invariants in this file | fast-check model-based tests |
| Wire contracts (§6) | One schema source, versioned | Validation on both ends, CI regeneration diff |
| UI flows | XState machines | `xstate/graph` paths, parity with the server deciders |
| Everything else (CRUD, settings, UI) | Types + acceptance criteria | Unit, property and end-to-end tests |
| Glue: workerd, the WebSocket, daemon, Pi (§7) | Environment assumptions in this file | Real-runtime tests, Toxiproxy, the crash gate (§9) |

## 1. Scope

**In v0:** a chat that runs a Pi agent in the cloud. Its tools execute on an enrolled user device (the `neander` daemon), editing a checkout and running commands. Sign-in with Google. BYOK model keys.

**Out of v0:** cloud-sandbox and remote-machine executors (the interface exists; drivers come later), the universal balance (billing phase 2), deployments, forge, MCP server, migrating production chats (v2 admits new workspaces and new chats only, per astra §E).

## 2. Components and ownership

**Rule: every fact has exactly one owner.** Others may cache or project it, but never write it. A projection that disagrees with its owner is wrong by definition.

| Component | Kind | Owns (authoritative) | Does not own |
|---|---|---|---|
| **Worker** | Stateless router | Nothing | — |
| **SessionDO** (one per chat) | Durable Object, hosts Pi via `agents/harness/pi` | Chat history, submissions, Pi tasks (Pi's storage) | Tool results (receives them via signal) |
| **ExecutorDO** (one per device) | Durable Object, holds the device's hibernatable WebSocket | Tool-call queue, call state (§5.1), socket epoch, device presence, revocation fence | What actually ran on the device |
| **Device daemon** (`neander` CLI) | Node process on the user's machine | The **job journal**: which call IDs it has claimed, launched and finished, and their results | Whether the cloud has received the result |
| **Postgres** (Neon via Hyperdrive) | Database | Users, device enrollment, chat directory, BYOK key metadata, analytics mirror | Any live state of a call or turn |
| **PayerDO** (phase 2) | Durable Object per payer | Money: holds, settlements, lots | — |
| **Browser** | Client | Nothing; all state is a projection of the above | — |

Consequences:
- No second authoritative event log next to Pi's history (astra §D).
- Revocation is decided by ExecutorDO's durable fence. Postgres `revoked_at` is a projection written after it (the MVP's fence-before-projection rule).
- The UI is derived from the owners, through subscriptions plus a cursor or snapshot. It never infers state of its own.

## 3. Failure model (environment assumptions)

The system must keep the invariants of §5 under **all** of the following. Each one is in the Quint model's environment and has a test in §9.

| ID | Fault | Evidence it happens |
|---|---|---|
| F1 | A DO is evicted at any step, losing in-memory state; durable storage survives | Cloudflare behaviour; spike T6-C, T6-E |
| F2 | A deploy resets every DO at once, and every device reconnects | Spike T5c; "reconnect wave" |
| F3 | A socket drops, or goes half-open (one side thinks it is alive) | Spike T5a, T5d |
| F4 | Messages are duplicated, delayed or reordered between DO and device | Spike T6-A, T6-D |
| F5 | The daemon crashes **before** launching a call | Spike T6-B |
| F6 | The daemon crashes **after** a side effect but **before** journaling it | Spike T6-B2: duplicated 10/10 under every policy |
| F7 | The device is offline for an unbounded time | — |
| F8 | The browser disconnects, or several tabs watch the same chat | astra §A |
| F9 | Clocks differ between device, DO and browser | — |
| F10 | The model retries a failed tool under a **new** call ID | Spike T6-E2: the cause of duplication under `fail` |

**Assumed, not modelled:** Cloudflare durable storage is durable once a write is confirmed; output gates hold outgoing messages until preceding writes are confirmed; the LLM provider can fail or time out, but never corrupts history.

## 4. State machines

Server aggregates are pure deciders in `packages/domain`: `decide(state, command) → events | rejection` and `evolve(state, event) → state`. They share types with the client. States are tagged unions; `decide` switches exhaustively.

### 4.1 ToolCall (owned by ExecutorDO)

```
            dispatch
 (none) ──────────────► Queued ──deliver──► Delivered ──claim──► Claimed
                          │                     │                   │
                       cancel                cancel           result(ok|err)
                          ▼                     ▼                   ▼
                      Cancelled            Cancelling ─────►   Completed | Failed
                                                                    │
            socket lost / F6 window / timeout while Claimed         │ ack to SessionDO
                          ▼                                         ▼
                       Unknown ──reconcile(ran|didnt|cant_tell)──► Settled
```

- **Call ID = Pi task ID**, stable across retries and redelivery.
- `Queued` and `Delivered` survive F1 and F3. ExecutorDO **redelivers** on reconnect (the `redeliver` policy that the spike measured exactly once in every recoverable cell).
- The daemon journals `claim(callId, argsDigest)` **before** launching. A redelivered call already in the journal returns the stored result and does not launch again.
- `Unknown` is a real, terminal-until-reconciled state. It is shown to the model and the user as "we lost contact after it might have run," which is different from "failed."
- No automatic relaunch out of `Unknown`, including a model retry with a new call ID on the same workspace mutation (F10). It needs reconciliation: an observed postcondition, or a human.

### 4.2 Device (owned by ExecutorDO, projected to Postgres)

`Unpaired → PairingIssued{code, expiresAt} → Enrolled{epoch} ⇄ Connected{epoch, socket} → Revoked`

- The epoch increases on every new socket. Only the latest epoch may claim or settle calls.
- `Revoked` is a durable fence: no socket admission, dispatch or result acceptance after it.

### 4.3 Session / Turn (owned by Pi in SessionDO)

`Idle → Submitted{requestId} → Running ⇄ ParkedOnTool{callId} → Done | Unanswered | Stopped`

- Tools are **parking tools**: `execute` durably enqueues to ExecutorDO, then returns `sleep` on `Result.key(callId)`. ExecutorDO delivers results with `harness.signal()`. A parked turn survives F1.
- Stop commits a fence: nothing new is dispatched after it, and in-flight calls go to `Cancelling`.

### 4.4 Pairing

`Unissued → Issued{code, expiresAt} → Claimed{owner, deviceId} | Expired`. The device side signs in with Google through the device-code flow; the browser shows a confirm screen naming the device, directory and capabilities before binding.

### 4.5 Ledger (phase 2)

Specified in `research/billing.md`, "Ledger invariants for the Quint model." Its invariants are adopted here as L1–L10 plus two liveness properties.

## 5. Invariants

Each invariant has a **named mutant** that the checker must catch (a negative control). Invariants are numbered for reference from code and tests.

### 5.0 Base laws, by question

These are Neander's **base laws**: the system-wide laws, set before features and changed only through a decision record in `spec/decisions/` (`PROCESS.md` §2a). Every feature spec answers the same questions for itself (`spec/features/TEMPLATE.md`). The rationale and the comparison with other teams and with legacy are in `research/base-and-feature-laws.md`.

| # | Question | Base laws |
|---|---|---|
| 1 | Who owns each fact? | §2 one owner per fact; B10 one implementation per concern |
| 2 | How is each action identified? | S1, S2; §6 idempotency keys; call ID = Pi task ID |
| 3 | What can fail? | §3 F1–F10 |
| 4 | Who may do what? | S6, S9, S10; §6 default-deny capabilities |
| 5 | What order, and how many writers? | S4, S5, S7, S8, S11 |
| 6 | Can the system lie? | S2, S3; the `Unknown` state; §6 results acknowledged |
| 7 | Does everything finish? | L1–L3 |
| 8 | What is not promised? | §7 |
| 9 | Do old clients keep working? | B9 |

**Proposed base laws** (status *proposed*; see `spec/decisions/0001-base-laws.md`):

| ID | Law | Mutant that must fail | Why |
|---|---|---|---|
| **B9 Compatibility** | A backend release accepts every wire-protocol version still in its supported window. A breaking change ships as a new protocol version, with the old version's behaviour isolated in one adapter, never in core code. Every operation keeps exactly one identity across versions | Remove a field from the current schema without a version bump; the compatibility test against the previous version's fixtures must fail | The installed daemon and client outlive backend releases; legacy calls got "two valid identities" (astra §E). Stripe has kept this law since 2011 |
| **B10 OneImplementation** | Each concern (agent loop, git operations, identity, schema) has exactly one implementation. A second one needs a decision record naming when the first is retired | A second module exporting the same capability; a dependency-boundary lint must fail | Legacy had three agent loops and two implementations each of git and cloud identity, held together by parity tests |

### 5.1 Safety

| ID | Invariant | Mutant that must fail |
|---|---|---|
| **S1 AtMostOnceLaunch** | For each `(deviceId, callId)`, the daemon launches a non-replay-safe tool at most once, across reconnects, eviction, redelivery and Pi restarts | Skip the journal lookup before launch |
| **S2 NoSilentRelaunch** | After a call reaches `Unknown`, no execution of that mutation on that workspace starts until reconciliation, whatever its call ID | Let the model's new-ID retry through |
| **S3 SettleOnce** | A call settles exactly once and is never overwritten | Accept a second result |
| **S4 EpochCorrelation** | A result settles a call only from the epoch it was claimed on | Accept a stale-epoch reply (MVP `reply-stale`) |
| **S5 SingleWriterEpoch** | At most one live socket per device; epochs are stored, monotonic and survive eviction | Keep the epoch in memory only |
| **S6 RevocationFence** | After the durable fence, no admission, dispatch or result acceptance for that device; the fence precedes the Postgres projection | Write the projection first (MVP `projection-first`) |
| **S7 TurnOrdering** | A chat has at most one active run; a duplicate `requestId` maps to one submission; tool results commit before the next generation | Admit two runs |
| **S8 StopFence** | Nothing is dispatched after Stop commits | Dispatch after Stop |
| **S9 OwnerIsolation** | A call dispatches only to a device owned by the chat's owner | Skip the owner check |
| **S10 PairingSingleUse** | A code binds at most one device to one owner, never after expiry | Claim twice (MVP `claim-twice`) |
| **S11 WorkspaceSingleWriter** | At most one mutating call executes per workspace at a time, across chats | Two chats claim the same slot |

### 5.2 Liveness (under fairness of alarms and storage)

| ID | Property |
|---|---|
| **L1 Resumability** | Every admitted submission ends `Done`, `Unanswered` or `Stopped`, even with eviction at any step. An alarm is armed whenever work is active |
| **L2 CallsTerminate** | Every call reaches `Settled`, `Cancelled` or `Unknown` within its timeout, even if the device never returns |
| **L3 ResultsDelivered** | A result journaled on the device reaches SessionDO if the device reconnects |

## 6. Contracts

- **One schema source** for HTTP, WebSocket and tool payloads. Generated validators on both ends, and a CI regeneration diff.
- **Versioned handshake:** `hello{protocolVersion, capabilities}` before any call; default-deny capabilities.
- **Every frame is closed:** no extra fields, bounded sizes.
- **Idempotency keys everywhere:** `requestId` for submissions, `callId` for tool calls, PaymentIntent ID for deposits.
- **Effect class per tool:** `read`, `mutating`, `destructive`. Only `read` tools may be `replay: "safe"` without a journal.
- **Results are acknowledged.** The daemon keeps a result until ExecutorDO acks it.

## 7. Explicit non-guarantees

- **No exactly-once execution** of an arbitrary shell command over a lossy link (F6). The guarantee is S1 + S2: at most one launch per call ID, and an explicit `Unknown` that blocks relaunch.
- **No ordering across chats** beyond S11.
- **No guarantee about Cloudflare, the OS or the model provider** beyond §3.
- **"Verified" never means "correct":** every gate reports what it checked and under which assumptions.

## 8. Budgets

Measured from India through Cloudflare's Marseille colo (`spikes/latency/RESULTS.md`), so pessimistic.

| Budget | Measured p50 | Target |
|---|---|---|
| One tool call inside Pi | 205 ms | ≤ client↔edge RTT + 80 ms |
| Fixed server cost per turn | 70–90 ms | ≤ 100 ms |
| New chat to first agent event | 492 ms | ≤ 600 ms |
| Daemon reconnect to next OK call | 0.77–0.93 s | ≤ 2 s |
| Half-open detection | 2.3 s at 1 s + 1 s heartbeat | ≤ 20 s (configurable) |
| PR CI | — | < 10 min |

DO placement (`locationHint`) is open: it trades tool-call latency against latency to the LLM provider.

## 9. Conformance: how code is held to this spec

1. **Model → code.** Each Quint action maps to one decider command and one structured event name. CI fails on any unmapped action or event. `quint run --mbt` traces are replayed through the deciders with state comparison at every step.
2. **Reference models.** Each component in §2 with behaviour of its own has a naive TypeScript model with the same interface. It is the fake used by other components' unit tests, and property-based tests check the real component against it, including after injected eviction (a weaker model says what eviction may lose). See `PROCESS.md` §1 and §5.
3. **Code → model.** Simulator, workerd and production logs are replayed through the spec's transitions (an offline checker first, a monitor later).
4. **Mutants.** Every invariant in §5 has its mutant, and CI requires the checker to catch it.
5. **Error paths first.** Every `catch`, timeout and close handler on a §2 boundary has a test that triggers it.
6. **Glue tests on the real runtime.** `@cloudflare/vitest-pool-workers` for eviction and alarms; Toxiproxy between daemon and `wrangler dev`; no hand-rolled fake servers.
7. **First release gate (the crash test).** With a real daemon: put a barrier around a harmless marker append. Crash before launch, after append but before receipt, and after receipt but before reply. Redeliver each call and inspect the marker independently. Pass means zero or one append with a truthful `Unknown` in the ambiguous window, exactly one for a reported success, and zero duplicate launches. Then deliberately enable automatic retry, and require the gate to catch the duplicate.

## 10. Who writes what

- **Humans own:** §2 ownership, §3 failure model, §5 invariants, §7 non-guarantees.
- **Agents may draft:** decider code, Quint actions, tests, budgets. An agent's change to a protected section is a proposal for human review, never a merge.
- **Agents never edit** the oracles they are being checked against (existing tests, the Quint invariants, CI config) in the same change.

## 11. Open decisions

| Decision | Blocks | How it gets decided |
|---|---|---|
| Device transport: outbound WSS (b) or cloudflared tunnel (a) | §2 ExecutorDO shape, §4.2 | Hosted tunnel run: fresh install, 443-only network, revocation during a partition (astra §B) |
| DO placement (`locationHint`) | §8 budgets | Placement benchmark per region with an LLM RTT probe |
| How `Unknown` is reconciled for common tools | §4.1, S2 | Pre/post-image checks for file edits; a human prompt for shell commands; to be specified per tool |
| Cross-chat workspace scheduling (S11): queue or reject | §4.1 | astra §A one-day test |
| Electron starter kit | Client packaging | Need the link |

## Changelog

- v0.1 (2026-12-08): first draft from `research/` and the latency spike.
- v0.2 (2026-12-08): added the executable reference-model layer (from S3 ShardStore) and the spec process in `PROCESS.md`.
- v0.3 (2026-12-08): §5.0 indexes the base laws by question; proposed B9 Compatibility and B10 OneImplementation (decision 0001).
