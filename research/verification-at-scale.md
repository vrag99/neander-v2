# How large codebases keep their laws: examples and patterns

Research date: 2026-12-08. Question: how do teams with large, long-lived systems state their laws, check them, and keep the checks in step with the code as it grows? And how do they handle the specific problems Neander's laws 1–5 face: unknown outcomes, at-most-once effects, and leftover processes?

**How this was gathered.** Web searches plus the primary sources I could open:
- Dropbox's "Testing sync at Dropbox";
- MongoDB's 2025 conformance-checking retrospective;
- the CCF "Smart Casual Verification" paper (first 100k characters);
- Datadog's FETCh post;
- TigerBeetle's safety page.

The AWS 2025 CACM/ACM Queue article returned 403. Its claims below come from search summaries and are marked *(secondary)*. AWS ShardStore is covered in full in [`aws-spec-practice.md`](aws-spec-practice.md) and not repeated. Nothing here was run.

## Bottom line

1. **Nobody relies on one technique.** Every team below combines one or two of four things: a design model, a conformance link from model to code, a deterministic simulator, and checks against production logs. AWS's 2025 update describes the same mix of formal, semi-formal and lightweight methods *(secondary)*.
2. **The model is cheap; the link to the code is the hard part.**
   - MongoDB spent ten weeks trying to check server traces against a TLA+ spec, got nothing working, and stopped.
   - CCF made trace checking work, but it took about two engineer-months and a modified TLC.
   - Teams that succeed log **observable events at clear points** (messages, about 15 log statements in CCF), not internal state.
3. **Deterministic simulation is what scales to the whole system.**
   - FoundationDB reports roughly a trillion CPU-hours of simulation.
   - TigerBeetle fuzzes on 1,024 cores, around the clock, at 1000× speed.
   - Dropbox runs tens of millions of randomized sync runs a night.
   - The price is designing for determinism from the start: a single control thread, and injected time, randomness and I/O.
4. **Specs drift unless production is checked against them.** Datadog's Husky models matched the system when written and drifted later. Their fix (FETCh, November 2026) turns TLA+ actions into runtime monitors. It found a real conflict class (<0.01% of placements) at about 2% CPU. AWS does the same with PObserve *(secondary)*.
5. **On unknown outcomes, the mature systems all say the same thing:** an operation can end "may or may not have happened". Jepsen calls this `:info`. Temporal guarantees an activity is *observed* as completed exactly once but "may be executed multiple times". Nobody claims exactly-once for an arbitrary side effect. Neander's laws 2 and 5 are stricter than Temporal's default.
6. **On leftover processes, macOS has no supported answer.**
   - kqueue's `NOTE_TRACK` has been unsupported since macOS 10.5.
   - Bazel accepts the gap and works with process groups.
   - Endpoint Security's descendant tracking needs a special Apple permission (an entitlement).

   Linux has cgroups. This strengthens the case for running device commands in a Linux VM on macOS (`apple/container`), or for accepting a weaker law 3 on macOS.

## The patterns

### P1. Model the design before (or while) writing code

| Who | What they modelled | What it found | Source |
|---|---|---|---|
| AWS (2015 → 2025) | TLA+, then P, for S3, EBS, DynamoDB and others | 2015: bugs needing 35-step traces. 2025: P has been used since 2019 for storage, database and compute *(secondary)* | CACM 2015; CACM 2025 |
| Elastic | Zen2 cluster coordination (Elasticsearch 7), TLA+ plus an Isabelle/HOL proof | "TLC found a bug in an earlier version within seconds." The spec `ZenWithTerms` maps one-to-one onto the `CoordinationState` class | Welsch, TLA+ Conf 2019; `elastic/elasticsearch-formal-models` |
| Datadog | Courier message queue (TLA+), Husky idempotency, a cron scheduler's replication | Courier was modelled because "multiple FoundationDB clusters and health checks led to too many scenarios" | Datadog engineering blog, 2024-11-20 |
| Microsoft | Cosmos DB's five consistency levels (TLA+) | Found issues in the public docs; the docs now point to the spec as the precise definition | Hackett, Rowe, Kuppe, arXiv 2210.13661 |
| Confluent | Kafka replication protocol (TLA+) | "Extremely subtle edge cases that could … lead to data loss" | Gustafson, Kafka Summit 2018 |
| Splunk (BookKeeper) | Reverse-engineered spec of a ledger protocol | A fencing mechanism "was not quite enough" to stop the old writer committing | Vanlightly, TLA+ series part 3 |

