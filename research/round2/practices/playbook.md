# neander-v2 engineering playbook (from T3 Code and OpenCode)

Distilled 2026-12-08 from four Sol (gpt-6.2-sol) reports: [t3code-architecture](t3code-architecture.md), [t3code-delivery](t3code-delivery.md), [opencode-architecture](opencode-architecture.md), [opencode-delivery](opencode-delivery.md). Checkouts: T3 Code `6a6c84f990` (2026-10-20), OpenCode `05099eaa0b` (2026-11-09). Sources were read, not run. Each item names the report it came from; evidence (file:line, commit) is there.

Ordered the Dune way: design first, then deterministic checks, then tests, then delivery, then text rules. **Bold** items are the first-week set.

## 1. Codebase design

1. **One import graph, enforced by CI from the first commit.** `contracts` (Effect Schema only) → `domain` (pure deciders) → `session-core` (no `cloudflare:*`) → `worker`. The web app sees only a client package; the device daemon sees contracts and its own code. Neither repo has a repo-wide graph gate. Both use manifests plus bundle tests, and both keep fixing import cycles (OpenCode `05099eaa0b`, `4652f1f27b`, `3234502091`). Add a resolver-based graph rule plus a browser-bundle assertion. *(T3 arch 7, OC arch 2, OC deliv 3)*
2. **Shared schema contracts with branded IDs, tolerant for additive variants.** The same Effect Schema RPC contract on both ends. Branded thread, command and call IDs can't be mixed up. A decode-only union member accepts unknown future tags, while malformed known tags still fail. Old-client fixtures are kept, because T3 broke reads twice when it added values. *(T3 arch 5)* Generate the browser client from the protocol and fail CI on drift. *(OC arch 7)*
3. **Commit order is publication order.** The owning DO commits state, receipt and outbox in one transaction, and publishes in commit order. T3 added a publication permit after a later update overtook an earlier one (`6108ef3d3d`). Test reconnect after the DO dies between commit and notify. Pi keeps its own history. *(T3 arch 1)*
4. **Receipts bind command ID + kind + authorized target + input digest.** A matching retry returns the original outcome. A changed payload under the same ID is rejected. T3 checks only thread equality on replay, which is an anti-practice. *(T3 arch 3)*
5. **Every external effect is classified in one total map keyed by the effect union:** replay-safe, process-bound (cancel on process loss) or unknown-on-loss. The worker re-reads its claim after arming cancellation and before executing. T3's separate allowlists can silently miss a new variant. *(T3 arch 2)* This is where our "unknown blocks the workspace" invariant lives.
6. **Authorization is exhaustive and sits at one gateway.** The scope table is typed `satisfies Record<Method, Scope>`, and a CI test compares it against the routes actually registered. *(T3 arch 4)* One policy evaluator runs at both authorization and dispatch, and re-evaluates pending requests when an approval changes. The executor gateway authorizes before side effects; individual tool authors don't. OpenCode leaves this to each tool, which is an anti-practice. *(OC arch 6)*
7. **Resource lifetimes are Effect scopes.** Acquiring a session requires a `Scope`, failed or interrupted acquisition unwinds credentials, and finalizer waits are time-boxed. Request cancellation is kept separate from host initialization: an aborted first request once poisoned later ones in OpenCode (`c858986b08`). *(T3 arch 6, OC arch 4)*
8. **Workspace identity is separate from provisioning.** Concurrent callers share one provisioning attempt. An opaque binding is persisted. Cleanup tolerates a binding that's missing because provisioning was interrupted. Device and cloud drivers sit behind Pi's `ExecutionEnv`. *(OC arch 5)*
9. **UI async flows are a discriminated union, a pure transition and a driver that tags results with attempt IDs.** OpenCode's composer test presses Enter and Send while attachments resolve and expects exactly one message. *(OC arch 8)* This is the XState plan, plus attempt IDs.
10. Optional discovery (plugins, skills, provider lists) stays off the request path. Explicit readiness is required only for the model, tool policy and executor. *(OC arch 10)*

## 2. Deterministic checks

