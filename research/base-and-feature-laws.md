# Base laws and feature laws: how others handle them, how legacy did, and what Neander does

> **Numbering superseded (2026-12-08).** This note uses the v0.3 IDs (S1–S11, L1–L3, B9, B10). `spec/decisions/0002-merged-base-laws.md` replaces them with laws 1–15 and has the old→new table. The reasoning below still stands.

Research date: 2026-12-08.

**Primary sources read in full or in relevant part:**
- AWS (the TLA+ paper excerpt, P case studies, the ShardStore paper);
- TigerBeetle's TIGER_STYLE;
- Stripe's idempotency and API-versioning posts;
- GitHub Spec Kit's `spec-driven.md`;
- Kiro's steering and correctness docs;
- Google's design-doc practice (Industrial Empathy);
- Nygard's ADR post.

DDD's aggregate rule comes from excerpts and summaries of Vernon's work.

**About the legacy evidence.** The legacy repos (`neander_backend`, `neander-2`) are not reachable from this machine or from the GitHub account in use. Legacy evidence is taken from `neander-baseline.md`, `astra-round1.md`, `billing.md` and `verification.md`, which were written on 2026-12-03 by someone with access and cite file paths. Legacy claims are therefore second-hand. The paths are given so they can be checked.

## Bottom line

Everyone who does this well uses the same three tiers:

1. **A short set of base laws**, written first and changed only with ceremony: a stated rationale, review, a compatibility assessment and a record.
2. **Decision records** explaining why the laws and the big choices are what they are. They are superseded, never edited.
3. **Per-feature specs** that add the feature's own laws before its code, and must pass a check against the base laws ("constitution check") before planning or implementation.

The teams that succeed make the laws **executable**: model checks, reference models, assertions, lint rules, compatibility tests. Laws kept only in prose drift. Every example below of prose-only laws drifting is a real one: OpenCode's specs, Google's design docs, legacy Neander's docs.

Legacy Neander had many good laws, but they were **scattered, mostly prose, and added feature by feature**. Two base laws were missing:
- **one durable identity per effect.** Tool calls had no effect ledger, so a crash could repeat them.
- **one implementation per concern.** There were three agent loops, and git and cloud identity were each implemented twice.

Retrofitting both cost the most. Neander v2 fixes this by stating base laws up front (`spec/SYSTEM.md`) and adding the template and gates below.

## 1. Definitions

- **Base law:** a property of the whole system that, if changed later, forces a rewrite of the data model, the wire format or several components. **The test:** "Would changing this later touch more than one component's storage or protocol?"
- **Feature law:** a property introduced by one feature. It may add to the base laws, never silently weaken them.
- **Amendment:** a deliberate change to a base law, made through a decision record. It is never a side effect of a feature PR.

## 2. How others handle it

