# How OpenCode keeps its engineering practice

Research date: 2026-12-08. Source: the live repo [`anomalyco/opencode`](https://github.com/anomalyco/opencode), formerly `sst/opencode`. Default branch `dev`, read at commit `053b242966` (2026-12-07), read-only through the GitHub API.

Files read in full:
- `AGENTS.md`, `CONTRIBUTING.md`, `specs/v2/README.md`;
- `packages/core/AGENTS.md`, `packages/core/src/tool/AGENTS.md`;
- `.github/pull_request_template.md`, `.husky/pre-push`, `script/oxlint/anti-slop/UPSTREAM.md`;
- workflows `check.yml`, `triage-slop.yml`, `check-bot-scope.yml`.

Read in part: `check-test.yml` and `triage-pr-standards.yml`. Counts come from the repo tree.

This complements [`opencode.md`](opencode.md), which covers architecture at v2.2.5. Where the two differ, this file is newer.

## Bottom line

OpenCode runs a very high-volume open-source repo, much of it written with AI agents, on four mechanisms:
1. **Rules written for agents, placed next to the code they govern:** 21 `AGENTS.md` files, plus 10 task skills in `.opencode/skills`.
2. **Rules turned into machine checks:**
   - custom lint (an "anti-slop" oxlint plugin, ast-grep rules with their own tests);
   - generated-code drift checks;
   - a test that enforces the experimental-API naming;
   - a type checker designated as authoritative.
3. **PR governance automation:** template and title checks, linked issues, a one-click "slop" close, and a scoped bot branch.
4. **A small, honest spec layer:** "current contracts" plus decision records, with backlogs banned. Authority is assigned per concern, and code wins.

What they **don't** have is formal models, model-based tests or invariant checking. Their protocol laws live in prose (`AGENTS.md` "Session Core", `specs/v2/session.md`), and our earlier review found at least one spec and code disagreeing (`opencode.md` §7). Neander's spec layer (`spec/SYSTEM.md`, `PROCESS.md`, and from round two `neander-spec`) goes further on correctness; OpenCode's practice is the stronger model for day-to-day **code hygiene and contribution flow**.

## 1. Rules for agents, next to the code

- **Root `AGENTS.md` (230 lines)** is the contributor contract. It covers:
  - package dependency direction ("Schema → Core and Protocol → Server; Client never depends on Core or Server");
  - codegen ("run `bun run generate` … do not edit generated client files");
  - branch and commit naming;
  - PR rules;
  - the style guide;
  - feature flags, testing, checks, plugin loading;
  - "Session Core" protocol laws.
- **20 nested `AGENTS.md` files**, one per package or sensitive folder: `packages/core`, `core/src/tool`, `app/e2e`, `process-daemon`, and others. They are "package-specific contributor guidance next to the code it governs." For example, `core/src/tool/AGENTS.md` fixes the tool architecture: "Do not add a second executable entry type, registry-owned executor, authorization callback … or legacy normalization path."
- **Rules are born from incidents.** `packages/core/AGENTS.md` says: "Never use SQL newer than SQLite 3.39.4," because "v2.4.0 broke every session on macOS 12 this way" (issue #65764), and "Unit tests don't catch this." The incident becomes a rule, with the reason and the link.
- **Task skills** (`.opencode/skills/`): `unit-tests`, `tui-tests`, `app-e2e-tests`, `component-tests`, `effect`, `pull-request`, `focus-states`, `rtl-aware-development`, `opencode-dev`. `AGENTS.md` requires reading the matching skill "before writing or changing tests," because the skills "cover what has made tests slow or flaky in CI."
- **The style rules are opinionated and specific:**
  - no `else`;
  - no destructuring;
  - no aliased or star imports;
  - `const` only;
  - no `try`/`catch` or `any` where avoidable;
  - "validate unknown values once at the boundary that owns them" and pass typed values inward;
  - no single-use helpers unless they name a real concept;
  - inline values used once.
- **A rule against speculative complexity:** "Before adding complexity for a speculative or vanishingly unlikely race or security edge case, explain the concrete failure mode, likelihood, and complexity cost … and get their buy-in."

## 2. Rules made executable

| Rule | Mechanism | Where |
|---|---|---|
| Code style for GUI packages | **"anti-slop" oxlint plugin**, vendored from `dmmulroy/anti-slop`: about 20 rules such as `no-object-parameters`, `no-runtime-typeof`, `no-module-mocking`, `no-widen-then-assert`, `no-unknown-returns`, plus Effect rules (`prefer-effect-match`, `no-manual-tag-comparison`) | `script/oxlint/anti-slop/`. At **warn** level, and only for GUI packages, "while existing findings are fixed package by package." CI fails on warnings **in changed files** (`lint:changed HEAD^1`) |
| Effect idioms | **ast-grep rules with snapshot tests** (`script/ast-grep/effect-simplifications/rule-tests/`); the rules are tested before they're applied | `check-test.yml`: `test:effect-simplification-rules`, then `lint:effect-simplifications` |
| The generated client and OpenAPI match the API | `check:generated` regenerates and diffs | `check-test.yml` |
| Experimental API naming (`/api/experimental/<group>` ↔ `experimental.<group>.<method>`) | A test enforcing it in both directions | `packages/protocol/test/experimental-identifiers.test.ts` |
| One type checker is the truth | Local `bun check` is fast; CI runs `typecheck:tsc` ("When the two disagree, `tsc` is the source of truth") | `check.yml` |
| Tests run per package | A guard: `do-not-run-tests-from-root` | Root scripts |
| The toolchain version | The pre-push hook checks the Bun version against `packageManager`, then runs `lint:changed --committed` and `bun run check` | `.husky/pre-push` |
| Packaging works | Verifies the packed `codemode` and workerd SDK, and the compiled service lifecycle on Linux and Windows | `check-test.yml` |

**How they adopt a new rule:** vendor it, turn it on at warn level, enforce it only on changed files, and fix the backlog package by package. A rule never blocks everyone on day one.

> **Correction (2026-12-08):** don't copy this rollout. OpenCode's own history shows warnings that never failed CI, and every category was turned off when lint became a gate (`1eeaaab7a6`; `round2/lint-rules.md`). Neander's rule is **errors only**: a zero baseline from the first commit, and a rule added later gets a per-file `maxOccurrences` cap plus a sweep agent that removes the old instances and drops the cap.

## 3. CI shape

- **`check.yml`:** lint, then `tsc`, then lint of changed files. Draft PRs are skipped, and concurrency cancels superseded runs.
- **`check-test.yml`:**
  - affected-package detection;
  - unit tests on a Linux and Windows matrix;
  - rule tests;
  - pack verification;
  - generated-code checks;
  - builds;
  - sharded Playwright end-to-end tests against the **production build**, with a `quarantine` lane;
  - a service-worker upgrade check.
- About **1,980 test files**. Mocks are discouraged ("Avoid mocks as much as possible"; `no-module-mocking` lint), and tests should exercise "actual implementation, do not duplicate logic into tests."
- Separate workflows for the Rust CLI, the process daemon, nix, docs and the site, each with its own release.

## 4. Contribution governance (for a repo flooded with AI PRs)

- **Design before code for features:** "UI and core product features require design review before implementation … open a feature request … Wait for design approval before opening the implementation PR."
- **Every PR uses the template, enforced by automation** (`triage-pr-standards.yml`). It checks:
  - the conventional title regex `^(feat|fix|docs|chore|refactor|test)(\(scope\))?:`;
  - the five required `###` sections;
  - that "What does this PR do?" and "How did you verify your code works?" have real content;
  - checked boxes;
  - a linked issue for `fix`, `chore` and `test`.

  Non-compliant PRs are labelled and commented on.
- **"Keep it brief":** "Long, AI-generated PR descriptions and issues may be ignored." The template asks authors to say if they don't understand why their change works.
- **One-click slop close** (`triage-slop.yml`). When a maintainer adds the `slop` label, automation closes the PR, clears its title and body ("to avoid misleading reviewers"), and posts the reasons:
  - "Failing to verify the underlying problem exists";
  - "Failing to test that the change actually fixes it";
  - "unverified assumptions."

  Team members and bots are exempt.
- **Bots get a scoped lane** (`check-bot-scope.yml`). The auto-merging `bot/nix-hashes` branch fails unless the only changed file is `nix/hashes.json`, which is then validated by a script from `dev`.
- **Small PRs:** "Keep each PR focused on one logical change … review automation closes oversized multi-feature PRs."
- **Issues** must use templates. Flagged issues get two hours to fix before auto-close.

## 5. Release and change discipline

- **Feature flags** live in one schema (`packages/schema/src/config/flag.ts`). They are on in dev builds and off in releases, except `optInOnly` flags. "Ship a feature by deleting its flag and the checks that read it." The PR body names the flag.
- **Experimental lane:** new endpoints and new default behaviours start experimental. Experimental routes change without aliases. Graduating a route means moving it and adding a `CHANGELOG.md` note. Breaking moves of shipped SDK or plugin APIs keep deprecated aliases "until the next minor," generated by the codegen.
- **No Changesets;** a single release workflow.

## 6. Specs: small, honest, and second to code

From `specs/v2/README.md`:
- **Authority follows the concern:**
  - Protocol owns HTTP;
  - Schema owns domain shapes and durable events;
  - Core owns runtime behaviour;
  - root `AGENTS.md` owns "contributor-critical regression guardrails."
- **Three kinds of document:** "Current specifications explain cross-module contracts without copying exact types. Decision records explain why a design was selected. Historical documents describe earlier states."
- **No backlogs:** "Do not add implementation checklists here. Put actionable work in GitHub issues."
- The specs are prose. Nothing binds them to tests, which is how drift happened.

## 7. What Neander should take, and what not

| OpenCode practice | Neander v2 | Action |
|---|---|---|
| Nested `AGENTS.md` next to the code it governs; incident → rule with reason and link | We have `spec/` but no contributor guardrails file yet | **Adopt:** root `AGENTS.md` plus one per package once code exists; every incident rule cites its issue |
| Task skills for tests and PRs | — | **Adopt:** `.claude/skills/` for `unit-tests`, `do-tests`, `quint-model`, `pull-request` |
| Rules made executable: custom lint with rule tests; codegen drift; naming tests | Planned in `verification.md` R0 (lint bans on clock and randomness) and `SYSTEM.md` §6 (schema regeneration diff) | **Adopt the rules, not the rollout:** errors only, zero baseline; a late rule gets a `maxOccurrences` cap and a sweep (`round2/lint-rules.md`). Corrected 2026-12-08; this row first said "warn first" |
| One authoritative type checker | — | **Adopt:** name one (`tsc`) in CI |
| Tests run per package, with a root guard | — | **Adopt** once it's a monorepo |
| Mocks discouraged, lint-enforced | `SYSTEM.md` §9.5: no hand-rolled fake servers; reference models as fakes | **Adopt** `no-module-mocking`; our reference models (`PROCESS.md` §5) are the sanctioned fakes |
| Design review before feature PRs | `PROCESS.md`: spec PR before code PR, plus the constitution check | **Already stronger;** keep |
| PR template with "How did you verify?", enforced by automation | — | **Adopt.** Add "Which laws does this touch?" (`spec/features/TEMPLATE.md` §2) |
| Slop label, scoped bot lanes, small-PR rule | Matters once agents open PRs (the PR factory in `README.md`) | **Adopt** for agent PRs: a bot-scope check per agent lane, and close-and-scrub for unverified PRs |
| Feature flags deleted on ship; experimental API lane | B9 Compatibility (proposed) | **Adopt.** The experimental lane is how B9 stays cheap |
| Specs as prose, second to code | Our specs are bound to code (Quint, reference models, trace replay) | **Don't copy;** this is where their drift came from |
| "Explain the failure mode before adding complexity for speculative races" | Our base laws require handling the faults in `SYSTEM.md` §3 | **Adopt with a boundary:** any fault in §3 is not speculative and must be handled. Anything outside §3 needs evidence first, and is then added to §3 |
| `else`/destructuring/alias bans | — | **Optional.** Taste, not correctness; decide as a team |
