// -*- mode: Bluespec; -*-
// Workspace mutation protocol, laws 1-5 (research/round2/synthesis.md, Q5).
// Bounds: two chats, one workspace, three call IDs, two intents, two runner epochs (one crash).
// Faults: runner crash at any step, lost and reordered result messages, a child process that
// outlives its runner. Not modelled: argument digests, the sandbox, cancellation, revocation.
//
// Each action below is meant to map to exactly one decider transition (see mapping.yaml).

module workspace {
  // Switches for planted breaks. The real protocol sets all four to true.
  const FREEZE_AT_DISPATCH: bool   // dispatcher refuses new mutations while an unknown is outstanding
  const CLAIM_BEFORE_SPAWN: bool   // runner journals a durable claim before it spawns the command
  const WAIT_FOR_QUIESCENCE: bool  // runner checks the old process tree is gone before claim/reconcile
  const BIND_RESULTS: bool         // dispatcher accepts a result only for its epoch and never rewrites a terminal one

  pure val CHATS = Set("chatA", "chatB")
  pure val IDS = Set(1, 2, 3)
  pure val INTENTS = Set("X", "Y")
  pure val TERMINAL = Set("ok", "ran", "notran")

  type Call = { status: str, chat: str, intent: str }
  type Entry = { state: str, epoch: int }
  type Msg = { id: int, epoch: int, outcome: str }

  // Dispatcher (session/workspace DO). Durable.
  var cloud: int -> Call          // status: none | pending | ok | unknown | ran | notran
  var cloudEpoch: int             // runner epoch the dispatcher currently trusts
  // Result messages in flight. May be dropped, delayed, reordered.
  var net: Set[Msg]
  // Runner (device daemon).
  var runnerEpoch: int
  var journal: int -> Entry       // durable. state: absent | claimed | done | unknown | ran | notran
  var active: int                 // in-memory slot, lost on crash. 0 = none
  // The world.
  var proc: int -> str            // none | running | finished. Survives a runner crash.
  // Ghost variables: ground truth and history, used only by the laws.
  var launches: int -> int
  var effects: int -> int
  var firstTerminal: int -> str
  var staleAccepted: bool

  def unknownOutstandingAtDispatcher = IDS.exists(j => cloud.get(j).status == "unknown")
  def pendingAtDispatcher = IDS.exists(j => cloud.get(j).status == "pending")
  def unknownInJournal = IDS.exists(j => journal.get(j).state == "unknown")
  def someProcessAlive = IDS.exists(j => proc.get(j) == "running")

  action init = all {
    cloud' = IDS.mapBy(_ => { status: "none", chat: "", intent: "" }),
    cloudEpoch' = 1,
    net' = Set(),
    runnerEpoch' = 1,
    journal' = IDS.mapBy(_ => { state: "absent", epoch: 0 }),
    active' = 0,
    proc' = IDS.mapBy(_ => "none"),
    launches' = IDS.mapBy(_ => 0),
    effects' = IDS.mapBy(_ => 0),
    firstTerminal' = IDS.mapBy(_ => ""),
    staleAccepted' = false,
  }

  // A chat's model asks for a mutation under a fresh call ID.
  // Environment assumption: a model re-issues an intent only if every earlier call for it
  // came back "notran" or "unknown". Models do retry after "unknown" (spike T6, scenario E).
  action Request(chat: str, id: int, intent: str): bool = all {
    cloud.get(id).status == "none",
    IDS.forall(j => cloud.get(j).intent != intent or Set("notran", "unknown").contains(cloud.get(j).status)),
    not(pendingAtDispatcher),
    FREEZE_AT_DISPATCH implies not(unknownOutstandingAtDispatcher),
    cloud' = cloud.set(id, { status: "pending", chat: chat, intent: intent }),
    cloudEpoch' = cloudEpoch, net' = net, runnerEpoch' = runnerEpoch, journal' = journal, active' = active,
    proc' = proc, launches' = launches, effects' = effects, firstTerminal' = firstTerminal, staleAccepted' = staleAccepted,
  }

  // Runner writes the durable claim. Only when nothing is unknown and the old tree is gone.
  action Claim(id: int): bool = all {
    CLAIM_BEFORE_SPAWN,
    cloud.get(id).status == "pending",
    journal.get(id).state == "absent",
    active == 0,
    not(unknownInJournal),
    WAIT_FOR_QUIESCENCE implies not(someProcessAlive),
    journal' = journal.set(id, { state: "claimed", epoch: runnerEpoch }),
    cloud' = cloud, cloudEpoch' = cloudEpoch, net' = net, runnerEpoch' = runnerEpoch, active' = active,
    proc' = proc, launches' = launches, effects' = effects, firstTerminal' = firstTerminal, staleAccepted' = staleAccepted,
  }

