# Lauren Tan (@poteto): agent-code reliability insights

Collected 2026-12-08. "Inference" marks my reading. "Secondary" marks claims found only in third-party write-ups.

## 1. Sources read

All are primary unless marked.

- **AIE CODE talk, "All Code Is Slop (Except Mine)"**, 2026-11-11 (cited as AIE). Read the full machine transcript at ai.engineer/api/code/reading-download/transcripts/lauren-tan.md.
- **"how i shipped 2,500 PRs last month"**, an X video, 2026-09-21, x.com/poteto/status/2102050467505430555 (cited as Sept talk). I transcribed it with Whisper. In the talk she says "2,000".
- **Matt Pocock livestream**, 2026-10-02, youtube.com/watch?v=MN9dGgmLyso (cited as Pocock). Read the full captions.
- **X articles**, all on x.com/poteto/status/:
  - "How I Use Cursor", 2026-05-25 (…2058975157503570132)
  - "Loops You Can Trust", 2026-06-24 (…2069824386283319343)
  - "Complete Guide to pstack" Pt. 1, 2026-08-31 (…2094457600259842065)
  - Pt. 2, 2026-09-09 (…2097732320606507506)
- **X posts** (x.com/poteto/status/…): 2078527882499150286 (07-18), 2087227636590465030 (08-11), 2090141955695198633 (08-19), 2090546476464451907 (08-20), 2092512896408592713 (08-26), 2109699980248408574 (10-12), 2110149626133438732 (10-13), 2110214216783401042 (10-14), 2111133080526495985 (10-16), 2123898792487576021 (11-20).
- **pstack**, github.com/cursor/plugins/tree/main/pstack, fetched 2026-12-08. Local port matches upstream. Skills read:
  - `correct`, `no-prose`, `no-comments` with `comment-sicko`
  - `typescript-best-practices`
  - the `principle-*` skills
  - `create-verification-skill`, `create-formal-verification-skill` and `statechart`
  - `tdd` and the `autopilot-full` playbook
- **Not hers:** `deslop` and `thermo-nuclear-code-quality-review` are © Cursor; labelled "Cursor-authored".
- **Unavailable:** cursor.com/fr/lp-team/lauren (redirects to grok.com/pricing, no archive). No personal blog found.
- **Secondary (locating only):** teamday.ai, postgrok.com, ratstack.sh, Pocock's X summary (09-25).

## 2. Principles

1. **Each correction becomes a check.** "think about how you can make that a deterministic check instead of adding another line to your rules or your agents.md" (AIE).
2. **Inverse pyramid of effort.** Most effort goes to the codebase and architecture. Static analysis comes next: lint, tests, CI, TLA+. Prose comes last, used "minimally" and only where judgment is needed (10-16).
3. **The codebase is memory.** Agents copy what exists, so every bad pattern must "turn into a constraint, or the agents will just keep repeating those same mistakes like a virus" (10-12).
4. **The shortcut must be the right path.** "agents love taking shortcuts… design a framework such that the shortcut… is the right path" (Sept talk).
5. **Eliminate whole classes of mistake** with API design, data structures or architecture. Lint is the fallback (AIE, `correct`).
6. **Lock the codebase down, even if humans find it annoying.** "There's really only one way to do something" (Pocock).
7. **Garden continuously.** "every weed you pull becomes a rule" (08-20).
8. **"the best rules are in your code"** (07-18).
9. **Escape hatches like `any` or forced casts are "empirical proof that the architecture is wrong"** (Pt. 2).
10. **Fix verification before automating**, or you automate slop (AIE).

## 3. Concrete rules

