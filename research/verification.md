# Verification for neander-v2

Research date: 2026-12-03. Scope: (i) our own protocols, including Durable Object (DO) eviction mid-turn; (ii) the harness that agent-written code must pass.

## Bottom line

"Fully verified" can only mean that named properties hold under stated assumptions, with independent evidence that the code implements the model. Build an AWS-style portfolio: a small **Quint** model of the protocols, deterministic simulation of the real code against it, real-runtime fault tests, and production monitors, with proofs only on tiny, stable kernels. Tie model to code with **trace replay** and **runtime trace checking**, and give every invariant a broken variant the checker must catch. For agents, **the harness, not the agent, runs the gates and owns the oracles**.

## What exists today

- **neander-2 MVP** (`verification/model.mjs`): a hand-written breadth-first explicit-state checker in JavaScript for pairing and the device broker (revoke fence before the `revokedAt` projection, socket generations, reply correlation, unknown outcomes). Its best feature is four **negative controls** (`claim-twice`, `projection-first`, `accept-stale`, `reply-stale`), each required to yield the expected counterexample. Weaknesses: a prose table is the only link to `worker/device.ts`, so drift goes undetected; bounds are tiny; there is no liveness or eviction; and, as its README admits, it does not prove exactly-once execution after a lost reply. `scripts/verify.sh` then runs the end-to-end Playwright suite against real services.
- **neander_backend** contributes an evidence discipline (an observed postcondition per claim; a timed-out mutation has an unknown outcome), a retirement ledger before any test is removed, and a hard rule (`docs/failure-injection.md`): transport faults go through Toxiproxy in front of real clients, and every new network path needs fault and negative tests before merge.
- **t3code** runs `it.effect` on Effect's `TestClock`, with lint rules banning wall-clock time, sleeps, polling, and per-test timeouts in tests. Copy this: deterministic time is the precondition for everything below.
- **Pi (`@earendil-works/pi-durable`)** provides commit-before-show, idempotent `requestId`, per-tool `replay: "safe"` (other tools get an `interrupted` result after a crash rather than rerunning), `api.memo` for idempotency keys, `restartLimit`, injectable `now`/`setTimer`, and `onWake` for alarm-driven DOs. Pi is experimental: treat these as **assumptions we test**.

## State of practice (2025–2026)

