# Feature: <name>

Status: draft | accepted | shipped. Date: YYYY-MM-DD. Owner: <person>. Spec PR: #<n>. Code PR(s): #<n>.

Copy this file to `spec/features/<feature>.md`, fill it in, and merge it **before** the code PR (`../PROCESS.md` §4). Delete guidance lines as you go. A worked example on a small app is in `../../examples/todo-next/SPEC.md`.

## 1. Requirements

One sentence per behaviour, in EARS form: "WHEN <trigger>, THE <system> SHALL <response>", or "WHILE <state>, …".

| ID | Requirement |
|---|---|
| F-R1 | |

## 2. Constitution check (answer every question; "none" is a valid answer)

Each row compares the feature against the base laws in `../SYSTEM.md` §5.0. If any answer would **weaken** a base law, stop. Write a decision record in `../decisions/` first.

| # | Question | This feature's answer | Base laws touched | Weakens one? |
|---|---|---|---|---|
| 1 | What new facts exist, and who owns each one? | | §2, B10 | no |
| 2 | What new actions exist, and what is each one's stable ID? | | S1, S2, §6 | no |
| 3 | What new failures can happen? (Add them to SYSTEM §3 with evidence.) | | §3 | no |
| 4 | Who may do each new action? | | S6, S9, S10 | no |
| 5 | What ordering or single-writer rules apply? | | S4, S5, S7, S8, S11 | no |
| 6 | Where could it report success that didn't happen, or hide uncertainty? | | S2, S3 | no |
| 7 | What must eventually finish, and under what fairness? | | L1–L3 | no |
| 8 | What does it explicitly not promise? | | §7 | no |
| 9 | Does it change the wire protocol? Which version, and what about old clients? | | B9 | no |

## 3. State machine

States as a tagged union, the transitions, who triggers each one, and which faults from SYSTEM §3 apply.

```
<state> ──<event>──► <state>
```

## 4. Feature laws

| ID | Law (safety or liveness) | Checked by | Mutant that must fail |
|---|---|---|---|
| F-S1 | | Quint invariant / reference model / assertion / test | |

## 5. Model and conformance

- Quint changes (`spec/quint/...`), if the feature touches a protocol in SYSTEM §§4–5. Otherwise: "none, because …".
- Reference-model changes (`packages/domain/<aggregate>/model.ts`).
- Runtime assertions to add, with **pair assertions** (before the write, and after the read).
- New structured event names.

## 6. Non-guarantees

## 7. Open questions

Each one with the experiment that would settle it.
