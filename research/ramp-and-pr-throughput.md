# Ramp Inspect, peer systems, and a PR factory for neander-v2

Researched 2026-12-03. This report does not repeat `verification.md`, which covers the R0–R9 ladder, protected oracles, and holdout tests, or `opencode.md` and `t3code.md`. No earlier report covers gstack.

## 1. Ramp Inspect (verified)

**Name and stack.** Inspect is real, and it is built on Modal sandboxes running OpenCode. Its control plane is Cloudflare Durable Objects with SQLite per session, plus the Cloudflare Agents SDK using WebSocket hibernation. That control plane is the same shape as neander-v2. Ramp's own post, "Why we built our background agent" (https://builders.ramp.com/post/why-we-built-our-background-agent), is undated but was covered by InfoQ on 2026-01-23 (https://www.infoq.com/news/2026/01/ramp-coding-agent-platform). Ramp chose OpenCode for being server-first, its typed SDK, its plugins, and being open source and model-agnostic. Sources for the rest of this section:
- Modal case study, 2026-02-19: https://modal.com/blog/how-ramp-built-a-full-context-background-coding-agent-on-modal
- Pragmatic Engineer, 2026-08-25, partly paywalled: https://newsletter.pragmaticengineer.com/p/why-ramp-built-inspect

**Architecture and spin-up**
- **Sandbox:** one Modal VM per session, running Postgres, Redis, Temporal, RabbitMQ, VS Code server, a web terminal, and VNC with Chromium.
- **Images:** one image per repo, rebuilt **every 30 min** (clone, dependencies, setup, build). Each build is snapshotted, so a session is at most 30 min stale. Snapshots are diffs from the base image.
- **Fast start:**
  - Warm a sandbox **as soon as the user starts typing**.
  - Keep **warm pools for high-volume repos**, expiring them when a new image lands.
  - Let the agent **read before git sync finishes**; edits are blocked until sync completes by an OpenCode `tool.execute.before` plugin.
  - Run the app and test suite once at build time to fill caches.
- **Startup numbers:** Modal says sessions start "in a few seconds". Pragmatic Engineer says a fully provisioned dev environment is ready in **under 5 s**.
- **Follow-ups:** a snapshot is taken when the agent finishes and restored if a follow-up arrives after the sandbox exits. Follow-up prompts are **queued, not injected mid-run**, and there is a stop button.
- **Child sessions:** tools spawn and read sessions, used to split work into smaller PRs.
- **Concurrency:** Ramp says "no limit"; Modal says "hundreds of concurrent sessions".

**Clients**
- **Slack:** a repo classifier (GPT 5.2, no reasoning), Block Kit progress, voice.
- **Web (desktop and mobile):** code-server, a streamed desktop, and a stats page (merged PRs; "humans prompting" in the last 5 min).
- **Chrome extension:** sends DOM and React trees, not screenshots. v1 was a local-setup extension with low adoption; v2 (**November 2025**) moved to remote sandboxes.

**Self-verification.** Backend: run tests, read Sentry and Datadog telemetry, query LaunchDarkly flags. Frontend: drive Chromium, attach **before/after screenshots to the PR description**, offer live previews. CI is Buildkite; agents also get a sanitized read-only production DB replica (https://software-factories.port.io/companies/ramp). Agents built on Inspect include **ReviewBuddy** (per-team code review) and **Testo** (browser QA that writes Playwright tests). Port.io says a separate model first-pass reviews every PR; unconfirmed in Ramp's text.

**Share of merged PRs.** Inspect wrote:
- **about 30%** of merged frontend and backend PRs a "couple months" after launch (Ramp post);
- **"over half" or "roughly half"** (Modal, 2026-02-19);
- **about 60% by January 2026 and 75% by May 2026** (Pragmatic Engineer). Linear's case study also says "three of every four" (https://linear.app/customers/ramp).

The sources disagree on dates, so treat the 30% → 50–60% → 75% path as approximate.

**Other numbers.** More than 80% of Inspect's code is written in Inspect (about 90% of its repo's PRs). It passed **1M sessions** in July 2026, has **5.5 owners**, more than **150 contributors**, and more than **200 agents** built on it. Linear: the bottleneck "moved from writing code to reviewing it".

**Multiplayer.** Several people can work in one session, and each code-changing prompt is attributed to its author. Sessions are **public with no opt-out**; Ramp credits that visibility for the tool's spread.

