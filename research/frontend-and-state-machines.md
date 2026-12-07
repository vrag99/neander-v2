# Frontend and state-machine architecture for neander-v2

Researched 2026-12-03. Versions come from `npm view` on that date.

## Recommendation

- **Server aggregates** (Session, Device, ToolCall, Pairing) are **plain deciders**, pure functions in `packages/domain` shared by the DO shells and the client.
- **UI flows** are **XState v5 machines** that own interaction state only.
- **Server data** lives in **Effect Atom**, as in T3.
- **UI stack:** React 19.3 with React Compiler 1.0, where every bailout fails CI; TanStack Router; shadcn on Radix with Tailwind v4, re-themed with Neander's tokens.
- **Tests:** model tests via `xstate/graph`, Quint trace replay, Vitest browser screenshots for each state, and Playwright geometry specs.

## 1. Neander design system: inventory

Sources: `neander_backend/.claude/skills/design-system/SKILL.md`, `frontend/CLAUDE.md`, `frontend/src/ui/styles/{tokens,index,motion}.css`, `design-docs/README.md`, `design-docs/layout-tests/`, `.claude/hooks/check-design-system.sh`, `neander-web/DESIGN-LANGUAGE.md`.

**Tokens.** `tokens.css` has three layers: Figma primitives, then semantic tokens, then a shadcn bridge in `index.css` `@theme inline`.

- **Color.**
  - Text: `--text-strong-950` through `--text-disabled-300`.
  - Backgrounds: `--bg-white-0`, `--bg-weak-25`, `--bg-weak-50`, `--bg-soft-200`. Strokes: `--stroke-soft-200`, `--stroke-sub-300`.
  - Accent: one blue ramp, `--accent-blue-100…700`.
  - States: success, error, warning, info and verified, each with base, light, dark and lighter.
  - Dark mode overrides every token, and focus rings are neutral.
- **Spacing.** `--space-1…7` is 4–32px, which equals Tailwind steps 1–6 and 8.
- **Radius.** sm 6, md 8, lg 10, xl 14, card 12, modal 16 and pill. Radii of 20 and 24 are for outer chrome only.
- **Type.** SF Pro-first sans and SF Mono.
  - Sizes: 12/16, 14/20, 16/24, `--display-1` 30/36 and `--display-2` 20/28. The transcript is 14/20.
  - The 15px base in `DESIGN-LANGUAGE.md` is for marketing only.
- **Motion.**
  - Durations: 100, 160 (the baseline), 200, 240 and 220 (modal).
  - Easings: `--ease-snap`, `--ease-soft`, `--ease-out-strong`, and `--ease-spring` for milestone moments only.
  - Four loader keyframes: `shimmerText`, `pulse`, `pixelOn`, `app-loader-progress`.
  - There is also a z-index scale and an elevation stack.

**Components** (the SKILL.md lookup table):
- Controls: Button (cva; xs/sm/default/lg is 24/32/36/40px; `disabledReason` wraps the button in `DisabledTooltip`), IconButton, Input/Select/Textarea/Field.
- Overlays: Dialog, AlertDialog, DropdownMenu, Tooltip, Popover, Sheet.
- Display: Badge, Card, Tabs, ScrollArea, Skeleton, Sonner.
- Feedback: ErrorBanner (tone), AssistantErrorCard, EmptyState, AppLoader, StreamingIndicator, DotMatrixSpinner, TimelineBlocksView.
- Agent-specific: PermissionRequestCard, DiffStats, DiffFileHeader, MarkdownContent, `useMotionPresence`.

The current app is on React 18 with shadcn `new-york`. Its isolated foundation (`design-docs/foundation/package.json`) already runs React 19.2 and Tailwind 4.3.

**Rules** (`frontend/CLAUDE.md`):
- File budgets: components 500 lines, hooks 300, utilities 600.
- Pages orchestrate; more than 7 `useState` calls moves to a hook or reducer.
- One concern per hook.
- More than 10 props means compose, group or share a hook.
- No logic chains or deep ternaries in JSX.
- Tokens only, never hex or px.
- Adjacent controls share one component and size; next to an input, use h-9.
- No new `@keyframes`.
- Three transition recipes: the `grid-template-rows: 0fr` disclosure, the side-panel translate, and `useMotionPresence`.
- A PostToolUse hook flags hex, `cubic-bezier(`, `@keyframes` and `.u-btn`.

