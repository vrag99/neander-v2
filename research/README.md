# neander-v2 research: index and working decisions

Status: research phase. Date: 2026-12-03. **The system spec now lives in [`../spec/SYSTEM.md`](../spec/SYSTEM.md) (draft v0.1, 2026-12-08); where it and this file disagree, the spec wins.** The numbers in this file are reported by the research files listed below and have not been measured here, unless the text says so.

## Reports

| File | Topic |
|---|---|
| [t3code.md](t3code.md) | T3 Code practices: Effect, contracts, deciders, outbox, lint rules |
| [opencode.md](opencode.md) | OpenCode v2: runs inside a DO, `WorkspaceDriver`, permissions, generated SDK |
| [opencode-engineering-practice.md](opencode-engineering-practice.md) | How OpenCode keeps its engineering practice: AGENTS.md rules, executable lint, CI, PR governance for AI contributions, flags, specs |
| [neander-baseline.md](neander-baseline.md) | What the MVP proves, its gaps, and what production must keep or drop |
| [external.md](external.md) | Pi and pi-durable, Cloudflare limits, connectivity options, gstack, the Electron kit |
| [verification.md](verification.md) | Verification ladder R0–R9, invariants, Quint |
| [ramp-and-pr-throughput.md](ramp-and-pr-throughput.md) | Ramp Inspect and peer systems, the "PR factory" pipeline |
| [frontend-and-state-machines.md](frontend-and-state-machines.md) | React 19 + Compiler, shadcn, porting the design system, XState and deciders |
| [billing.md](billing.md) | Phase 1 BYOK + Stigg, Phase 2 universal balance ledger |
| [astra-round1.md](astra-round1.md) | Adversarial review by GPT-6.2 Astra |
| [base-and-feature-laws.md](base-and-feature-laws.md) | Base laws vs feature laws: AWS, TigerBeetle, Stripe, DDD, Spec Kit, Kiro, Google, ADRs; how legacy Neander handled laws; mapping to v2 |
| [formal-verification-primer.md](formal-verification-primer.md) | What formal verification is concretely: state machines, model checking, inductive-invariant proofs; runnable example in `../spikes/formal-primer/` |
| [aws-spec-practice.md](aws-spec-practice.md) | How AWS specifies systems (TLA+, P, ShardStore reference models, PObserve) and the mapping to Neander |
| [ai-app-verification.md](ai-app-verification.md) | Verifying AI-generated apps: industry practice, Claude Code/Codex/Kiro/Replit, formal options |
| [verification-at-scale.md](verification-at-scale.md) | How large codebases keep their laws: AWS, MongoDB, CCF, etcd, Datadog FETCh, Elastic, FoundationDB, TigerBeetle, Dropbox, WarpStream; unknown outcomes (Jepsen, Temporal, Stripe, Kubernetes); process containment on macOS vs Linux; ten patterns mapped to Neander |
| [verification-for-publish-and-templates.md](verification-for-publish-and-templates.md) | Plan for applying the todo-next stack (laws, exhaustive model, Quint, simulation with predicted next states, code mutants, log replay) to the template pool, Use Template and Publish in neander_backend |
| [round2/synthesis.md](round2/synthesis.md) | Round 2 (2026-12-08): whiteboard decisions, Fable vs Astra debate on latency, sandboxing, git/deploys, BYOK, invariants |
| [round2/practices/playbook.md](round2/practices/playbook.md) | Engineering playbook distilled from T3 Code and OpenCode by four Sol reports (2026-12-08) |
| [../spikes/latency/](../spikes/latency/) | Timing harness (local workerd; hosted run pending approval) |

## Working architecture