  // Runner spawns the command.
  action Spawn(id: int): bool = all {
    cloud.get(id).status == "pending",
    active == 0,
    if (CLAIM_BEFORE_SPAWN)
      journal.get(id) == { state: "claimed", epoch: runnerEpoch }
    else all {
      journal.get(id).state == "absent",
      not(unknownInJournal),
      WAIT_FOR_QUIESCENCE implies not(someProcessAlive),
    },
    active' = id,
    proc' = proc.set(id, "running"),
    launches' = launches.setBy(id, n => n + 1),
    cloud' = cloud, cloudEpoch' = cloudEpoch, net' = net, runnerEpoch' = runnerEpoch, journal' = journal,
    effects' = effects, firstTerminal' = firstTerminal, staleAccepted' = staleAccepted,
  }

  // The command changes the workspace and exits. Needs no runner: a surviving child can do this.
  action Effect(id: int): bool = all {
    proc.get(id) == "running",
    proc' = proc.set(id, "finished"),
    effects' = effects.setBy(id, n => n + 1),
    cloud' = cloud, cloudEpoch' = cloudEpoch, net' = net, runnerEpoch' = runnerEpoch, journal' = journal, active' = active,
    launches' = launches, firstTerminal' = firstTerminal, staleAccepted' = staleAccepted,
  }

  // Runner journals the receipt and sends it.
  action Receipt(id: int): bool = all {
    active == id,
    proc.get(id) == "finished",
    journal' = journal.set(id, { state: "done", epoch: runnerEpoch }),
    net' = net.union(Set({ id: id, epoch: runnerEpoch, outcome: "ok" })),
    active' = 0,
    cloud' = cloud, cloudEpoch' = cloudEpoch, runnerEpoch' = runnerEpoch,
    proc' = proc, launches' = launches, effects' = effects, firstTerminal' = firstTerminal, staleAccepted' = staleAccepted,
  }

