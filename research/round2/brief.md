# Round 2 debate brief (2026-12-08)

Neander is an AI coding-agent product. We are rewriting its backend from scratch as neander-v2: TypeScript, Cloudflare first, the Pi agent runtime (`@earendil-works/pi-durable` 1.6) running in Durable Objects, tools executed on a user's device or a cloud sandbox.

Read first (all local, read-only):
- `/Users/garv/code/rewrite/neander-v2/research/README.md`: index and working architecture from round 1.
- `/Users/garv/code/rewrite/neander-v2/research/astra-round1.md`: round 1 adversarial review.
- `/Users/garv/code/rewrite/neander-v2/spikes/latency/RESULTS.md`: measured local and hosted latency, failure-injection results.
- `/Users/garv/code/rewrite/neander-v2/research/billing.md`, `verification.md`, `external.md`, `neander-baseline.md` as needed.
- Pi docs: `/Users/garv/code/rewrite/neander-v2/spikes/latency/node_modules/@earendil-works/pi-durable/README.md` (see `env`, `ExecutionEnv`, Code Mode, example 28 sandbox-per-conversation).
- Production code: `/Users/garv/code/neander_backend` (Python backend, Python device sidecar, Electron app).
- `/Users/garv/code/rewrite/neander-v2/research/round2/facts.md`: facts gathered for this round.

## Decisions the user made (constraints, not up for debate)

1. Web app first, agent runtime in Cloudflare DOs. A desktop app comes later.
2. Billing is deferred. v1 = BYOK (Anthropic keys, OpenRouter keys) plus bring-your-own subscription (Codex / ChatGPT sign-in). The architecture must later allow our own model gateway, purchasable credits, and monthly credits bundled with paid plans (Stripe + Stigg).
3. We offer hosted git, like "neander git" in neander_backend, this time on GitLab.
4. Starter templates are Next.js, and the product builds Next.js "clones". Vercel would be fastest for greenfield deploys. Brownfield hosting is open.
5. Device sandboxing is required. The mechanism is open.
6. Engineering practice follows Lauren Tan's (SpaceXSI, Grok Bot) approach: pstack skills (her open-source Cursor skills, ported to Claude Code/Codex/Pi as `michael-denyer/pstack-claude`), and the Dune ordering: codebase design first, then deterministic checks (types, lint, dependency-graph rules, tests), then runtime and formal verification, and text rules last. Recurring agent mistakes become executable checks. Her team ships ~11,000 agent PRs/month at ~0.5% reverts; they used TLA+ for cross-device notifications and Lean for one small library.
7. Stack: TypeScript, Effect, TanStack Router, React 19 + Compiler, shadcn, state machines.

## Questions to debate

**Q1. Where does the agent runtime run, given that new-chat latency is the table-stakes operation?**
The user: "if our agent runtime always lives on CF workers, we have to see what's the latency for creating a new chat and getting started with it, because this shall be the table-stakes operation. For the web app we could keep it worker-centric, but eventually we shall go for a desktop app as well so we can use the Pi runtime locally too."
Measured (hosted, India client routed to Marseille colo, scripted instant model): edge RTT floor 138 ms; new ChatDO + Harness.open to first byte 523 ms p50; new chat to turn complete 492 ms p50; warm chat turn 210 ms; first request after deploy 848 ms (n=1); each tool call ~205 ms. Not measured: real LLM TTFT from a DO, `locationHint` placement, India routed to a nearby colo.
Debate: what the latency budget should be and what dominates it; whether a DO-hosted runtime can meet it (pre-warming, pre-created DOs, optimistic UI, placement); whether to design one runtime that runs both in a DO and locally on a desktop (pi-durable runs on Node too), and what that costs now; what single experiment decides it.

**Q2. Device sandboxing.** Pi gives the `ExecutionEnv` seam (per-conversation env with an `id`), `NodeExecutionEnv`, pi-env's `LocalExecutionEnv`/`RemoteExecutionEnv`, and a QuickJS sandbox for Code Mode scripts only. It gives no OS-level sandbox for shell commands. Options: macOS Seatbelt (`sandbox-exec`, as Codex CLI and Claude Code do), Linux bubblewrap/Landlock, a container or microVM per workspace on the device, a command allowlist with approvals, or none on the device and push risky work to cloud sandboxes. What should v1 ship, on by default or not, and how does it interact with the at-most-once tool-call journal?

**Q3. Hosted git on GitLab, and deploys.** GitLab (self-managed? gitlab.com groups?) as the hosted remote for cloud and device workspaces: credentials scoped per workspace, how sandboxes and devices push and pull, GitHub import/export. Deploys: Vercel for greenfield Next.js (who owns the Vercel account and project, how cost is passed through), versus Cloudflare (OpenNext/Workers) for consistency, versus BYO hosting for brownfield. What to build first.

**Q4. Model access now, gateway later.** v1: BYOK Anthropic + OpenRouter, and ChatGPT/Codex sign-in as a subscription credential. Later: our gateway plus a credits ledger. Which seams must exist on day one so that adding the gateway and credits doesn't force a rewrite (a payer abstraction per model call, usage metering, holds)? What legal or ToS risk does using a user's ChatGPT/Codex subscription from our servers carry, and does it force that path to run on the user's device instead of in a DO?

**Q5. Invariants and formal verification from day one, and how pstack keeps them alive.** The user doesn't know how formal verification wires in, or how pstack helps maintain it as the codebase grows. Propose the first 5 to 10 invariants worth stating (tool-call outcomes and retry authority, workspace single writer, credential scoping, billing later), which to state in Quint/TLA+ versus enforce as types, lint, dependency-graph rules, property tests or runtime monitors, and the concrete loop that keeps specs and code from drifting as agents land many PRs a day (who updates a spec, what fails CI, which pstack skills fit where). Be honest about what formal methods cannot cover.

Out of scope: the red-marker items on the whiteboard (coverage percentages, dependency graph with test counts, smoke-test coverage, Codex choosing flows). They were not discussed.
