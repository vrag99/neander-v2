# How Neander writes and keeps specs

Status: draft v0.2, 2026-12-08. This file defines the process. [`SYSTEM.md`](SYSTEM.md) holds the spec itself. The reasoning and evidence are in [`../research/aws-spec-practice.md`](../research/aws-spec-practice.md). A complete worked example on a small app is in [`../examples/todo-next/`](../examples/todo-next/README.md).

AWS's practice comes down to three things. Model the design before building it. Keep an executable model next to the code so the spec cannot rot. Check production against the spec. This file turns that into rules for Neander.

## 1. The three layers

| Layer | Artefact | Answers | Checked by |
|---|---|---|---|
| **Design** | `spec/SYSTEM.md` (prose) and `spec/quint/*.qnt` (model) | Is the design right under every interleaving and every fault in SYSTEM §3? | `quint run` on each PR, `quint verify` nightly |
| **Reference model** | `packages/domain/<aggregate>/model.ts`: a deliberately naive TypeScript model of each component, with the same interface as the real one | Does the code do what the design says? | fast-check `commands` comparing the model and the real DO class under `vitest-pool-workers`, with eviction injected; Quint traces replayed into the deciders |
| **Runtime** | One structured event per Quint action, named in `spec/events.md` (to be written) | Does production still behave as specified? | An offline checker over test and simulator logs; later a monitor over Workers Logs |

Quint is used **only** where exhaustive interleavings matter: the protocol between SessionDO, ExecutorDO and the device, and the ledger. Everything else gets a TypeScript reference model and no Quint. This follows ShardStore's finding that models in the code's own language are the ones engineers keep up to date.

## 2. When a spec change is required

A change needs a spec PR **before** its code PR when it does any of the following:
- adds or changes a component in SYSTEM §2, or moves ownership of a fact;
- adds a state, transition or fault to a state machine in SYSTEM §4, or a fault to §3;
- adds, weakens or removes an invariant in SYSTEM §5;
- changes a wire contract, idempotency key or effect class (SYSTEM §6);
- introduces a new network path, queue, retry or timeout across a component boundary.

Everything else, such as UI, CRUD, copy and styling, needs acceptance criteria in the PR and the usual tests, not a spec PR.

## 2a. Base laws and feature laws

This is the same split Spec Kit (constitution plus feature specs), Kiro (steering plus specs), AWS (a spec per feature) and Stripe (standing idempotency and compatibility laws) use. Evidence, and how legacy handled it: `../research/base-and-feature-laws.md`.

- **Base laws** are `SYSTEM.md` §5.0. They are the answers to nine questions: ownership, identity, failures, authority, ordering, honesty, termination, non-guarantees and compatibility. They are set before features.
- **Feature laws** live in `features/<feature>.md`, written from `features/TEMPLATE.md` before the code. The template's **constitution check** (§2) asks each feature the same nine questions.
- A feature may **add** laws, but never **weaken** a base law. Adding, weakening or removing a base law is an **amendment**. It needs a decision record in `decisions/` first, with a rationale, code-owner approval, a compatibility assessment (B9) and the updated mutant.
- A law that no tool can check is a goal, not a law. Record it as a goal.
- Every change re-checks **all** laws, base and feature. New features usually break old laws.

## 3. Writing a spec change: the template

For a feature, start from [`features/TEMPLATE.md`](features/TEMPLATE.md), which includes the constitution check. For a change to the system spec itself, write **what must go right**, not a list of what might go wrong (AWS's TLA+ lesson). A spec PR fills in:

1. **Problem.** One paragraph: what user-visible behaviour this enables or protects.
2. **Ownership.** Which component owns each new fact, and who may only project it.
3. **State machine.** States as a tagged union, the transitions, and who triggers each one.
4. **Invariants.** Safety and liveness, numbered so they can be referenced from code. **Each one comes with the mutant that must break it.**
5. **Failure model.** Which faults from SYSTEM §3 apply. Any new fault is added to §3 with evidence that it can happen.
6. **Non-guarantees.** What this explicitly does not promise.
7. **Events.** The structured event name for each transition.
8. **Open questions,** each with the experiment that would settle it.

Keep a model small: a few hundred lines of Quint at most. If it grows past that, split it along ownership lines.

## 4. Lifecycle of a change

```
spec PR ──► human review ──► model check passes ──► code PR ──► conformance passes ──► release
  │                          (+ every mutant          │          (model, traces,           │
  │                           is caught)              │           eviction, events)        ▼
  └── SYSTEM.md diff, .qnt diff, events                └── deciders, model.ts, harness    runtime monitor
```

1. **Spec PR.** It contains the SYSTEM.md diff, the `.qnt` diff if the protocol changes, and the new event names. CI runs `quint run` and checks that every invariant's mutant is caught.
2. **Review.** At least one human from `CODEOWNERS` approves changes to SYSTEM §2, §3, §5 or §7, plus anyone who owns an affected component.
3. **Code PR.** It references the spec PR and contains:
   - the decider changes;
   - the reference-model update in `model.ts`;
   - the conformance harness.

   CI fails on any Quint action without a decider command, or any event without a Quint action.
4. **Release.** The conformance suites are release blockers, as ShardStore's became.
5. **Production.** New events flow to the checker. A violation in canary blocks the rollout.

## 5. Keeping the spec alive

- **Reference models double as unit-test fakes.** Code that depends on ExecutorDO tests against `ExecutorModel`, so changing behaviour forces updating the model. This is ShardStore's trick.
- **No unmapped actions or events.** Enforced in CI (step 3 above).
- **Review question.** "Which invariant covers this, and where is its harness?" is a standard question in code review for any change across a §2 boundary. ShardStore made the equivalent question standard for concurrent code.
- **Changelog.** SYSTEM.md has a changelog; every spec PR adds a line.
- **Research is history.** Once a decision is in SYSTEM.md, the research file is not updated to match. The spec wins.

## 6. Roles: humans and agents

| Artefact | Agents may | Humans must |
|---|---|---|
| SYSTEM §2 ownership, §3 failure model, §5 invariants, §7 non-guarantees | Propose a diff | Write or approve every change |
| Quint actions and state | Draft them | Review them against the invariants |
| Mutants | Draft them | Confirm each one breaks only its invariant |
| Deciders, reference models, harnesses | Write them | Review as normal code |
| Tests and spec in the same change as the code they check | — | Keep them separate: an agent never edits the oracle it is being checked against in the same change |

LLMs write syntactically valid TLA+ and Quint but get invariants wrong (`verification.md`, SysMoBench). So agents speed up modelling, but the invariants stay human-owned.

## 7. Bootstrapping: one component first

ShardStore began with one component, showed bugs, and adoption followed. Neander does the same:

1. **ToolCall + Device** (SYSTEM §4.1–4.2, invariants S1–S6, faults F1–F6, F10):
   - a Quint model including the F6 counterexample;
   - `ExecutorModel` in TypeScript;
   - a conformance harness;
   - the crash release gate (SYSTEM §9.7).
2. **Session/Turn** (S7, S8, L1) on parking tools.
3. **Pairing** (S10): port the MVP's model and its four mutants, then retire `model.mjs` through a ledger entry.
4. **Ledger** (billing phase 2): Quint from `research/billing.md`.

Measure as we go:
- bugs caught before code review and before release;
- the size of the models and harnesses relative to the code (ShardStore came in at 13% of the codebase);
- the share of model code written by people outside the original authors.