**What Ramp chose not to build or allow**
- No mid-run prompt injection; no private sessions; no forced adoption; no Chrome Web Store.
- No GitHub-App-opened PRs: PRs use the **user's** token, so the prompter cannot approve "their own" bot PR. Clones use per-clone installation tokens.
- **Laminar** (decided around May 2026, published 2026-10-20, https://builders.ramp.com/post/building-laminar) now separates sessions from sandboxes and keeps credentials outside the sandbox.
- **Not found:** an explicit "won't build" list, warm-pool sizes, preview-environment details, or merge-queue practice.
- **Open-Inspect** (MIT, https://github.com/ColeMurray/background-agents) is a clone: DO per session plus Modal, Daytona, E2B, or Vercel sandboxes, with OpenCode or the Claude Agent SDK. It is close to a reference implementation for neander-v2's cloud executor.

## 2. Comparable systems

| System | Start and lifecycle | Verification gates | Review and merge, volume |
|---|---|---|---|
| **Stripe Minions** ([Part 1, 2026-02-09](https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents); [Part 2, 2026-02-19](https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents-part-2)) | goose fork. EC2 devboxes from a **warm pool, ready in 10 s** (clones, Bazel and type caches pre-warmed). Disposable; no prod data, no egress. | "Blueprints" mix deterministic nodes (lint, push) and agent nodes. Lint **<5 s**; **at most 2 CI rounds** over **3M+ tests**, then a human. About 500 MCP tools, curated subset per run. | **1,000 → 1,300+ merged PRs a week**, all human-reviewed. |
| **Spotify Honk** ([Part 3, 2025-12-09](https://engineering.atspotify.com/2025/12/feedback-loops-background-coding-agents-part-3); [2026-06-03](https://engineering.atspotify.com/2026/6/code-with-claude-coding-is-no-longer-the-constraint)) | Claude Agent SDK in locked-down K8s pods; infrastructure, not the agent, pushes. | Verifiers via a **stop hook**: fail means no PR. **LLM judge vetoes about 25%** (half recover); top catch is scope creep, including **disabling flaky tests**. | 1,500+ PRs by November 2025; Fleetshift **2.5M** PRs, mostly **auto-merged**; PRs up **76%**. |
| **Shopify River** ([2026-05-28](https://shopify.engineering/under-the-river)) | Durable session, Postgres event log, ephemeral cells; sandboxes "sometimes warm, often fresh". | Tests; separate PR-review agent. | **1 in 8** merged PRs; **3,536** merged, **59,918** sessions in 30 days; median session **19 min**. **Merge queues "load-bearing"**; CI scaled **10×**. |
| **Cognition Devin** ([2026-02-27](https://cognition.com/blog/how-cognition-uses-devin-to-build-devin)) | Not published. | Devin Review on every PR; autofix loop until CI is green; regression test per bug fix. | **659 merged in one week** (2025 best: 154). Small isolated sessions. |
| **Coinbase** | Forge and Mux; primary post returned 403. | Not published. | Secondary ([rywalker](https://rywalker.com/research/coinbase-forge)): Mux **5,068 merged PRs a month**; power users **39.6 vs 11.4** per engineer per month. |
| **Factory** ([docs](https://docs.factory.ai/software-factory/code-review-ci)) | Not published. | Review droid: path-scoped triggers, depth modes, comment caps. | Not published. |
| **Cloudflare internal** ([2026-04-20](https://blog.cloudflare.com/internal-ai-engineering-stack/)) | Background agents "next". | OpenCode **AI review on 100% of MRs**, risk-tiered (trivial, lite, full). | MRs per week about **5,600 → 8,700+**. |

**Cloudflare primitives that matter for neander-v2**
- **Sandbox SDK** (GA): container snapshots (beta) cover the root filesystem only and expire after **30 days**. The documented idle pattern snapshots and stops after **10 min** idle and checkpoints every **15 min** (https://developers.cloudflare.com/sandbox/files/save-a-sandbox-automatically/, updated 2026-10-22). No published cold-start number.
- **Worker Previews** (2026-09-22, https://blog.cloudflare.com/worker-previews/): `wrangler preview` gives each **branch** its own URL, config, observability, and **isolated DO namespace and Container app**, a good fit for a DO-heavy system. Limits: service bindings still reach production, Queues cannot be consumed, and 100–500 previews per Worker.
- Old preview URLs are now **Version URLs** and are **not generated for Workers with DOs** (https://developers.cloudflare.com/workers/configuration/previews/).

## 3. Practices for merging many agent PRs coherently

- **Merge queue.** GitHub's queue: build concurrency 1–100, min/max group size, wait time, "only merge non-failing PRs"; CI must trigger on `merge_group` (https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue). Re-running checks on *PR + main + earlier entries* is the main defense against semantic conflicts git cannot see. **Trunk** adds **parallel queues keyed by impacted targets** (Nx or Bazel) and flaky-test quarantine (https://docs.trunk.io/merge-queue/optimizations/parallel-queues). **Graphite** (Cursor since December 2025, https://graphite.com/blog/graphite-joins-cursor) is stack-aware. Start with GitHub's; switch to Trunk parallel mode if queue wait exceeds about 30 min.
- **Small PRs and stacks.** GitHub-native stacked PRs (`gh stack`, public preview) auto-rebase the rest of a stack after a merge and support merge queues (https://docs.github.com/en/pull-requests/reference/stacked-pull-requests). Use child sessions, as Ramp does, to split work into stacks. Aim for about 300 changed lines or fewer, excluding generated code.
- **Required checks and flakes.** Keep the PR tier under 10 min. Cap automatic CI-fix rounds at 2, as Stripe does. A flaky test is auto-ticketed and moved to a quarantine list that is **CODEOWNERS-protected and cannot be edited by agents**. Quarantined tests still run and report.
- **Ownership.** `CODEOWNERS` per package, enforced by a ruleset with "Require review from Code Owners". A package is the unit of agent leasing.
- **Protecting tests and specs.** Three layers: (1) a Pi `tool.execute.before`-style hook denies writes to protected globs (Ramp's mechanism, repurposed); (2) a **push ruleset "Restrict file paths"** blocks the agent's GitHub App from pushing to `specs/**`, `quint/**`, `tests/oracles/**`, `.github/**`, and `CODEOWNERS`, with humans on the bypass list (GA; path exceptions in preview since 2026-08-25, https://github.blog/changelog/2026-08-25-push-rules-in-rulesets-now-support-path-exceptions; private repos need Team or Enterprise); (3) a Spotify-style judge flags deleted or weakened assertions.
- **AI review as a gate.** Blocking only for Critical findings, advisory otherwise. Human approval stays required, as at Stripe. Auto-merge only a narrow, path-defined low-risk tier (Spotify Fleetshift style): docs, lockfile patch bumps, agent-added tests.
- **Previews and flags.** A Worker Preview per branch, with Playwright and screenshots against it. Risky behavior ships dark behind flags and rolls out by gradual deployment of Worker versions.
- **Main always green.** The merge queue is the only path to main; a failed post-merge canary auto-reverts.
- **Avoiding semantic conflicts.** The scheduler **leases** hotspots (protocol schemas, DO SQLite migrations, `pnpm-lock.yaml`, shared config, event schema): one in-flight PR each. Generated files are regenerated in CI. Agents rebase and re-run fast checks before marking ready. Migrations are append-only and numbered at queue time.

## 4. gstack mapping

gstack is at v1.106.4.0, published 2026-12-02 (https://github.com/garrytan/gstack). `/ship` is now **`/gstack-ship`**, and `/investigate` and `/cso` were removed.

| Gate | gstack skill | Role |
|---|---|---|
| Intake, M/L tasks | `/office-hours`, `/autoplan` (runs `/plan-ceo-review`, `/plan-design-review`, and `/plan-eng-review`) | Challenges scope and writes a design doc, acceptance criteria, and a test plan; a human approves it. |
| Edit scope | `/careful`, `/freeze`, `/guard` | Advisory edit locks that mirror the package lease. |
| Inner loop | `/build-check` | Typecheck, lint, build, and affected tests until green. |
| Self-QA | `/qa` (`/browse`) | Reproduces bugs on the Worker Preview, fixes them, adds a regression test, re-verifies. |
| Pre-PR review | `/review` | Second-model diff review. |
| PR open | `/gstack-ship` | Tests, review panel, docs check; the PR body records the evidence. |
| Land and deploy | `/land-and-deploy`, `/canary` | Merges the PR, waits for CI and deploy, then checks production health. |
| Post | `/document-release`, weekly `/retro` | Release docs and the weekly retrospective. |

Caveat: skill results are **agent self-reports**. Load them as Pi skills to shape behavior, but pass/fail comes only from CI and the queue (signed evidence, per `verification.md`). `/land-and-deploy` must enqueue, never merge directly.

## 5. The neander-v2 PR factory

| # | Gate | Tool | Target time |
|---|---|---|---|
| G0 | **Intake.** Slack, Linear, or web feeds a task card with acceptance criteria, target package(s), and size (S/M/L). L tasks are split into a stack. | Pi DO + classifier; `/autoplan` for M/L; a human approves the plan for M/L. | S: 0 min; M/L: about 5 min of human time |
| G1 | **Lease.** Package lease plus hotspot lease; the task waits if a lease is held. | Scheduler DO (one per repo) | <1 s |
| G2 | **Executor.** Warm sandbox from an image rebuilt every 30 min, or a device-daemon worktree. Warm on intake. | Cloudflare Sandbox snapshot, or the daemon over Tunnel | **≤10 s** to first tool call (Stripe 10 s, Ramp <5 s) |
| G3 | **Build loop.** Write-deny hook on oracles; fast checks. | Pi hook; tsc, eslint, and affected vitest; `/build-check` | Checks ≤60 s per iteration; median session 20–40 min (Shopify median 19) |
| G4 | **Self-verify.** Branch preview plus browser checks; screenshots and traces attached. | `wrangler preview`; Playwright; Workers Observability; `/qa` | ≤5 min |
| G5 | **Pre-PR judge.** Diff vs. task scope, removed assertions, and the `/review` second model. If vetoed, the agent gets one retry, then the task goes to a human. | Judge model (Spotify pattern) | ≤2 min; expect about 25% vetoes |
| G6 | **PR CI.** Required checks R0–R2 plus R5 on touched paths; at most 2 autofix rounds. | GitHub Actions on `pull_request` and `merge_group` | ≤10 min |
| G7 | **AI review.** Risk tiering (trivial, lite, full); Critical findings block. | OpenCode-based reviewer (Cloudflare pattern) or Graphite or Devin Review | ≤5 min |
| G8 | **Human review.** CODEOWNERS approval, supported by evidence (screenshots, preview link, check record). The PR author is the agent App or the prompter, and the approver must be a different person. | GitHub rulesets | SLA ≤4 working hours; 3–8 min of reading per S PR |
| G9 | **Merge queue.** Re-run full R5 and R7 on the combined state; groups of 3–5, concurrency 3; failures bisected and ejected to the agent. | GitHub merge queue (Trunk later) | ≤20 min |
| G10 | **Deploy.** `wrangler versions upload`, 10% for 10 min against SLOs, then 100%; auto-rollback and revert. | Workers Builds, gradual deployments, `/canary` | ≤20 min |
| G11 | **Learn.** Merged per day, reverts, veto rate, AI-review precision, flakes, queue wait. | `/retro` + stats page | Weekly |

**End to end:** intake to merged is **2–5 h**, almost all of it waiting for human review. Machine time is about 60–90 min.

### Throughput and the human bottleneck

- **Infrastructure is not the limit.** Ramp, Stripe, and Shopify run hundreds of concurrent sessions; a queue with 3 groups of 4 at 20 min merges about 36 PRs an hour.
- **Waste is real.** Devin merges about 67%; Spotify's judge vetoes about 25%. Plan on **1.5 launched tasks per merged PR**.
- **Human review is the ceiling.** Small PRs with good evidence take about 5 min; 2 focused hours a day gives **15–25 PRs per reviewer per day**.
- **Realistic targets:** months 1–2 with one or two reviewers, **15–30 merged PRs a day**; a path-defined auto-merge tier adds 30–50%; 3–4 reviewers, **50–80 a day**. (Coinbase power users: about 40 merged PRs per engineer per month.)
- **Hotspot leases throttle before review does** when work clusters in `protocol/` or DO migrations; decompose those packages.
- **Stretch reviewers** (Ramp, Stripe): evidence-first PR bodies, screenshots plus preview link, tight size limits, ignore AI nits, and nothing that failed the judge or a second CI round reaches a human.
