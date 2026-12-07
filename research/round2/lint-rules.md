# neander-v2 lint ruleset: reliable, boring code (2026-12-08)

Built from [lauren-tan-insights.md](lauren-tan-insights.md) (her talks, posts and pstack) and [lint-harvest.md](lint-harvest.md) (T3 Code, OpenCode and pstack rules, with evidence). Nothing here has been run yet. Tan's thesis: "agents love taking shortcuts… design a framework such that the shortcut… is the right path." Lint is the fallback. Architecture removes whole classes of mistake first.

## 0. Rules about the rules

Both source repos show how lint rots: warnings that never became errors, rules that exist but never run in CI, and thousands of suppressions. These meta-rules prevent that.

1. **Errors only.** There is no warning level. Both repos left rules as warnings that never failed CI. OpenCode turned every category off when lint became a gate (`1eeaaab7a6`). A rule is either an error or deleted.
2. **Greenfield: zero baseline.** Every rule is an error from the first commit, with no ratchet. A rule added later "stops the bleeding" with a per-file `maxOccurrences` cap (T3's mechanism). An agent sweep then removes the old instances so agents stop copying them (Tan, AIE).
3. **Each rule is proven on a real mistake.** Its fixture holds the failing case from the incident that created it, plus a passing case. Since all tests live in the spec repo, rule fixtures do too: the spec agent writes them, and they must fail before the rule exists (Tan's `correct`: "prove each check on a real past mistake").
4. **The message names the replacement:** the file, type or function to use instead. For example, `JSON.parse is banned here: use decodeJson(Schema) from @neander/contracts/json`.
5. **Exceptions are scoped by path in the config,** never piled up file by file. T3 has 243 file-level suppressions of one diagnostic; OpenCode has 376 `@ts-expect-error`.
6. **A per-line exception needs a reason, an expiry date and an owner,** and the config's CODEOWNERS approve it. `reportUnusedDisableDirectives` is on. CI fails if a package's suppression count rises.
7. **Same command, same compiler,** locally and in CI. OpenCode's Bun check misses declaration errors that CI catches.
8. **A rule table is generated from each rule's metadata:** name, the shortcut it blocks, the enforcer, the fixture, and the incident that created it. A rule whose mistake can no longer happen is deleted.
9. **A class counts once it has happened twice.** One-offs are fixed and left alone.
10. **Loosening a gate** (an allowlist entry, a raised budget, a disabled rule) needs a verifier's proof and a human countersign. "A disabled or soft-failed check always comes out" (Tan, `autopilot-full`).

## 1. Structure first (architecture, before lint)

| Decision | What it removes | Enforcer |
|---|---|---|
| One paved path per task: one way to fetch, persist, emit, schedule and validate, each behind a named module | Agents inventing a second way | Graph rule plus the bans below |
| Layer graph: `contracts` → `domain` (pure deciders) → `session-core` → `worker` / `daemon` / `web` | Wrong-direction imports, platform APIs in pure code | Repo-wide resolver graph check in CI. **Neither source repo has one**; Dune does |
| Feature folders found through a registry (Dune) | God files (early Grok Bot had eight files over 10,000 lines; T3's orchestrator has 12,247) | Graph rule plus `max-lines` |
| Platform adapters only at the edges (`cloudflare:*`, `node:*`, `fetch`, `process`, timers) | Hidden I/O, untestable code | Graph rule plus the I/O and nondeterminism bans |
| State machines (XState and deciders) for async flows; discriminated unions | Paired booleans that drift out of sync ("a second boolean that must stay in sync") | Types, plus judgment at review |
| Errors as tagged types; the `E` channel is part of the contract | Swallowed and stringly errors | Effect diagnostics plus the bans below |

## 2. The ruleset, by the shortcut it blocks

Kind: TSC = tsconfig, OX = oxlint built-in, TA = type-aware oxlint, ELS = Effect language service as errors, AST = custom oxlint rule (fixture-tested), GR = graph rule, TOOL = knip or jscpd. All are errors.

### Type escapes
- TSC: `strict`, `noUncheckedIndexedAccess` (never switched off; OpenCode disabled it in 22 packages), `exactOptionalPropertyTypes`, `noImplicitOverride`, `verbatimModuleSyntax`, `erasableSyntaxOnly`, `noUnusedLocals`, `noUnusedParameters`, `noFallthroughCasesInSwitch`.
- OX/TA:
  - `no-explicit-any`;
  - `no-non-null-assertion` (T3 has about 1,180 `!.` uses; no source bans it);
  - `ban-ts-comment` with no `@ts-ignore` at all;
  - `switch-exhaustiveness-check`;
  - `no-unsafe-*` (TA);
  - `no-unnecessary-type-assertion`;
  - `no-floating-promises` and `no-misused-promises` (TA). Both repos had these off; type-aware CI cost must be measured.
- AST `no-type-assertion`: bans `as` except `as const`, and except inside `**/decode/**` and `**/brand/**` modules where a guard has just validated the value. Replacement message: "use satisfies, a Schema decode, or a brand constructor". T3 has 518 `as unknown as`. Tan: "escape hatches are empirical proof that the architecture is wrong."

### Error swallowing and fallbacks (no source has these)
- AST `no-swallowed-errors` bans:
  - an empty `catch`;
  - `catch (_)`;
  - `Effect.ignore`;
  - `Effect.orElseSucceed` and `catchAll` that resolve to a constant;
  - `?? ""`, `?? []` and `?? 0` applied directly to a decode or parse result.

  The allowlist is path-scoped: `**/cleanup/**` and finalizers. T3 and OpenCode together have 925 `Effect.ignore` and 794 empty catches. The message: "handle the tagged error or let it propagate; if this is cleanup, move it into a finalizer".
- ELS: `globalErrorInEffectCatch`, `globalErrorInEffectFailure`, `unknownInEffectCatch`, `anyUnknownInErrorContext`.
- AST `prefer-catch-tags` (T3); `no-effect-die-string` (OpenCode wrote it but never ran it).
- AST `no-retry-without-policy`: `Effect.retry` only with a named policy from `@neander/runtime/retry`. Retries and clamps hide bugs (`principle-fix-root-causes`).

### Nondeterminism
- ELS as errors in all non-adapter code: `globalDate`, `globalRandom`, `globalTimers`, `globalFetch`, `globalConsole`, `cryptoRandomUUID`, plus their `*InEffect` variants. Clock, Random and HTTP are injected services.
- AST `no-ambient-timers-in-ui`: `setTimeout`, `setInterval`, `requestAnimationFrame` and `requestIdleCallback` are banned in components. Tan traced these "quick fixes" to jank at Cursor. Replacement: a machine-driven delay or a UI-runtime primitive.

### Boundary leaks
- GR (repo-wide, resolver-based): enforces the layer graph; no cycles; no deep imports into another package's internals (only its `exports`); no barrel re-export files; `contracts` imports only `effect`.
- AST `no-platform-api-in-core` for `session-core` and `domain`: bans `node:*`, `process`, `Buffer`, `cloudflare:*` and DOM globals. It follows T3's `no-hermes-unsupported-apis` and keeps the local desktop runtime one adapter away (invariant 8).
- AST `no-module-state-in-worker`: bans top-level `let`, `new Map/Set/WeakMap` and module-level caches in Worker or DO code. Isolates are reused and evicted, as OpenCode's `gui-plugin-no-module-state` rationale says. State belongs to the DO or to an Effect service.
- AST `no-raw-tool-registration` and `no-authz-bypass`: tools register only through the executor gateway, and RPC clients come only from the scoped factory (T3's `no-raw-mcp-registration` and `no-rpc-permission-bypass`).
- AST `no-secret-access`: only `@neander/broker` may read credential bindings or the env (invariant 6).

### Unvalidated I/O
- AST `no-bare-json-parse`: `JSON.parse` is allowed only inside `decodeJson(Schema)`. T3 and OpenCode have 310 and 430 bare calls; OpenCode's `no-json-parse-cast` never ran.
- AST `no-raw-env`: `process.env` and `env.X` may be read only in `config/` modules that Schema-parse them once. T3 and OpenCode have 350 and 615 raw reads.
- AST `no-raw-fetch`: `fetch` only in `transport/` and provider adapters.
- AST `no-runtime-typeof`: `typeof` and `instanceof` checks only inside decoders. Parse at the boundary and trust the data inside it (`principle-boundary-discipline`).
- ELS `preferSchemaOverJson`, `schemaSyncInEffect`, `instanceOfSchema`. AST `no-inline-schema-compile` is an error (T3 left it as a warning).

### Effect misuse
- ELS `leakingRequirements`, `missingEffectServiceDependency`, `deterministicKeys`, `unsafeEffectTypeAssertion`.
- AST `prefer-effect-fn`; `no-run-outside-root` (`Effect.runPromise` and `ManagedRuntime.make` only in composition roots); `no-nested-service-yield`; `no-manual-tag-comparison`; `no-identity-pipe`.

### React shortcuts
- AST `no-use-effect`: `useEffect` and `useLayoutEffect` are banned in product code and allowed only in `packages/ui-runtime` (the Dune rule). T3 has 837 `useEffect`. Replacement: a machine actor, a TanStack loader, or a ui-runtime hook.
- OX React Compiler set as errors, with zero bailouts checked by a test that runs the real compiler transform. AST `no-manual-memo` (`useMemo`, `useCallback`, `"use memo"`, `"use no memo"`) and `no-hookless-use-function` (T3).
- AST `no-raw-resize-observer` and `no-raw-dom-listener`: use the ui-runtime primitives.

### Comments
- AST `no-comments-except` (the pstack keep-list): license headers; external quirks with a link; `prettier-ignore`; public-API doc comments on exported symbols; `TODO(#issue, YYYY-MM-DD)`. Everything else is an error. The message says to rename, extract, type or redesign instead ("MUST KILL"). This is stricter than T3's `no-low-value-comments` heuristic. Known pushback, the comment ban, is noted in the insights report.

### Size and complexity
- OX `max-lines` 600 per source file (thermo-nuclear's ceiling is 1,000; greenfield can hold lower; this is a proposal), `max-lines-per-function` 60, `max-depth` 3, `max-params` 2 (more than that takes one object: pstack's object-args rule wins over OpenCode's `no-object-parameters`), `no-else-return`, `no-nested-ternary`, `complexity` 10.
- GR `no-single-caller-wrapper`: a non-exported function with exactly one caller, whose body is a single call, is flagged ("collapse one-caller wrappers").

### Dead code and duplication
- TOOL knip with `files`, `dependencies`, `exports` and `types` all on (T3 turned `types` off).
- TOOL jscpd on changed files: any new clone of 30 or more tokens is an error. This catches "the third `isRecord` this week" (Tan).

### Test cheating (spec repo)
- AST, from T3:
  - `no-real-time-wait-in-tests`;
  - `no-wall-clock-in-tests`;
  - `no-frame-waits-in-browser-tests`;
  - `no-polling-loop-in-tests` (an error here; T3 left it as a warning);
  - `no-test-in-loop`;
  - `no-manual-effect-runtime-in-tests`;
  - `no-dom-test-environment`;
  - `require-disposable-render`.
- AST `no-test-escape`: `.only` is banned with no exceptions (T3's fixture let `.only` through with an issue link). `.skip`, `.todo`, per-test `retry` and `timeout` need `quarantine(#issue, expiry)`. CI fails on any expired quarantine.
- AST `no-module-mocking` (`vi.mock`, `jest.mock`): "Don't mock what you can run" (Tan).
- AST `no-loose-assertion` (no source has it): bans `toBeTruthy`, `toBeDefined`, `toBeFalsy`, argument-less `toHaveBeenCalled`, `expect.anything()` as a whole expected value, and an expected value computed by the code under test. It enforces the "two imagined edits" test.
- AST `no-message-assertion`: assert the error type callers branch on, not the message text.

## 3. What stays judgment, not lint

These go to review (pstack `interrogate`, the `thermo-nuclear` review and `deslop`), each written as one line in the rule table so that, if it recurs, it can be promoted to a rule:
- whether a type guard actually checks what it claims;
- paired booleans that should be a union or a machine;
- naming;
- whether an abstraction pays for itself;
- whether a test is tautological beyond what `no-loose-assertion` catches.

## 4. The loop that keeps it alive (Tan's mechanics)

1. **Banned-pattern watcher.** Agents log suspected shortcuts to `rules/candidates.md` instead of silently working around them. Tan reviews hers every few days.
2. **Morning review.** Read the landed commits, then revert or add a rule (Tan, Pocock stream).
3. **Promotion.** At the second occurrence, the spec agent writes a fixture from the real incident, the rule is added as an error with a `maxOccurrences` cap, and a sweep agent cleans up old instances and drops the cap.
4. **Prune.** A rule whose mistake is now structurally impossible is deleted.

## 5. Open questions

1. Type-aware lint cost: measure `no-floating-promises` and `no-unsafe-*` on CI time. Both source repos switched them off.
2. Size limits (600 lines, 60 per function, 2 params) are proposals. Calibrate after the first milestone, then never raise them silently.
3. Where custom rule *code* lives. Proposal: an `oxlint-plugin-neander` package in the app repo, with its fixtures in the spec repo, following the all-tests-in-spec decision.
4. The `useEffect` replacement API, which Tan has never made public. We must design `ui-runtime` primitives before the ban can apply.