1. **The agent runtime is fixed in place.** There is one session DO per chat, hosting pi-durable through `agents/harness/pi`. Pi owns the chat history; we add no second event log until a specific recovery query needs it.
2. **The execution environment is pluggable.** The session DO calls an `Executor` interface, with one driver per environment:
   - `device`, the npm daemon;
   - `cloud-sandbox`, Containers or the Sandbox SDK;
   - `remote-machine`.

   This matches OpenCode's `WorkspaceDriver` and Pi's `ExecutionEnv` / `RemoteExecutionEnv`. Tools use Pi 1.6 parking tools: dispatch durably, then wait for `harness.signal()`. A pending tool call therefore survives DO eviction, where the MVP's in-memory promise did not.
3. **Device transport.** Both candidate designs dial out from the device, and both are wrapped by the same npm daemon (`neander` CLI) with Google sign-in through a device-code flow.
   - **(b) Outbound WebSocket to a per-device ExecutorDO** is recommended by external.md, and Earendil's `pi-env agent` uses it. A WebSocket the DO accepts can hibernate; one the DO opens cannot.
   - **(a) cloudflared + Access** is the user's stated preference. It means per-device tunnel provisioning, Access setup, a service token, no presence signal, and a cost per tunnel beyond 1,000.
   - The hosted spike decides (Astra: fresh install, restricted networks, credential scope, revocation).
4. **Tool-call semantics.**
   - Call ID = Pi task ID.
   - The device keeps a job journal, so a duplicate delivery returns the stored result.
   - The device acknowledges each result.
   - A lost result becomes an explicit **unknown outcome** given to the model; it is never retried silently.
   - The guarantee is **at most once per call ID**. Exactly-once execution of arbitrary shell commands is impossible.
5. **State machines everywhere.**
   - Server aggregates (Session, Device, ToolCall, Pairing, Ledger) are pure `decide`/`evolve` functions in `packages/domain`, shared by the DOs and the client.
   - UI flows use XState 5 (pin v5; v6 is in beta). Server data reaches the UI through Effect Atom.
   - Each Quint action maps to one command or event, and traces are replayed against both the deciders and the machines.
6. **Stack.**
   - Back end: Effect (as T3, whose `infra/relay` already runs Effect + `@effect/sql-sqlite-do` in DOs), Better Auth with Google, Neon Postgres via Drizzle for cross-user data.
   - Front end: React 19 + React Compiler 1.x, shadcn on Radix, Tailwind v4, with the Neander design tokens ported.
7. **Billing.** Phase 1 is BYOK plus a subscription gated by Stigg entitlements, with usage metered for analytics and limits. Phase 2 is a universal balance: a ledger DO per payer, holds and settlement per model call, Stripe top-ups, and an outbox to Postgres. Our ledger is the only authority for money; neither Stripe nor Stigg can hold funds per model call.

## Verification ladder

R0 types, schemas and lint bans on the clock and randomness → R1 fast-check properties → R2 model-based tests → R3 Quint (simulate on every PR, Apalache nightly) → R4 trace replay plus a seeded eviction simulator → R5 real workerd + Toxiproxy → R6 Stryker → R7 E2E → R8 Dafny or Lean for small kernels only → R9 production trace monitors.

**First release gate:** a crash test with a real runner. Kill it after a harmless append and before its receipt, redeliver the call, and check the file independently.

## PR factory

The pipeline runs: intake → package lease → warm sandbox → build loop with the oracles (tests and specs) locked against agent edits → preview QA → AI judge → CI under 10 min → AI review → code-owner human review → merge queue → gradual deploy → retro. gstack skills map onto these gates.

Human review is the ceiling: roughly 15–25 PRs per reviewer per day.

## Corrections (2026-12-08)

- "pstack" is Lauren Tan's open-source agent skills (Cursor plugin; Claude Code/Codex/Pi port `michael-denyer/pstack-claude`), not Garry Tan's gstack. The PR-factory section's gstack mapping needs redoing.
- The "Electron starter kit by Grogbot" is Dune, Tan's internal Electron framework for Grok Bot. It is not open source.
- The cloudflared hosted run was never executed.
- Round 2 supersedes parts of points 3, 4 and 7 above; see round2/synthesis.md.

## Open decisions

- Device transport, (a) or (b): pending the hosted spike.
- Metronome for enterprise billing: deferred.