**Visual QA:**
- `design-docs/` catalogs the *real* components through the `@` alias. Each story cites where the component is used (`usedIn`).
- About 40 Playwright layout specs assert geometry across light/dark and 1280/390px: bounding boxes, no overflow, gaps, computed radius. They save screenshots as evidence. Example: `banner-alignment.spec.ts`. There are no pixel baselines.
- PR before/after captures go to Slack, and `design-qa.md` records reference comparisons.

**Portability:**
- **Ports directly:** semantic tokens, the scales, the control-size scale, `disabledReason`, ErrorBanner, EmptyState, the loaders, the transition recipes, the code rules, the geometry specs, and the catalog idea.
- **Ports as tests, not prose:** the surface "visual contracts" in `frontend/CLAUDE.md`, such as dropdown density (4px padding, 32px rows, 12px radius, 208px width) and the composer and settings contracts.
- **Leave behind:** the 13,864-line `components.css`; the duplicate custom-vs-shadcn dialog, dropdown and tooltip systems; legacy `@theme` aliases; Electron chrome; design packs; and marketing textures (`.mesh`, `.grain`, glass).

## 2. T3 Code's web client

Sources: `t3code/apps/web/{package.json,vite.config.ts}`, root `vite.config.ts` (lint), `pnpm-workspace.yaml`, `docs/internals/web-ui.md`, `AGENTS.md`, `packages/client-runtime/src/`.

- **React and the compiler.** React is 19.3.0. The compiler runs as `react({ compiler: true })`, which uses the experimental Rust port `oxc-transform-react`. `src/reactCompilerCoverage.test.ts` compiles every file and fails on any bailout.
- **Lint for the compiler.** oxlint turns the compiler rules into errors for `apps/web`: `react/{purity,refs,immutability,globals,hooks,set-state-in-effect,set-state-in-render,static-components,preserve-manual-memoization,memo-dependencies,exhaustive-effect-dependencies,unsupported-syntax}`. Two custom rules complete it:
  - `t3code/no-manual-memo` bans `useMemo`, `useCallback` and memo directives.
  - `t3code/no-hookless-use-function` exists because the compiler skips a hookless `use*` function.
- **Router and data.** TanStack Router with file routes and `autoCodeSplitting`. No TanStack Query.
- **State.**
  - Effect Atom holds server data: the registry in `rpc/atomRegistry.ts`, and query/subscription/command atom families in `client-runtime/src/state/orchestration.ts`.
  - Zustand holds about 20 local persisted UI stores, for example `uiStateStore.ts`.
  - Pure reducers, for example `shellReducer.ts`.
  - There is no XState.
- **Server events into the UI.**
  - An Effect RPC WebSocket stream is folded by `Stream.scan` into a subscription atom family, which components read through `@effect/atom-react`.
  - The connection is an Effect service with a `SubscriptionRef` state (`connection/supervisor.ts`).
  - That state has a phase (`available | offline | connecting | backoff | connected | blocked`), a stage (`preparing | opening | synchronizing`), plus `attempt`, `generation` and `retryAt` (`connection/model.ts:82–130`).
- **UI.**
  - shadcn on **Base UI**. `components/ui` owns its look, and callers pick a variant.
  - `@shadcn/lint` rules: `no-raw-colors`, `no-arbitrary-values`, `require-static-classes`, `no-restyle`, `no-unknown-classes`. Also `no-native-title-tooltip`.
- **Tests.**
  - 45 `*.browser.test.tsx` files run in Vitest browser mode on Playwright Chromium, with `require-disposable-render` and `no-frame-waits-in-browser-tests`.
  - There is no Playwright end-to-end suite and there are no pixel baselines. PRs need before/after images.

## 3. The MVP UI (`neander-2/src`)

**Keep:**
- `components.json` (`radix-nova`, aliases).
- `ui/components/ui/{button,badge,input,textarea}.tsx`, with refs passed as props instead of `forwardRef`.
- `DisabledTooltip`/`disabledReason`.
- `components/theme-provider.tsx`.
- The oklch shadcn variable structure in `index.css`.
- The idempotent `operationId` retry in `screens/chat.tsx`.
- `test/chat-layout.spec.mjs`: geometry checks, light/dark, 1440/390px, screenshots.

