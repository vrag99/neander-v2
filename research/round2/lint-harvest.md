# Lint harvest: T3 Code, OpenCode, pstack (2026-12-08)

I read the sources but didn't run anything.

**Path shorthand.** `vc` = T3 `vite.config.ts`. `tsb` = T3 `tsconfig.base.json`. `t3/` = T3 `oxlint-plugin-t3code/rules/<rule>.ts`, which has a fixture `.test.ts` unless marked *nofix*. `rc` = OC `.oxlintrc.json`. `as/` = OC `script/oxlint/anti-slop/` (vendored, no fixtures). `sg/` = OC `script/ast-grep/rules/`. `P:` = a pstack skill.

**Kind.** OX = oxlint built-in. TS = oxlint typescript plugin. TSC = tsconfig flag. ELS = Effect language-service diagnostic; T3 runs these in CI through tsc-rs (`808bee7daa`), and OC doesn't effectively run them at all. AST = custom oxlint rule. SG = ast-grep rule. GR = graph rule. P = principle only.

**Severity.**
- **E**: error, run in CI.
- **W**: warning. T3 runs `vp check` with no `--deny-warnings`, so these most likely never fail CI.
- **W\***: warning that OC's `script/lint-changed.ts` turns into a failure, but only for GUI files the PR touches.
- **NoCI**: defined, but no workflow runs it.
- **Off**: explicitly disabled.

## 1. Type escapes

