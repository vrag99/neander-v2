# 0002. One base-law list: the v2 blueprint's nine laws plus six of ours

Status: **proposed** (2026-12-08). Needs: code-owner approval. Supersedes the law **numbering** of [0001](0001-base-laws.md) (S1–S11, L1–L3, B9, B10). 0001's process rules (base laws first, amended only by decision) still stand.

## Context

- Two law lists were written in parallel on 2026-12-08:
  - `SYSTEM.md` v0.3: S1–S11, L1–L3, and the proposed B9 and B10 (decision 0001);
  - the round-two synthesis and the v2 blueprint: nine laws (`research/round2/synthesis.md` Q5). Laws 1–5 are already in a Quint model with ten planted breaks (`research/round2/spec-draft/formal/workspace.qnt`, results in `research/round2/formal-verification.md` §6).
- Where they overlap, the round-two laws are **stronger**:
  - **Law 2** freezes the whole workspace on an unknown outcome, across chats and fresh IDs. Our S2 blocked only "that mutation".
  - **Law 3** counts the whole process tree. Our S11 counted calls, and missed a child that outlives its parent (`break_no_quiescence`, `break_parent_exit_is_quiescence`).
  - **Law 1** binds the launch to the admitted argument digest. Our S1 did not.
  - **Law 5** has a liveness half: every unknown is eventually settled or handed to the user. We had only L2 "calls reach Unknown".
- The round-two list has nothing on turn ordering, Stop, owner isolation, pairing, wire compatibility or one implementation per concern. Ours does.
- Two parallel numberings would make every test, mutant and review comment ambiguous.

## Decision

1. The base laws are **laws 1–15** below, in `SYSTEM.md` §5. Laws 1–9 use the round-two wording and Quint names. Laws 10–15 are ours.
2. Laws 1–9 follow the numbering in `research/round2/synthesis.md` and `formal-verification.md` §5, because the Quint model and the laws-to-tools table use it. The blueprint artifact groups 6–8 slightly differently (6 grants plus broker, 7 journal, 8 platform-free core); the content is the same.
3. Old IDs are retired. Code, tests and mutants cite the new numbers.

| New | Law | Replaces | Checked by |
|---|---|---|---|
| 1 | A mutation ID launches at most once, with its admitted arguments | S1 (adds argument binding) | Quint `law1_launchOnceWithAdmittedArguments`, runner fixture |
| 2 | An unknown outcome freezes all mutations on the workspace, across chats, fresh IDs included; no intent is applied twice | S2 (widened) | `law2_unknownFreezesWorkspace`, `law2_noIntentAppliedTwice` |
| 3 | One process tree mutates a workspace at a time | S11 (widened to descendants) | `law3_oneProcessTree`, runner fixture with a leftover child |
| 4 | Results are bound to their call and claiming epoch; terminal receipts are immutable and truthful | S3, S4, S5 (stored monotonic epochs are now a premise of law 4) | `law4_boundImmutableTruthful` |
| 5 | Safety: the system never issues its own verdict on a command it cannot observe; ambiguity goes to the user. Liveness: every unknown is eventually settled or shown as `needs_user` | L2, L3 | `law5_ambiguousGoesToUser`; `law5_unknownIsResolvedOrHandedToUser` (temporal, unrun) |
| 6 | Grants are scoped to one repo and one operation | — (new to us) | Branded grant types; cross-tenant denial tests |
| 7 | Only the broker resolves raw keys | — (new to us) | Import-graph rule; secret-canary test |
| 8 | The journal is unwritable from the sandbox; the session core imports no platform API | — (new to us) | Sandbox escape tests; import-graph rule |
| 9 | A revoked device gets no new dispatch or result acceptance, and the durable fence precedes the projection; external funding never debits Neander credits | S6 | Conformance test; exhaustive payer types plus a property test |
| 10 | Turn ordering: one active run per chat; a duplicate `requestId` is one submission; tool results commit before the next generation; every admitted submission ends `Done`, `Unanswered` or `Stopped` | S7, L1 | Session reference model, decider conformance |
| 11 | Stop fence: nothing is dispatched after Stop commits | S8 | Session reference model |
| 12 | Owner isolation: a call dispatches only to a device owned by the chat's owner | S9 | Conformance test |
| 13 | Pairing single use: a code binds at most one device to one owner, never after expiry | S10 | Pairing model and the MVP's four mutants |
| 14 | Compatibility: every wire-protocol version in the supported window is accepted; a break ships as a new version behind one adapter; one identity per operation across versions | B9 | Previous-version fixture tests |
| 15 | One implementation per concern; a second needs a decision naming when the first retires | B10 | Dependency-boundary lint |

## Consequences

**Good:**
- One list, one numbering, and the strongest wording from each side.
- Laws 1–5 already have a model that has been seen failing on ten planted breaks.

**Costs:**
- Law 3 depends on the daemon finding every descendant of a command, including one spawned just before a crash. No OS mechanism for that is verified on macOS yet (new fault F11 in `SYSTEM.md` §3). Until one is, law 3 holds only by assumption.
- Law 2 is a stronger freeze: one unknown blocks every chat on that workspace until it is reconciled or the user decides. That is a product cost and must be visible in the UI.
- Laws 10–13 have no Quint model; they get reference models and conformance tests in `neander-spec`.
- `research/base-and-feature-laws.md` and older notes still use S-numbers. They are historical; this table is the translation.

**Open:**
- Whether laws 10–11 join the workspace Quint model (Stop interacts with in-flight calls) or get their own session model.
- The length of law 14's supported-version window (carried over from 0001).
