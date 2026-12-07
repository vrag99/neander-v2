# The verification stack: what neander-v2 uses at each layer (2026-12-08)

The user set this as the frame to optimize for. There are seven layers, ordered from cheapest and earliest to most expensive and latest:
1. codebase shape;
2. static analysis;
3. testing;
4. formal methods;
5. runtime;
6. the feedback loop;
7. agent judgment.

This file maps every check already planned (round 2, plus `spec/SYSTEM.md` and `spec/PROCESS.md` on main) onto those layers and names the gaps. **New** marks something not planned before today. Nothing new here has been run.

## The rule we optimize for

**Every check lives at the lowest layer that can decide it.** A mistake caught in review (layer 7) is a missing rule at layer 2 or a missing shape at layer 1. The retro loop moves checks *down* the list:
- judgment → test → lint rule → type or structure.

Over time AGENTS.md and the review rules should shrink. Three numbers track this, per milestone:
- **Where defects were caught,** by layer. The share caught at layers 1 and 2 should rise.
- **Time to signal** per layer, against the budgets in layer 6.
- **Judgment lines,** the count of review rules and AGENTS.md lines. It should fall. Each line is a candidate for promotion to a tool.

## 1. Codebase shape: the right thing is the easy thing

| Technique | Neander's plan | Status |
|---|---|---|
| Illegal states unrepresentable | Tagged unions for every state machine (SYSTEM §4); pure `decide`/`evolve` deciders; XState for UI flows; payer and effect class as exhaustive unions | Planned |
| Refinement types | **New:** Effect Schema brands with filters for every value that has a rule: `CallId`, `Sha`, `RepoPath` (normalized, inside the workspace), `ArgsDigest`, `Epoch`, `GrantScope`, `Cents`. A brand can only be built by its decoder; the `no-type-assertion` lint makes that the only way | New |
| Deep modules, clear boundaries | Layer graph `contracts → domain → session-core → worker / daemon / web`; feature folders behind a registry (Dune); platform adapters only at the edges | Planned |
| Codemods | **New:** repo-wide changes are syntax-tree edits, never find-and-replace or an agent editing file by file. Use ast-grep for pattern rewrites and ts-morph for type-aware ones. Every lint-rule promotion and every API removal ships as a codemod, with before/after fixtures in the spec repo. A PR touching more than ~20 files for one mechanical change must come from a codemod | New |
| Delete dead code and legacy APIs | knip with types on; **new:** a deprecated API gets a removal milestone when it is deprecated, and the milestone fails if it still exists. One paved path per task means the old path is deleted, not kept alongside | Partly new |

## 2. Static analysis: catches problems before anything runs

| Technique | Neander's plan | Status |
|---|---|---|
| Type checking | Strict TS with `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`; Effect language service as errors (`lint-rules.md` §2) | Planned |
| Custom lint rules | ~40 rules by the shortcut they block, errors only, zero baseline, fixture from the real incident | Planned |
| Formatter | **New:** one formatter, checked in CI and run by the pre-commit hook, so agents never spend tokens or review time on style. Choose oxfmt or Prettier after measuring speed on the repo | New |
| Architecture and import boundaries | Repo-wide resolver graph rule: layers, no cycles, no deep imports, no barrels; each graph rule has a code mutant that must turn lint red | Planned |
| Dependency rules | **New:** an allowlist of external packages per layer, enforced by the graph rule (`domain` may import only `effect`); pinned versions through a pnpm catalog; a new dependency needs an owner's approval | New |
| Dead code, unused exports | knip (`files`, `dependencies`, `exports`, `types`), jscpd for new clones | Planned |

## 3. Testing: checks behaviour on examples

The bias is toward integration and end-to-end tests through the adapter, as the user asked. Pure deciders get property and model-based tests instead of example unit tests. A hand-written example unit test is the exception, for a pure function whose properties are awkward to state. All test source lives in `neander-spec`.

