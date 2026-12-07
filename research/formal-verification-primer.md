# Formal verification, concretely: state machines, model checking and proofs

Research date: 2026-12-08. A working example is in [`../spikes/formal-primer/toolcall.mjs`](../spikes/formal-primer/toolcall.mjs); run it with `node spikes/formal-primer/toolcall.mjs`. Every result quoted below is that script's real output.

## Is it just code?

Yes. A spec, a model and a proof are all text in a language a machine reads, checked by a program. The difference from a test is **what the checker covers**:

| | What runs | What it covers |
|---|---|---|
| Unit test | The program, on inputs you chose | The inputs you thought of |
| Property-based test | The program, on many random inputs | A random sample of inputs |
| **Model checking** | A checker exploring the **model** | **Every** reachable state, within stated bounds |
| **Proof** | A proof checker verifying an argument | **Every** state, with no bound, if the argument is accepted |

What you trust shifts from "we tested enough cases" to two things: the checker (a small, well-tested kernel), and **the spec saying the right thing**. The second is where real errors hide.

## Step 1: write the system as a state machine, in mathematics

A system is described by three things (Lamport's TLA formulation, also used by Quint and P):

1. **State variables**: everything that matters, and nothing else.
2. **`Init`**: a predicate saying which states are allowed at the start.
3. **`Next`**: a predicate relating a state `s` to a next state `s'`. It is the OR of all **actions**. Each action has an enabling condition and says how each variable changes.

A **behaviour** is any sequence `s0, s1, s2, …` where `Init(s0)` holds and `Next(sᵢ, sᵢ₊₁)` holds for every step. Faults are just more actions: a crash is an action, and so is a duplicated message. That is how the environment gets into the model.

**Example: one tool call to one device** (from `toolcall.mjs`):

```
Variables
  cloud   ∈ {queued, delivered, done, unknown}   -- what ExecutorDO believes
  inbox   ∈ 0..2                                 -- deliveries in flight
  journal ∈ {none, claimed, finished}            -- the daemon's durable journal
  running, memDone ∈ BOOLEAN                     -- daemon memory, lost on crash
  effects ∈ Nat                                  -- how often the effect REALLY happened
  reply   ∈ {none, ok, unknown}                  -- reply in flight

Init ≜ cloud = queued ∧ inbox = 0 ∧ journal = none ∧ ¬running ∧ ¬memDone
       ∧ effects = 0 ∧ reply = none

Receive ≜ inbox > 0 ∧ inbox' = inbox − 1 ∧
          ( journal = none    ∧ journal' = claimed ∧ running'          -- claim BEFORE launch
          ∨ journal = claimed ∧ running                                -- duplicate while running: drop it
          ∨ journal = claimed ∧ ¬running ∧ reply' = unknown           -- crashed earlier: don't relaunch
          ∨ journal = finished ∧ reply' = ok )                         -- replay the stored result

Effect  ≜ running ∧ ¬memDone ∧ memDone' ∧ effects' = effects + 1
Crash   ≜ running' = FALSE ∧ memDone' = FALSE ∧ inbox' = 0            -- journal survives
Next    ≜ Deliver ∨ Receive ∨ Effect ∨ Finish ∨ Crash ∨ CloudGetsReply
```

(Variables an action doesn't mention stay unchanged.)

`effects` is a **ghost variable**: it doesn't exist in the real system. It records what actually happened, so a property can talk about it.

**Properties** are predicates over states:
- `S1 ≜ effects ≤ 1`: at most one launch (SYSTEM.md S1).
- `Honest ≜ cloud = done ⇒ effects = 1`: "done" means it really ran exactly once.
- `Safety ≜ S1 ∧ Honest`.

The claim to verify is that `Safety` holds in **every state of every behaviour**, written `Spec ⇒ □Safety`, where □ means "always."

## Step 2a: model checking — explore every state

A model checker (TLC or Apalache for TLA+, `quint run`/`quint verify` for Quint, P's checker) starts from `Init`, applies every enabled action to every state, and checks the property in each reachable state. If one fails, it prints the **shortest trace** to it.

The script checks three designs of the daemon:

```
[model check] design=naive: VIOLATION (29 states explored)
   1. Deliver   2. Deliver (duplicate)   3. Receive   4. Effect   5. Finish
   6. Receive (the duplicate)            7. Effect -> effects=2

[model check] design=journal-after: VIOLATION (26 states explored)
   1. Deliver   2. Receive   3. Effect -> effects=1
   4. Crash (before the journal write)   5. Deliver (redelivery)
   6. Receive   7. Effect -> effects=2

[model check] design=claim-first: Safety holds (40 states explored)
```

The `journal-after` trace is fault F6 from SYSTEM.md, the same duplicate the latency spike measured 10/10 in cell B2. The model found it with no network, in milliseconds.

**The limit:** "holds" means within this model's bounds: one call, one device, `inbox ≤ 2`. Bugs that need two calls or three duplicates are outside it. Real models raise the bounds until the result stops changing. Apalache checks symbolically, so it can handle larger bounds than enumeration can.

## Step 2b: proof — an argument that covers every state

A proof shows `Safety` holds in every reachable state **without enumerating them**. The standard method is an **inductive invariant** `Inv`, with three obligations:

```
(1)  Init ⇒ Inv                 -- true at the start
(2)  Inv ∧ Next ⇒ Inv'          -- every step preserves it, from ANY state where Inv holds
(3)  Inv ⇒ Safety               -- it implies what we want
```

By induction on the length of the behaviour, `Inv` holds in every state, and so does `Safety`.

**The catch:** obligation (2) is about every state where `Inv` holds, **including unreachable ones**. The property you care about is usually not inductive on its own. The script shows this:

```
[induction] claim-first, Safety alone: NOT inductive: CloudGetsReply breaks it
   unreachable state that breaks it: {"cloud":"queued","journal":"none","effects":0,"reply":"ok",...}
```

A reply of `ok` while nothing has run satisfies `Safety`, but it can't actually happen. One step later, `cloud = done` with `effects = 0`, which violates `Honest`. So the invariant must be **strengthened** with facts that rule such states out:

```
IndInv ≜ Safety
       ∧ (journal = none     ⇒ effects = 0 ∧ ¬running ∧ ¬memDone)
       ∧ (running            ⇒ journal = claimed)
       ∧ (running ∧ ¬memDone ⇒ effects = 0)
       ∧ (memDone            ⇒ running ∧ effects = 1)
       ∧ (journal = finished ⇒ effects = 1 ∧ ¬running)
       ∧ (reply = ok         ⇒ journal = finished)
       ∧ (cloud = done       ⇒ journal = finished)
```

```
[induction] claim-first, strengthened IndInv: INDUCTIVE (proof complete) — 126 invariant states checked
```

Here the script discharges (2) by brute force over the finite domain. Each conjunct also reads as a design fact worth knowing: "anything running has a claim in the journal" is exactly why a crash can't cause a relaunch.

**One case of (2) by hand,** for `Effect`, to show what a proof step is:
- Assume `IndInv` and `Effect`. Then `running ∧ ¬memDone`.
- From `running ∧ ¬memDone ⇒ effects = 0`, we get `effects = 0`, so `effects' = 1`. `S1'` holds.
- `memDone' ∧ running' ∧ effects' = 1` satisfies the `memDone` conjunct.
- From `running ⇒ journal = claimed`, the journal is not `finished`, and `Effect` doesn't change `journal`, `cloud` or `reply`. So the remaining conjuncts carry over. ∎

Every action gets cases like this. A **proof assistant** checks each step mechanically:
- TLAPS for TLA+;
- Lean, Coq/Rocq or Isabelle for general mathematics;
- Dafny or Verus, which send obligations to an SMT solver (Z3) and ask the human only for the invariants.

The human's main job is finding `IndInv`. The machine's job is making sure no case was skipped. LLMs are now useful at drafting both (see `ai-app-verification.md`).

**Why bother with proofs over model checking?** The brute-force check above is a proof only for this finite domain. A proof in TLAPS, Lean or Ivy covers **any number of calls, devices and duplicates**. Apalache checks obligations (1)–(3) symbolically, as three runs: `--init=Init --inv=IndInv --length=0`, then `--init=IndInv --inv=IndInv --length=1`, then `--init=IndInv --inv=Safety --length=0`. That covers large domains without enumerating them, a practical middle ground.

## Step 3: connecting the model to real code

A proof is about the **model**. Three ways to connect it to the TypeScript that actually runs, from strongest to cheapest:

| Approach | What it means | Who does it | Cost |
|---|---|---|---|
| **Verify the code itself** | Write the implementation in Dafny or Verus (or prove the code in Lean). Pre- and post-conditions and loop invariants are proved about the real code, then compiled | AWS Cedar (Lean model + differential tests), IronFleet (Dafny) | 3–10× the code size (ShardStore paper) |
| **Refinement proof** | Prove that every step of a lower-level model corresponds to an allowed step of the higher one | IronFleet, seL4 | High |
| **Conformance checking** | Replay model traces into the code, and check code and production logs against the model | AWS P/PObserve, MongoDB, Datadog; **Neander's plan** (SYSTEM.md §9) | ~13–20% of the code size (ShardStore) |

Even verified systems fail at the unverified boundary: 16 bugs were found in three verified distributed systems, none of them in the verified protocols (Fonseca et al., EuroSys 2017). So conformance and boundary tests are needed whatever proof level is chosen.

## What this means for Neander

1. **State machines are written twice, on purpose:**
   - in Quint, as mathematics, which is what gets checked;
   - in TypeScript, as deciders, which is what runs.

   Conformance (traces and reference models) keeps the two the same.
2. **Model checking is the default** for the protocol (tool calls, devices, sessions) and for the ledger. It finds the real bugs, as this example found F6, for little effort.
3. **Inductive invariants are worth writing even without a full proof.** Each conjunct is a design fact that can also become a runtime assertion in the DO.
4. **Full proofs are for small, stable kernels** where the cost is justified: path containment, the policy evaluator, perhaps the ledger's conservation. Use Dafny or Lean, with differential tests against the TypeScript, as AWS did for Cedar.

## Sources

- Lamport, *Specifying Systems* (TLA+, state machines as `Init`/`Next`, invariance proofs): <https://lamport.azurewebsites.net/tla/book.html>
- TLA+ Proof System (TLAPS): <https://github.com/tlaplus/tlapm>
- Quint (TLA semantics, `quint run`, `quint verify` via Apalache): <https://github.com/informalsystems/quint>
- Apalache, checking inductive invariants (§1.5): <https://apalache-mc.org/docs/apalache/running.html>
- Fonseca et al., EuroSys 2017: <https://www.cs.purdue.edu/homes/pfonseca//papers/eurosys2017-dsbugs.pdf>
- Bornholt et al., ShardStore, SOSP 2021: <https://jamesbornholt.com/papers/shardstore-sosp21.pdf>
