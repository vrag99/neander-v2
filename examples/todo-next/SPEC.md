# Todo sync specification

Status: v2, 2026-12-08. This follows the template in [`../../spec/PROCESS.md`](../../spec/PROCESS.md) §3.

| Part | Where |
|---|---|
| Formal model | [`spec/todo.qnt`](spec/todo.qnt) (Quint) and its executable twin [`src/model/model.ts`](src/model/model.ts) |
| Code | `src/domain`, `src/server`, `src/client` |
| Checks | `test/` and `src/sim` |

v1 had one device and an in-memory outbox. v2 adds two devices, pulls and page reloads.

## 1. Problem

One user keeps a todo list on several devices. Every action must feel instant, even offline.

Once the network recovers:

- no todo is silently lost, duplicated or resurrected;
- every device shows the same list.

## 2. Requirements (EARS form)

| ID | Requirement |
|---|---|
| R1 | WHEN the user adds, toggles, renames or deletes a todo, THE device SHALL show the change immediately |
| R2 | WHILE the network fails, THE device SHALL keep accepting actions, and SHALL deliver them once it recovers |
| R3 | WHEN the page reloads, THE device SHALL keep every change it has not yet delivered |
| R4 | WHEN a device pulls, THE device SHALL show the server's list with its own pending changes on top |
| R5 | THE server SHALL apply each change exactly once, and in the order the user made it on that device |
| R6 | THE server SHALL accept only well-formed operations with valid titles (trimmed, 1–200 characters) |
| R7 | WHILE changes are unsent, THE device SHALL show "Saving N…" |

## 3. Ownership

| Fact | Owner | Others |
|---|---|---|
| The todo list | **Server** (`ServerState.todos`, plus `version`) | Each device keeps `base`, its last pulled snapshot |
| Which ops were applied | **Server** (`lastSeq` per device) | Sent to devices in every snapshot |
| Ops a device made that the server has not acked | **Device** (`outbox`, persisted) | — |
| What the device shows | Derived: `view = rebase(base, outbox)` | Never stored independently |
| Which todo is being edited | **Editor machine** (UI only) | — |

## 4. Protocol

The **ops** are `add | toggle | rename | delete`. They are applied by one pure function, `applyOp`, which client and server share.

**Ids:**

- Each device numbers its ops with `seq` = 1, 2, 3, ….
- A todo id is the device id followed by a counter (`A1`, `B1`), so two devices never create the same id.
- Device ids must therefore be prefix-free. The page uses fixed-length random ids.

**Device:**

- `userDoes` validates the action, applies it to the view and appends `{client, seq, op}` to the outbox. The outbox is persisted before anything is sent.
- `flush` sends only the head of the outbox, and resends the same head until it is acked.
- `onAck(seq)` is cumulative: it removes every op with a seq up to and including `seq`, and folds them into `base`.
- `onSnapshot(snap)` sets `base` to the snapshot and drops outbox ops with `seq ≤ snap.lastSeq[me]`, because the server already applied them. It then rebases the rest.
- A reload rebuilds the device from storage.

**Server decider** (`decideServer`):

| Incoming seq | Event | Reply |
|---|---|---|
| `lastSeq[c] + 1` | `OpApplied` | 200 `{ack}` |
| `≤ lastSeq[c]` | `OpDuplicate` | 200 `{ack}`, sent again because the first ack may have been lost |
| anything else | `OpOutOfOrder` | 409 |

The list, `version` and `lastSeq` are committed together. `GET /api/state` returns `{todos, version, lastSeq}`.

**Concurrent edits** are applied in server arrival order (last writer wins). An edit of a todo that another device deleted is a no-op. The `editOfDeletedTodo` witness shows that this case is reachable.

## 5. Laws

Each law is checked on every reachable state: by the explorer exhaustively, by Quint by sampling, and by the simulator on the real code. Several laws use **ghost state**. This is history the model records but the code does not keep, such as how many times each op was applied. The point is that a law can talk about what happened, not only about what is stored now.

