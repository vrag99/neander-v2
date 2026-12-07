# 0001. Base laws first, amended only by decision; add Compatibility and OneImplementation

Status: **proposed** (2026-12-08). Needs: code-owner approval. The law IDs used here (S1–S11, L1–L3, B9, B10) are superseded by [0002](0002-merged-base-laws.md): B9 is now law 14 and B10 law 15. The process rules below still apply.

## Context

- Legacy Neander had strong local rules: fault injection through Toxiproxy, epoch fencing, `outcome_unknown`. But it had no stated system-wide laws. Each feature solved identity, ownership and compatibility on its own.
- The results, per `research/neander-baseline.md` and `research/astra-round1.md`:
  - tool calls without a durable effect ledger;
  - calls with two valid identities across backends;
  - three agent loops, and two implementations each of git and cloud identity;
  - laws held only in prose that drifted from the code.
- Teams that keep their laws use a short base set written first, per-feature specs that must pass a check against it, and a recorded amendment process. This covers Spec Kit's constitution and gates, AWS's spec per feature, Stripe's standing idempotency and compatibility laws, and TigerBeetle's ordered goals and assertions. See `research/base-and-feature-laws.md`.
- Two of the eight base-law questions have no law in `SYSTEM.md` v0.2: compatibility over time, and one implementation per concern.

## Decision

1. The base laws are `SYSTEM.md` §5.0: §2, §3, S1–S11, L1–L3, §6, §7, plus B9 and B10 below.
2. A feature spec (`spec/features/TEMPLATE.md`) answers the same nine questions, and may add laws but not weaken a base law.
3. Weakening or removing a base law requires a new decision record with:
   - a rationale;
   - code-owner approval;
   - a compatibility assessment;
   - the updated mutant.
4. Add **B9 Compatibility.** A backend accepts every wire-protocol version in its supported window. A breaking change ships as a new version, with old behaviour isolated in one adapter. Every operation keeps exactly one identity across versions.
5. Add **B10 OneImplementation.** Each concern has exactly one implementation. A second one needs a decision naming when the first is retired.

## Consequences

**Good:**
- Identity, ownership and compatibility are fixed before the first feature, which is where legacy paid most.
- Reviews have a fixed checklist.
- Changes to laws leave a trail.

**Costs:**
- Every feature carries a spec PR.
- B9 needs a supported-version window and fixtures from the previous protocol version, kept in CI.
- B10 needs a dependency-boundary lint.

**Open:**
- The length of the supported-version window for B9. It depends on how long installed daemons and clients live, which isn't measured yet.
- Who the code owners for `spec/` are.
