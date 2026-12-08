# Neander v2 system specification

Status: **draft v0.5**, 2026-12-08 (v0.5 depends on proposed decision [0003](decisions/0003-local-first-v0.md), local-first v0). This is the source of truth for the architecture. Code, models and tests conform to it. A change to anything in sections 2, 3, 5 or 6 needs a human-reviewed diff to this file; those sections are meant to be `CODEOWNERS`-protected. How to change this file, and when a change is required: [`PROCESS.md`](PROCESS.md).

Sources:
- `research/README.md` (working decisions), `research/astra-round1.md` (review), `research/verification.md` (ladder), `research/billing.md` (ledger), `research/frontend-and-state-machines.md` (deciders, XState);
- round two: `research/round2/synthesis.md` (the nine laws, sandbox, git, models), `research/round2/spec-repo.md` (`neander-spec`), `research/round2/formal-verification.md` (the workspace model and its results), `research/round2/lint-rules.md`;
- `spikes/latency/RESULTS.md` (measurements, including the hosted real-model run of 2026-12-08).

Where this spec and a research file disagree, the spec wins and the research file is historical. v0.4 reconciles this file with the round-two work and the v2 blueprint; the law list is decision [0002](decisions/0002-merged-base-laws.md).

## 0. Why this spec exists, and what is formal

