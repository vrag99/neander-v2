# Spec-first todo app (Next.js): how to define the state machines

A worked example of the process in [`../../spec/PROCESS.md`](../../spec/PROCESS.md), on something small enough to read in one sitting: a Next.js todo app with optimistic updates over an unreliable network.

**What runs here:** the Quint model, the TypeScript domain and UI machines, and 29 tests, with no dependencies beyond Node ≥ 23.6 and Quint.

**What doesn't:** `app/` is the Next.js wiring, shown for completeness but not compiled here, because no Next.js is installed in this repo.

```bash
npm test                 # 29 tests: model-trace conformance, property tests + mutants, machine tests
npm run spec:check       # needs quint: the correct design passes, both mutants are caught
npm run spec:traces      # regenerate the model traces the conformance test replays
```

## Where each piece goes in a `create-next-app` project

```
app/
  page.tsx               UI: renders state, dispatches events, runs effects. No logic.
  api/ops/route.ts       Server: parse → decide → evolve → ack. No logic.
src/
  domain/todo.ts         Pure domain: ops, apply, server decider, client outbox, invariants
  ui/machines.ts         Pure UI machines: editor, sync
spec/
  todo.qnt               The formal model (the source of truth for behaviour)
  traces/*.itf.json      Traces exported from the model, replayed against src/
test/                    Conformance, property, machine and parsing tests
SPEC.md                  Requirements, ownership, machines, invariants, failure model, non-guarantees
```

**The rule that makes this work:** `app/` contains no decisions. Every transition is a pure function in `src/`, tested without React, a browser or a network.

## The steps, in order

### Step 1: write the requirements, before any code

Use one sentence per behaviour in EARS form: "WHEN *trigger*, THE *system* SHALL *response*." See [SPEC.md §2](SPEC.md). Two requirements make this app more than a list:
- **R4:** a deleted todo never reappears;
- **R5:** actions work while the network is failing.

These are what the state machines must protect.

### Step 2: decide who owns each fact

The server owns the list. The client owns only the operations it hasn't had acknowledged (the **outbox**) and an optimistic copy of the list. The UI machines own only transient UI state ([SPEC.md §3](SPEC.md)).

Most UI bugs are two places both believing they own the same fact.

### Step 3: separate the machines

| Machine | Kind | Why it's separate |
|---|---|---|
| Domain (`apply`, ops) | Pure function | The same rules run on client and server |
| Server | Decider: `decide(state, msg) → events`, `evolve(state, event) → state` | It is the source of truth; dedupe lives here |
| Client outbox | Pure functions | Optimistic updates plus the pending queue |
| Editor | UI machine | Draft, validation errors, one edit at a time |
| Sync | UI machine | In-flight request, backoff, offline |

States are **tagged unions**: `{tag: "editing", todo, draft}` cannot exist without a todo. Impossible states can't even be written.

### Step 4: write the invariants, and how each one could be broken

The important one is **I3, convergence: once the outbox is empty, the client shows exactly the server's list.** Before writing code, name the designs that would break it: the **mutants**.
- **noDedupe:** the server applies a resent op twice.
- **outOfOrder:** the client sends any pending op, not only the oldest.

### Step 5: model it in Quint, and check it

[`spec/todo.qnt`](spec/todo.qnt) has the same state variables and the same actions as the code. The environment is in the model too: the network can drop, duplicate and reorder (`toServer` is a set, and delivery doesn't remove from it). The two mutants are the same module with a switch flipped.

```
== correct      [ok] No violation found (20000 random runs, up to 25 steps each)
== noDedupe     [violation] Found an issue
== outOfOrder   [violation] Found an issue
```

Both failures are **the same user-visible bug: a deleted todo comes back.**

```
noDedupe:    userAdd(1) → userDelete(1) → send add → server applies add → ack
             → send delete → server applies delete → ack
             → the stale "add" arrives again → server re-creates todo 1     client: []  server: [1]

outOfOrder:  userAdd(1) → send add → userDelete(1) → send delete (out of order)
             → server applies delete (nothing to delete) → add arrives      client: []  server: [1]
```

No unit test written from the happy path would find these. They need a duplicate or a reorder at the wrong moment, and the model explores those systematically.

`quint run` is random simulation, not an exhaustive proof. `quint verify` would check exhaustively up to a bound through Apalache, but it needs Java, which isn't installed here. See [`../../research/formal-verification-primer.md`](../../research/formal-verification-primer.md) for model checking compared with proofs.

### Step 6: write the code as pure functions that mirror the model

[`src/domain/todo.ts`](src/domain/todo.ts) maps one-to-one onto the model:

| Model | Code |
|---|---|
| `pure def apply` | `applyOp` |
| `userAdd`/`userToggle`/`userRename`/`userDelete` | `userDoes` |
| `send` with `IN_ORDER` | `nextToSend` (head only) |
| `serverReceive` with `DEDUPE` | `decideServer` + `evolveServer` |
| `clientAck` | `onAck` |
| `val converged`, `outboxOrdered` | `converged`, `outboxOrdered` |

### Step 7: prove the code matches the model (conformance)

[`test/conformance.test.ts`](test/conformance.test.ts) replays 20 traces exported from Quint (`--mbt` records the action and the random picks of each step). It drives the TypeScript code with the same actions and compares client todos, server todos, outbox, applied ops and in-flight messages **after every step**. An action in the model with no mapping in the code fails the test.

### Step 8: property tests with negative controls

[`test/property.test.ts`](test/property.test.ts) runs 3,000 seeded random runs: random user actions, including invalid titles, and a network that duplicates, reorders and drops. It checks the invariants after each step, then heals the network and checks convergence.

It also runs both mutants and **requires** them to fail. A test that can't catch a known-broken design is too weak to trust:

```
mutant noDedupe caught   -> seed 4 after stale deliveries: outbox empty but client != server
mutant outOfOrder caught -> seed 2 heal: outbox empty but client != server
```

### Step 9: UI machines, tested exhaustively

[`src/ui/machines.ts`](src/ui/machines.ts) defines the editor and sync machines as reducers, `(state, event) → {state, effects}`. [`test/machines.test.ts`](test/machines.test.ts) runs every sample state against every event and checks the UI invariants. For example:
- at most one edit at a time;
- a rename is emitted only on a valid commit;
- a resend keeps its `opId`;
- nothing is sent while offline.

In the real app these become XState v5 machines with the same states and events. `xstate/graph` can then generate the paths.

### Step 10: wire into Next.js last

- [`app/api/ops/route.ts`](app/api/ops/route.ts) does parse (`parseMsg`, R6: never trust the client), then decide, then evolve, then ack.
- [`app/page.tsx`](app/page.tsx) is a reducer over the domain and the two machines. A `useEffect` performs the machine's effects (`send`, `startTimer`), and that is the only place with I/O.

## What this does and doesn't check

**Checked:**
- the protocol under drop, duplicate and reorder (model plus property tests);
- that the code matches the model step by step;
- the UI machines' invariants;
- server-side input validation.

**Not checked** (see [SPEC.md §7](SPEC.md)):
- **Multiple tabs or devices:** the model has one client, so I3 is only claimed for one.
- **An outbox that survives a reload.**
- **Persistence on the server.**
- **The React wiring itself.** An end-to-end test would cover that.

Each of these is a spec change first: add the actor or the fault to the model, re-check, then code.