| Law | Says | Planted design break that violates it |
|---|---|---|
| appliedOnce | The server applies each op at most once | `noDedupe` |
| noLostWrite | Every op a user made is either applied on the server or still in their outbox | `memoryOutbox` |
| perClientOrder | The server applies each device's ops in the order the user made them | `noSequence` |
| ackedMeansApplied | An ack in flight means the server really applied that op | — |
| noResurrection | A todo the server deleted never exists on the server again | — |
| noAddIgnored | An add never lands on a todo that already exists | `sharedIds` |
| viewIsRebase | Each device shows its base with its own pending ops applied on top | `pullForgetsPending` |
| pullSkipsApplied | Right after a pull, the outbox holds no op the server already applied | `pullNoFilter` |
| convergence | A device with nothing pending and an up-to-date snapshot shows exactly the server's list | — |

**Lemma `acksNeverSkip`** (`test/model.test.ts`). An ack never arrives for an op later than the device's outbox head. This follows from sending only the head. It explains why exact acks behave the same as cumulative ones: the `ackNotCumulative` code mutant is equivalent, so no test can catch it.

**Witnesses** check that the bounds are not vacuous. Each must be reachable:

| Witness | Meaning |
|---|---|
| duplicateInFlight | An op the server already applied is on the wire again |
| ackLost | The server applied an op, but the device still has it pending |
| editOfDeletedTodo | The server received an edit for a todo that another device deleted |
| bothPending | Both devices have unsent work at the same time |
| seesOtherDevicesTodo | A device shows a todo created on the other device |
| reloadWithPending | A device reloaded with unsent work |
| allConverged | After some activity, every device shows the server's non-empty list and nothing is in flight |

## 6. Failure model

| Fault | Model action |
|---|---|
| A request is lost | `dropRequest` |
| A request is duplicated or delayed | Requests are a set; delivery does not remove one, and `send` can repeat |
| Requests are reordered | Any request in the set can be delivered next |
| An ack is lost, duplicated or reordered | `dropAck`; acks are a set too |
| The page reloads at any moment | `reload`: memory is lost, and acks in flight to that page are lost |
| A device pulls at any moment | `pull`, an atomic read of the server |

## 7. Bounds and results

States are full snapshots of both devices, the server and the network.

| Run | Bounds | Reachable states | Transitions | Time |
|---|---|---|---|---|
| Per PR (`npm run explore`) | A makes 2 ops, B makes 1, titles milk and eggs, 1 todo | 432,025 | 3.7M | ~6 s |
| Nightly (`npm run explore:nightly`) | 2 ops each, 1 title | 2,512,609 | 26.6M | ~50 s, 8 GB heap |
| Simulation (`npm run sim`) | Unbounded ops, 2,000 seeds × 120 steps | — | 538,988 checked steps | ~50 s |

All 9 laws hold in every reachable state, and all 7 witnesses are reached. Each planted design break is caught by its law, with a shortest counterexample.

## 8. Non-guarantees

- **The demo server stores in memory** and loses everything on restart. A real store must commit the list, `version` and `lastSeq` in one transaction.
- **Atomic pull.** The model treats a pull as one read of the server state, so the store must serve consistent snapshots.
- **No server push.** Devices learn about other devices' changes only by pulling. The page pulls every 5 s and on focus.
- **One device per tab.** The page keeps the device id in sessionStorage. Two tabs sharing one id would reuse sequence numbers, and the server would drop one tab's op as a duplicate, losing that write. "Duplicate tab" copies sessionStorage, so it hits this case; the fix is a Web Lock on the device id. A closed tab's unsent ops stay in localStorage, but nothing resends them.
- **Liveness is only checked by the simulator's heal phase**, not as a temporal property in the model.

## 9. Events

The server writes one JSON line per decision: `todo.server.applied | duplicate | out_of_order`, each with `{client, seq, version}`. These lines are what a production monitor replays through `successors()` (see `../../spec/SYSTEM.md` §9).

## 10. Open questions

- A 400 means a version skew between the client's and the server's rules. Should the device drop the op and pull, or block the outbox? Today the op stays in the outbox and is retried, so the outbox blocks.
