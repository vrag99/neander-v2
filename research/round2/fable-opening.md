# Fable opening, round 2 (2026-12-08)

Checked today: spike numbers in `spikes/latency/RESULTS.md`, production code at the cited lines, OpenAI's Sign in with ChatGPT terms (fetched). Cloudflare and GitLab docs were read as search summaries only. "Unverified" means not checked.

## Q1. Where the runtime runs

**Recommendation.** Keep Pi in a DO for the web app, and make new-chat a warm operation: keep one pre-opened spare ChatDO per signed-in user and render the user's message optimistically. Build no desktop host now, but keep the session core free of DO APIs so a Node host is a second adapter, not a port.

**Why.**
- Of the 492 ms new-chat p50, 138 ms is the India-to-Marseille floor, about 275 ms is DO creation (447.7 vs 172.3 ms first byte) and about 75 ms is `Harness.open` (RESULTS.md hosted table). A warm chat turn is 210 ms. Pre-creating the DO removes most of the 350 ms we control.
- None of this includes a real model. Provider time-to-first-token and DO-to-provider RTT probably dominate, and both are unmeasured (facts.md "Spike status").
- The 205 ms per tool call hurts more than new-chat: a 10-tool turn took 2,273 ms with an instant model. Device-to-DO distance dominates it, which `locationHint` addresses. Hints are best-effort and apply only at first `get()`, another reason to pre-create with one (Cloudflare docs; `apac` only, nothing India-specific).
- A Node host is cheap later: pi-durable ships `openNodeSqliteStorage` and `NodeExecutionEnv` (README 120-122, 536-541). The cost now is one dependency rule.

**Budget.** User message visible under 100 ms (client only). First token at most 300 ms p50 and 600 ms p95 slower than the same model called directly from the same client.

**Confidence: medium.** The deciding experiment: from India and a US client, real Anthropic and OpenAI streaming calls from a ChatDO, cold versus pre-created, across `apac`, `weur`, `enam`, against a direct call. If the pre-created DO misses the budget in its best placement, the local runtime moves up.

**First two weeks.** Run that experiment (two days). Build the spare-DO pool and optimistic submit. Add the import rule: `packages/session-core` may not import `cloudflare:*`. **Defer:** the Node/desktop host.

## Q2. Device sandboxing

**Recommendation.** Ship an OS sandbox on by default: Seatbelt on macOS, bubblewrap on Linux, and no unsandboxed fallback. Windows without WSL2 gets cloud sandboxes only in v1. Implement it as a wrapper `ExecutionEnv` in the daemon, so every Pi built-in tool passes through it.

**Why.**
- Production already runs deny-default Seatbelt, but it grants read on `~/.ssh` (`macos.sb.tmpl:59`) and all network (`:69`), and Linux and Windows silently run unsandboxed (`sandbox.py:107`). v2 drops the `~/.ssh` read and gives git credentials only through the broker helper.
- Pi provides the seam and nothing else (README 536-545; QuickJS covers Code Mode only).
- Containers or microVMs on a user's laptop add install friction an npm daemon cannot afford. Keep network open by default (`npm install` needs it) and say plainly that the sandbox protects the machine outside the workspace, not the workspace's contents.

**Journal interaction.**
1. The journal and daemon state live outside every sandbox-writable path.
2. The claim record stores call ID, argument digest and sandbox-profile digest before launch.
3. A pre-launch refusal is a definite "not executed". A denial mid-command is an ordinary failure with possible partial effects.
4. An approval that widens the profile creates a new call ID. The same ID is never re-run under a wider profile.
5. The sandbox confines the one unclosed hole, B2 (crash after effect, before journal: duplicated 10/10, RESULTS.md T6), to the workspace.

**Confidence: high** on macOS and Linux, **medium** on network-open. I would change my mind if common Next.js toolchains fail under the tightened profile, or bubblewrap is unavailable on many target Linux machines.

**First two weeks.** `SandboxedExecutionEnv` for macOS with production's profile minus `~/.ssh`; `registerEnvConformance()` plus a Next.js install, build and test inside it; escape tests (write outside workspace, read `~/.ssh`, write the journal) in CI. **Defer:** Linux bwrap (weeks three to four), network allowlists, Windows.

## Q3. Hosted git and deploys

**Recommendation.** Self-managed GitLab CE behind a port of the existing forge proxy, keeping its contract: short-lived JWTs through a credential helper, no PATs or SSH keys on devices or in sandboxes. Deploy greenfield Next.js to Vercel in a Neander-owned team with one Vercel project per Neander project, limited by count. Brownfield is BYO hosting, deferred.

**Why.**
- Production's contract is already provider-neutral: JWT with TTL at most 300 s, scopes `read`/`write`/`pr:*` (`forge_proxy/tokens.py:37-49`), helper blanked for the agent's shell, push pinned against remote-URL tampering (`project-git.ts:447-475`). Swapping Forgejo for GitLab changes the proxy's backend only.
- On gitlab.com, project and group access tokens need Premium or Ultimate; self-managed has them on every tier (GitLab docs, search summary). Self-managed needs a heavier VM than Forgejo did; I have not sized it.
- Production does not meter deploys; plans cap `deployed_sites` (facts.md). Keep that for v1 rather than build cost pass-through before billing exists.
- Production appears never to delete repos on user or project deletion (facts.md); v2 should.

**Unverified.** Whether Vercel's terms and Platforms pricing let us host customers' apps in our team at acceptable cost, and whether its Git integration supports self-managed GitLab. Assume deploys by API upload from a sandbox.

**Confidence: medium** on GitLab self-managed, **low-medium** on Vercel until terms are read. If Vercel requires an Enterprise contract, greenfield moves to OpenNext on Workers behind the same interface.