**Dune and Grok Bot (closed-source client framework):**
- **No `useEffect` in product code.** It is allowed only inside Dune APIs. It prevents misuse of a nuanced API ("you need a PhD"). Enforced by a ban plus framework APIs. AIE says the problem is "categorically eliminated". Secondary sources say a lint or CI rule enforces it.
- **No imports between the top-level `electron-renderer` and `electron-main` directories.** It prevents main-process code from entering the renderer, which caused long tasks and jank over the 16 ms or 8 ms frame budget. Enforced by "our dependency graph analyzer and some lint rules" (AIE, Sept talk).
- **Strict boundaries between Dune concepts.** The concepts are colocated feature folders, route-like entry points, transcript cards, the host and the client (Sept talk). Each feature lives in its own directory and is found through a registry. Prevents god files (early Grok Bot had eight of 10,000+ lines). Enforced by convention and "really restrictive lint rules" (Pocock).
- **Ban about 99% of comments.** It prevents workaround justifications that agents copy, stale text, and an "escape hatch to justify not doing the right thing". Enforced by lint errors "telling the agent to fix the root cause" (AIE), the `/no-comments` skill, and "ask your agent to turn it into a lint rule" (11-20). The `comment-sicko` keep-list:
  - license headers
  - quirks of an external dependency, platform, vendor or protocol
  - `prettier-ignore`
  - doc comments that define a public API contract
  - issue or RFC links

  A surprise in our own code is marked `MUST KILL`: rename it, extract it, type it or redesign it. Dune's exact exceptions are not public.
- **Timer quick fixes (`setTimeout`, `requestAnimationFrame`, `requestIdleCallback`).** At Cursor these patched an imperative/declarative clash, caused GC jank and were justified in comments (AIE). She does not say they are banned. Inference: a candidate rule.

**General mechanics:**
- **Stop the bleeding first.** "write a lint rule against it. You don't always have to clean it up immediately" (Sept talk). Then clean up old instances so agents stop copying them (AIE). As a ratchet: "If the pattern is already common, fail only when a change adds more" (`correct`).
- **Lint errors name the replacement**: "the file, type, or function to use instead" (`correct`, `no-prose`).
- **Pick the highest level that works**: architecture, then types, then lint or CI, then behavior tests, then docs (`correct`). Architecture means one owner per state, "one supported way", internals hidden "so the wrong import fails", one source of truth, old ways deleted.
- **Class threshold:** "A class counts once it has happened twice" (`correct`); one-offs are fine (Pocock).
- **Prove each check on a real past mistake.** Run the same command locally and in CI. Exceptions go "on the offending line with a reason, an expiry date, and a human's approval" (`correct`).
- **Keep a rule table.** It pairs each rule with what enforces it. A rule with no enforcer that is broken again counts as a repeat: escalate it. Drop a rule once its mistake can't happen (`correct`).
- **Lint suppressions are smells.** `eslint-disable`, `@ts-ignore` and `@ts-expect-error` are removed if the rule protects correctness or safety (`comment-sicko`). Watch for "lint suppressions creeping like ivy" and "the third isRecord this week", meaning duplicate helpers (08-20). "A disabled or soft-failed check always comes out." Loosening a gate, such as an allowlist entry or a raised budget, needs a verifier's proof and a countersign (`autopilot-full`).
- **TypeScript rules** (skill prose, so lint candidates; `typescript-best-practices`): `as` only after validation; brands from verifying guards; `unknown` not `any`; `kind`-discriminated unions, not optional-field bags; `never` exhaustiveness; `satisfies` over `as`; schema-inferred types; `NonEmpty` where `!` or casts appear; object args; no `console.log`; "Don't mock what you can run".
- **Boundaries.** Parse data at the boundary and trust it inside. Do not re-validate and do not add redundant nil checks (`principle-boundary-discipline`). Guards, retries, swallowed errors and clamps hide bugs (`principle-fix-root-causes`). "Never bolt on symptom guards" (`no-comments`).
- **Modeling.** Prefer state machines and unions. The smell is "a second boolean that must stay in sync" (`principle-model-the-domain`). Collapse one-caller wrappers. Migrate callers, then delete the legacy API. The Cursor-authored thermo review blocks files that grow past 1,000 lines.
- **Tests.**
  - A test fails when behavior breaks and survives internal changes. Assert the error type, not the message (`principle-test-behavior-not-implementation`).
  - "Prefer no new test over a bad test" (`tdd`).
  - She rejects tautological tests (Pocock).
  - Tests alone are not verification (Pt. 2).
