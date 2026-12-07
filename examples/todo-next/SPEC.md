# Todo app specification

Status: v1, 2026-12-08. This follows the template in [`../../spec/PROCESS.md`](../../spec/PROCESS.md) §3. The formal model is [`spec/todo.qnt`](spec/todo.qnt); the code is in `src/`; the checks are in `test/`.

## 1. Problem

A single user keeps a todo list in a Next.js app. Every action must feel instant, even on a bad connection. The list must never silently lose, duplicate or resurrect a todo once the network recovers.

## 2. Requirements (EARS form)

| ID | Requirement |
|---|---|
| R1 | WHEN the user submits a new title, THE app SHALL show the todo immediately, as not done |
| R2 | WHEN the user toggles a todo, THE app SHALL flip its done state immediately |
| R3 | WHEN the user commits an inline edit with a valid title, THE app SHALL show the new title immediately |
| R4 | WHEN the user deletes a todo, THE app SHALL remove it immediately, and it SHALL NOT reappear |
| R5 | WHILE the network is failing, THE app SHALL keep accepting actions and SHALL deliver them once it recovers |
| R6 | THE server SHALL accept only well-formed operations with valid titles (trimmed, 1–200 characters) |
| R7 | WHILE operations are unsent, THE app SHALL show a "saving / offline" indicator |

## 3. Ownership

| Fact | Owner | Others |
|---|---|---|
| The todo list | **Server** (`ServerState.todos`) | The client holds an optimistic projection |
| Which operations were applied | **Server** (`ServerState.applied`) | — |
| Operations the user made that the server hasn't acknowledged | **Client** (`ClientState.outbox`) | — |
| Which todo is being edited, and the draft | **Editor machine** (UI only) | — |
| Whether a request is in flight, and the backoff | **Sync machine** (UI only) | — |

## 4. State machines

**Domain** (`src/domain/todo.ts`, `spec/todo.qnt` `apply`). Operations are `add | toggle | rename | delete`, applied by one pure function shared by client and server. Every operation has an `opId`, allocated by the client in increasing order.

**Server decider:** `decide(state, msg)` returns `OpApplied` if `opId` is new, or `OpDuplicate` if it was already applied. `evolve` applies the operation or does nothing. Every message is acknowledged.

**Client:** `userDoes` validates, applies optimistically and appends to the outbox. `nextToSend` returns the head only. `onAck` removes the op from the outbox.

**Editor** (`src/ui/machines.ts`):
```
viewing ──START_EDIT──► editing{todo, draft}
editing ──CHANGE──► editing        ──CANCEL──► viewing
editing ──COMMIT (valid)──► viewing  + effect rename
editing ──COMMIT (invalid)──► editing{error}
editing ──TODO_DELETED (this todo)──► viewing
```

**Sync:**
```
idle ──OUTBOX_HEAD(msg)──► sending{msg}  + effect send
sending ──ACK(msg.opId)──► idle  + effect ack        (the app then sends the next OUTBOX_HEAD)
sending ──SEND_FAILED──► backoff{attempt+1}  + effect startTimer(min(500·2^n, 30s))
backoff ──RETRY_TIMER──► sending  + effect send (same opId)
any ──OFFLINE──► offline ──ONLINE(head)──► sending | idle
```

## 5. Invariants

| ID | Invariant | Checked by | Mutant that must fail |
|---|---|---|---|
| I1 | Every stored title is valid | Quint `validTitles`; property test | — |
| I2 | An acknowledged op was applied by the server | Quint `ackedMeansApplied` | — |
| **I3** | **Convergence:** once the outbox is empty, the client shows exactly the server's list | Quint `converged`; property test | `noDedupe`, `outOfOrder`: both resurrect a deleted todo |
| I4 | The outbox keeps user order | Quint `outboxOrdered`; property test | — |
| UI-1 | At most one todo is edited at a time | `machines.test.ts` | — |
| UI-2 | A rename is emitted only on a valid commit | `machines.test.ts` | — |
| UI-3 | An invalid commit stays in editing with an error | `machines.test.ts` | — |
| S-1 | At most one request is in flight | `machines.test.ts` | — |
| S-2 | A resend keeps its `opId` | `machines.test.ts` | — |
| S-3 | An ack reaches the domain once, only for the op in flight | `machines.test.ts` | — |
| S-4 | Nothing is sent while offline | `machines.test.ts` | — |

**What the mutants do** (Quint finds each in under a second):
- **noDedupe:** add, delete, then a stale duplicate of the add arrives. The deleted todo comes back on the server, and the client's empty list no longer matches.
- **outOfOrder:** add, then delete. The delete arrives first and does nothing; then the add arrives. The deleted todo comes back.

## 6. Failure model

| Fault | In the model as |
|---|---|
| A request is lost | `dropRequest` |
| A request is duplicated or delivered late | `toServer` is a set and delivery does not remove the message |
| Requests are reordered | Any message in `toServer` may be delivered next |
| An ack is lost, so the client resends | `send` is always enabled while the outbox is non-empty |

## 7. Non-guarantees

- **One client.** The model has one client, so I3 is only claimed for one tab. With two tabs or devices, each tab's view misses the other's changes until it reloads. Fixing that is a spec change: add a server→client subscription and a rebase of the outbox on the received state, then re-check I3.
- **The outbox lives in memory.** Closing the tab loses unsent operations. Persisting it (e.g. to IndexedDB) is a spec change with a new fault, "reload with a non-empty outbox."
- **The demo server stores in memory** and loses everything on restart. A real store needs a transaction that applies the op and records its `opId` together.
- **Concurrent edits** are applied in server arrival order (last writer wins).

## 8. Events

One structured log event per model action: `todo.user.add|toggle|rename|delete`, `todo.sync.send`, `todo.server.applied|duplicate`, `todo.sync.ack`. Production logs can then be replayed against the model (see `../../spec/SYSTEM.md` §9).

## 9. Open questions

- Should a 400 from the server (version skew between client and server rules) drop the op and refetch, or block the outbox? The current code blocks and shows an error.
- When should the outbox be persisted (see §7)?