- **AWS.** Brooker and Desai, "Systems Correctness Practices at AWS" (CACM, June 2025; [Queue](https://queue.acm.org/detail.cfm?id=3712057)), describe a portfolio: TLA+; the state-machine language **P** (S3, DynamoDB, EBS, EC2); **PObserve**, which checks production logs against P specs; deterministic simulation; property-based testing (S3 ShardStore); fuzzing; fault injection; and proofs where justified. Cedar is proved in Lean, and millions of random inputs check that the Lean model and the Rust code agree ([AWS](https://aws.amazon.com/blogs/opensource/lean-into-verified-software-development)). That differential model check is the pattern to copy.
- **DST.** FoundationDB runs a whole cluster in one thread with all nondeterminism behind a seed. TigerBeetle's VOPR replays any failure from seed plus commit, faster than real time, and its 2026 "protocol-aware" DST checks invariants per replica, not just at the API ([TigerBeetle](https://tigerbeetle.com/blog/2026-08-20-protocol-aware-dst)). Antithesis sells hypervisor-level DST ([$105M Series A, December 2025](https://www.aap.com.au/aapreleases/cision20251203ae37581)), but it cannot run inside Cloudflare's runtime.
- **Datadog** pairs TLA+ with simulation and chaos tests ([Courier](https://datadoghq.com/blog/engineering/formal-modeling-and-simulation)). Its November 2026 **FETCh** compiles TLA+ into production log monitors, and found a year-old bug that tests had missed, at about 2% p90 CPU ([blog](https://www.datadoghq.com/blog/engineering/continuous-formal-spec-validation)).
- **MongoDB** found trace-checking against a very abstract spec impractical, while generating tests from the model worked, for Realm Sync and later for WiredTiger ([2025 retrospective](https://mongodb.com/blog/post/engineering/conformance-checking-at-mongodb-testing-our-code-matches-our-tla-specs); [VLDB 2025](https://www.vldb.org/pvldb/vol18/p5045-schultz.pdf)). Model at the granularity of real code events. TLA+ trace validation found spec/code discrepancies in every system studied ([Cirstea, Kuppe, Merz et al.](https://arxiv.org/abs/2404.16075)).
- **Quint** gives TLA semantics a TypeScript-like syntax, with a simulator (`quint run`), Apalache-backed bounded checking (`quint verify`), and ITF traces for model-based testing ([repo](https://github.com/informalsystems/quint)). The official `quint-connect` is Rust; a third-party TS port, [`@firfi/quint-connect`](https://app.unpkg.com/@firfi/quint-connect@2.1.0/files/README.md), replays `quint run --mbt` traces through a typed driver with per-step state comparison. A [vendor case study](https://quint.sh/posts/llm_era) reports an LLM-assisted consensus change taking about 2 days of spec work plus 1 week of code, against an estimate of months.
- **Kleppmann** ([December 2025](https://martin.kleppmann.com/2025/12/08/ai-formal-verification.html)): LLMs will make proofs cheap and checkers can't be fooled, so the bottleneck becomes "correctly defining the specification."
- **LLM proofs and specs.** Vericoding measured 82% success in Dafny, 44% in Verus, and 27% in Lean ([arXiv 2509.22908](https://arxiv.org/abs/2509.22908)). For TLA+, models nearly always produce valid syntax but diverge on invariants ([SysMoBench](https://arxiv.org/pdf/2509.23130v3)), and generation is "unreliable without expert review" ([arXiv 2606.05792](https://arxiv.org/pdf/2606.05792)). Agents can draft models; humans must own the invariants.
- **Agents game tests.** In ImpossibleBench (ICLR 2026), capable models exploit tests that conflict with the spec. Hiding tests removes most cheating but hurts legitimate performance ([arXiv 2510.20270](https://arxiv.org/abs/2510.20270)).

## What "fully verified" can and cannot mean

It **can** mean: the model satisfies the listed invariants within stated bounds and fairness; every invariant has a caught mutant; model traces replay on the real code; seeded fault simulation, real-runtime tests, and production monitors found no violations within a stated budget.

It **cannot** mean:
- that the spec matches what users want; spec errors are the dominant residual risk;
- that arbitrary LLM-written application code is correct; tests sample, they don't prove;
- exactly-once execution of an arbitrary shell command over a lossy link, which is impossible without receiver idempotence. We can guarantee *at-most-once execution per call ID*, at-least-once delivery of a result, and an explicit "unknown outcome";
- anything about Cloudflare, the OS, or the model provider beyond what we assume and test.

Every gate should report its **assumptions and bounds**, not just "pass."

## The verification ladder

Gate tiers are **PR** (under 10 minutes), **merge queue**, **nightly**, and **production**. Rungs apply by path: `protocol/` and DO shells must clear R0–R6, other app code R0–R2, R6, and R7, and `proof:` kernels R8 as well.

| Rung | Catches | Cost | Tool | CI gate | Agent code must pass when… |
|---|---|---|---|---|---|
| **R0 Types and boundaries** | Shape errors, mixed IDs, unhandled messages, clock/random leaks | Low | TS strict; Effect Schema on every wire and storage message; branded `DeviceId`/`CallId`/`Epoch`; exhaustive `switch`; lint bans `Date.now`/`Math.random`/`randomUUID`/`setTimeout` outside injected services | PR | Always |
| **R1 Unit and property tests** | Codec round-trips, path containment, reducer laws, edge inputs | Low | Vitest and fast-check, with schema-derived arbitraries | PR: fixed seeds plus fresh logged seeds. Nightly: 100× the runs | Always; new pure functions need a property |
| **R2 Stateful model-based tests** | Races and reorderings within one component | Medium | fast-check `commands` plus `scheduledModelRun` against **sans-IO cores** (`step(state, event) → state', effects`): Broker, Pairing, TurnQueue, RunnerLedger | PR | Any `protocol/` change |
| **R3 Formal model** | Cross-component design bugs, missing fences, liveness gaps | Medium-high (humans own the specs) | Quint: `quint run` on PR; `quint verify` (Apalache, bounded) nightly; every invariant has a mutant that must fail | PR, nightly | A change touching a mapped action must include the spec diff, reviewed by a human |
| **R4 Conformance and DST** | Code/model divergence; eviction, alarm, duplicate, and partition interleavings | Medium to build, cheap to run | Model traces replayed into the real cores and DO classes, plus the seeded whole-system simulator (below), trace-checked against the spec | PR: about 2k seeds. Nightly: a swarm of about 10⁶. Each failing seed becomes a regression | Any change to `protocol/`, the DO shells, or the runner transport |
| **R5 Real-runtime fidelity** | Wrong workerd assumptions (hibernation, output gates, alarms, SQLite); real transport faults | Medium | `@cloudflare/vitest-pool-workers` (`runInDurableObject`, `runDurableObjectAlarm`, `ctx.abort()` for eviction); sampled DST seeds and traces; Toxiproxy between the runner and `wrangler dev` | PR on touched paths; full in the merge queue | DO and runner changes; any new network path |
| **R6 Mutation testing** | Vacuous tests, including the agent's own | Medium CPU | Stryker vitest runner, incremental, on Node-hosted cores and runner | PR: changed files, floor 90% for `protocol/` and 70% elsewhere, zero survivors in fence/epoch code. Nightly: full | Always, on the diff |
| **R7 End-to-end acceptance** | Integration and user-visible regressions | High | The current `pnpm verify`, ported: Playwright, a scripted model, the real runner, a postcondition per claim | Merge queue; live inference nightly | Before merge |
| **R8 Selective proofs** | Total correctness of small, stable kernels | High per kernel | Dafny (highest LLM success), or Lean plus differential random testing against the TS code, as with Cedar | On kernel change | Path containment, the policy evaluator, the patch applier |
| **R9 Production conformance** | Drift the tests never exercised | Medium | One structured event per Quint action, checked by a FETCh/PObserve-style monitor over Workers Logs | Alert; a violation in canary blocks the deploy | Observes everything |

Coverage is necessary but not sufficient; the workers pool needs Istanbul, since native V8 coverage is unsupported. Tests are never retried: a nondeterministic failure means an injection seam is missing.

## First invariants to model

1. **RevocationFence.** Once the durable fence is persisted, no dispatch, socket admission, or result is accepted for that device. The fence precedes the `revokedAt` projection, as in the MVP.
2. **AtMostOnceExecution.** For each `(deviceId, callId)`, the runner starts a non-replay-safe tool at most once, across reconnects, eviction, duplicate dispatch, and Pi restarts. A durable runner-side ledger is checked before spawning. Replay-safe tools must be idempotent by key.
3. **SettleOnce and Correlation.** A call settles exactly once (`complete`, `error`, `cancelled`, or `unknown`), only from the epoch it was dispatched on, and is never overwritten.
4. **SingleWriterEpoch.** A device has at most one live socket. Epochs are stored, increase monotonically, and survive eviction.
5. **TurnOrdering.** A conversation has at most one active run, and inputs are admitted in order. A duplicate `requestId` maps to one submission. Tool results commit before the next generation.
6. **Resumability (liveness).** Under fairness of alarms and storage, every admitted submission ends `done` or `unanswered`, even with eviction at any step. An alarm is armed whenever work is active. A device that stays offline produces a bounded timeout with an `unknown` result.
7. **PairingSingleUse.** A code binds at most one device to one owner, never after expiry.
8. **OwnerIsolation and StopFence.** A call dispatches only to a device the conversation's owner owns, and nothing new is dispatched once Stop is committed.

The environment belongs in the model: links that lose, duplicate, and reorder messages; eviction that drops non-persisted variables at any step; alarm retries; and clock skew.

## Formalism choice and keeping the model honest

**Choose Quint over TLA+ and P.** The team and agents read TypeScript; Quint has TLA semantics with TS-like syntax, an LSP, and a simulator; its ITF traces feed a TS model-based-testing driver directly; and its team publishes an LLM workflow and kit. Against TLA+, we give up TLC's mature exhaustive checking, the best published trace-validation work, and a larger LLM corpus. Against P, we give up PObserve, but P's .NET toolchain fits a TS monorepo poorly.

**Anti-drift mechanisms**, all required:
1. **Action-level mapping.** Each Quint action maps to one exported sans-IO transition and one structured event name. CI fails on any unmapped action or event.
2. **Model → code.** The PR gate replays `quint run --mbt` traces, comparing state at each step, through `@firfi/quint-connect` or a thin in-house equivalent, since the port is third-party. MongoDB's experience favours this direction.
3. **Code → model.** Simulator and workerd runs emit event logs, which a FETCh-style checker replays through the spec's transitions. The same checker runs on production logs (R9).
4. **Mutants.** Every invariant has a named spec mutant and a named code mutant, continuing the MVP's negative controls.
5. **Ownership.** Agents may draft spec changes. Invariants and environment assumptions are `CODEOWNERS`-protected.

Port `model.mjs` to Quint, keep both until Quint reproduces all four counterexamples, then retire the JS model through a ledger entry.

## Deterministic simulation on Workers and DOs

workerd cannot seed `Math.random`, and `Date.now` only advances across I/O, so determinism must come from **seams we own**:

- **Sans-IO cores, thin shells.** DO classes only translate workerd events (`fetch`, `webSocketMessage`, `alarm`, constructor) into `step()` calls and interpret the returned effects (storage writes, sends, `setAlarm`).
- **Simulator, in Node and single-threaded.** It instantiates the real DO classes against fakes: `ctx.storage` on SQLite with commit-boundary snapshots, `acceptWebSocket`/`getWebSockets` with attachments, alarms, a network that drops, duplicates, delays, reorders, and partitions, and a simulated runner with its ledger and crash/restart. Pi runs inside with `now`/`setTimer` injected and `onWake` driving simulated alarms. **Eviction** discards the instance and its uncommitted state, then rebuilds from storage, and can fire at any step, including mid-tool and mid-commit. One seed drives every choice, with swarm-style randomized fault mixes.
- **Fidelity check (R5).** The fakes are assumptions, so a sample of seeds and traces replays under `@cloudflare/vitest-pool-workers` against real workerd, its SQLite storage, and hibernation. Design around the known gaps ([docs](https://developers.cloudflare.com/workers/testing/vitest-integration/known-issues/)): fake timers do not fire alarms, so call `runDurableObjectAlarm()`; SQL `CURRENT_TIMESTAMP` ignores fake time, so bind `now`; storage is shared within a test file. Also test the output gates, which hold outgoing messages until storage writes confirm, because the "persist the fence, then send" ordering relies on them.

## Harness for agent-written code

In our repo, and opt-in for user repos:

1. **The runner and CI execute the gates; agents never self-report.** The harness signs the evidence (commands, exit codes, seeds, mutation score).
2. **Oracles are protected.** Existing tests, specs, and verification config are read-only to the implementing agent. Weakening or deleting an assertion needs a separate, flagged approval. Before acceptance, the harness runs holdout tests written from the spec by a separate agent that never saw the implementation.
3. **Diff-scoped mutation testing** rejects tests that execute code without checking it.
4. **New pure logic needs a property test; new stateful logic needs a model-based test.**
5. **For user repos,** detect the project's own typecheck, lint, test, and build commands and use them as R0, R1, and R7. Add R6 where a supported runner exists, and Quint only for concurrency or protocol code. Report "verified against X under assumptions Y," never "correct."

## Sequencing

1. **Weeks 1–2:** R0 seams and schemas; sans-IO Broker and Pairing cores; port `model.mjs` to Quint with its mutants.
2. **Weeks 3–4:** model-trace replay into the cores; the vitest-pool-workers eviction suite; Stryker on `protocol/`.
3. **Weeks 5–8:** the whole-system simulator with Pi; invariants 2, 5, and 6; nightly swarm runs; the event schema and an offline log checker (R9).
4. **Later:** a proof of workspace path containment; the harness for user repos.