Neander is a complex system, but not an algorithmically complex one. Its risk is in how components that each own some state interact under failure: eviction, deploys, dropped sockets, device crashes. Published evidence says that is where design-level formal methods pay off:
- AWS's TLA+ models found DynamoDB bugs needing 35-step traces ([CACM 2015](https://cacm.acm.org/magazines/2015/4/184701-how-amazon-web-services-uses-formal-methods/fulltext)).
- Ordinary production failures, by contrast, come mostly from untested error handling. 92% of catastrophic failures in the study were mishandled signalled errors ([Yuan et al., OSDI 2014](https://www.eecg.utoronto.ca/~stumm/Papers/Yuan-OSDI-14.pdf)).
- Even verified systems fail in the unverified glue between components ([Fonseca et al., EuroSys 2017](https://www.cs.purdue.edu/homes/pfonseca//papers/eurosys2017-dsbugs.pdf)).

**All tests, models, traces and mutants live in the spec repo `neander-spec`**, pinned by SHA from the app repo (user decision, `research/round2/spec-repo.md`). The app repo holds product code, lint and graph rules, and the adapter the suite drives. Until `neander-spec` exists, `research/round2/spec-draft/` is the staging copy.

| Part | How it is specified | How it is checked |
|---|---|---|
| Workspace protocol: ToolCall + Device + runner (laws 1–5) | **Quint model** `neander-spec/formal/workspace-protocol/workspace.qnt` (draft: `research/round2/spec-draft/formal/workspace.qnt`) | `check.sh`: `quint run`, every `break_*` caught, every witness reached; decider replay; runner fixture; `quint verify` nightly (needs Java; unrun) |
| Ledger (§4.5) | **Quint model** (to be written) | Same, plus property tests on `PayerDO`'s core |
| Each component's behaviour (ExecutorDO, SessionDO, daemon journal, PayerDO) | An **executable TypeScript reference model** in `neander-spec`, used as the fake in unit tests, as in S3 ShardStore | fast-check `commands` comparing the model with the real DO under `vitest-pool-workers`, with eviction injected |
| Session, Stop, pairing, owner isolation (laws 10–13) | Decider types + laws in this file | Reference models and conformance tests in `neander-spec` |
| Grants, keys, sandbox, funding (laws 6–9) | Types, import-graph rules, sandbox profile | Branded types, lint, escape and canary tests (`formal-verification.md` §5) |
| Wire contracts (§6) | One schema source in the `contracts` package, versioned | Validation on both ends, CI regeneration diff, previous-version fixtures (law 14) |
| UI flows | XState machines | `xstate/graph` paths, parity with the server deciders |
| Everything else (CRUD, settings, UI) | Types + acceptance criteria | Unit, property and end-to-end tests in `neander-spec` |
| Glue: workerd, the WebSocket, daemon, Pi, the OS (§7) | Environment assumptions in this file | Real-runtime tests, Toxiproxy, the crash gate (§9) |

## 1. Scope

**In v0 (local-first, decision [0003](decisions/0003-local-first-v0.md)):**
- A chat whose Pi agent runs **in the `neander` daemon on the user's Mac** (`host-node`: Pi on one SQLite file per chat). Its tools run in the same process, editing a checkout and running commands. A browser reaches the chat through the `contracts` API: on `127.0.0.1` first, then through the `DeviceDO` relay.
- Each chat has a fixed `placement` (`device` in v0). Exactly one host writes its history (proposed law 16).
- On macOS the daemon runs every Pi tool under **Seatbelt** (a wrapper `ExecutionEnv`): no direct outbound network, loopback allowed, dependencies through a daemon-owned allowlist proxy, no `~/.ssh` or SSH-agent access.
- Git on **GitLab.com** behind a credential broker (short-lived JWTs, credential helper, pinned push; no PATs or SSH keys). Greenfield apps deploy to **Neander's own Vercel team**; publishing a chosen SHA is a separate authority from git write.
- Sign-in with Google. Models: **BYOK Anthropic and OpenRouter.**
- **ChatGPT/Codex sign-in is gated:** only on the device, with tokens stored locally under the user's control, and only after OpenAI's interest form is answered (`research/round2/codex-oauth.md`).

**Out of v0:**
- cloud-sandbox and remote-machine executors (the interface exists; drivers come later); Linux bubblewrap; Windows devices (cloud sandboxes only);
- the universal balance (billing phase 2), forge, MCP server;
- the cloud host for the session core (`host-cloud`, a DO or sandbox running the same core), kept possible by law 8's platform-free core; live handoff between placements;
- migrating production chats (v2 admits new workspaces and new chats only, per astra §E).

## 2. Components and ownership

**Rule: every fact has exactly one owner.** Others may cache or project it, but never write it. A projection that disagrees with its owner is wrong by definition.

| Component | Kind | Owns (authoritative) | Does not own |
|---|---|---|---|
| **Worker** | Stateless router | Nothing | — |
| **Session host, `host-node`** (v0, inside the daemon) | The platform-free session core plus Pi on one SQLite file per chat | Chat history, submissions, Pi tasks, call state, the **workspace freeze** (law 2), for chats with `placement: device` | Anything in the cloud |
| **Session host, `host-cloud`** (later) | Same core, in a DO or sandbox | The same facts for chats with `placement: cloud` | Device chats |
| **DeviceDO** (one per device, after the local slice) | Durable Object, holds the daemon's hibernatable outbound WebSocket | Device presence, socket epoch, revocation fence; forwards client commands and events | Chat history (it relays and never writes, law 16) |
| **Device daemon** (`neander` CLI) | Node process on the user's machine | Hosts `host-node`; the **job journal** (in v0, Pi's task records in the chat's SQLite plus the runner's process-tree labels) | Whether a cloud copy has caught up |
| *SessionDO, ExecutorDO* | *As in v0.4* | *Superseded for v0 by 0003: SessionDO becomes `host-cloud`, ExecutorDO's presence and revocation duties move to DeviceDO* | |
| **Credential broker** | Outside the sandbox (daemon side for git, Worker side for model keys) | Resolving raw keys and git credentials (law 7) | Which grants exist (issued scoped, law 6) |
| **Postgres** (Neon via Hyperdrive) | Database | Users, device enrollment, chat directory, BYOK key metadata, analytics mirror | Any live state of a call or turn |
| **PayerDO** (phase 2) | Durable Object per payer | Money: holds, settlements, lots | — |
| **Browser** | Client | Nothing; all state is a projection of the above | — |

Consequences:
- No second authoritative event log next to Pi's history (astra §D).
- Revocation is decided by ExecutorDO's durable fence. Postgres `revoked_at` is a projection written after it (law 9).
- The UI is derived from the owners, through subscriptions plus a cursor or snapshot. It never infers state of its own.

## 3. Failure model (environment assumptions)

The system must keep the laws of §5 under **all** of the following. Each one is in the Quint model's environment or has a test in §9.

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
| **F11** | **A command leaves a child process running after its parent exits or the daemon crashes**, including a crash between the OS spawn and journaling the child | Quint `break_no_quiescence`, `break_parent_exit_is_quiescence`, `break_unregistered_child_invisible` (`formal-verification.md` §6). The real protocol avoids it only if a label written in the claim finds the whole tree; **no such OS mechanism is verified on macOS yet** |

**Assumed, not modelled:**
- Cloudflare durable storage is durable once a write is confirmed; output gates hold outgoing messages until preceding writes are confirmed.
- The LLM provider can fail or time out, but never corrupts history.
- A killed command leaves no partial effect (the workspace model assumes this).

## 4. State machines

Server aggregates are pure deciders in the app's `packages/domain`: `decide(state, command) → events | rejection` and `evolve(state, event) → state`. They share types with the client through `contracts`. States are tagged unions; `decide` switches exhaustively.

### 4.1 ToolCall and workspace (owned by ExecutorDO; journal owned by the daemon)

```
            admit (workspace not frozen)
 (none) ──────────────► Queued ──deliver──► Delivered ──claim──► Claimed
   │                      │                     │                   │
 refuse                cancel                cancel           result(ok|err)
 (frozen, or same ID,     ▼                     ▼                   ▼
  new arguments)      Cancelled            Cancelling ─────►   Completed | Failed
                                                                    │
            socket lost / F6 window / timeout while Claimed         │ ack to SessionDO
                          ▼                                         ▼
                       Unknown ──reconcile──► ran | notran ───────► Settled
                          │                                         ▲
                          └──cannot tell──► needs_user ──user decides──┘
```

- **Call ID = Pi task ID**, stable across retries and redelivery. A same-ID resend with different arguments is refused (law 1).
- `Queued` and `Delivered` survive F1 and F3. ExecutorDO **redelivers** on reconnect.
- The daemon journals `claim(callId, argsDigest, profileDigest, treeLabel)` **before** launching. A redelivered call already in the journal returns the stored result and does not launch again. Widening the sandbox profile means a new call ID, after earlier unknowns are reconciled.
- The runner waits for the **whole process tree**, found by the claim's label, before reporting (law 3, F11). A parent's exit is not quiescence.
- **Unknown freezes the workspace** (law 2): no new mutation is admitted on that workspace, from any chat, under any call ID, until every unknown on it is settled. This closes the F10 duplicate.
- **Reconciliation reads only** the journal, whether the call's process tree is alive, and whether the checkout's postimage changed:
  - changed → `ran`;
  - a declared file edit with an intact postimage → `notran`;
  - anything else → `needs_user`. The workspace stays frozen and only the user's decision closes it (law 5). The system never guesses.
- `Unknown` and `needs_user` are shown to the model and the user as "we lost contact after it might have run," which is different from "failed."

### 4.2 Device (owned by ExecutorDO, projected to Postgres)

`Unpaired → PairingIssued{code, expiresAt} → Enrolled{epoch} ⇄ Connected{epoch, socket} → Revoked`

- The epoch increases on every new socket, is stored, and survives eviction. Only the epoch a call was claimed on may settle it (law 4).
- `Revoked` is a durable fence: no socket admission, dispatch or result acceptance after it (law 9).

### 4.3 Session / Turn (owned by Pi in SessionDO)

`Idle → Submitted{requestId} → Running ⇄ ParkedOnTool{callId} → Done | Unanswered | Stopped`

- The browser shows a prompt immediately as *pending*, creates the chat together with its first prompt in one idempotent request, and marks it accepted only on a durable receipt from Pi.
- Tools are **parking tools**: `execute` durably enqueues to ExecutorDO, then returns `sleep` on `Result.key(callId)`. ExecutorDO delivers results with `harness.signal()`. A parked turn survives F1.
- Stop commits a fence: nothing new is dispatched after it, and in-flight calls go to `Cancelling` (law 11).
- The payer and the `ModelRoute` (credential, and where the call is made: DO or device) are locked per turn. Usage is keyed by (generation task ID, attempt), because Pi retries after a host restart.

### 4.4 Pairing

`Unissued → Issued{code, expiresAt} → Claimed{owner, deviceId} | Expired`. The device side signs in with Google through the device-code flow; the browser shows a confirm screen naming the device, directory and capabilities before binding.

### 4.5 Ledger (phase 2)

Specified in `research/billing.md`, "Ledger invariants for the Quint model." Its invariants are adopted as the ledger's feature laws, plus two liveness properties. Law 9's funding half applies from day one.

## 5. Base laws

These are Neander's **base laws**: set before features, changed only through a decision record in `decisions/` (`PROCESS.md` §2a). The list and the mapping from the old S/L/B IDs are decision [0002](decisions/0002-merged-base-laws.md). Every feature spec answers the same nine questions for itself (`features/TEMPLATE.md`).

### 5.0 Index by question

| # | Question | Base laws |
|---|---|---|
| 1 | Who owns each fact? | §2 one owner per fact; law 15 |
| 2 | How is each action identified? | Laws 1, 2; §6 idempotency keys; call ID = Pi task ID |
| 3 | What can fail? | §3 F1–F11 |
| 4 | Who may do what? | Laws 6, 7, 9, 12, 13; §6 default-deny capabilities |
| 5 | What order, and how many writers? | Laws 3, 4, 10, 11 |
| 6 | Can the system lie? | Laws 4, 5; the `Unknown` and `needs_user` states; §6 results acknowledged |
| 7 | Does everything finish? | Law 5 (liveness half), law 10 (every submission ends) |
| 8 | What is not promised? | §7 |
| 9 | Do old clients keep working? | Law 14 |

### 5.1 The laws

Each law has at least one **planted break** (a mutant) that its check must catch. A check never seen failing does not count.

| # | Law | Checked by | A break that must fail |
|---|---|---|---|
| **1** | A mutation ID launches at most once, with its admitted arguments | Quint `law1_launchOnceWithAdmittedArguments`; runner fixture | `break_claim_after_effect`, `break_changed_arguments` |
| **2** | An unknown outcome freezes all mutations on the workspace, across chats, fresh IDs included; no intent is applied twice | `law2_unknownFreezesWorkspace`, `law2_noIntentAppliedTwice` | `break_fresh_id_retry`, `break_racing_admission` |
| **3** | One process tree mutates a workspace at a time | `law3_oneProcessTree`; runner fixture with a leftover child | `break_no_quiescence`, `break_parent_exit_is_quiescence` |
| **4** | Results are bound to their call and claiming epoch; terminal receipts are immutable and truthful | `law4_boundImmutableTruthful` | `break_unbound_results`, `break_conflated_epochs`, `break_unregistered_child_invisible` |
| **5** | Safety: no verdict on a command the system cannot observe; ambiguity goes to the user. Liveness (weak fairness on runner work and reconnect, strong fairness on delivery, crashes stop): every unknown is eventually settled or shown as `needs_user` | `law5_ambiguousGoesToUser`; `law5_unknownIsResolvedOrHandedToUser` (**unrun**: needs Java) | `break_reconcile_assumes_not_run` |
| **6** | Grants are scoped to one repo and one operation | Branded grant types in `contracts`; cross-tenant denial tests | A grant used on a second project |
| **7** | Only the broker resolves raw keys | Import-graph rule; secret-canary test | A patch importing the key store outside the broker |
| **8** | The journal is unwritable from the sandbox; the session core imports no platform API (`cloudflare:*`) | Sandbox escape tests through `adapter.device`; import-graph rule | Journal path added to the profile; a `cloudflare:*` import in the core |
| **9** | A revoked device gets no new dispatch or result acceptance, and the durable fence precedes the projection; external funding never debits Neander credits | Conformance test; exhaustive payer types and a property test | Write the projection first (MVP `projection-first`) |
| **10** | One active run per chat; a duplicate `requestId` is one submission; tool results commit before the next generation; every admitted submission ends `Done`, `Unanswered` or `Stopped`, with an alarm armed whenever work is active | Session reference model; decider conformance | Admit two runs |
| **11** | Nothing is dispatched after Stop commits | Session reference model | Dispatch after Stop |
| **12** | A call dispatches only to a device owned by the chat's owner | Conformance test | Skip the owner check |
| **13** | A pairing code binds at most one device to one owner, never after expiry | Pairing model | MVP `claim-twice` and its three siblings |
| **14** | Compatibility: every wire-protocol version in the supported window is accepted; a break ships as a new version with old behaviour in one adapter; each operation keeps one identity across versions | Previous-version fixture tests | Remove a field without a version bump |
| **15** | One implementation per concern (agent loop, git, identity, schema); a second needs a decision naming when the first retires | Dependency-boundary lint | A second module exporting the same capability |

Laws 6–8, 14 and 15 are enforced partly by lint and import-graph rules in the app repo. Those rules follow `research/round2/lint-rules.md`: errors only, no warning level, and each rule is itself shown failing on a patch.

## 6. Contracts

- **One schema source** (`contracts`) for HTTP, WebSocket and tool payloads. Generated validators on both ends, and a CI regeneration diff.
- **Versioned handshake:** `hello{protocolVersion, capabilities}` before any call; default-deny capabilities.
- **Every frame is closed:** no extra fields, bounded sizes.
- **Idempotency keys everywhere:** `requestId` for submissions, `callId` for tool calls, PaymentIntent ID for deposits.
- **Effect class per tool:** `read`, `mutating`, `destructive`. Only `read` tools may be `replay: "safe"` without a journal. Each mutating tool declares its file edits, so reconciliation can compare postimages.
- **Results are acknowledged.** The daemon keeps a result until ExecutorDO acks it.

## 7. Explicit non-guarantees

- **No exactly-once execution** of an arbitrary shell command over a lossy link (F6). The guarantee is laws 1, 2 and 5: at most one launch per call ID, a workspace freeze on doubt, and an honest `needs_user` when the system cannot tell.
- **No automatic verdict on effects outside the checkout.** For those, the user decides.
- **No ordering across workspaces.**
- **No guarantee about Cloudflare, the OS, the sandbox profile's correctness or the model provider** beyond §3.
- **"Verified" never means "correct":** every gate reports what it checked and under which assumptions. Today: random simulation (20,000 runs of 50 steps), not exhaustive; law 5's liveness half unrun; F11's OS mechanism assumed.

## 8. Budgets

**Local-first (0003):** the v0 gates are measured on the device, against a direct provider call from the same machine: new chat → first rendered text overhead ≤ 50 ms p50, and one tool call ≤ 20 ms of overhead. The hosted numbers below remain the baseline for `host-cloud`.


Measured from India, ingress at Cloudflare's Marseille colo, with `claude-haiku-5-5` (`spikes/latency/RESULTS.md`, "Hosted real-model run (2026-12-08)"), so pessimistic. The metric is **overhead we add over a direct provider call**, on submit → first rendered model text. The provider's own TTFT (0.8–1.0 s p50) is 2–4× anything we add.

| Gate | Target | Measured | Verdict |
|---|---|---|---|
| New chat, created on submit (cold) | Overhead ≤ 300 ms p50 and ≤ 600 ms p95 | 441 ms p50 overhead; non-provider time 432 / 549 ms p50 / p95 (no hint) | **Fails on p50** at every placement |
| New chat with a pre-created spare ChatDO | Same | 139–156 ms after 5 s idle, 240–258 ms after ≥ 10 min (no hint, `weur`, `enam`) against the laptop baseline; fails at p50 against the stricter DO-direct baseline except 5 s spares | Passes only with a spare near the ingress colo |
| Is a spare worth building? | Cuts p95 non-provider time by ≥ 200 ms, long idle included | 82–183 ms (after ≥ 10 min idle the spare is evicted and reopened) | **Not met: no spare pool by default** |
| One tool call inside Pi | ≤ client↔edge RTT + 80 ms | **180 ms** p50 (no hint; 205 ms in the first run); `apac` 437 ms, `enam` 326 ms | Default placement only |
| Ten sequential tool calls | — | 2.0 s p50 (no hint) | The reason a local runtime matters more than new-chat latency |
| Daemon reconnect to next OK call | ≤ 2 s | 0.77–0.93 s | Pass |
| Half-open detection | ≤ 20 s (configurable) | 2.3 s at 1 s + 1 s heartbeat | Pass |
| PR CI | < 10 min | — | — |

Placement: the default (no `locationHint`) is best for this client. `apac` spreads over East and Southeast Asia, never India, and costs 2.4× per tool call. One hint spreads new objects over five or six colos, so placement within a region is not stable.

## 9. Conformance: how code is held to this spec

Everything below lives in `neander-spec` and runs against the app at the pinned SHA. Per area, under `formal/<area>/` (`research/round2/formal-verification.md` §1):
- `workspace.qnt`: the model, its laws, and `break_*` modules (spec mutants);
- `mapping.yaml`: each spec action as an **input** the suite feeds or an **output** the app must emit, with its contract message and adapter call. The suite never supplies an output;
- `coverage.yaml`: covered app paths and dependencies, the **sync commit**, bounds, assumptions and tool versions;
- `mutants/`: code mutants as patches against the app, each naming the law or test it must turn red;
- `traces/corpus/` (one per witness state, each must be reached), `traces/breaks/`, `traces/regressions/` (kept forever);
- `check.sh` (one command) and `explain.mjs` (counterexample as plain steps).

The rules:
1. **Two rigs.**
   - *Decider conformance* (`replay.test.ts`): feeds a trace's inputs into the deciders and compares every emitted output, refusals included.
   - *Runner fixture* (`runner-fixture.test.ts`): the real daemon, a two-process fixture command, and kills after the claim, after the OS spawn before the child is registered, and after the append before the receipt. It observes things itself (a launch log outside the checkout, the journal reopened after each kill, the checkout, the OS process table), never the app's reports.
2. **No unmapped actions or events.** CI fails on any action in the model that is not in `mapping.yaml`, and on any emitted event with no action.
3. **Mutants.** Every law in §5 has at least one break, and CI requires the check to catch it. Import-graph rules get a patch too.
4. **Staleness.** If covered paths or dependencies changed since the sync commit, the spec agent's maintain pass must have run against the candidate.
5. **Code → model at runtime.** One structured event per spec action (named in `mapping.yaml`). An offline checker replays simulator, workerd and production logs through the model's transitions; later a live monitor over Workers Logs. A violation in canary blocks the rollout.
6. **Reference models.** Each component in §2 with behaviour of its own has a naive TypeScript model in `neander-spec`, used as the fake in unit tests and checked against the real component with injected eviction.
7. **Error paths first.** Every `catch`, timeout and close handler on a §2 boundary has a test that triggers it.
8. **Glue tests on the real runtime.** `@cloudflare/vitest-pool-workers` for eviction and alarms; Toxiproxy between daemon and `wrangler dev`; no hand-rolled fake servers.
9. **First release gate (the crash test).** The runner fixture above, with a harmless marker append and a second chat asking for another mutation. Pass means: zero or one append with a truthful `Unknown` or `needs_user` in the ambiguous window, exactly one for a reported success, zero duplicate launches, and no second writer while a child survives. Then deliberately enable automatic retry, and require the gate to catch the duplicate.
10. **Release only the pair CI tested:** an app PR runs against its current suite SHA and the candidate one, and adopts the new SHA in the same PR.

## 10. Who writes what

- **Humans own:** §2 ownership, §3 failure model, §5 laws, §7 non-guarantees, and every fairness premise and assumption in `coverage.yaml`.
- **The spec agent** writes `neander-spec`: tests, models, traces, mutants. Invariant owners review its PRs. It never edits product code.
- **Build agents** write the app and turn failing suite tests green. They cannot edit the suite; a test they believe is wrong becomes an issue against `neander-spec`.
- An agent's change to a protected section is a proposal for human review, never a merge.

## 11. Open decisions

| Decision | Blocks | How it gets decided |
|---|---|---|
| How the daemon finds every descendant of a command on macOS, including one spawned just before a crash (F11) | Law 3 holding for real | A macOS fixture: crash between spawn and registration, then reconcile |
| Relay transport: outbound WSS (candidate) or a cloudflared tunnel | §2 DeviceDO shape, §4.2 | The hosted tunnel run (still not done); under 0003 only browser commands and events cross it, not tool calls |
| Per-project spend caps in Neander's Vercel team, and whether Vercel's terms allow hosting customers' apps there (owner decided: Neander's team) | Publishing | Vercel's terms; ask Vercel |
| Quint or TLA+ in `neander-spec` | Tooling | One `statechart` run on a Quint-exported TLA+ spec |
| Suite pin cadence: per milestone or per spec merge | `neander-spec` workflow | Try per milestone first |
| Whether laws 10–11 join the workspace model | §5 | When Stop's interaction with in-flight calls is modelled |
| Keep-alive spares (save 322–461 ms p95 but need keep-alive traffic) | §8 | Cost it; excluded from the 2026-12-08 run |
| Seatbelt network-deny is shippable for a Next.js starter | §1 | Experiment 2 in `research/round2/synthesis.md` |
| Length of the law 14 supported-version window | §6 | Measure how long installed daemons live |

## Changelog

- v0.1 (2026-12-08): first draft from `research/` and the latency spike.
- v0.2 (2026-12-08): added the executable reference-model layer (from S3 ShardStore) and the spec process in `PROCESS.md`.
- v0.3 (2026-12-08): §5.0 indexes the base laws by question; proposed B9 Compatibility and B10 OneImplementation (decision 0001).
- v0.4 (2026-12-08): reconciled with round two and the v2 blueprint (decision 0002). One law list (laws 1–15) replaces S1–S11, L1–L3, B9 and B10. Added F11 (leftover child), the workspace freeze and process-tree rules in §4.1, the credential broker, the round-two scope, the real-model latency gates, and conformance in `neander-spec` with two rigs.
- v0.5 (2026-12-08): local-first v0 (proposed decision 0003). §1 runs Pi in the daemon behind a host seam and moves the cloud host out of v0; §2 adds `host-node`, `host-cloud` and `DeviceDO`; §8 adds local gates; §11 narrows the transport question. The law changes (9, 12, new 16) stay in 0003 until approved.
