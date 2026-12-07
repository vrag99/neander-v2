# The spec repo: test-driven neander-v2, with pstack (2026-12-08)

User decisions (2026-12-08):
- Development is test-driven.
- Everything about testing and evals lives in one separate repo, the "spec repo" (working name `neander-spec`).
- A spec agent writes it, and humans review its PRs.

pstack was read at `michael-denyer/pstack-claude` `8c69e65` (2026-12-07), 69 skills. The skills cited below were read in full; the rest were not.

## Two repos, two kinds of agent

| | Spec repo (`neander-spec`) | App repo (`neander-v2`) |
|---|---|---|
| Holds | ALL tests: unit, property, conformance, the laws (specs, invariants, trace corpus, mutants), fault fixtures, the feature map and journeys, product-agent evals (Harbor), hidden tests | Product code, lint and graph rules, the adapter that lets the suite drive the app, a `pnpm spec` command |
| Written by | The **spec agent**, reviewed by invariant owners (CODEOWNERS) | **Build agents**, gated by the PR line |
| Can't touch | Product code | The spec repo. It's pinned by SHA in a lockfile, and a pin bump is its own PR |
| Roadmap | `milestones/mN.yaml`: tests that must pass | Pick a failing test from the current milestone and turn it green |

The suite drives the app only through the published `contracts` package and an adapter the app implements: `boot()`, `api`, `device`, `clock`, `faults`. This is how test262 and the Web Platform Tests work. Unit tests of internals stay in the app repo.

## Which pstack skill does what

| Skill | What it actually does | Where it goes |
|---|---|---|
| `create-verification-skill` | Writes a project `verify` skill (Launch, Doctor, Drive, Evidence, Cleanup) and a **feature map**: one file per user-facing feature with `Sub-features`, `How to get to it (user POV)`, `Driving it with <harness>`, `Gotchas`. It must be run end to end once before hand-off, and "never weaken the journey to make it pass". | Spec agent. The feature map and journeys live in the spec repo. The app repo keeps a thin `verify` skill for Launch/Doctor, since those change with app code, and points at the suite driver at the pinned SHA. |
| `maintain-verification-skill` | A periodic pass: one source reader per feature, one live session that drives **every** feature, at most one PR. Outcome is clean, changed or blocked. Never edits product code; separates doc drift, harness gaps and product regressions. | Spec agent, nightly or after each milestone. Product regressions become issues for build agents. |
| `create-formal-verification-skill` | Picks the riskiest promise and the tool that fits (TLA+ by default for ordering bugs). The check must be "able to fail" (shown failing on a broken variant). It records the code it covers and a **sync commit**, and leaves an area-named skill that reruns with one command. | Spec agent, once per invariant group: workspace protocol (laws 1–5), credentials (6), sandbox journal (7). |
| `maintain-formal-verification-skill` | Diffs covered code since the sync commit and sorts each change: no effect, verification is stale, promise changed on purpose (with cited evidence), or promise may be broken. Updates the model **from the code, not from the result**, re-proves it can fail, then reports in sync, updated, bug or blocked. "Put the verification updates in a change of their own, separate from any product fix." | Spec agent, on every app merge that touches covered paths. That last rule is exactly the two-repo split. **This answers "how does pstack keep FV alive as the code grows".** |
| `tdd` | Narrow: bug fixes with a cheap local test. Write the failing test first, and quote the **failure content**, not the assertion, to prove it measures the bug. Prefers no test over a bad one. | Build agents for bug fixes in the app repo. Our suite-first TDD is broader than this skill. |
| `blast-radius` | Finds what breaks beyond the diff, then **proves the one fact the change is safe because of** by running code, on a five-step certainty ladder (said → pointed at the line → walked the failure → ran it → reproduced in the app). | Intake station. A PR's "blast radius" is the import-graph reach plus this safety fact, proven to step 4. |
| `interrogate` | Several adversary models try to break a change; only findings proven by a run survive. Default reviewers: opus, fable, sonnet, haiku. | Review station, plus suite PRs. Add a GPT reviewer (Astra/Sol) through `pstack-models.md`. |
| `arena` / `swarm` | N candidates then pick and graft; or N parallel workers and one report. | Contested designs (arena); coverage sweeps across features (swarm). |
| `architect` | Sketch two shapes (types, signatures, modules), pick one, and keep the sketch honest during implementation. | Before every contract change in the spec repo. |
| `statechart` | Reads TLA+ counterexamples as plain steps and draws state charts. | Reading the laws. It targets TLA+; compatibility with Quint is unverified. |
| poteto-mode `eval` playbook | Preregister; control arm; k ≥ 2 trials with pass^k; deterministic checks first; a blinded judge **from another vendor**; candidates never see the words eval, test, judge or rubric; check adherence from transcripts, never self-report. | Product-agent evals in the spec repo, and the rule for hidden tests. |
| Principles | Test behaviour, not implementation (the "two imagined edits"); prove it works ("red is a colour, not a measurement"); sequence verifiable units (failing test first, then the fix); encode lessons in structure; make operations idempotent; separate before serializing shared state. | Review rules for both repos. |