| Technique | Neander's plan | Status |
|---|---|---|
| Integration | The suite drives the real Worker in workerd (`vitest-pool-workers`), with eviction and alarms; Toxiproxy between daemon and `wrangler dev`; the runner crash fixture with real processes | Planned |
| End-to-end | Feature-map journeys in Playwright against a deployed preview; a real deployed turn on staging; product journeys on generated Next.js apps | Planned |
| Snapshot / expect / golden | **New:** golden files for (a) provider SSE transcripts → normalized Pi events, per provider; (b) each decider's emitted events for the Quint corpus; (c) `explain.mjs` counterexample text. Inline expect-snapshots for decider output. Because snapshots live in the spec repo, a build agent can't "update snapshots" to pass | New |
| Property-based | fast-check over deciders: any command sequence keeps the laws | Planned |
| Fuzzing | **New:** fuzz every wire decoder (daemon ↔ ExecutorDO frames, browser ↔ ChatDO, provider SSE) with fast-check, from both arbitrary bytes and structure-aware generators; a crash or an undecoded-but-accepted frame fails. Bombadil-style UI fuzzing after each release (Tan) | Partly new |
| Model-based | Quint traces replayed into the deciders (decider conformance rig); fast-check `commands` comparing each DO with its naive TypeScript reference model, including after injected eviction (SYSTEM §9.2) | Planned |
| Differential | **New:** (a) the same `session-core` on workerd and on Node, which is the future desktop runtime: identical scripted transcripts must produce identical event logs; (b) app version N vs N−1 on recorded traffic before promotion, so upgrades don't change behaviour silently; (c) for the product, a generated Next.js clone vs the original app, the same Playwright journey on both, compared | New |
| Contract | `contracts` package with old-client fixtures and a drift check. **New:** provider contract tests with recorded cassettes per PR and live calls nightly (Anthropic, OpenAI, OpenRouter, ChatGPT plan route), and the same for the GitLab and Vercel APIs, so a provider change shows up nightly instead of in production | Partly new |
| Mutation testing | Spec mutants (`break_*`) and code mutants per law already. **New:** Stryker on `domain`, `session-core` and the daemon journal. Incremental on changed lines per PR: no surviving mutant on a changed line in those packages without a written reason. A full run nightly, with the score tracked | Partly new |

## 4. Formal methods: proves behaviour on all inputs

| Technique | Neander's plan | Status |
|---|---|---|
| Model checking (TLA+ family) | Quint for the workspace protocol (laws 1–5, v2 run: 10/10 breaks caught) and later the ledger. Random runs per PR; Apalache or TLC exhaustive and the liveness property nightly (needs Java) | Running (random); nightly unrun |
| Proof assistants (Lean, Coq) | **Not now.** Nothing in v1 has a math-heavy spec worth a proof. Revisit only for ledger arithmetic, if property tests and the model prove insufficient. Tan's team used Lean for one library | Decided against for v1 |
| SMT (Z3) | **New, candidate:** check the *policy generator*, not the OS. Encode the generated Seatbelt profile, the egress allowlist and the grant scope table as constraints, then ask Z3 for a counterexample: can a sandboxed process write the journal path? Reach a non-allowlisted host? Use a grant outside its repo? This checks our policy; the OS escape tests still check that macOS enforces it | New, unproven |
| Design by contract | **New:** preconditions and postconditions as Schema decoders at every module boundary, plus `assertLaw(n, …)` checks inside deciders. The same assertions run in tests, in the simulator (layer 5) and in production, where they fail closed and emit an event | New |

## 5. Runtime: checks what actually happens

| Technique | Neander's plan | Status |
|---|---|---|
| Runtime verification | One structured event per Quint action (SYSTEM §9.3). An offline checker replays simulator, workerd and production logs through the model's transitions; later a live monitor over Workers Logs. A violation in canary blocks the rollout | Planned |
| Assertions and invariants | **New:** the decider assertions from layer 4, enforced in production. A receipt is never overwritten. A write is never admitted while an unknown is open. A result is accepted only for its call and epoch | New |
| Deterministic simulation | **New, the biggest gap.** The core is platform-free, with Clock, Random and transport injected, so ChatDO, ExecutorDO and daemon logic can run in one process over a simulated network. Seeded drops, delays, reorders, crashes, evictions and clock jumps; the laws asserted at every step. Thousands of seeds nightly; a failing seed replays exactly and becomes a regression trace. Open question: whether pi-durable is deterministic under injected time and storage, or reads globals. Antithesis on the real binaries later, if the in-process simulator stops finding bugs | New |
| Record and replay | Replay-only provider cassettes in tests; **new:** reproduce a production bug by replaying the chat's Pi history and the device journal into the simulator | Partly new |
| Observability and tracing | **New:** OpenTelemetry spans keyed by call ID across browser → Worker → ChatDO → ExecutorDO → daemon, so one tool call is one trace. Per-attempt usage records | Partly new |
| Feature flags | Typed flags (T3 practice); ChatGPT sign-in ships behind one | Planned |
| Canary releases | Promote one checksummed artifact: staging → canary → production. **New:** a version-skew test before each promotion: old daemon against new Worker, and new DO code against storage written by the old version. Whether Cloudflare's gradual deployments cover Durable Objects is unverified | Partly new |

