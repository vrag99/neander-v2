# How formal verification is defined in the spec suite (2026-12-08, revised after Astra's round 4)

**Definition.** A formal check in `neander-spec` is five things kept together under one area name: a model with named laws, planted breaks that each law must catch, a trace corpus replayed through the app's adapter, a coverage record (the app paths it describes and the app SHA it was last confirmed against), and one command that reruns all of it. A check never seen failing does not count.

A first check exists and runs: `spec-draft/formal/` holds a Quint model of laws 1 to 5 (version 2; version 1 is kept as `workspace.v1.qnt`), ten planted breaks, three directed runs and a one-command runner. Results are in section 6. Sections 3, 4 and 6 changed after Astra's review ([astra-round4.md](astra-round4.md), [fable-round4.md](fable-round4.md)).

## 1. Layout

```
neander-spec/
  formal/<area>/                 # workspace-protocol first
    workspace.qnt                # model, laws, and break_* modules (spec mutants)
    mapping.yaml                 # spec action ↔ contract message ↔ adapter call; observed fields
    coverage.yaml                # covered app paths, sync commit, bounds, assumptions, tool versions
    mutants/NN-name.patch        # code mutants: diffs against the app at the sync commit
    mutants/index.yaml           # each patch → the law or test that must go red
    traces/corpus/*.itf.json     # one trace per witness; each must reach its named state
    traces/breaks/*.itf.json     # the counterexample for each planted break
    traces/regressions/*.itf.json  # every counterexample ever found in the real protocol, kept forever
    replay.test.ts               # decider conformance: feeds inputs, compares emitted outputs
    runner-fixture.test.ts       # real daemon and processes, observed independently
    check.sh, explain.mjs        # one command; counterexample as plain steps
  .claude/skills/<area>/SKILL.md # the area-named formal skill
  conformance/                   # laws 6–9 tests (section 5)
```

One deviation from pstack: `create-formal-verification-skill` says to put the coverage record and sync commit in the skill. I keep them in `coverage.yaml` so CI can read them, and the skill points there. Two copies would drift.

## 2. Language: Quint

What I ran, in `/private/tmp/claude-501/s/857078830731/scratchpad/fv/`:

| Command | Result |
|---|---|
| `java -version` | "Unable to locate a Java Runtime". No `tlc`, no `apalache-mc` on PATH. |
| `npm install @informalsystems/quint`, `quint --version` | 0.35.0, works |
| `quint typecheck workspace.qnt` | passes |
| `quint run … --invariant=safety` | works (random simulation) |
| `quint verify --backend=tlc` | downloads Apalache 0.62.4, then fails: no Java |

So on this machine Quint simulates and nothing checks exhaustively. TLA+ cannot run at all without Java. pstack's `statechart` would install Java and TLC through mise on first use (its SKILL.md says so); I did not run it, as instructed.

**Decision: Quint is the source language.** Reasons, in order:
1. It runs with only Node. `quint run` gave each counterexample in under a second.
2. It emits ITF traces with the action name per step (`--mbt`), which is exactly what replay needs.
3. The spec agent and reviewers read TypeScript-like syntax.

**What this costs.** `statechart` reads TLA+ and Lean only, so its plain-steps reports and charts do not apply. `explain.mjs` (about 50 lines) replaces the counterexample half; charts are lost unless `quint compile --target=tlaplus` output works with statechart, which is unverified and needs Java. Exhaustive checking and law 5 run nightly in CI on an image with Java, through `quint verify`. That path is **unrun**.

**Side effect to know about:** quint downloaded its Rust evaluator and Apalache into `~/.quint/`, outside the scratch directory. `--backend=typescript` should avoid the first download (untried).

## 3. The cross-repo boundary

**Every spec action is an input or an output, and the suite never supplies an output.** Version 1's driver handed the app its own `CommandSpawned` events and counted launches itself, so a daemon that never spawned could pass. `mapping.yaml` now separates the two:

- *Inputs* the suite feeds: requests (including a same-ID resend with different arguments), faults (kill, reconnect, drop, delivery order), the world (the fixture command proceeds, exits, leaves a child), and the user's decision.
- *Outputs* the app must emit: admit or refuse, claim, spawn, register, kill tree, receipt, report, settle, accept or reject a result. Refusals and rejections are outputs and are compared too.

Two rigs use the same traces:

| Rig | Drives | Compares |
|---|---|---|
| Decider conformance | `adapter.protocol.workspace.init()`, `apply(input) → emitted[]`, `observe()`. The app wires its real deciders; the suite imports only `contracts`. | Emitted messages against the trace's next system steps, plus dispatcher status and receipt payload, epochs, and journal state, epoch and digest. |
| Runner fixture | The real daemon through `adapter.device` and `adapter.faults`, with a two-process fixture command (parent appends a line, may leave a detached child). | Things the suite observes itself, never the app's reports: a launch log outside the checkout (pid, call ID, digest), the journal file reopened after each kill, checkout contents, the OS process table. |

The runner fixture's kill points are Astra's: after the claim, after the OS spawn but before the child is registered, and after the append but before the receipt, with two restarts and a second chat asking for another mutation. It fails if replay is green while the fixture admits a second writer.

**The corpus must reach the interesting states.** None of version 1's five samples reached an unknown. The corpus is now one trace per witness, and `check.sh` fails if any of the eight is not reached: unknown, reconciled as not run, reconciled as ran, user decided, child outlives runner, second crash, changed resend refused, admission refused.

**Mutants come in two kinds.** *Spec mutants* are the `break_*` modules; they need no app. *Code mutants* are patch files, each naming the behavioural failure it must cause (a specific law in the runner fixture, not just "red").

## 4. Mapping and drift

| Fails | Where | Cause |
|---|---|---|
| Unmapped action | spec CI | An action in `workspace.qnt` that is neither an input nor an output in `mapping.yaml` |
| Unmapped message | spec CI and app CI | A message in the `contracts` workspace-protocol union that is neither mapped nor listed as `unmodelled` with a reason |
| Divergent output or receipt | app CI (hard gate) | Either rig, at the pinned suite SHA |
| Break not caught, or witness not reached | spec CI | A `break_*` module passes, or a corpus state is unreachable |
| Candidate pair not proven | promotion gate | See below |

**The sync commit dates the evidence; promotion needs fresh evidence.** A sync commit says when the model was last read against the code. It does not show that today's app is covered. So before an app SHA is promoted to deploy, CI tests that exact app and suite pair:

1. *Green control.* The unmodified candidate passes both rigs.
2. *Mutants on the candidate.* Each relevant code mutant is applied to the candidate, not to the sync commit, and must produce its named failure.
3. *Staleness.* If covered paths or covered dependencies (journal storage driver, spawn library, Node major version; listed in `coverage.yaml`) changed since the sync commit, the spec agent's maintain pass must have run against this candidate.

Two rules keep this from deadlocking:
- A mutant patch that no longer applies blocks promotion, never a build agent's merge. Re-basing it is the spec agent's work.
- Repairs are allowed while stale. I withdraw the earlier rule that a second covered merge fails; it could have blocked the fix for the first.

**The spec agent's loop.**
- Once per area: `create-formal-verification-skill`. Its outputs are this directory and the skill.
- On each app merge touching covered paths or dependencies: `maintain-formal-verification-skill` against the candidate SHA. It runs the check as is, reads the diff since the sync commit, updates the model "from the code, not from the result", re-proves each break is caught, re-bases patches, and opens one spec PR that moves the sync commit. The outcome is in sync, updated, bug or blocked. A bug becomes an app issue with the plain-steps trace; the law is not weakened.
- Invariant owners review any change to a law, a fairness premise or an assumption (CODEOWNERS on `*.qnt` and `coverage.yaml`).

## 5. What gets which tool

