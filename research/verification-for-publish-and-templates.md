# Extending the todo verification stack to Publish and Starter Templates

Status: plan, 8 Dec 2026. The source is a read-only copy of neander_backend at `ba431a7`. It covers
the template contract, Use Template, the Starter Templates handoff, publish controls,
`backend/modules/starter_templates/` (creation, publish, pool),
`backend/modules/deployments/`, and `shared/neander_shared/publishing/`. This document
describes those flows in nv2's own words, quotes no backend code, and makes no change to that
repository.

The worked example is `examples/todo-next`. It has five layers:

| Layer | Todo example | What it buys |
|---|---|---|
| 1. Laws | `LAWS` in `src/model/model.ts` and the Quint spec | Says what must never happen, written once |
| 2. Executable model | `successors(state)` and the exhaustive BFS in `src/model/explore.ts` | Checks every reachable state within bounds, and gives the shortest counterexample |
| 3. Planted design breaks | `DESIGNS` (noDedupe, memoryOutbox, …) | Shows the laws can actually catch a bug |
| 4. Simulation of the real code with model-predicted next states | `src/sim/simulator.ts` | Shows the real code moves only along edges the model allows, under drops, duplicates, reorders and restarts |
| 5. Planted code bugs | the code mutants in `test/simulation.test.ts` | Shows the simulation can see real bugs |

Layer 6 is the same `successors()` run over production logs as a monitor. It is the runtime
log-replay rule in SYSTEM.md §9.

## 1. Which Neander flows are worth modelling

The flows below are durable state machines. They involve concurrent actors and lost replies, so
an exhaustive model pays for itself. In order of value:

### A. Template pool: fill, claim, expire, retire

A pool entry is a pre-published copy of a template release, owned by the pool account. Its
states are `filling → ready → assigned | expiring → retired`, and `filling → failed → retired`.

The actors:

- the keeper, which fills, promotes to ready, expires and retires;
- any number of concurrent claims from users' Use Template requests;
- retirement, which unpublishes the copy, deletes the project and removes its repository;
- the release catalog, which can publish a new version.

A claim moves the deployment target, the deployments, the pooled hostname and a site slot to
the user in one transaction. If the entry turns out to be unusable, it marks the entry expiring
and tries the next one.

This flow is the closest analogue of the todo sync protocol. It has many actors racing on shared
rows, reads that go stale (a claim against expiry), and partial cleanup that must resume.

Candidate laws:

| Law | Says |
|---|---|
| `claimedOnce` | A pool entry is assigned to at most one creation, ever |
| `noUserGetsRetired` | An assigned entry is never unpublished or deleted by retirement |
| `readyMeansLive` | A ready entry has a live deployment, a verified URL and the current guard revision |
| `slotAccounting` | The user's occupied sites equal their targets, queued runs and provider services. A claim never exceeds the plan limit |
| `hostnameOwnership` | Each pooled hostname has exactly one owning project at every moment |
| `retirementCompletes` (liveness) | With a fair keeper, every expiring or failed entry reaches retired, with provider, project and repository all removed |
| `noOrphanProvider` | Retired implies no Cloud Run service, Neon branch or domain is left for that entry |
| `poolSizeBounded` | Entries in filling or ready never exceed the configured target per template, plus in-flight fills |

### B. Template creation: Use Template

A creation goes through `preparing → registering → publishing → ready | failed`. The request is
keyed by `request_id`, and the release is frozen at acceptance. The flow copies files into a
fresh `Initialize from template` commit and pushes it with an expected parent. It then hands off
to ordinary Publish, keyed by the creation ID. Publish uses the registered image digests, seeds
once, and later Publishes rebuild without reseeding.

The faults that matter:

- a lost Git push reply;
- an interrupted completion write;
- a lost Publish acceptance reply;
- a closed client, with resume from localStorage;
- the flag turned off mid-flight;
- a catalog republish during setup;
- two tabs at once.

These are the todo example's duplicate request, lost ack and reload, in a different domain.