11. **Lint rules come only from demonstrated failures, are fixture-tested, and are errors rather than warnings.** CI gates new violations only, so behavioural PRs don't turn into whole-file cleanups. Every rule script must actually be called by CI: OpenCode has fixture-tested rules that nothing runs. *(OC arch 9, OC deliv 7, anti-practices in both)* Starter set, each tied to a real bug in T3 or OpenCode:
    - no real-clock waits, wall-clock reads, or per-test retry/timeout/skip without an issue-linked quarantine (T3 `bde62061d2`, `dd4506a130`, `b280e7d385`);
    - React Compiler: zero bailouts in CI, and manual memo and `use memo` banned (T3 `2fbd4318fc`);
    - Effect: no leaked requirements, no ambient clock or randomness (compiler diagnostics), reusable generators written as `Effect.fn`;
    - boundaries: no unsafe or JSON casts, no raw effects in feature modules.
12. One compiler, locally and in CI: OpenCode's Bun check misses errors CI catches. Keep `noUncheckedIndexedAccess` on everywhere. *(OC anti-practices)*
13. DO SQLite rules: `storage.transaction` only, no nesting, no pragmas, ≤ 100 bindings per statement, and cancellation must not strand the SQLite permit (`c6056f3931`). *(OC arch 3)*

## 3. Tests

14. **Boot the actual deployable Worker in workerd.** Wrangler dry-run bundle, no Bun or Node globals leaking in, Miniflare SQLite DO, migrations, prompt admission, and a scripted Pi tool round trip. Both OpenCode reports rank this first. It was added after its SDK failed to boot despite green source tests (`793ea52fa7`). *(OC arch 1, OC deliv 1)*
15. **Deterministic time and I/O.** `TestClock` by default. Any attempted external fetch fails the test even if the app swallows the error (`f34b74b1dc`). Scripted LLM, in-memory provider transport, and replay-only cassettes in CI. Await durable milestones, never sleep. *(OC deliv 2, T3 arch 10)*
16. **Replay at the external boundaries and reopen durable state.** Feed raw provider transcripts through the real adapter, orchestrator and store. Then reopen the same storage in a fresh scope (for us, restart a real DO) and assert recovery. Fakes at the process boundary. *(T3 deliv 4)* Add the crash fixture from round 2 here.
17. **Migrations are tested from historical state.** Migration IDs are unique and append-only, checked in CI and at startup (T3 `e24ea1d28e`). Every repair has a fixture that upgrades from an old snapshot and rebuilds. Persist action provenance from day one: T3 migration 066 had to guess it from client build, date and burst patterns. *(T3 deliv 1, 5)*
18. Byte budgets for reconnect replay, checked before decoding, with a snapshot cursor when over budget. CI fails on budget violations. *(T3 arch 9, T3 deliv 8)*
19. Browser tests in real Chromium with the app's real Vite plugins, plus readiness assertions instead of timing. *(T3 deliv 6, OC deliv 5)*

## 4. Delivery

20. **One required aggregate check that fails on unexplained skips.** Start with the full Linux run, and add affected-only runs when queue time is measured to need it. Cancel superseded runs. *(T3 deliv 3, OC deliv 4)*
21. **Promote one checksummed artifact: staging, then production, gated on a real deployed turn and a migration smoke test.** No push-to-deploy for the stateful runtime. Both repos have an independent deploy workflow that skips verification, an anti-practice in each. Release credentials never reach build code. *(T3 deliv 7, OC deliv 6)*
22. Risky runtime changes go behind typed flags (on in dev, off in release), each with a named removal owner. *(OC deliv 8)*
23. Bot auto-merge is allowed only when CI verifies the exact changed-file set. *(OC deliv 9)* This is the pattern to extend toward Tan-style auto-merged fix PRs.
24. Keep bug-linked regression tests when pruning tests: T3 deleted one in a bulk prune of about 11k tests. Preview environments never share durable schema IDs with upgradeable ones (T3 reused migration IDs 53/54 and needed surgery on its migration ledger). *(T3 anti-practices)*

## 5. Text rules (last, and short)

25. The agent instructions file requires a few things only: an isolated worktree, proof of the changed behaviour, the matching test skill, and API regeneration. PRs fix one problem and include evidence and the model and harness used. Review policy loads from the trusted base SHA, and high-risk approvals (changed defaults, widened suppressions, invariants) are enforced by CODEOWNERS. Template heuristics are no substitute for executable checks. *(T3 deliv 9, OC deliv 10)*

## How this lines up with round 2

- Items 3–6 are the code-level form of invariants 1–4 and 6–7 in [the synthesis](../synthesis.md). Item 16 hosts the crash fixture.
- Item 1 is Dune's dependency-graph analyzer, which neither repo has fully. Build it first.
- Item 11 is Tan's loop, "make it a deterministic check," and both repos show how it fails in practice: rules left as warnings, rules nothing runs, rules that force whole-file churn.