| Law | Tool | Lives in |
|---|---|---|
| 1–4, 5 (safety half) | Quint model, both rigs, mutants | spec repo |
| 5 (liveness half) | Quint temporal property with fairness, Apalache or TLC nightly | spec repo (unrun) |
| 6 grants scoped | Branded grant types | `contracts` |
| | Cross-tenant denial tests | spec repo `conformance/` |
| 7 broker-only keys | Import-graph rule, restricted bindings | app repo |
| | Secret-canary test (a planted key never appears in any observable output) | spec repo |
| 8 journal unwritable | Sandbox escape tests through `adapter.device` | spec repo |
| 8 platform-free core | Import-graph rule | app repo |
| 9 revoked device | Conformance test | spec repo |
| 9 funding never debits credits | Exhaustive payer types in `contracts`, property test | app repo |

Graph rules need to be shown failing too. Each gets a code mutant (a patch adding a forbidden import) that must turn the app's lint red.

**Honesty statement, to ship with every result:**

> This check explored a small model of the workspace protocol: 2 chats, 3 calls, 2 runner crashes, random runs of 50 steps. It did not find a way to break the laws, and it did find each of the ten planted breaks. That is evidence about the design, not proof about the product. Neander cannot always tell whether a lost command ran: for a file edit it compares the checkout, and for anything with an effect outside the checkout it asks you. The check does not cover what a shell command does beyond its declared file edits, whether the OS sandbox holds, or how Cloudflare behaves during deploys. It assumes the daemon can find every process a command left behind, which is not yet verified on macOS. Random runs can miss a rare ordering; the exhaustive check and the "every unknown is eventually settled" property need Java and have not been run.

## 6. The spec, version 2, run

`spec-draft/formal/workspace.qnt`. Bounds: two chats, one workspace, three call IDs, two intents, two argument digests, two kinds of command (a file edit; an effect outside the checkout), three runner epochs, one changed-argument resend.

**What changed from version 1.**
- *Observability.* `Reconcile` reads only the journal, whether the call's process tree is alive, and whether the checkout's postimage changed. Changed means "ran". A declared file edit with an intact postimage means "notran". Anything else becomes `needs_user`, the workspace stays frozen, and only `UserDecides` closes it. The ghost counters are read by the laws alone.
- *Law 1* also requires the launched argument digest to equal the admitted one; a same-ID resend with different arguments is refused.
- *Law 2* admission is split into propose and admit, so two sessions can race.
- *Law 3* counts parents and descendants. The runner waits for the whole tree, found by a label written in the claim. A crash between OS spawn and registering the child is representable.
- *Law 4* compares the receipt payload (claiming epoch, digest), not only status. Messages carry the reporting epoch separately.
- *Law 5* has a safety half (the system never issues its own verdict on a command it cannot observe) and a liveness half with explicit premises.

**Law 5's liveness half.** Premises: weak fairness on the runner's local work (kill tree, reconcile, report, learn decision) and on reconnect; strong fairness on accepted delivery; crashes stop. Promises: every unknown journal entry is eventually inspected; the dispatcher eventually shows what the journal settled on; an ambiguous call is shown as `needs_user`, where the user's decision is enabled. The user is not assumed to act. The formula typechecks. **It is unrun**: `quint run` does not check temporal properties and there is no Java here.

**Astra's starvation run** is in the spec as `starvationWithoutFairnessTest` and passes under `quint test`:

1. chatA's file edit is proposed, admitted and claimed.
2. The runner crashes and reconnects. The call is "unknown".
3. The runner sends "unknown". The network loses it.
4. The runner sends "unknown". The network loses it. The state is identical to step 2, so this can repeat forever.

Throughout, `Reconcile` is enabled and never taken. That violates weak fairness on `Reconcile`, so the first promise excludes it. Weak fairness on delivery would not exclude the report-and-drop loop, because each drop disables delivery again; strong fairness does. A second directed run shows the same prefix resolving under a fair schedule, and a third takes an outside-effect command to `needs_user` and through the user's decision.

**`./check.sh`** (quint 0.35.0, 20,000 runs of up to 50 steps, about a minute, exit 0):