| Law | Says |
|---|---|
| `onePublishPerCreation` | At most one initial deployment is admitted per creation ID, across retries, tabs and workers. This is `appliedOnce` |
| `seedOnce` | The seed runs successfully at most once per project, and never on a later Publish |
| `noOverwrite` | The initialization commit is pushed only onto the expected parent. A non-empty project is never written |
| `frozenRelease` | The deployed digests and source commit equal the release accepted with the request, even if the catalog changes |
| `acceptedMeansTracked` | Once Publish is accepted, the creation eventually records that deployment ID, without a new admission. This is `ackedMeansApplied` |
| `replayIsIdentical` | Replaying the same `request_id` returns the same decision. A changed request with the same ID is rejected |
| `flagOffNoNewAdmission` | With the flag off, no new creation is admitted, but accepted ones can complete |

### C. Deployment run and target

A run goes through `queued → preparing → building → deploying → verifying → reconciling → live |
failed | cancelled`. A target holds a reservation, a CAS version and a provider service. Publish
merges into the deployment branch and queues the exact merged SHA. Live is recorded only after
provider readback of the revision, the environment and the traffic split. An uncertain provider
result keeps the reservation. Unpublish keeps source, environment and data, and it is a durable
operation with a receipt.

| Law | Says |
|---|---|
| `deployedSourceIsMerged` | A live revision's SHA is the queued, merged SHA, never an unmerged branch head |
| `liveMeansReadBack` | Live implies provider readback matched the attempt marker, revision, environment version and traffic |
| `uncertainKeepsLock` | After an uncertain provider outcome, the reservation stays until reconciliation decides |
| `oneActiveRunPerTarget` | A target has at most one active run |
| `noMutationReplay` | A mutation receipt never executes twice, and a lost reply never causes a second unpublish or deploy |
| `failedUpdateKeepsLive` | A failed update never changes which run is `deployed: true` |
| `envVersionMonotonic` | The verified environment version only moves forward, and the previous version stays verified until the new run is live |

### D. Catalog browse cache (small, but a good first exercise)

Catalog reads go through one Redis entry per bucket and prefix. The entry has a fixed five-minute
lifetime. A single filler holds a lease, waiters reuse its fill, and a filler that has lost its
lease cannot publish. Setup admission bypasses the cache.

| Law | Says |
|---|---|
| `fencedFill` | A filler whose lease expired never writes |
| `boundedStaleness` | Browse results are at most five minutes plus one fill older than GCS |
| `admissionReadsTruth` | Setup acceptance never uses the cached copy |

## 2. What to build, in order

Every step has an exit test, so the work can stop after any step and still have value. The
modelling code lives in nv2, for example `examples/publish-model/` or a `spec/` folder in the
backend once the owners agree. Nothing is pasted from the backend. The model is written from the
docs and this plan, and then the real code is wired in through adapters.

### Step 1. Pool model, about 2 days

A TypeScript `successors()` for pool entries, with the same shape as `src/model/model.ts`.

- **Actors:** keeper (fill start, fill done, fill fail, expire, retire step), N claims, catalog
  publish, and a provider fault (an uncertain result).
- **Ghost state:** the assignment history per entry and the hostname owner history.
- **Bounds:** 1 template, a pool size of 2, 2 users, 1 catalog bump, and retirement split into 3
  steps.
- **Planted breaks:**
  - claim without a transaction, so two claims can see the same ready entry;
  - expiry that does not compare-and-set on `ready`;
  - retirement that does not check `assigned`;
  - hostname moved outside the claim transaction.
- **Exit:** each break is caught with a shortest trace, and the correct design is exhaustive
  within bounds.
- Then write a Quint twin, with ITF conformance as in `test/quint-conformance.test.ts`.

### Step 2. Creation and Publish handoff model, about 2 days

Model the creation, its Publish admission, and a lost reply on each hop. Workers can restart, and
there are two clients.