**First two weeks.** Provisioning state machine (`PENDING → READY | FAILED`) against a GitLab instance, the proxy as a Worker, the credential helper in the daemon, one push each from a device and a cloud sandbox, deletion on project delete. A `DeployTarget` interface with production's status machine and one Vercel implementation for the starter template. **Defer:** GitHub import/export beyond clone-in, PR features, custom domains, brownfield, OpenNext.

## Q4. Model access now, gateway later

**Recommendation.** Day-one seams: a per-turn locked `Payer`, a `ModelRoute` that names credential and where the HTTP call is made (DO or device), and a metering wrapper around the pi-ai provider with `admit` and `settle` calls that are no-ops for BYOK. ChatGPT/Codex subscription calls must be made from the user's device with tokens stored on the device. They cannot run from our DO.

**Why.**
- OpenAI's Sign in with ChatGPT terms (effective 2026-11-04, https://openai.com/policies/sign-in-with-chatgpt-terms/): "Requests must originate from the user's local runtime or a remote runtime only that user controls" (3.1); "Any persistent storage of Authentication Tokens must be local and under the user's control, not in a remote or managed environment" (1); users must be able to use their plan "without paying you or upgrading to a paid version of your application" (3.1). A DO holding refresh tokens fails the first two. The third means subscription use cannot sit behind our paid plan.
- Production keeps this credential on the device (`frontend/src/electron/codex-oauth/credential-store.ts`). pi-ai's Codex login uses the Codex CLI's client ID (`pi-ai/dist/auth/oauth/openai-codex.js:18`); whether a third party may use that flow is unverified.
- pi-ai accepts a per-request `fetch` (`types.d.ts:58`), so the DO can keep the loop and route the model call over the device socket. WebSocket transports ignore `fetch` (billing.md), so the Codex provider must use HTTP. That a DO-orchestrated, device-executed request "originates from the user's local runtime" is my reading, not OpenAI's.
- Production resolves the payer in one function (`payer_policy.py:9-18`). With `admit`/`settle` and an idempotent usage event keyed by Pi generation task ID in place, the ledger becomes an implementation swap.

**Consequence.** Web users without the daemon get BYOK only.

**Confidence: high** that server-side subscription tokens are out, **medium** that the device-relay shape is acceptable. A written answer from OpenAI could change either.

**First two weeks.** BYOK Anthropic and OpenRouter with keys sealed per user (AES-GCM, AAD of purpose and user ID, as `cloud_credentials/vault.py`); the provider wrapper writing usage events; payer locked per turn. Spike the device-relayed `fetch`. **Defer:** ledger, holds, Stripe, Stigg, gateway, and shipping Codex sign-in until OpenAI answers.

## Q5. Invariants, formal verification, and pstack

**Recommendation.** State eight invariants now, model only three in Quint, and enforce the rest with types, lint, dependency rules and property tests. Drift is prevented mechanically: each Quint action maps to one pure decider transition, CI replays model traces through the real deciders, and every invariant has a mutant that must fail.

| # | Invariant | Mechanism |
|---|---|---|
| 1 | No recovery path silently authorizes a second launch of a call ID | Quint + crash-injection test on the real daemon |
| 2 | A call settles once: ok, error, cancelled or unknown; unknown blocks re-issue until reconciled | Quint + decider property tests |
| 3 | One writer per workspace; epochs monotonic across eviction | Quint |
| 4 | Revocation fence precedes any later dispatch or result | Decider model-based test (fast-check) |
| 5 | A credential is scoped to one workspace and one purpose; the agent's shell never sees it | Branded types + sandbox escape tests |
| 6 | Journal is unwritable from inside the sandbox | Runtime escape test in CI |
| 7 | `session-core` and `domain` import no platform APIs; no clock or randomness outside injected services | Dependency-graph rule + lint |
| 8 | One usage event per model call, payer fixed for the turn | Idempotency key type + property test |

**Why.** Invariants 1 to 3 are where the spike found real failures (T6 A, D, E duplicated 10/10 under `fail`; B2 still open). The MVP's bounded model passed while the code could duplicate (astra-round1.md, section C), so a spec without trace replay against code proves little.

**The loop.** A PR touching `protocol/` or a decider must touch the mapped spec or state why not; an unmapped action or event fails CI. `quint run` and trace replay on every PR; Apalache nightly. Agents may draft spec changes; invariants are CODEOWNERS-protected. pstack fits in three places: `architect` before boundary-crossing changes, `create-formal-verification-skill` to turn each modeled invariant into a re-runnable project skill, `interrogate` at review. A repeated agent mistake becomes a lint or dependency rule. I read only pstack's README, not each skill.

**What it cannot cover.** Arbitrary shell side effects (B2), Cloudflare's real behavior on deploys and hibernation, sandbox profile correctness, model behavior, and anything the spec's assumptions omit.

**Confidence: medium-high.** If trace replay costs over a day a week to keep green, keep Quint for 1 and 2 only.

**First two weeks.** ToolCall and Workspace deciders; Quint for 1 to 3 with mutants; trace replay in CI; checks 6 and 7. **Defer:** Lean or Dafny, the whole-system simulator, production trace monitors.

## Three decisions for this week

1. **Accept that ChatGPT/Codex subscription requires the device daemon and cannot be paywalled,** and write to OpenAI about the relay shape and the sign-in flow.
2. **Approve the real-LLM placement experiment and its pass line** (300 ms p50 overhead with a pre-created DO).
3. **Choose self-managed GitLab plus the ported proxy contract, and ask Vercel for platform terms.** The Vercel answer decides whether OpenNext becomes plan A.