| Who | Base laws ("constitution") | Feature laws | How laws are enforced | How change is controlled |
|---|---|---|---|---|
| **AWS** | Per-service correctness properties in TLA+/P models; S3's strong consistency | A spec "for new features and other significant design changes," as encouraged by management | Model checking; ShardStore reference models as **release blockers**; PObserve on production logs | Spec reviewed before code; harnesses asked for in code review |
| **TigerBeetle** | Ordered design goals: "safety, performance, and developer experience. In that order." Static limits: bounded loops and queues, static allocation | Every function states its pre- and post-conditions | **Assertions in the code:** at least two per function on average, asserting "the positive space … AND the negative space," and pair assertions on two code paths; the VOPR simulator | "Zero technical debt"; laws live next to the code they constrain |
| **Stripe** | **Idempotency** ("side effects only occur once") and **backward compatibility** ("maintained compatibility with every version of our API since … 2011") | New fields and endpoints | Stored responses per idempotency key; **version change modules** keep old behaviour out of core code | A breaking change becomes a dated version, with a lightweight review first to avoid one |
| **DDD (Vernon)** | "Model true invariants in consistency boundaries": an aggregate is the unit of atomic consistency, and one aggregate changes per transaction | Each aggregate's own invariants | Aggregate code enforces them; rules across aggregates use **eventual** consistency through events | Avoid "false invariants," which create oversized aggregates |
| **Spec Kit (GitHub)** | `constitution.md`, created "once per project," with nine articles (e.g. test-first, simplicity, integration-first testing); articles IV–VI are project-defined | Per-feature `spec.md`, then `plan.md`, then `tasks.md` | **"Phase −1 gates"** in the plan template (e.g. "Using ≤3 projects?"). A plan can't proceed unless it passes or records a justified exception | Amendments need "documented rationale," maintainer approval and "a backwards-compatibility assessment" |
| **Kiro (AWS)** | **Steering** files (`product.md`, `tech.md`, `structure.md`), "included in every interaction by default" | Per-feature `requirements.md` (EARS), `design.md`, `tasks.md` | Properties derived from EARS requirements and run as property-based tests | Workspace steering overrides global steering |
| **Google design docs** | Goals and **non-goals**; "cross-cutting concerns" (security, privacy, observability) that "teams should standardize" | One design doc per ambiguous design problem | Review before implementation | Docs drift. The fix is linked amendments, "more akin to the US constitution with a bunch of amendments" |
| **ADRs (Nygard)** | — | — | — | Decisions are "superseded," never edited, so the reasoning stays visible |
| **T3 Code** (our research) | `packages/contracts` is the only schema source; `docs/orchestration-v2` invariants | Per-feature changes to the decider | **Lint rules** ban the global clock, randomness and timers at type-check time; an **AI reviewer** re-checks the rulebook on every PR | Migration 066 shows the cost of fixing a law after the fact |
| **OpenCode** (our research) | `specs/v2` "current contracts" state cross-module laws, plus decision records | Spec docs per area | Mostly prose. "It drifts": the truncation spec and code disagree | Feature flags are deleted on ship |

### What they agree on

1. **The base set is small and comes first.**
   - Spec Kit: "Create a constitution once per project and repeat the remaining steps for each feature."
   - Stripe's two standing laws predate almost every feature.
   - TigerBeetle orders its goals before writing code.
2. **Features add laws in their own spec, before code.** AWS: a spec per new feature. Spec Kit and Kiro: a per-feature folder.
3. **A feature must pass a check against the base laws.** Spec Kit's Phase −1 gates, AWS's review before code, and Stripe's review "to avoid needing" a version change all do this.
4. **Changing a base law is a separate, recorded act:** Spec Kit's amendment process, ADR superseding, Stripe's dated versions.
5. **Laws that aren't executable drift.** OpenCode's spec drifted; Google says docs "get out of sync with reality." The teams with durable laws made them executable: AWS's reference models, TigerBeetle's assertions, T3's lint, Stripe's version modules.

### Where they differ

| Choice | Option A | Option B | Neander picks |
|---|---|---|---|
| Where laws live | A separate document or model (AWS TLA+/P, Spec Kit) | In the code (TigerBeetle assertions, ShardStore models) | **Both:** prose plus Quint for design, TypeScript models plus assertions in code (PROCESS.md §1) |
| What the base laws cover | Engineering principles (Spec Kit: simplicity, test-first) | System properties (Stripe: idempotency, compatibility; AWS: consistency) | **Mainly system properties**, plus a few engineering rules that protect them |
| Granularity of consistency | Big transactional unit | Small aggregates and eventual consistency between them (DDD) | **Small:** one Durable Object per aggregate, eventual consistency through signals and outbox |

## 3. The eight base-law questions, compared

Each row is one base-law question. The columns show what each system answers. Legacy status comes from the research files.