- **Planted breaks:**
  - Publish keyed by a random ID;
  - seeding on every Publish;
  - no expected parent on push;
  - the release read again at publish time.
- **Exit:** as in Step 1.

### Step 3. Trace validation of the real Python against the model, about 4 days

This is the step that predicts the next state on the real code.

1. Abstraction function, in nv2 terms: real Mongo rows for pool entries, creations, targets,
   deployments, the URL pool and custom domains map to model state. It reads only, and lives in
   a test helper.
2. Harness: run the real `claim`, keeper and retirement against real Mongo (a replica set, for
   transactions) with fake provider adapters. The backend already has
   `test_deployment_network_recovery_live.py` with real Mongo and a simulated runner, so this
   step extends that pattern; it is not a new style of test. After every real step, compute the
   model's successors and require that the abstracted real state is one of them. On failure,
   print the predicted options, exactly as `simulate()` does.
3. Scheduling: a seeded scheduler picks which coroutine runs next: keeper tick, claim A,
   claim B, retirement, catalog bump. It injects lost Mongo replies and provider uncertainty.
   For network-level faults, AGENTS.md requires the shared Toxiproxy helpers. Scheduling and
   lost-reply injection at the adapter level stay in the harness.
4. Code mutants: the backend owners choose three or four plausible regressions, run each as a
   patch in CI only, and require the harness to catch each one. A surviving mutant is either an
   equivalent mutant to document (as with `ackNotCumulative`) or a hole to close.

### Step 4. Runtime monitor from logs, about 2 days

Deployments and pool transitions already write durable state and events. A nightly job, read
only, does the following:

1. Pull the last day's transitions per pool entry and per creation, in order.
2. Run them through the model's `successors()`.
3. Flag any transition the model does not allow, and any law broken on the replayed state.

This is the SYSTEM.md §9 log-replay rule applied to Publish. Its output is a list of entry or
creation IDs with the first illegal step, which is evidence for an incident, not an alert storm.

### Step 5. Visualize, about 1 day

Reuse `viz/page.html` with the pool model at small bounds (1 user, a pool size of 1). It shows the
state graph with claim/expiry diamonds and the retire-and-refill loop. It is the same answer as
for the todo example: stored, it is a graph with merges and cycles, and the tree is only the BFS
spanning tree of shortest paths.

### Step 6. Template builder side (Clone Lab / `neander-template verify`)

The verifier is a linear pipeline: install, check, test, build, migrate, seed, verify, scan,
push, register. Its laws are about idempotence and provenance, not concurrency:

- `seedRetrySafe`: running the seed twice leaves the same data, and keeps edits made after the
  first seed. The contract asks for this, but nothing tests it today. Plan: in `verify`, run seed,
  then smoke-edit, then seed again, then assert that the edit survived. This is a property test,
  not a model.
- `registeredEqualsTested`: the registered image digests equal the scanned and tested digests.
- `catalogMonotonic`: a registration never points to a source commit older than the minimum
  Neander release floor.

These belong in the verifier itself, as cheap assertions. An exhaustive model is not needed here.

## 3. What not to do

- Do not model Cloud Run, Neon or GitHub internals. Model only their observable replies: ok,
  rejected, uncertain, or a lost reply.
- Do not let the model grow into a second implementation. If a law cannot be stated in one line,
  the boundary is wrong.
- Do not gate PRs on the nightly-sized runs. Per-PR runs use small bounds and take seconds;
  larger bounds run nightly, as in todo-next.

## 4. Open questions for the backend owners

1. Which production incidents have pool, claim or creation IDs? Each one becomes a regression
   trace for the model and the harness.
2. Is the claim transaction the only writer of `deployment_targets.user_id`? If not, list the
   others: they are actors in the model.
3. What are the real retry and lease timings (keeper period, claim attempts, setup deadline,
   retirement backoff)? The model abstracts time, but the liveness laws need fairness assumptions
   that match.
4. Should the model and harness live in neander_backend (`backend/tests/model/`) or in a separate
   spec repo, per SYSTEM.md?