| Rule | Flags | Source | Kind | Sev | False positives / notes |
|---|---|---|---|---|---|
| `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `verbatimModuleSyntax`, `erasableSyntaxOnly` | Unchecked index reads, optional fields set to `undefined` | tsb:9-14 | TSC | E | OC turns `noUncheckedIndexedAccess` **off** in 22 packages (`packages/core/tsconfig.json:12`) |
| `no-unsafe-type-assertion` | Narrowing `as` | vc:176 | TS (type-aware) | Off | T3 sets `typeAware: false` (vc:477) |
| `no-chained-type-assertions` | `as unknown as T` | as/, rc:39 | AST | W\* | OC's most-suppressed rule (41). T3 has 518 such casts and nothing catches them |
| `require-safety-comment-for-type-assertion` | `as` without a `SAFETY:` comment | rc:54 | AST | W\* | Boilerplate comments satisfy it |
| `no-widen-then-assert`, `no-known-value-widening` | Widen a value, then cast it back | rc:41,52 | AST | W\* | Heuristic, 400 lines |
| `no-unknown-parameters`/`-returns`/`-type-aliases`, `no-unsafe-dictionary-type` | `unknown`/`Record<string,unknown>` past the boundary | rc:48-51 | AST | W\* | Exempts `cause` and type-predicate subjects |
| `unsafeEffectTypeAssertion`, `anyUnknownInErrorContext` | Casts on Effect types; `any` in E/R | tsb:28-29 | ELS | E | |
| `no-explicit-any`, `no-non-null-assertion`, `ban-ts-comment` | `any`, `!`, `@ts-ignore` | **none** | TS | n/a | T3 has 13 `as any` and about 1,180 `!.` sites |
| No `as`; brands come from type guards; `satisfies`; `never` in default arms; type guards must actually check | Lying casts, non-exhaustive switches | P:typescript-best-practices, P:principle-type-system-discipline | P → TS `switch-exhaustiveness-check`, AST | n/a | A rule can't tell whether a guard really checks what it claims |

## 2. Error swallowing and fallbacks

| Rule | Flags | Source | Kind | Sev | Notes |
|---|---|---|---|---|---|
| `globalErrorInEffectCatch`/`Failure`, `unknownInEffectCatch` | Untyped errors in Effect | tsb:39-41 | ELS | E | |
| `prefer-catch-tags` | `catchTag` (use `catchTags`) | t3/, vc:200, `ff397a2952` | AST | E | |
| `no-manual-effect-error-tag`, `no-manual-tag-comparison` | Matching on `_tag` inside a broad catch | `as/effect`, rc | AST | W\* | |
| `no-effect-die-string` | `Effect.die("…")` | sg/ | SG | **NoCI** | |
| `no-effect-catch-succeed`/`-fail` | Rewrites a catch into `orElseSucceed`/`mapError` | `script/ast-grep/effect-simplifications`, `e945ddf80e`, `82b6e0e316` | SG | E (`check-test.yml:101`) | **Tidies swallowing instead of reducing it.** T3 `9da430c828` did the same |
| `no-floating-promises` | Promises nobody awaits | OC `80f1f1b5b8` (warn, 177 fixed); vc:167 | TS (type-aware) | Off in both | OC deleted every category when lint became a CI gate (`1eeaaab7a6`) |
| Ban on `Effect.ignore`, `orElseSucceed`, empty `catch`, defaults on parse results | Failures hidden by defaults | P:principle-fix-root-causes ("Guards, retries, swallowed errors, clamped values, and discarded state are the usual ways to hide a bug"), P:deslop | P → AST | n/a | **No source has this rule.** T3/OC counts: `Effect.ignore` 371/111, `orElseSucceed` 554/163, `catch {`/`catch (_` 564/230. Needs an allowlist for cleanup code |

## 3. Nondeterminism

| Rule | Flags | Source | Kind | Sev | Notes |
|---|---|---|---|---|---|
| `globalDate`/`Random`/`Timers`/`Fetch`/`Console`, `cryptoRandomUUID` (+`*InEffect`) | Ambient clock, randomness, timers, I/O | tsb:46-57, `25b02f4ba2` | ELS | E | Gaps remain: 339 `Date.now()`/`new Date()` sites and 39 file-level suppressions |
| `no-wall-clock-in-tests` | `Date.now`, `performance.now`, `hrtime` in tests | t3/, vc:198, `dd4506a130` | AST | E | Allowed when the value feeds a mock or `setSystemTime` |
| `no-real-time-wait-in-tests` | `setTimeout`, `timers/promises`, `Schedule.spaced`; TestClock never advanced; mixed clocks | t3/, vc:193, `bde62061d2` | AST | E | Off for browser tests (vc:224) |
| `no-frame-waits-in-browser-tests` | `requestAnimationFrame`, `transitionend` waits | t3/, vc:220, `7895a2bc9d` | AST | E | Allowed inside mocks |

## 4. Test cheating

| Rule | Flags | Source | Kind | Sev | Notes |
|---|---|---|---|---|---|
| `no-test-timeout-or-unreasoned-skip` | Per-test `timeout`/`retry`, `testTimeout`, and `.skip`/`.only`/`.todo`/`xit` without `// quarantine: #N` | t3/, vc:195, `b280e7d385` | AST | E | `*.live.test` files exempt. **Hole:** `.only` with an issue link passes, per its own fixture |
| `no-polling-loop-in-tests` | Loops spinning on `sleep`/`yieldNow` | t3/, vc:191, `08dbf834d9` | AST | **W** | vc:190: "becomes an error once existing polls are converted" |
| `no-test-in-loop` | `it()` inside `for` (use `.each`) | t3/, vc:194, `fd7ee2c30a` | AST | E | `node:test` files exempt |
| `no-manual-effect-runtime-in-tests` | `Effect.runPromise`, `ManagedRuntime.make` in tests | t3/, vc:188, `0e4a43519f` | AST | E | `maxOccurrences` caps existing violations per file |
| `no-dom-test-environment` | `@vitest-environment`, `jsdom`/`happy-dom` | t3/, vc:229, `54983e3f45` | AST | E | |
| `require-disposable-render` | Raw `react-dom/client`, `act` around real input | t3/, vc:216, `81dea7821d`→`6ab39ff6b8` (warn→error) | AST | E | |
| `no-module-mocking` | `vi.mock`/`jest.mock` | rc:42 | AST | W\* | |
| Loose assertions (`toBeTruthy`, `toBeDefined`, argless `toHaveBeenCalled`) | Tests that can't fail | P:principle-test-behavior-not-implementation | P → AST | n/a | **No source has this rule** |

## 5. Boundary leaks

| Rule | Flags | Source | Kind | Sev | Notes |
|---|---|---|---|---|---|
| `no-restricted-imports` by path | GUI plugins importing the app or sibling internals (only `contract.ts` allowed); the SDK importing its hosts; `effect` values in the interpreter | rc:76-175 | OX | E | The closest thing to a layer graph in either repo |
| `no-global-process-runtime` | `process.platform`/`arch`, `os.platform()` | t3/, vc:185, `477795697d` | AST | E | 8 suppressions |
| `no-hermes-unsupported-apis` | APIs the runtime lacks, in shared code | t3/, vc:425, `37a8ab2b29` | AST | E | **Template for a workerd-API rule** |
| `nodeBuiltinImport` | `node:*` in Effect code | tsb:48 | ELS | E | **243 file-level suppressions.** Scope by path instead |
| `namespace-node-imports` | Named `node:` imports | t3/, vc:199, `2fa37ec183` | AST | E | |
| `no-rpc-permission-bypass`, `no-raw-mcp-registration` | Raw RPC client, tools registered outside the gateway | t3/, vc:192-196, `28ce9d1c17`, `2f85686d9d` | AST | E | Per-file options |
| `no-star-import`, `no-import-alias` | `import *`, `as` aliases | sg/ | SG | **NoCI** | Contradicts T3, which requires namespace imports |
| Import graph, barrels, deep imports | Cycles, wrong-direction layer edges | Playbook item 1 | GR | n/a | **No source has this rule** |

## 6. React shortcuts

| Rule | Flags | Source | Kind | Sev | Notes |
|---|---|---|---|---|---|
| `react/{hooks,refs,purity,immutability,globals,set-state-in-effect,set-state-in-render,static-components,memo-dependencies,preserve-manual-memoization,exhaustive-effect-dependencies,unsupported-syntax}` | Patterns that make the React Compiler skip a component | vc:387-407, `48a1604089`→`f4da08069e` (all web files) | OX | E | Most suppressed: `exhaustive-effect-dependencies` (36), `set-state-in-effect` (24) |
| `no-manual-memo` | `useMemo`, `useCallback`, `"use memo"`, `"use no memo"` | t3/, vc:406, `2fbd4318fc` | AST | E | Mobile ratchet: `allowMemoHooks` |
| `no-hookless-use-function` | `use*` functions that call no hook (the compiler skips them) | t3/, vc:439, `92224ddfa2` | AST | E | |
| `no-raw-resize-observer` | `new ResizeObserver` | t3/ *nofix*, vc:321 | AST | E | |
| `createEffect` import ban | Solid effects in plugins | rc:76-100 | OX | E | **The pattern for banning `useEffect`.** Neither repo bans it (T3 has 837) |

## 7. Effect misuse

| Rule | Flags | Source | Kind | Sev | Notes |
|---|---|---|---|---|---|
| `leakingRequirements`, `missingEffectServiceDependency`, `deterministicKeys` | Service R leaks, unstable keys | tsb:31,37-38 | ELS | E | |
| `preferSchemaOverJson`, `schemaSyncInEffect`, `instanceOfSchema` | Raw JSON, sync decoding, `instanceof` on schemas | tsb:30,44-45 | ELS | E | Off in tests |
| `prefer-effect-fn` | `() => Effect.gen(…)` wrappers | t3/, vc:201, `cfb602acaa` | AST | E | Off in tests |
| `no-inline-schema-compile` | `Schema.decode*` inside function bodies | t3/, vc:186, `825263b6f9` (first rule) | AST | **W** | |
| `no-nested-effect-service-yield` | `yield* (yield* Svc).m()` | sg/ | SG | **NoCI** | |
| `no-identity-pipe`, `no-effect-flat-map-suspend` | Redundant combinators | effect-simplifications | SG | E | Only `_`-prefixed parameters count as unused |
| `no-manual-tagged-construction`, `prefer-effect-match` | Hand-written `_tag`, ternary chains | `as/effect` | AST | W\* | |

## 8. Suppressions

| Rule | Flags | Source | Kind | Sev | Notes |
|---|---|---|---|---|---|
| `require-suppression-reason` | Any disable, `@ts-*`, or `@effect-diagnostics` with no `-- reason` | t3/, vc:203, `31d0c8a4f4` | AST | E | Any text counts as a reason |
| `reportUnusedDisableDirectives` | Stale suppressions | vc:476 | OX | E | OC passes `--off=unused-suppression` to ast-grep |
| `no-restricted-globals` Reflect | `Reflect.*` | rc:17-22, `1eeaaab7a6` | OX | E | 39 suppressions |

Suppression counts (T3/OC): `oxlint-disable` 118/189, `@ts-expect-error` 11/376, `@effect-diagnostics` 321/0.

## 9. Dead code and duplication

- **knip** (GR, E): `files,dependencies` across the repo, plus `--exports` per workspace. Source: T3 `package.json:31`, `ci.yml:91`. `types: off`.
- **`noUnusedLocals`** (TSC, E): set in OC's package tsconfigs.
- **Duplicated canonical helpers** (P:thermo-nuclear-code-quality-review → jscpd): no source has a rule for this.

## 10. Comments and TODOs

- **`no-low-value-comments`** (t3/ *nofix*, vc:187, `86534db4d3`; AST, E): flags section dividers, arrange/act/assert labels, `TODO` with no issue link, JSDoc `{type}`, commented-out code, and comments that restate the identifier. It works by matching word overlap (6 words or fewer).
- **P:no-comments** is stricter: it allows only license headers, cited external constraints, API docs and issue links. Enforcing that takes a reviewer, not a rule.

## 11. Size and complexity

- **P:thermo-nuclear rule 1: no PR may push a file past 1,000 lines.** This maps to OX `max-lines` or a diff check. No source has it, and T3's orchestrator is 12,247 lines.
- **Early returns and no `else` (P:deslop, OC `AGENTS.md`), and no wrappers with one caller (P:principle-minimize-reader-load).** These map to OX `max-depth` and `no-else-return`. Finding wrappers with a single caller needs the import graph.

## 12. Unvalidated I/O

| Rule | Flags | Source | Kind | Sev | Notes |
|---|---|---|---|---|---|
| `no-json-parse-cast` | `JSON.parse(x) as T` | sg/ | SG | **NoCI** | Bare `JSON.parse` passes. T3/OC have 310/430 calls |
| `no-runtime-typeof` | `typeof` outside decoders | rc:46 | AST | W\* | 18 suppressions |
| `globalFetch` | Raw `fetch` | tsb:57 | ELS | E | Effect code only. Worker handlers need an exemption |
| Parse `env`/`process.env` | Unparsed config | P:principle-type-system-discipline | P → `no-restricted-properties` | n/a | **No source has this rule.** T3/OC have 350/615 reads |

## 13. Mutable module state

- **`gui-plugin-no-module-state`** (`script/ast-grep/gui-plugins/rules/no-module-state.yml`, run by `bun run lint`; SG, E): flags top-level `let`, `new Map`/`Set`/`WeakMap`, and stores. Its rationale is that module state "survives disable and reload and leaks across windows". **That applies directly to Worker isolates.**

## 14. Other

- **OC's changed-file ratchet** (`script/lint-changed.ts`) fails a PR on any diagnostic in a file it touches. That forces whole-file cleanups, which playbook item 11 rejects. T3's `maxOccurrences` per-file cap is the better ratchet.
- **`no-object-parameters`** (rc:43, W\*) **contradicts** pstack's "Object args" rule.

## Rules left as warnings or never wired into CI

- **T3 warnings:** the `correctness`/`suspicious`/`perf` categories (vc:151-153), `no-inline-schema-compile`, `no-polling-loop-in-tests`.
- **T3 Off:** every type-aware rule. Four T3 rules have no fixtures.
- **OC NoCI:** all six `sg/` rules and `test:lint-rules`.
- **OC W\*:** all 24 anti-slop rules, which run only on GUI packages. All oxlint categories are off.
- **Missing from every source:** a ban on swallowing errors, `no-non-null-assertion`, a ban on bare `JSON.parse`, env parsing, an import graph, barrels, a file-size cap, loose-assertion checks, duplication detection.