## The loop

1. **Spec agent, ahead of the app:** `architect` the contract, write the journey or conformance test, and show it **failing against the current app** with quoted failure content. Add it to the next milestone, then open a spec PR. Owners review it.
2. **Build agent:** poteto-mode's `feature` playbook (`architect`, then a throughput checkpoint, then worktree-isolated delegates, verify on the matching surface, `interrogate`), aimed at turning the red tests green. It may not edit tests to match its implementation ("do not change tests merely to match a wrong implementation"). If it believes a test is wrong, it files an issue against the spec repo.
3. **Merge:** app CI runs the suite at the pinned SHA, plus hidden tests that run only in CI.
4. **After merge:** if covered paths changed, the spec agent runs `maintain-formal-verification-skill` and, nightly, `maintain-verification-skill`. Drift is fixed in the spec repo; product regressions become app issues.
5. **Retro:** a recurring build-agent mistake becomes a lint or graph rule in the app repo (`principle-encode-lessons-in-structure`), or a new test in the spec repo.

## Gates for a spec PR

- Each new test is shown failing for the predicted reason: against the current app, or against a mutant if the feature already exists.
- Each test passes the "two imagined edits": it catches broken behaviour and survives an internal refactor.
- Formal checks record their covered paths and sync commit, and fail on a planted break.
- Evals: preregistered, blinded, with a control arm and k ≥ 2.

## Open questions

1. Quint or TLA+? pstack's tooling (`statechart`, the `agent-formal-verify` plugin) targets TLA+. Quint has TypeScript-like syntax, `quint run` simulation and ITF traces for replay, and can be translated to TLA+ (unverified with statechart). Proposal: Quint, if one statechart run on a Quint-exported TLA+ spec works; otherwise TLA+.
2. Can build agents read the visible suite? Yes is the TDD default. Hidden tests run only in CI.
3. Pin cadence: bump the suite SHA per milestone, or on every spec merge?

## Round 3 amendments (after Astra's critique, [astra-round3.md](astra-round3.md))

1. **Release only the pair CI tested.** An app PR runs against both its current suite SHA and the candidate suite SHA, and adopts the new suite SHA in the same PR. This avoids the pin deadlock: a new suite that needs a new hook can't land first, and an app fix that lands first could pass against the old suite.
2. **Adapter hooks are additive and versioned.** A missing capability fails *setup*, explicitly, and is never counted as the behavioural failure a new test must show. A new test must reach the fault and measure the wrong outcome (for example two appends in the file) on a broken variant.
3. **Promise first, then the executable contract.** The owner approves the promise in plain words ("after a lost receipt, a second chat cannot append again"). The spec agent and the app owner then shape the hook. The hook lands under the old pin before the test that uses it.
4. **Hidden tests come with a repair path.** When a hidden case fails, the spec agent reduces it to a public replay: the violated invariant, the minimal event sequence, and expected vs actual. That case is then retired from the hidden set. Build agents never need the private set to fix a bug.
5. **Decided (user, 2026-12-08): ALL test source lives in the spec repo**, unit and property tests included. The app repo holds no tests. It keeps lint and graph rules, the adapter, and one local command (for example `pnpm spec`) that runs the visible suite at the pinned SHA against the agent's worktree. Unit-level suites can import app packages through the adapter's package exports; conformance suites still use only `contracts` + adapter.
