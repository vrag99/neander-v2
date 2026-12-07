# Round 2 synthesis: Fable vs Astra (2026-12-08)

Inputs: [brief](brief.md), [facts](facts.md), openings ([Fable](fable-opening.md), [Astra](astra-opening.md)), rebuttals ([Fable](fable-rebuttal.md), [Astra](astra-rebuttal.md)). Nothing below has been run; every experiment is proposed.

Corrections from this round: "pstack" is Lauren Tan's open-source agent skills, not Garry Tan's gstack, so the round-1 PR-factory mapping needs redoing. "Rune" on the whiteboard is Dune, Tan's internal Electron framework, which is not open source. The cloudflared hosted run never happened.

## Where they converged

**Q1, new-chat latency.**
- The design: the browser shows the prompt immediately as *pending*, creates the chat together with its first prompt in one idempotent request, and marks the prompt accepted only on a durable receipt from Pi. No spare DO pool by default.
- The right metric is submit → first rendered model text, measured as overhead against the same model called directly. The spike's "first agent event" doesn't measure that.
- Keep `session-core` free of `cloudflare:*` imports, so a local Node host later is a second adapter, not a port. pi-durable already ships Node storage and `NodeExecutionEnv`.
- The stronger reason for a local runtime is tool calls, not new-chat: ~205 ms per call hosted, so 2.3 s for 10 sequential calls.

**Q2, device sandbox.**
- Seatbelt on by default on macOS, applied as a wrapper `ExecutionEnv` in the daemon so every Pi tool goes through it.
- Drop production's `~/.ssh` read and SSH-agent socket grants. Git goes through the credential broker outside the sandbox.
- Direct outbound network is denied. Loopback is allowed, so `next dev` works. Dependencies come through a daemon-owned allowlist proxy.
- The journal is unwritable from inside the sandbox. The claim records the call ID, argument digest and profile digest. Widening the profile means a new call ID, and earlier unknowns are reconciled first.
- Linux bubblewrap comes later. Windows gets cloud sandboxes only.

**Q3, git.**
- GitLab.com Premium behind a port of production's forge proxy: JWTs of 300 s or less, the credential helper, pinned push, no PATs or SSH keys. Self-managed GitLab CE is the fallback.
- Publishing is a separate authority from git write: deploy a chosen SHA by upload.
- Delete the repo and revoke credentials when a project is deleted. Production doesn't do this today.

**Q4, models.**
- v1 ships BYOK Anthropic + OpenRouter only.
- ChatGPT/Codex sign-in is gated. OpenAI's SIWC terms require tokens stored locally under the user's control, requests from a runtime only the user controls, and no paywall in front of plan use (verified directly). OpenAI's developer docs cover open-source, locally hosted apps; paid or hosted apps go through an interest form.
- Reusing pi-ai's Codex CLI client ID is out, because the terms forbid impersonating another application.
- Day-one seams:
  - the payer is locked per turn;
  - a `ModelRoute` names the credential and where the call is made (DO or device);
  - usage and future holds are keyed per attempt, by (generation task ID, attempt), because Pi retries after a host restart.

**Q5, invariants.** Nine invariants. Five go in one Quint model with two chats, one workspace, two runner epochs, a lost receipt and a surviving child process:
1. A mutation ID launches at most once, with fixed arguments.
2. An **unknown outcome blocks all mutations on the workspace, across chats, including fresh IDs.** This closes the T6-E duplicate.
3. One process tree mutates a workspace at a time. Epoch fencing alone isn't enough, because a child of the old process can keep writing.
4. Results are bound to their call and epoch, and terminal receipts are immutable.
5. Every unknown is eventually reconcilable (liveness). There's an automatic pre/postimage check before the user is asked.

The other four are enforced by types, lint, import rules and escape tests:

6. Grants are scoped to their repo and operation.
7. Only the broker resolves raw keys.
8. The journal is unwritable from the sandbox, and the core is free of platform APIs.
9. A revoked device gets no new dispatches; external funding never debits Neander credits.

## Still split (needs the user)

| | Fable | Astra |
|---|---|---|
| Vercel team owner for greenfield (**decided by the user, 2026-12-08: Neander's own Vercel team**) | Neander-owned, capped by project count: fastest first publish. Customer-owned as fallback. | Customer-owned: a count cap can't bound traffic and compute charges, and the customer controls publication. |
| Spare pre-created DO | Build it if the cold arm misses a relative gate. | Build it only if it cuts p95 first-text by ≥ 200 ms, including spares idle for 30 minutes and two tabs racing. |
| Absolute vs relative latency gates | Relative to a direct provider call. | Originally absolute (750 ms to receipt, 2 s to text); later adopted Fable's direct-provider baseline. |

## How formal verification wires in (the user's question)

1. **Spec next to code.** `specs/workspace.qnt` models the protocol. Each Quint action maps one-to-one to a transition in the pure decider (`packages/domain`).
2. **CI on every protocol PR:**
   - `quint run` (random simulation);
   - replay of model traces through the real deciders;
   - one crash fixture against the real runner (kill after the effect, before the receipt; check the file independently);
   - a mutant per invariant that must fail, for example moving the durable claim after the append.
   - An unmapped action or event fails CI. Apalache model-checks nightly.
3. **Ownership.** Agents may draft spec changes. Invariants are CODEOWNERS-protected and need the protocol owner's review.
4. **Where pstack fits:**
   - `architect` before a change crosses a boundary;
   - `create-formal-verification-skill` turns each modelled invariant into a project skill that can be re-run;
   - `interrogate` at review.
   - The Dune rule applies: a mistake that recurs becomes a lint or dependency-graph rule, not a line in a prompt.
5. **What it can't cover:**
   - arbitrary shell side effects (B2);
   - Cloudflare's real behaviour during deploys and hibernation;
   - whether the sandbox profile is correct;
   - model behaviour.

   Those need the crash fixture, hosted canaries and escape tests.

## Experiments, in order

1. **Real-model new-chat run from India**, 3 arms interleaved: cold single round trip, pre-created DO, regional `locationHint`. Measure overhead against a direct provider call, p50/p95 to first rendered text. Include idle spares and two racing tabs. *Decides the spare pool, placement, and how soon the local runtime is needed.*
2. **Next.js starter under the tightened Seatbelt profile:** install, build and `next dev` through the allowlist proxy, plus canaries (write outside the workspace, read `~/.ssh`, SSH agent, raw network, write the journal), plus a crash after the effect. *Decides whether network-deny is shippable.*
3. **GitLab.com Premium broker fixture:** import from GitHub, push from a device, fetch from a cloud checkout, and get denied on a second project. Publish a chosen SHA to Vercel after the branch has moved on.
4. **Quint model plus trace replay plus a mutant** for invariants 1 to 5.
5. **Cloudflared hosted run**, still pending, if the tunnel is still a candidate.

Non-experiment actions: submit OpenAI's SIWC interest form; ask Vercel about platform/reseller terms, now that greenfield deploys go to Neander's own team, and set per-project spend limits (Astra's point: a project-count cap doesn't bound traffic and compute charges).
