# How Neander writes and keeps specs

Status: draft v0.3, 2026-12-08. This file defines the process. [`SYSTEM.md`](SYSTEM.md) holds the spec itself. The reasoning and evidence are in [`../research/aws-spec-practice.md`](../research/aws-spec-practice.md). A complete worked example on a small app is in [`../examples/todo-next/`](../examples/todo-next/README.md).

**Where things live (v0.3).** All tests, models, traces, mutants and reference models live in the spec repo **`neander-spec`**, written by a spec agent and reviewed by invariant owners (`../research/round2/spec-repo.md`). The app repo holds product code, lint and import-graph rules, the adapter the suite drives (`boot()`, `api`, `device`, `clock`, `faults`) and one command (`pnpm spec`) that runs the visible suite at the pinned SHA. The app holds **no tests**. Until `neander-spec` exists, this `spec/` folder and `../research/round2/spec-draft/` are its staging copy; prose (SYSTEM.md, decisions, feature specs) moves there with it.

AWS's practice comes down to three things. Model the design before building it. Keep an executable model next to the code so the spec cannot rot. Check production against the spec. This file turns that into rules for Neander.

## 1. The three layers

| Layer | Artefact | Answers | Checked by |
|---|---|---|---|
| **Design** | `SYSTEM.md` (prose) and `neander-spec/formal/<area>/*.qnt` (model, laws, `break_*` mutants) | Is the design right under every interleaving and every fault in SYSTEM §3? | `check.sh` on each PR (`quint run`, every break caught, every witness reached), `quint verify` nightly |
| **Reference model** | `neander-spec/models/<aggregate>.ts`: a deliberately naive TypeScript model of each component, with the same interface as the real one | Does the code do what the design says? | fast-check `commands` comparing the model and the real DO class under `vitest-pool-workers`, with eviction injected; Quint traces replayed into the deciders (decider rig); the runner fixture against the real daemon (SYSTEM §9) |
| **Runtime** | One structured event per Quint action, named in `mapping.yaml` | Does production still behave as specified? | An offline checker over test and simulator logs; later a monitor over Workers Logs |

Quint is used **only** where exhaustive interleavings matter: the protocol between SessionDO, ExecutorDO and the device, and the ledger. Everything else gets a TypeScript reference model, types, or an import-graph rule, and no Quint (the laws-to-tools table is SYSTEM §5.1). This follows ShardStore's finding that models in the code's own language are the ones engineers keep up to date.

## 2. When a spec change is required

A change needs a spec PR **before** its code PR when it does any of the following:
- adds or changes a component in SYSTEM §2, or moves ownership of a fact;
- adds a state, transition or fault to a state machine in SYSTEM §4, or a fault to §3;
- adds, weakens or removes a law in SYSTEM §5;
- changes a wire contract, idempotency key or effect class (SYSTEM §6);
- introduces a new network path, queue, retry or timeout across a component boundary.

Everything else, such as UI, CRUD, copy and styling, needs acceptance criteria in the PR and the usual tests, not a spec PR.

## 2a. Base laws and feature laws

This is the same split Spec Kit (constitution plus feature specs), Kiro (steering plus specs), AWS (a spec per feature) and Stripe (standing idempotency and compatibility laws) use. Evidence, and how legacy handled it: `../research/base-and-feature-laws.md`.

- **Base laws** are `SYSTEM.md` §5, laws 1–15 (decision [0002](decisions/0002-merged-base-laws.md)). They are the answers to nine questions: ownership, identity, failures, authority, ordering, honesty, termination, non-guarantees and compatibility. They are set before features.
- **Feature laws** live in `features/<feature>.md`, written from `features/TEMPLATE.md` before the code. The template's **constitution check** (§2) asks each feature the same nine questions.
- A feature may **add** laws, but never **weaken** a base law. Adding, weakening or removing a base law is an **amendment**. It needs a decision record in `decisions/` first, with a rationale, code-owner approval, a compatibility assessment (law 14) and the updated mutant.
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

1. **Spec PR** (in `neander-spec`). It contains the SYSTEM.md diff, the `.qnt` and `mapping.yaml` diffs if the protocol changes, and the new tests, each **shown failing** for the predicted reason against the current app or a mutant, with the failure content quoted. CI runs `check.sh` and checks that every law's break is caught. The owner approves the promise in plain words first; the adapter hook it needs lands under the old pin before the test that uses it.
2. **Review.** At least one human from `CODEOWNERS` approves changes to SYSTEM §2, §3, §5 or §7, plus anyone who owns an affected component.
3. **Code PR** (in the app, by a build agent). It references the spec PR and contains the decider changes and any adapter hooks. It may not edit tests; it runs against both the current and the candidate suite SHA and adopts the new SHA in the same PR. CI fails on any Quint action without a decider command, or any event without a Quint action.
4. **Release.** The conformance suites are release blockers, as ShardStore's became.
5. **Production.** New events flow to the checker. A violation in canary blocks the rollout.

## 5. Keeping the spec alive

- **Reference models double as unit-test fakes.** Suites that depend on ExecutorDO test against `ExecutorModel`, so changing behaviour forces updating the model. This is ShardStore's trick.
- **Sync commits.** Each formal area records the app paths it covers and the app SHA it was last confirmed against (`coverage.yaml`). On any app merge touching them, the spec agent runs `maintain-formal-verification-skill`: it updates the model from the code, not from the result, re-proves every break is caught, and opens one spec PR. A bug becomes an app issue; the law is not weakened.
- **Lessons become structure.** A build-agent mistake seen twice becomes a lint or import-graph rule in the app repo, or a test in `neander-spec`. Lint is **errors only**: zero baseline from the first commit; a rule added later gets a per-file `maxOccurrences` cap and a sweep agent removes the old instances (`../research/round2/lint-rules.md`).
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
| Tests and spec in the same change as the code they check | — | Kept apart by the two-repo split: build agents cannot edit `neander-spec`, and the spec agent cannot edit product code |

LLMs write syntactically valid TLA+ and Quint but get invariants wrong (`verification.md`, SysMoBench). So agents speed up modelling, but the invariants stay human-owned.

## 7. Bootstrapping: one component first

ShardStore began with one component, showed bugs, and adoption followed. Neander does the same:

1. **Workspace protocol** (SYSTEM §4.1–4.2, laws 1–5, faults F1–F6, F10, F11). Started: `../research/round2/spec-draft/formal/` has the model, ten breaks and `check.sh`. Still to do:
   - move it into `neander-spec/formal/workspace-protocol/`;
   - `ExecutorModel` in TypeScript;
   - both rigs, and the crash release gate (SYSTEM §9 rule 9);
   - the macOS process-tree experiment (F11).
2. **Laws 6–9:** branded types, import-graph rules with their patches, escape and canary tests.
3. **Session/Turn** (laws 10, 11) on parking tools.
4. **Pairing** (law 13): port the MVP's model and its four mutants, then retire `model.mjs` through a ledger entry.
5. **Ledger** (billing phase 2): Quint from `research/billing.md`.

Measure as we go:
- bugs caught before code review and before release;
- the size of the models and harnesses relative to the code (ShardStore came in at 13% of the codebase);
- the share of model code written by people outside the original authors.