**Replace:**
- The hex variables in `workbench.css` become tokens.
- The 2.5s bootstrap polling in `App.tsx` becomes an event stream.
- The `useState` pyramids in `Chat` and `Devices` become machines.
- `useCallback` goes; the compiler memoizes.
- `crypto.randomUUID()` in components becomes an injected ID service (R0).
- `react-router` becomes TanStack Router.

## 4. State-machine options

| Option | Status | Verdict |
|---|---|---|
| **XState v5** | `xstate` 5.33.4 and `@xstate/react` 6.1.0. v6 is in beta (6.0.0-beta.8). `@xstate/test` 0.5.1 is deprecated in favour of v2, which targets v6 and is still beta. `createTestModel`, `getShortestPaths`, `getSimplePaths`, `getPathsFromEvents` and `toDirectedGraph` ship in `xstate/graph`; I verified this against the 5.33.4 type declarations. Stately's editor works with v5. | **UI flows.** Pin 5.33.x. |
| **`@effect/experimental` Machine** | Still published (0.61.1) but needs `effect ^3.22`. Effect 4.2.0 (T3 pins 4.0.5) has no Machine module. Its exports include `reactivity`, `workflow`, `cluster` and an unstable `ui`. | **Reject.** It would put us on Effect 3. |
| **Effect Atom** | `effect/reactivity` (`Atom.make`, `family`, `pull`, `kvs`, `fn`) plus `@effect/atom-react` 4.2.0. | **Data,** not flow control. |
| **Cluster Entity / Workflow** | Durable actors on cluster runners. | **Reject.** A DO already is the actor. |
| **Decider** (`decide`/`evolve`) | Plain TS pattern ([Chassaing](https://thinkbeforecoding.com/post/2021/12/17/functional-event-sourcing-decider)). T3's orchestrator is one, at 12k lines. | **Server aggregates.** |

**Why deciders for aggregates:**
- `verification.md` already mandates sans-IO `step(state, event) → state', effects` cores, with fast-check `commands` (R2) and trace replay (R4). A decider is exactly that.
- State is serializable, so DO eviction can rebuild it by replay or from a snapshot.
- XState's delayed events and invoked actors do not map onto DO alarms.
- States are explicit tagged unions. For example: `Pairing = Unissued | Issued{code, expiresAt} | Claimed{owner, deviceId} | Expired`.
- `decide` switches exhaustively on `[state._tag, cmd._tag]`.
- There is one decider per aggregate, not a monolith.

**Why XState for UI flows:**
- UI flows need delays (backoff, approval timeouts), cancellable async work, and parallel regions such as network status alongside phase.
- Stately can visualize the machines.
- `xstate/graph` enumerates states for both tests and stories.
- **Rule:** machines hold no domain logic. Transcript and ToolCall truth come from the shared `evolve`.
- The four flows:
  - **Connection** reuses T3's phases, with `generation` fencing stale attempts.
  - **Pairing:** idle → requesting → showingCode → claimed | expired | failed.
  - **Turn:** idle → submitting → awaitingFirstToken → streaming ⇄ awaitingApproval → settled | failed | stopping → stopped.
  - **Approval** (per ToolCall): pending → submitting → resolved | superseded. "Superseded" means the server settled first.
- **Bridge to Effect:**
  - Async steps are `fromPromise` actors that run Atom commands through the app `AtomRuntime`.
  - A hook forwards subscription-atom updates to the machine as `SERVER.*` events.

### Mapping onto Quint 1:1

**Deciders.**
- Each Quint action is one `Command._tag`, each `nondet` pick is one payload field, and Quint state equals `project(State)`.
- **Model → code:** `quint run --mbt` emits ITF traces carrying `mbt::actionTaken` and `mbt::nondetPicks`.
  - `@firfi/quint-connect` 2.1.1 replays them through a driver: `Claim: ({code, owner}) => s = evolveAll(s, decide(Claim, s))`.
  - `stateCheck` then compares state after every step. Use its plain API; its Effect API targets Effect 3.
  - Quint guards must equal the conditions under which `decide` accepts, so replay asserts acceptance.
  - fast-check covers rejected commands and checks invariants ported from the spec.
- **Code → model:** each accepted command logs one event named after its action. The FETCh-style checker replays these logs (R4/R9).

**UI machines.**
- Each machine has a spec, for example `specs/ui/pairing_ui.qnt`:
  - `var phase` takes the machine's top-level state values;
  - action names equal the machine's event types.
- The driver does `actor.send({type: action, ...picks})` and compares `snapshot.value` with `phase`.
- A parity script compares `toDirectedGraph(machine)` against the spec's states and actions, and fails on any difference.
- A combined trace can drive the decider and the UI machine together, because `SERVER.*` events are decider events.

## 5. React Compiler 1.x

- **Status.** 1.0 shipped on 2025-10-07 and is production-ready ([react.dev](https://react.dev/blog/2025/10/07/react-compiler-1)). `babel-plugin-react-compiler@1.0.0` is still `latest`. The React team advises pinning it exactly.
- **Vite 8.** `@vitejs/plugin-react` 6.3.1 offers two routes:
  - `reactCompilerPreset` with `@rolldown/plugin-babel`, which is the stable path;
  - `compiler: true`, which uses `oxc-transform-react` 0.158 and is labelled *experimental*. T3 ships it anyway.
  - **Recommendation:** use Babel for builds, and oxc in a T3-style coverage test.
- **Lint.**
  - `eslint-plugin-react-hooks` 7.1.1 `recommended` includes `purity`, `refs`, `immutability`, `globals`, `set-state-in-render`, `set-state-in-effect`, `static-components`, `use-memo`, `preserve-manual-memoization`, `error-boundaries`, `config`, `gating`, `incompatible-library` and `unsupported-syntax`.
  - oxlint 1.96 has all of them under `react/*` (verified with `oxlint --rules`).
- **What makes the compiler skip a function.** It skips silently instead of failing the build. Causes:
  - reading or writing `ref.current` during render;
  - calling `setState` in render or synchronously in an effect;
  - mutating props, state or hook results;
  - reading globals, `Date.now` or `Math.random` in render;
  - declaring a component inside a component;
  - conditional hooks;
  - `try/finally`, or `throw` inside `try` (lint misses both; see `web-ui.md`);
  - hookless `use*` helpers;
  - a value used on both sides of a hook;
  - incompatible libraries.

## 6. Recommended architecture

**Packages:**
- **Runtime:**
  - `react`/`react-dom` 19.3.1
  - `@tanstack/react-router` 1.170.46
  - `effect` and `@effect/atom-react` 4.2.0
  - `xstate` 5.33.4 and `@xstate/react` 6.1.0
  - `radix-ui` 1.8.1. Neander and the MVP are Radix; Base UI is T3's choice.
  - `class-variance-authority` 0.7.1, `tailwind-merge` 3.6, `clsx`, `lucide-react` 1.87.0, `sonner` 2, `tw-animate-css` 1.4.0
- **Build:**
  - `vite` 8.4.1 and `@vitejs/plugin-react` 6.3.1
  - `babel-plugin-react-compiler` 1.0.0, pinned exactly, with `@rolldown/plugin-babel`
  - `oxc-transform-react` 0.158.0
  - `tailwindcss` and `@tailwindcss/vite` 4.3.5
  - `shadcn` 4.24.0
  - `@cloudflare/vite-plugin` 1.71.0 and `wrangler` 4.170.0
  - `typescript` 7.0.2
- **Quality:**
  - `oxlint` 1.96.0 and `@shadcn/lint` 0.2.5
  - `vitest` and `@vitest/browser-playwright` 5.1.2
  - `fast-check` 4.11.0
  - `@playwright/test` 1.65.2
  - `@informalsystems/quint` 0.35.0 and `@firfi/quint-connect` 2.1.1
  - optionally `@storybook/react-vite` 11.0.2

**Layout:**
```
packages/domain/src/<aggregate>/  decider.ts · *.prop.test.ts · *.mbt.test.ts   (no react/xstate/IO)
packages/contracts/               Effect Schema RPC + events
packages/client-runtime/          RPC, connection service, atom families (Stream.scan(evolve))
packages/ui/src/styles/           tokens.css · theme.css · motion.css
packages/ui/src/components/       ui/ (shadcn + Neander variants) · feedback/ (ErrorBanner, EmptyState, loaders)
apps/web/src/routes/              thin TanStack file routes
apps/web/src/features/<flow>/     machine.ts · machine.model.test.ts · View.tsx · use<Flow>.ts · *.browser.test.tsx
apps/web/e2e/                     Playwright flows + geometry specs
apps/catalog/                     real components; a story per machine state
specs/{domain,ui}/*.qnt           CODEOWNERS-protected
```

**Porting the design system:**
1. **`tokens.css`:** primitive ramps and semantic names with dark overrides, plus motion, z-index and elevation tokens. Converting to oklch is optional.
2. **`theme.css`:**
   - Point the shadcn contract (`--background`, `--foreground`, `--primary`=blue-500, `--muted`, `--accent`, `--border`, `--input`, a neutral `--ring`, `--destructive`, `--sidebar-*`) at the semantic tokens.
   - Expose it in `@theme inline` so dark mode and Radix portals resolve at runtime.
   - Add `--color-surface-*`, `--color-text-*` and the state colors.
   - Give radii explicit values (6/8/10/14, card 12, modal 16) rather than shadcn's `calc` multiples.
   - Keep `--spacing: 0.25rem`.
   - `--text-xs/sm/base` = 12/16, 14/20 and 16/24; `--text-display-1/2`.
   - `--ease-*` tokens produce utilities. Durations become `@utility motion-feedback` and `motion-enter`, because Tailwind has no duration namespace.
3. **Components:**
   - Add the stock components with `shadcn add`, then apply Neander's variants: the Button scale and `disabledReason`, Input h-9, dropdown density, ErrorBanner as a toned `Alert`, ConfirmModal as `AlertDialog`, PermissionRequestCard for approvals.
   - Keep one system per primitive.
   - The composer, transcript and settings contracts become Playwright geometry specs.

**Testing UI machines:**
1. Vitest runs `createTestModel(machine).getShortestPaths()` and `getSimplePaths()`. Each path asserts the machine state and the rendered view.
2. Quint `--mbt` traces replay into the machine, plus the parity script.
3. One catalog story per reachable state is generated from the shortest paths. Each runs light/dark at 1280/390px with Vitest browser `toMatchScreenshot()` in a pinned Playwright container.
4. Playwright end-to-end tests (pairing, turn, approval, reconnect) run against `wrangler dev` with a scripted model. They use Neander-style geometry assertions and save screenshots as evidence. Pixel diffs apply only to the catalog.
5. Stryker runs on machines and deciders (R6).

**Rules for agents writing UI:**
- Reuse catalogued components and pick a `variant`/`size`. Never restyle with `className`; layout classes go on the parent.
- Tokens only: no hex, arbitrary values, `cubic-bezier` or new `@keyframes`. Adjacent controls share one component and size.
- No `useMemo`, `useCallback`, `"use memo"` or `forwardRef`. Every file must compile under React Compiler; CI fails on bailouts.
- Any flow with more than two booleans, a timer or async work is an XState machine with a model test and per-state stories. Domain rules stay in `packages/domain`.
- Server data comes through atoms only: no `fetch` or polling in components. Time and IDs are injected.
- Budgets, enforced by oxlint `max-lines` and custom rules:
  - files: 500 (components), 300 (hooks), 600 (modules) lines;
  - 10 props or fewer;
  - 7 local states or fewer per page;
  - no `.filter`/`.sort` chains or nested ternaries in JSX.
- Done means:
  - loading, empty, error and disabled states have been exercised;
  - light/dark at 1280/390px has been checked;
  - new components have a catalog story with a usage citation;
  - mapped transitions include the Quint diff.
- Every lint suppression gives a reason, and adding one requires human review.

## Sources

- The local paths cited above.
- `npm view` output from 2026-12-03.
- Installed probes: `xstate@5.33.4` graph declarations, `effect@4.2.0` exports, `oxlint@1.96.0 --rules`, and `eslint-plugin-react-hooks@7.1.1` configs.
- https://react.dev/blog/2025/10/07/react-compiler-1
- https://stately.ai/docs/graph
- The READMEs of `@vitejs/plugin-react` 6.3.1 and `@firfi/quint-connect`.
- The decider article linked in section 4.