```
PASS directed runs (starvation without fairness, fair schedule, ambiguous call reaches the user)
PASS protocol: no law broken in 20000 random runs of 50 steps (not exhaustive)
PASS break_fresh_id_retry is caught by law2_noIntentAppliedTwice (24 steps)
PASS break_racing_admission is caught by law2_unknownFreezesWorkspace (6 steps)
PASS break_changed_arguments is caught by law1_launchOnceWithAdmittedArguments (8 steps)
PASS break_claim_after_effect is caught by law1_launchOnceWithAdmittedArguments (8 steps)
PASS break_no_quiescence is caught by law3_oneProcessTree (22 steps)
PASS break_parent_exit_is_quiescence is caught by law3_oneProcessTree (20 steps)
PASS break_unregistered_child_invisible is caught by law4_boundImmutableTruthful (13 steps)
PASS break_reconcile_assumes_not_run is caught by law4_boundImmutableTruthful (15 steps)
PASS break_reconcile_assumes_not_run is caught by law5_ambiguousGoesToUser (12 steps)
PASS break_unbound_results is caught by law4_boundImmutableTruthful (9 steps)
PASS break_conflated_epochs is caught by law4_boundImmutableTruthful (11 steps)
PASS protocol reaches: unknown (9 steps)
PASS protocol reaches: reconciledNotRun (11 steps)
PASS protocol reaches: reconciledRan (15 steps)
PASS protocol reaches: userDecided (14 steps)
PASS protocol reaches: childOutlivesRunner (10 steps)
PASS protocol reaches: secondCrash (2 steps)
PASS protocol reaches: changedResendRefused (8 steps)
PASS protocol reaches: admissionRefused (5 steps)
UNRUN law5 liveness (temporal, needs TLC or Apalache with Java) and exhaustive checking
```

**A new counterexample: the runner cannot see a child it never registered** (`break_unregistered_child_invisible`, printed by `explain.mjs`, verbatim):

1. chatB checks the workspace, finds it free, and prepares change X as call 3 (a file edit, arguments d2).
2. The dispatcher admits chatB's call 3.
3. A call is sent again with different arguments; the dispatcher refuses it.
4. The runner crashes and restarts as epoch 2.
5. The runner journals a claim for call 3 (arguments d2, epoch 2).
6. The runner spawns the command for call 3 with arguments d2 (launch #1 of that ID).
7. The runner crashes and restarts as epoch 3. Call 3 had a claim and no receipt, so its journal entry becomes "unknown".
8. The runner sees no live process for call 3 (one is in fact still running), sees the checkout unchanged, and settles call 3 as "notran".
9. The restarted runner connects; the dispatcher now trusts epoch 3.
10. The command for call 3 takes effect and its parent process exits, leaving a child process running. Change X has now been applied 1 time(s).
11. The leftover child of call 3 exits.
12. The runner sends "notran" for call 3 (reported in epoch 3, says it was claimed in epoch 2).
13. The dispatcher receives "notran" for call 3 (reported in epoch 3, says it was claimed in epoch 2) and records call 3 as "notran" (was "pending").

The user is told the edit did not run, and it did. Steps 3 and 4 are noise from random search. The point is steps 6 to 8: the crash fell between the OS spawn and journaling the pid, so a runner that finds children by registered pid is blind. The real protocol avoids this only by assuming the claim carries a label that finds the whole tree. That assumption needs an OS mechanism, and I have not verified one on macOS.

**Limits.** Traces come from random simulation and are not shortest. The liveness half of law 5 and exhaustive checking are unrun. There is no app code, so both rigs, code mutants and the covered paths are designs, not results; `mapping.yaml`'s message names are placeholders. A killed command is assumed to leave no partial effect.

## Files

- `spec-draft/formal/workspace.qnt` (version 2), `workspace.v1.qnt`, `check.sh`, `explain.mjs`
- `spec-draft/formal/mapping.yaml`, `coverage.yaml`, `skill/workspace-protocol.SKILL.md` (drafts)
- `spec-draft/formal/traces/breaks/` (eleven counterexamples), `traces/corpus/` (eight witness traces)
