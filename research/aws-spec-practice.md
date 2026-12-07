# How AWS specifies systems, and what Neander takes from it

Research date: 2026-12-08. Sources:
- Lamport's abridged copy of the 2015 AWS TLA+ paper (read in full);
- the P project's case-study page (read in full);
- the S3 ShardStore SOSP 2021 paper (read in full);
- the P documentation.

The ACM pages (the 2015 CACM paper and Brooker and Desai's 2025 article) returned 403 to automated fetches. Claims from them below come from abstracts and secondary summaries, and are marked as such.

## Bottom line

AWS does not have one way of specifying systems. It uses three layers, each answering a different question:

| Layer | Question it answers | AWS tools | When it is written |
|---|---|---|---|
| **1. Design model** | Is the design right under every interleaving and failure? | TLA+ (from 2011), then **P** (from 2019) | Before code, for new features and significant design changes |
| **2. Executable reference model** | Does the code do what the design says? | A model in the **implementation language**, with property-based conformance tests, crash checks and stateless model checking (Shuttle) | While the code is built, a component at a time, and kept up to date by the engineering team |
| **3. Runtime conformance** | Does production still behave as specified? | **PObserve**: structured logs checked against P specs after the fact | Once in production |

Proofs (Lean, Dafny) are reserved for small, critical kernels such as Cedar's authorization semantics, with differential random testing against the real code (see `verification.md`).

## Layer 1: design models (TLA+, then P)

From the 2015 paper ([Lamport's excerpt](https://lamport.azurewebsites.net/tla/amazon-excerpt.html); [CACM](https://cacm.acm.org/magazines/2015/4/184701-how-amazon-web-services-uses-formal-methods/fulltext)):
- **Specify what must go right, not what might go wrong.** TLA+ "changes the conventional approach of thinking about what can go wrong to specifying what must go right," which the author calls "significantly less error prone than the ad hoc what might go wrong approach."
- **Small and precise.** The goal is to capture a design in "a few hundred lines of precise description." The model checker explores every execution within the stated bounds.
- **What it found.** In DynamoDB it found a subtle data-loss bug that had passed design reviews, code reviews and testing. The shortest error trace was 35 high-level steps. It found more bugs in S3, EBS and an internal lock manager. Ten large systems used TLA+ at the time of writing (14 by print), across seven teams.
- **Cost of entry.** Engineers "from entry level to principal" got useful results "in two to three weeks," and a detailed DynamoDB spec took "a couple of weeks."
- **Process.** Management encourages a TLA+ spec "for new features and other significant design changes," and the time is allocated in annual planning. Adoption followed a concrete engineering need, not a mandate.
- **The admitted gap.** Asked whether the code matches the verified design: "The answer is we do not know." Layers 2 and 3 exist to close that gap.

**P** is AWS's state-machine modelling language, built to be easier for engineers than TLA+ and open source ([P](https://p-org.github.io/P/); [case studies](https://p-org.github.io/P/casestudies)):
- It modelled "all the core distributed protocols" behind S3's move to strong read-after-write consistency (launched December 2020). The team's stated goal was "provably correct," not "probably correct."
- It is now used across S3, EBS, DynamoDB, MemoryDB, Aurora, EC2 and IoT. The FreeRTOS OTA model found 3 bugs.
- P checks by explicit-state model checking. P 3.0 adds an SMT-backed verifier.
- **Why P over TLA+:** engineers think in communicating state machines. Brooker and Desai's 2025 article ([CACM, May 2025](https://dl.acm.org/doi/10.1145/3729175)) lists the wider portfolio: model checking, fuzzing, property-based testing, fault injection, deterministic and event-based simulation, and runtime trace validation. Only the abstract was available.

## Layer 2: executable reference models (S3 ShardStore)

The most actionable source. Bornholt et al., "Using Lightweight Formal Methods to Validate a Key-Value Storage Node in Amazon S3," SOSP 2021, which won a best-paper award ([paper](https://jamesbornholt.com/papers/shardstore-sosp21.pdf)).

**The method has three parts:**
1. **The spec is an executable reference model** of each component, written in the same language as the code (Rust) and kept in its codebase. The model of an LSM tree is a hash map. The models are 1% of the implementation: 450 lines against 44,048.
2. **Conformance is checked automatically.**
   - **Property-based tests** apply random operation sequences to both the model and the implementation and compare the results.
   - **Crash consistency** uses a weaker model that says which recent writes may be lost in a crash, again checked with property-based tests.
   - **Concurrency** is checked for linearizability by stateless model checking (Shuttle, open-sourced by AWS).
3. **The engineering team owns it.** Two formal-methods experts built the first version over nine months, joined by a third for three. After that, engineers with no formal-methods background took over most of the work.

**Why the same language as the code:** a modelling language (Alloy, Promela, P) would give "better expressiveness and built-in checking tools." But a model in the implementation language is easier for engineers to keep up to date, and avoids "mapping concepts between model and implementation."

**The trick that keeps the spec alive:** the reference models double as mocks in unit tests. "Writing unit tests for new features often requires updating the mock," so engineers update the spec as a side effect of normal work.

**Results:**
- **Bugs:** 16 issues stopped before production (5 functional, 5 crash-consistency, 6 concurrency), plus more caught before code review.
- **Cost:** the models and checks are 13% of the codebase, or 20% of the implementation's size, against the 3–10× overhead reported for full verification. The checks run as ordinary unit tests, scale up like fuzzing, and run both on laptops and before deploys.
- **Adoption:** the team asked for the checks to become release blockers. "The need for such harnesses is now a standard question during code review of new concurrent functionality."
- **Start small:** they began with one component (chunk storage), shipped its model, trained engineers on it, then extended.
- **Limit, stated by the authors:** the guarantees are weaker than verification, and the checks can miss bugs.

## Layer 3: runtime conformance (PObserve)

Built in 2023, PObserve validates "structured service logs against P specifications post hoc," both in testing and in production ([case studies](https://p-org.github.io/P/casestudies)). Datadog's FETCh does the same with TLA+ and found a year-old bug (see `verification.md`).

## Mapping to Neander

| AWS layer | Neander equivalent | Where it is specified |
|---|---|---|
| Design model (TLA+/P) | A **Quint** model of the cross-component protocol only: ToolCall × Device × Session under the failure model, and the ledger. A few hundred lines | `spec/SYSTEM.md` §§2–5 (prose), `spec/quint/` |
| Executable reference model | A **TypeScript reference model per component**, next to the code. It doubles as the unit-test fake, and conformance comes from fast-check `commands` against the real DO class under `vitest-pool-workers`, with eviction injected | `packages/domain/*/model.ts` |
| Crash model | A weaker reference model stating what eviction may lose. Pi's committed state and DO storage survive; memory does not | Same, `crash` variant |
| Concurrency | Not threads but interleavings of DO events, alarms and sockets. Covered by the Quint model plus the seeded simulator | `verification.md` R4 |
| PObserve | One structured event per Quint action, checked offline against the spec, then as a monitor over Workers Logs | `verification.md` R9 |
| Proofs for kernels | Path containment, later the policy evaluator | `verification.md` R8 |

The process we adopt is in [`../spec/PROCESS.md`](../spec/PROCESS.md).