| # | Question | Stripe | TigerBeetle | DDD | Legacy Neander (neander_backend + MVP) | Neander v2 (`spec/SYSTEM.md`) |
|---|---|---|---|---|---|---|
| 1 | Who owns each fact? | The API is the single authority | Replicated state machine | The aggregate owns its invariants | **Partly violated:** three agent loops, git logic in TypeScript and Python, cloud identity implemented twice and kept in step by a parity test (`neander-baseline.md` §5) | §2: one owner per fact |
| 2 | How is each action identified? | Idempotency key per request | Transfer IDs | Aggregate IDs | **Gap:** "tool calls have no durable effect ledger. A crash inside a tool can repeat it" (`prod/docs/turn-network-recovery-policy.md`). Some old calls have no call ID, so their identity depends on tool and argument digest (astra §E). The MVP has stable call IDs but no ledger | S1, S2, §6: call ID = Pi task ID, journal before launch |
| 3 | What can fail? | Network failures, so clients retry with backoff and jitter | Explicit fault model, VOPR | — | **Strong rule:** transport faults only through Toxiproxy, and "every new network path needs a real-client fault test plus negative cases" (`prod/AGENTS.md`, `docs/failure-injection.md`). The MVP's model omits eviction | §3: F1–F10 with evidence |
| 4 | Who may do what? | API keys, scoped | — | — | Permission modes and scoped grants; the nv protocol is default-deny. The MVP's pairing is weak: an unauthenticated register and a 40-bit code (`neander-baseline.md` §2) | S6, S9, S10 |
| 5 | What order, and how many writers? | — | Single leader, strict serializability | One aggregate per transaction | **Strong:** leases fenced by `runtime_generation`/`process_epoch`; a single-owner conversation actor. The MVP allows one pending call per device, so two chats break each other | S5, S7, S11 |
| 6 | Can the system lie? | Cached result on replay | Assertions crash on corruption | — | **Strong:** "a lost mutation reply returns `outcome_unknown` and is never re-sent" (nv protocol); an observed postcondition per claim (`nv-v0-acceptance.md`) | S2, S3, `Unknown` state |
| 7 | Does everything finish? | — | Bounded loops and queues | — | Turn recovery policy: "a turn belongs to its command, not its connection" | L1–L3 |
| 8 | What is NOT promised? | Explicit per version | Stated limits | — | **Rule:** "Do not run two monetary authorities for the same usage" (`docs/phase-one-billing-rollout.md`) | §7 |
| + | **Compatibility** over time | **Base law since 2011** | — | — | Buf `breaking: FILE` on protos; a pinned deployment protocol. But an Electron client "can outlive several backend releases," and old calls carry two identities (astra §E) | **Missing → proposed B9** |
| + | **Engineering rules** that protect the above | — | Static limits, assertion density | — | CI hygiene (one suite per test, unexpected skips fail); a retirement ledger before deleting tests | Partly in `verification.md`; **proposed B10** |

## 4. How legacy handled laws, in detail

### What legacy did well (keep these)

- **Honest outcomes as a protocol law.** The nv protocol has:
  - a versioned hello and default-deny capabilities;
  - closed schemas (`additionalProperties: false`);
  - an effect class per call;
  - `outcome_unknown` for a lost mutation, which is "never re-sent."

  These are base-law quality, and v2 adopts them (SYSTEM §6, S2).
- **A failure-injection rule with teeth.** Real-client fault tests for every new network path, and Toxiproxy or nothing ("Missing Toxiproxy fails setup and is never faked").
- **Evidence over claims.** An observed postcondition per claim, in an acceptance ledger.
- **Fencing.** Generation and epoch leases; terminal receipts fsynced before the remote commit.
- **Contract drift checks.** One `proto/` source, Buf breaking checks, and CI regeneration diffs (`make proto-check`).
- **MVP:** the model checker's four negative controls (mutants) and the fence-before-projection rule.

### What went wrong, and why it is a base-law problem

| Symptom in legacy | Missing or weak base law | Cost |
|---|---|---|
| "Tool calls have no durable effect ledger. A crash inside a tool can repeat it" | **Identity of effects** (Q2) was never a system law; recovery was designed per feature | The hardest property to add later; the reason the v2 rewrite exists |
| Old calls without a call ID; identity depends on tool and argument digest; a call can have "two valid identities" across old and new backends | **Identity and compatibility** were not fixed from the start | astra §E: v2 must launch as a separate cohort, not a live migration |
| Three agent loops (LangChain, Claude SDK, Codex), git logic in two languages, cloud identity implemented twice with a parity test | **One owner and one implementation per concern** (Q1, B10) | Duplicated fixes, parity tests, drift |
| The model maps to code only through a prose table (`verification/README.md:30-35`); `backend/CLAUDE.md` cites a deleted file | **Laws not executable or bound to code** | Drift nobody noticed |
| 438 settings; dead-path flags; ~20 startup loops | **No law limiting configuration and background work** | Many combinations nobody has tested |
| Laws spread across `AGENTS.md`, `docs/*.md`, proto comments and runbooks | **No single place for base laws, and no amendment process** | Hard to know which rule wins; rules missed in review |