## 6. The feedback loop: what makes the rest usable by agents

| Technique | Neander's plan | Budget |
|---|---|---|
| CI gates | The PR line: static gate, behaviour gate, runtime gate, staging proof; one required aggregate check that fails on unexplained skips | PR CI < 10 min |
| Hermetic, reproducible builds | Frozen lockfile, Node and pnpm pinned through corepack, no network in tests (any external fetch fails), TestClock. **New:** the bundle is built once, checksummed, and that exact artifact is promoted; a rebuild must reproduce the checksum | — |
| Sandboxed environments | A worktree and container per agent; the device sandbox for the product | — |
| Fast test loops | **New:** `pnpm spec --affected` selects tests by the import graph; a remote build cache. Time budgets at each step below | See below |
| Evals | Harbor for frozen build-agent tasks and product evals: preregistered, control arm, k ≥ 2, cross-vendor blinded judge | Nightly, budgeted |

Time budgets, where every check must finish within its slot or move to a later one:

| Slot | Runs | Budget |
|---|---|---|
| Editor / save | Types, formatter, lint on the file | < 2 s |
| Pre-push | `pnpm spec --affected`, graph rule, knip on changed packages | < 60 s |
| PR | Full static gate, affected suite, Quint random runs, incremental Stryker, workerd boot, fuzz smoke | < 10 min |
| Nightly | Deterministic simulation seeds, full Stryker, Apalache/TLC, live provider contracts, Harbor evals, maintain-verification pass | Hours, budgeted |
| Release | Staging turn, version-skew test, canary with the runtime monitor | Per promotion |

## 7. Agent judgment: only what no tool can decide

Rules, skills, prompts and code review cover the following:
- naming;
- whether an abstraction pays for itself;
- whether a type guard checks what it claims;
- whether a test is tautological beyond what `no-loose-assertion` catches;
- product taste;
- the human-owned parts of the spec: ownership, failure model, invariants and non-guarantees, per SYSTEM §10.

Each item is one line in the rule table, marked as a promotion candidate. Review uses pstack `interrogate`, where only findings proven by a run survive.

## Gaps, in the order to close them

1. **Deterministic simulation (layer 5).** It finds the interleaving bugs the crash fixture can't reach, and the core is already shaped for it. Start by checking whether pi-durable runs under injected time and storage.
2. **Refinement types and design by contract (layers 1 and 4).** These are cheap now and expensive later. The same assertions feed the simulator and production.
3. **Codemods and the deletion policy (layer 1).** These must exist before the first lint-rule promotion sweep.
4. **Formatter and dependency allowlist (layer 2).** A day of work.
5. **Mutation testing on core packages (layer 3).** Incremental per PR, so test quality is measured rather than assumed.
6. **Differential tests: workerd vs Node, N vs N−1 (layer 3).** These protect the desktop runtime and upgrades.
7. **Provider and vendor contract tests nightly (layer 3).**
8. **Tracing by call ID and the version-skew test (layer 5).**
9. **Z3 policy check (layer 4).** Only after the sandbox profile exists.

## To reconcile with `spec/` on main

The spec on main and the round-2 decisions disagree in three places:
- **Where tests and models live.** `spec/PROCESS.md` puts Quint in `spec/quint/`, the reference models in `packages/domain/<aggregate>/model.ts` and the harnesses in the app. The user decided all test source lives in `neander-spec`. The reference models are test oracles, so they move there too. PROCESS.md also says reference models double as the fakes in app unit tests; with no tests in the app, that becomes the spec repo's integration tests using them.
- **Invariant numbering.** SYSTEM §5 uses S1–S10 and L1; round 2 uses laws 1–9. Pick one set before owners are assigned.
- **Budgets.** SYSTEM §8 still has the scripted-model numbers: 205 ms per tool call, 492 ms for a new chat. The real-model run measured 180 ms per tool call with no hint, and 432 ms added before a brand-new chat's first text (`spikes/latency/RESULTS.md`).