**Common shape:** one protocol at a time, chosen as the riskiest. Models are small, and a few hundred lines is normal.

**Neander:** this is what `workspace.qnt` already is, for laws 1–5. Keep it to one protocol until it has paid for itself.

### P2. Make the spec match a code unit one-to-one
Elastic's spec maps onto one class (`CoordinationState`), and CCF's actions map onto one consensus module. That makes review and conformance possible.

**Neander:** each Quint action maps to one decider command (`mapping.yaml`). The two-rig design already assumes this; keep the deciders pure so the mapping stays one-to-one.

### P3. Link model to code: generate tests from the model (it worked)
**MongoDB, Realm Sync (array merge rules):**
- An engineer hand-translated 21 merge rules (about 1,000 lines of C++) into TLA+ in two weeks.
- The model found an infinite-recursion bug; the operation was deprecated.
- The model's 30,184 states and 4,913 behaviours became 4,913 generated C++ tests.
- **Branch coverage: handwritten tests 21%, AFL fuzzing 92%, generated tests 100%.**

**Later research tools on the same idea:** Mocket (Java), Multi-Grained Specifications (ZooKeeper), SandTable, and Schultz & Demirbas, VLDB 2025, on MongoDB's WiredTiger transactions.

**Neander:** `quint run --mbt` traces replayed into the deciders (the decider rig) are this pattern. It is the one with the best evidence, so it should be the **first** link built. MongoDB's lesson applies: drive the code through its inputs and compare its outputs, which is what `mapping.yaml` already requires.

### P4. Link code to model: check execution traces against the spec (hard, but it can work)

| Attempt | Result | Why |
|---|---|---|
| MongoDB server, replication (2020) | **Failed** after 10 weeks; stopped | "It took us a month … to get a consistent snapshot" of multithreaded state. The spec assumed step-down and step-up were atomic, and they weren't. The work didn't carry over to other specs |
| CCF consensus (Microsoft, 2024) | **Worked**, and runs in CI | Single global clock in the test driver; about 15 log statements at linearization points; a ~400-line Trace spec; TLC changed to depth-first search (an hour down to under a second). Cost about two engineer-months. **Six bugs found (five safety, one liveness), none reached production.** "Many bugs were first spotted during the development of the spec and subsequent alignment with the implementation" |
| etcd raft | Upstream instrumentation behind a build tag (a `TraceLogger` interface); TLA+ trace validation of the library | Proposed in etcd-io/raft #111, implemented from PR #113 |

**Lessons the teams state:**
- Write the spec before the code.
- Log observable events, not internal state.
- Fix any mismatch immediately.
- Expect the first alignment to take months.

**Neander:** SYSTEM §9 rule 5 (offline checker over logs) is this pattern. Do it **after** P3, and log only the actions in `mapping.yaml` at their commit points. Since each action ends in a single Durable Object storage write, the linearization point is clear. That is an advantage MongoDB didn't have.

### P5. Check production against the spec (runtime monitors)
**Datadog FETCh (2026-11-05):**
- **How it works:** each TLA+ action becomes a generated precondition check, running per process in a sidecar.
- **Router spec:** production conformed.
- **Storage spec:** the monitor flagged conflicting placements (<0.01%), allowed by a dedup shortcut added a year earlier. Two of them were enough to crash the backfill during data-loss recovery.
- **Cost:** about 2% CPU at p90 across more than 1,300 pods, under 0.2% memory.
- **Limits:** a subset of TLA+; checks preconditions against current state only; instrumentation takes effort.

**AWS PObserve (2023):** checks structured logs from test and production against P specs *(secondary)*.

**Neander:** this answers "how does the spec stay alive after launch?" Our actions are few and each has one owner (a DO or the daemon), so a per-object monitor is cheap. Plan it for after the first release, using the same `mapping.yaml`.