  // Runner dies and restarts in a new epoch. Memory is lost; children are not killed.
  // On restart every claim without a receipt becomes unknown.
  action Crash = all {
    runnerEpoch == 1,
    runnerEpoch' = 2,
    active' = 0,
    journal' = journal.keys().mapBy(j =>
      if (journal.get(j).state == "claimed") { state: "unknown", epoch: journal.get(j).epoch } else journal.get(j)),
    cloud' = cloud, cloudEpoch' = cloudEpoch, net' = net,
    proc' = proc, launches' = launches, effects' = effects, firstTerminal' = firstTerminal, staleAccepted' = staleAccepted,
  }

  // New runner says hello; the dispatcher moves to its epoch.
  action Hello = all {
    cloudEpoch < runnerEpoch,
    cloudEpoch' = runnerEpoch,
    cloud' = cloud, net' = net, runnerEpoch' = runnerEpoch, journal' = journal, active' = active,
    proc' = proc, launches' = launches, effects' = effects, firstTerminal' = firstTerminal, staleAccepted' = staleAccepted,
  }

  // Runner re-sends what its journal says about a call (answers a redelivery).
  action Report(id: int): bool = all {
    Set("done", "unknown", "ran", "notran").contains(journal.get(id).state),
    val s = journal.get(id).state
    val m = { id: id, epoch: runnerEpoch, outcome: if (s == "done") "ok" else s }
    all { not(net.contains(m)), net' = net.union(Set(m)) },
    cloud' = cloud, cloudEpoch' = cloudEpoch, runnerEpoch' = runnerEpoch, journal' = journal, active' = active,
    proc' = proc, launches' = launches, effects' = effects, firstTerminal' = firstTerminal, staleAccepted' = staleAccepted,
  }

  // A result message is lost.
  action Drop(m: Msg): bool = all {
    net.contains(m),
    net' = net.exclude(Set(m)),
    cloud' = cloud, cloudEpoch' = cloudEpoch, runnerEpoch' = runnerEpoch, journal' = journal, active' = active,
    proc' = proc, launches' = launches, effects' = effects, firstTerminal' = firstTerminal, staleAccepted' = staleAccepted,
  }

  // A result message arrives, in any order.
  action Deliver(m: Msg): bool = {
    val cur = cloud.get(m.id).status
    val accept =
      if (BIND_RESULTS)
        m.epoch == cloudEpoch and (cur == "pending" or (cur == "unknown" and Set("ran", "notran").contains(m.outcome)))
      else cur != "none"
    all {
      net.contains(m),
      net' = net.exclude(Set(m)),
      cloud' = if (accept) cloud.setBy(m.id, c => { ...c, status: m.outcome }) else cloud,
      firstTerminal' =
        if (accept and TERMINAL.contains(m.outcome) and firstTerminal.get(m.id) == "") firstTerminal.set(m.id, m.outcome)
        else firstTerminal,
      staleAccepted' = (staleAccepted or (accept and m.epoch != cloudEpoch)),
      cloudEpoch' = cloudEpoch, runnerEpoch' = runnerEpoch, journal' = journal, active' = active,
      proc' = proc, launches' = launches, effects' = effects,
    }
  }

  // Automatic reconciliation: once the old tree is gone, compare the workspace with its preimage.
  action Reconcile(id: int): bool = all {
    journal.get(id).state == "unknown",
    WAIT_FOR_QUIESCENCE implies proc.get(id) != "running",
    journal' = journal.setBy(id, e => { ...e, state: if (effects.get(id) > 0) "ran" else "notran" }),
    cloud' = cloud, cloudEpoch' = cloudEpoch, net' = net, runnerEpoch' = runnerEpoch, active' = active,
    proc' = proc, launches' = launches, effects' = effects, firstTerminal' = firstTerminal, staleAccepted' = staleAccepted,
  }

  action step = any {
    nondet chat = CHATS.oneOf()
    nondet id = IDS.oneOf()
    nondet intent = INTENTS.oneOf()
    Request(chat, id, intent),
    nondet id = IDS.oneOf()
    any { Claim(id), Spawn(id), Effect(id), Receipt(id), Report(id), Reconcile(id) },
    Crash,
    Hello,
    all { net != Set(), nondet m = net.oneOf() any { Drop(m), Deliver(m) } },
  }

  // ---- The laws ----

  // Law 1. A mutation ID launches at most once.
  val law1_launchAtMostOnce = IDS.forall(id => launches.get(id) <= 1)

  // Law 2. While any call on the workspace is unknown, no other mutation is admitted, from any chat.
  val law2_unknownFreezesWorkspace =
    unknownOutstandingAtDispatcher implies not(pendingAtDispatcher)
  // The harm law 2 prevents: one intended change applied twice.
  val law2_noIntentAppliedTwice = INTENTS.forall(x =>
    IDS.filter(id => cloud.get(id).intent == x).fold(0, (sum, id) => sum + effects.get(id)) <= 1)

  // Law 3. One process tree mutates the workspace at a time.
  val law3_oneProcessTree = IDS.filter(id => proc.get(id) == "running").size() <= 1

  // Law 4. Results are bound to their epoch; a terminal receipt never changes and tells the truth.
  val law4_boundAndImmutable = and {
    not(staleAccepted),
    IDS.forall(id => firstTerminal.get(id) == "" or cloud.get(id).status == firstTerminal.get(id)),
    IDS.forall(id => Set("ok", "ran").contains(cloud.get(id).status) implies effects.get(id) >= 1),
    IDS.forall(id => cloud.get(id).status == "notran" implies effects.get(id) == 0),
  }

  val safety = and {
    law1_launchAtMostOnce, law2_unknownFreezesWorkspace, law2_noIntentAppliedTwice,
    law3_oneProcessTree, law4_boundAndImmutable,
  }

  // Law 5 (liveness). Every unknown is eventually reconciled, if the child eventually exits and
  // the runner keeps running. Needs a model checker with temporal support (TLC or Apalache).
  // NOT checked by `quint run`.
  temporal law5_unknownIsReconciled =
    always(IDS.forall(id => journal.get(id).state == "unknown" implies
      eventually(Set("ran", "notran").contains(journal.get(id).state))))

  // Witnesses: these are expected to be VIOLATED, proving the interesting states are reachable.
  val witness_noUnknownEver = not(unknownOutstandingAtDispatcher)
  val witness_neverReconciledAsNotRun = IDS.forall(id => cloud.get(id).status != "notran")
  val witness_neverReconciledAsRan = IDS.forall(id => cloud.get(id).status != "ran")
  val witness_childNeverOutlivesRunner = not(runnerEpoch == 2 and someProcessAlive)
}

// The protocol as designed.
module protocol {
  import workspace(FREEZE_AT_DISPATCH = true, CLAIM_BEFORE_SPAWN = true, WAIT_FOR_QUIESCENCE = true, BIND_RESULTS = true).*
}

// Planted breaks. Each must violate the named law.
module break_fresh_id_retry {   // violates law2_*
  import workspace(FREEZE_AT_DISPATCH = false, CLAIM_BEFORE_SPAWN = true, WAIT_FOR_QUIESCENCE = true, BIND_RESULTS = true).*
}
module break_claim_after_effect {   // violates law1_launchAtMostOnce
  import workspace(FREEZE_AT_DISPATCH = true, CLAIM_BEFORE_SPAWN = false, WAIT_FOR_QUIESCENCE = true, BIND_RESULTS = true).*
}
module break_no_quiescence {   // violates law3_oneProcessTree and law4 (a false "notran")
  import workspace(FREEZE_AT_DISPATCH = true, CLAIM_BEFORE_SPAWN = true, WAIT_FOR_QUIESCENCE = false, BIND_RESULTS = true).*
}
module break_unbound_results {   // violates law4_boundAndImmutable
  import workspace(FREEZE_AT_DISPATCH = true, CLAIM_BEFORE_SPAWN = true, WAIT_FOR_QUIESCENCE = true, BIND_RESULTS = false).*
}