**The pattern:** legacy had good laws in places that hurt early (fault injection, fencing, honest outcomes), because each feature team learned them the hard way. Nobody stated the system-wide ones (effect identity, single ownership, compatibility) at the start, so each feature solved them locally, differently, or not at all.

## 5. Mapping to Neander v2

| Practice | Source | Neander v2 artefact | Status |
|---|---|---|---|
| A short base-law set, written first | Spec Kit constitution; Stripe; TigerBeetle | `spec/SYSTEM.md` §§2, 3, 5, 7, organised by the eight questions (§5.0) | Exists; index added by this change |
| Amendments with rationale, review and a compatibility assessment | Spec Kit §4.2; ADR superseding | `spec/decisions/NNNN-*.md` (ADR format); SYSTEM.md changelog | **Added by this change** |
| Feature specs before code | AWS; Kiro; Spec Kit | `spec/features/<feature>.md` from `spec/features/TEMPLATE.md` | **Template added by this change** |
| A constitution check before planning | Spec Kit Phase −1 gates | TEMPLATE §2: the eight questions plus "which base laws does this touch?" | **Added by this change** |
| Executable laws | AWS models; TigerBeetle assertions; T3 lint | Quint invariants; TypeScript reference models; **runtime assertions in the DOs**; lint bans | Planned (PROCESS.md); assertions added to the plan |
| Laws next to code | TigerBeetle; ShardStore | Reference models as fakes; pair assertions at boundaries (before write, after read) | Planned |
| Compatibility as a base law | Stripe | **Proposed B9** in SYSTEM.md | Proposed |
| One implementation per concern | Lesson from legacy | **Proposed B10** in SYSTEM.md | Proposed |
| Consistency boundaries | DDD | One DO per aggregate; eventual consistency between them through signals and outbox (SYSTEM §2) | Exists |
| Decisions superseded, never edited | ADR | `spec/decisions/` | **Added by this change** |

## 6. The process, end to end

```
once:          base laws (SYSTEM.md) ── each amendment ──► decision record (spec/decisions/)
per feature:   feature spec (8 questions) ──► constitution check ──► feature laws + mutants
               ──► model check ──► code + reference model + assertions ──► conformance ──► release
always:        all laws, base and feature, re-checked on every change
```

**Rules:**
1. A feature may **add** laws. It may not **weaken** a base law. Weakening one requires a decision record first, reviewed by a human code owner.
2. Every law has its mutant, and CI fails if a mutant passes.
3. A law that cannot be checked by a tool is a goal, not a law. Write it down as a goal.
4. All laws are re-checked on every change. New features break old laws, as multiple tabs break single-tab convergence in `examples/todo-next/`.

## Sources

- AWS TLA+ (Lamport excerpt): <https://lamport.azurewebsites.net/tla/amazon-excerpt.html>
- P case studies and PObserve: <https://p-org.github.io/P/casestudies>
- ShardStore, SOSP 2021: <https://jamesbornholt.com/papers/shardstore-sosp21.pdf>
- TIGER_STYLE: <https://github.com/tigerbeetle/tigerbeetle/blob/main/docs/TIGER_STYLE.md>
- Stripe, idempotency: <https://stripe.com/blog/idempotency>
- Stripe, API versioning: <https://stripe.com/blog/api-versioning>
- Spec Kit, spec-driven development: <https://github.com/github/spec-kit/blob/main/spec-driven.md>
- Kiro steering: <https://kiro.dev/docs/steering/>; Kiro correctness: <https://kiro.dev/docs/specs/correctness/>
- Vernon, Effective Aggregate Design (part I): <https://dddcommunity.org/wp-content/uploads/files/pdf_articles/Vernon_2011_1.pdf>
- Design docs at Google: <https://www.industrialempathy.com/posts/design-docs-at-google/>
- Nygard, Documenting Architecture Decisions: <https://cognitect.com/blog/2011/11/15/documenting-architecture-decisions>
- Fowler, ADR: <https://www.martinfowler.com/bliki/ArchitectureDecisionRecord.html>
- Legacy evidence (second-hand): `neander-baseline.md`, `astra-round1.md`, `billing.md`, `verification.md` in this folder