- **Verification.**
  - Each app gets a verification skill with a CLI. The CLI has `--dry-run`, errors that "tell the agent what it should do instead", and JSON output (Pt. 1).
  - A **feature map** gives each feature four sections: `Sub-features`, `How to get to it (user POV)`, `Driving it with <harness>`, `Gotchas`. It is maintained daily by an automation (Pt. 1, Sept talk).
- **Formal checks.**
  - TLA+ checks notifications across devices. Lean proves the virtualization library is free of flicker. Bombadil runs property-based UI tests (AIE).
  - `statechart` renders TLA+/Lean results as Mermaid for review.
  - A property must be "able to fail" on a broken variant and is never weakened to pass (`create-formal-verification-skill`).
- **Auto-merge.**
  - After each release, a project fuzzes the build like a user, opens fix PRs and auto-merges them (AIE).
  - On autopilot, a swarm of verifiers checks each PR. "Green CI alone never authorizes a merge" (`autopilot-full`).
  - She reviews landed commits each morning, reverting or adding lints (Pocock).
- **Banned-pattern watcher.** An agent logs banned patterns to a document instead of fixing them. She reviews it every few days to find classes (Pocock).

**Rule versus prose.** "If the fix is structural, only use the structural fix. The instruction is the symptom" (`principle-encode-lessons-in-structure`). `no-prose` sorts each claim into one of three bins:
- It restates code: delete it.
- It is enforceable: encode it, prove the check fails, then delete the prose.
- It needs judgment: keep it if it survives a blinded ablation test.

Security and operational prose stays until code enforces it.

**Velocity (self-reported):**

| Period | Figure | Source |
|---|---|---|
| July | 1,000 PRs by her | 08-19 |
| August | 2,000 by her | Sept talk |
| October | 3,000 by her; 11,000 by the team; 227 contributors | AIE |
| Ongoing | Reverts "steady at about half a percent"; a stable release about daily; 6 months to build | AIE |

No lint-rule count has been published.

## 4. What does not work, and limits

- **Rules and skills** "aren't quite as enforceable". Agents forget them, or the person driving the agent ignores them (Sept talk). "Nothing fails when an agent skips them" (`correct`).
- **Markdown invites overreaction:** agents "over rotate on some small correction" (AIE).
- **A style guide enforced by human review** is "obsoleted" (07-18). Review is "the hardest to scale" (10-16).
- **Formal verification** is "certainly not a silver bullet", and her team is still experimenting (AIE). A pass covers only the model or the bound.
- **Parallelizing untrusted agents** means "a huge waste of tokens and introduces more slop" (How I Use Cursor).
- **The cost.** The codebase is "annoying for humans", and "it's very hard to get to this point" (Pocock).
- **Hard-to-verify, one-way-door domains** are unsolved: "I don't really have the answer" (Pocock).
- **Pushback (secondary):** David Cramer called the comment ban "bad advice". I did not read his post.

## 5. Gaps

- **Dune's lint rules:** their count, names, engine and dependency-graph tool are not public.
- **`useEffect` replacements:** the API Dune offers instead is not public.
- **Comment ban details:** the exact exceptions and whether JSDoc is allowed.
- **Timers and `isRecord`:** whether either became a rule.
- **Baselines and suppressions:** how her team stores baselines and tracks the expiry of suppressions.
- **Revert rate:** how it is measured. No other defect metrics are given.
- **React Compiler:** she has made no statement connecting its diagnostics or hook lints to agent rules beyond "agents should get the same signals" (Loops).
- **Server side:** nothing on Effect, servers, Workers or Durable Objects. Everything concrete is about an Electron/React client.
- **Auto-merge criteria:** what the post-release fuzzer may auto-merge.