### P6. Deterministic simulation of the whole system

| Who | Scale | Key mechanism |
|---|---|---|
| FoundationDB | "Roughly one trillion CPU-hours" (docs) | The whole cluster runs in one single-threaded process with a seeded random generator. **BUGGIFY** points in the code switch in hazardous behaviour (short delays, injected errors) at random |
| TigerBeetle VOPR | 1,024 cores, 24/7, **1000× speed** | The entire cluster runs real code under network, storage and process faults. A seed plus the git commit reproduces any failure. A state checker watches every replica's transitions |
| Dropbox Nucleus | "Tens of millions of randomized test runs" every night | Almost all logic on one control thread; deterministic hash maps; the commit hash counts as an input. **Trinity** mocks the filesystem, network and timer, reorders responses, injects errors and simulates crashes by snapshotting the filesystem. **CanopyCheck** fuzzes only the planner and shrinks failing inputs |
| AWS | Build-time simulation; open-sourced as `shuttle` (thread orderings) and `turmoil` (network) | "Stop time, check invariants, then tick forward deterministically" (Brooker's blog) |
| WarpStream | Whole SaaS under Antithesis; 280 simulated hours in 6 real hours | Found a data race and "an extremely rare data loss bug" that stress tests missed. No code changes: it runs unmodified containers |

**Dropbox's lessons, quoted:**
- "All randomized testing frameworks must be fully deterministic and easily reproducible."
- Design away invalid states, so invariants are testable.
- Build testability in early, since it shapes the architecture.
- Mocks trade fidelity for speed. They keep a slower suite (Heirloom) against the real server.
- Broad tests are hard to minimise.

**Neander:** `round2/verification-stack.md` already names this as "the biggest gap". The patterns say what it takes:
1. a platform-free core with injected Clock, Random and transport (law 8, now with the blueprint's "no clock or randomness");
2. ExecutorDO, WorkspaceDO, SessionDO logic and the daemon journal running in one process over a simulated network;
3. BUGGIFY-style fault points at every `catch`, timeout and close handler (SYSTEM §9 rule 7);
4. failing seeds saved as regression traces.

**One open question:** whether pi-durable stays deterministic under injected time and storage. If it doesn't, simulate around Pi with a scripted model, as Dropbox did with its mocks.

### P7. Dense assertions in the code itself
- **TigerBeetle:** thousands of assertions, following TigerStyle, which is inspired by NASA's Power of Ten. In simulation each assertion becomes a "searchable counterexample".
- **Dropbox:** "the many `assert!` calls must never fire" is one of Trinity's invariants.

**Neander:** assert each law where it can break, with pair assertions (before the write, after the read). Simulation then checks the laws at every step, not only at the end of a test.

### P8. Executable reference models next to the code
AWS S3 ShardStore keeps naive models that double as unit-test fakes. They made up about 13% of the codebase. See [`aws-spec-practice.md`](aws-spec-practice.md).

**Neander:** these live in `neander-spec` (PROCESS §1). They are the cheapest way to cover laws 10–13, which have no Quint model.

### P9. Make "maybe happened" a first-class outcome

| System | How it treats an ambiguous outcome |
|---|---|
| Jepsen | `:info` means "may or may not have taken effect"; `:fail` means it definitely didn't. Checkers consider both possibilities, which roughly doubles the work per ambiguous operation |
| Temporal | With retries on, an activity is "observed as completed exactly once" but "may be executed multiple times and may even partially complete more than once". At most once means max attempts = 1, where zero is also possible. Idempotency key: workflow run ID + activity ID |
| Stripe | Idempotency keys with **recovery points**: each atomic phase commits its next recovery point in the same transaction. Foreign side effects happen between phases, so a retry resumes from the last committed point |
| Kubernetes | Level-triggered controllers: an event only wakes the loop, and the controller rereads the **observed** state and reconciles. A missed event is caught next time |

**Neander:**
- Laws 1, 2 and 5 match the strict end of this range: at most once, freeze, and let the user decide. Temporal leaves duplicates to the developer, which is impossible for an arbitrary shell command.
- Our reconciliation (read journal, process tree, checkout) is Kubernetes-style: decide from observed state, never from the lost message.
- Stripe's recovery points are the pattern for any multi-step tool, such as "push then open MR": journal a recovery point between external effects.

### P10. Contain processes with an OS boundary

| Platform | What exists | Who uses it |
|---|---|---|
| Linux | cgroups (a whole tree is tracked and killed together); Landlock and seccomp; bubblewrap | Codex CLI on Linux (Landlock for the filesystem, seccomp for the network, newer builds bubblewrap); systemd |
| macOS | **No supported descendant tracking.** kqueue `NOTE_TRACK`/`NOTE_CHILD` unsupported since 10.5. Process groups can be escaped with `setsid`. Endpoint Security descendant tracking needs an Apple entitlement. Workarounds: kqueue fork events plus `proc_listchildpids` polling (third-party) | Bazel: waits on the group leader, then signals the process group, and accepts the gap. Codex CLI: Seatbelt through `sandbox-exec` |
| macOS → Linux VM | `apple/container`: one lightweight VM per container through the Virtualization framework; OCI images; Apache 2.0. **Requires macOS 26 and Apple silicon** | Apple; 1.0 reported in 2026 |

**Neander:** this is F11 and law 3. There are three options:
1. **Linux VM per workspace.** cgroups make law 3 hold for real. Device and cloud sandboxes then run the same Linux environment, so the escape tests and Harbor evals cover what we ship. The cost: macOS 26 and Apple silicon only, VM start-up, and shared-file performance for Next.js.
2. **Seatbelt plus process groups,** with law 3 weakened on macOS to "best effort". The workspace freeze then holds until a scan of the process table finds nothing.
3. **Seatbelt plus Endpoint Security.** It needs Apple's entitlement, so it isn't practical for a v1.

The blueprint's experiment #1 should compare options 1 and 2.

## What failed, and the anti-patterns
- **Checking internal state, not events** (MongoDB server): a month just to get a consistent snapshot, then abandoned.
- **Exhaustive model checking on every PR:** a CCF run took 48 hours on 128 cores. They simulate per PR and run exhaustive checks occasionally. Our plan (`quint run` per PR, Apalache nightly) matches this.
- **Point-in-time review only** (Datadog Husky): the specs drifted. That is the reason to build a runtime monitor.
- **Mocks that drift from reality** (Dropbox): keep a slower suite against the real thing. Our runner fixture and staging turn are that suite.
- **Hard-to-shrink broad tests** (Dropbox Trinity): pair broad simulation with narrow, shrinkable property tests of one component, as CanopyCheck does.

## What this changes for Neander

| # | Change | Pattern | Where it goes |
|---|---|---|---|
| 1 | Build the decider rig (generated traces → deciders) **before** log trace checking | P3 beats P4 on evidence | PROCESS §7 order; milestone 1 |
| 2 | Plan a deterministic simulator of the cloud objects and the daemon in one process, with seeded faults and BUGGIFY points. Design for it now: one control path per object; Clock, Random and transport injected | P6, P7 | SYSTEM law 8 (add clock and randomness); a new decision |
| 3 | Log exactly the `mapping.yaml` actions at their storage-commit points, from the first code | P4, P5 | SYSTEM §9 rule 5 |
| 4 | Runtime monitors generated from the Quint actions after launch, per object | P5 | §9 rule 5, later phase |
| 5 | Keep exhaustive and liveness checks nightly, not per PR | CCF cost | Already planned (Java in CI) |
| 6 | Journal Stripe-style recovery points inside multi-step tools | P9 | Feature spec for git and publish tools |
| 7 | Decide F11 by experiment: Linux VM (`apple/container`, macOS 26+) vs Seatbelt plus process groups with a weaker law 3 on macOS | P10 | SYSTEM §11; blueprint experiment #1 |
| 8 | Expect alignment to cost months, and budget it: CCF took about two engineer-months for the first trace spec | P4 | Verification budget (decision list) |

## Sources
- MongoDB: [Conformance checking at MongoDB (2025)](https://www.mongodb.com/company/blog/engineering/conformance-checking-at-mongodb-testing-our-code-matches-our-tla-specs); [eXtreme Modelling in Practice, VLDB 2020](https://arxiv.org/abs/2006.00915)
- CCF: [Smart Casual Verification of CCF's Distributed Consensus and Consistency Protocols](https://arxiv.org/html/2406.17455v1)
- etcd raft: [etcd-io/raft #111](https://www.github.com/etcd-io/raft/issues/111); [Validating Traces of Distributed Programs Against TLA+ Specifications](https://arxiv.org/pdf/2404.16075)
- Datadog: [Formal modeling, simulation and chaos testing (2024)](https://www.datadoghq.com/blog/engineering/formal-modeling-and-simulation/); [FETCh: continuous formal spec validation (2026)](https://www.datadoghq.com/blog/engineering/continuous-formal-spec-validation)
- AWS: [Systems Correctness Practices at AWS (CACM 2025)](https://cacm.acm.org/practice/systems-correctness-practices-at-amazon-web-services) (403 for me; secondary summaries used); [Brooker on deterministic testing](https://brooker.co.za/blog/2023/07/28/ds-testing/); [P language](https://github.com/p-org/P)
- Elastic: [elasticsearch-formal-models](https://github.com/elastic/elasticsearch-formal-models); [Welsch, TLA+ Conf 2019](https://conf.tlapl.us/2019/yannickwelsch/)
- Microsoft Cosmos DB: [Understanding Inconsistency in Azure Cosmos DB with TLA+](https://arxiv.org/abs/2210.13661v1)
- Kafka and BookKeeper: [Hardening Kafka Replication](https://de.slideshare.net/ConfluentInc/hardening-kafka-replication); [Vanlightly, BookKeeper TLA+](https://medium.com/splunk-maas/modelling-and-verifying-the-bookkeeper-protocol-tla-series-part-3-ef8a9850ad63)
- FoundationDB: [Simulation and Testing](https://apple.github.io/foundationdb/testing.html); [Client Testing (BUGGIFY)](https://apple.github.io/foundationdb/client-testing.html)
- TigerBeetle: [Safety (VOPR)](https://docs.tigerbeetle.com/concepts/safety/); [Jepsen analysis 0.16.11](https://jepsen.io/analyses/tigerbeetle-0.16.11)
- Dropbox: [Testing sync at Dropbox](https://dropbox.tech/infrastructure/-testing-our-new-sync-engine)
- WarpStream: [DST for our entire SaaS](https://www.warpstream.com/blog/deterministic-simulation-testing-for-our-entire-saas)
- Jepsen: [jepsen.history](https://cljdoc.org/d/io.jepsen/history/0.1.1); [Knossos](https://aphyr.com/posts/314-computational-techniques-in-knossos)
- Temporal: [Activity definition](https://docs.temporal.io/activity-definition); [Idempotency and durable execution](https://temporal.io/blog/idempotency-and-durable-execution)
- Stripe: [Implementing Stripe-like idempotency keys in Postgres](https://brandur.org/idempotency-keys); [Stripe on idempotency](https://stripe.com/blog/idempotency)
- Kubernetes: [Level triggering and reconciliation](https://hackernoon.com/level-triggering-and-reconciliation-in-kubernetes-1f17fe30333d); [Hockin, edge vs level](https://speakerdeck.com/thockin/kubernetes-controllers-are-they-loops-or-events)
- macOS processes: [Waiting for a process group on Darwin (jmmv)](https://jmmv.dev/2019/11/wait-for-process-group-darwin.html); [darwin-dev on NOTE_TRACK](https://lists.apple.com/archives/darwin-dev/2009/Oct/msg00057.html); [Apple forums, process-tree supervision](https://developer.apple.com/forums/thread/850277); [Bazel process-tools-darwin](https://bazel.googlesource.com/bazel/+/HEAD/src/main/tools/process-tools-darwin.cc)
- Sandboxes and VMs: [Codex sandboxing](https://developers.openai.com/codex/concepts/sandboxing); [Willison on the Codex sandbox](https://simonwillison.net/2025/Nov/9/codex-sandbox-investigation/); [apple/container](https://github.com/apple/container); [apple/containerization](https://github.com/apple/containerization)
