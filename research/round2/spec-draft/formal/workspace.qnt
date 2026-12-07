// -*- mode: Bluespec; -*-
// Workspace mutation protocol, laws 1-5 (research/round2/synthesis.md, Q5). Version 2.
//
// Bounds: two chats (each with its own admitting session), one workspace, three call IDs,
// two intents, two argument digests, two kinds of command, three runner epochs (two crashes),
// one changed-argument resend.
// Faults: runner crash at any step (including between OS spawn and registering the child),
// lost / reordered / duplicated result messages, a descendant that outlives its parent and
// its runner, a resend of an admitted ID with different arguments, two sessions racing to admit.
// Not modelled: the sandbox, cancellation, revocation, partial effects of a killed command.
//
// What the runner may use to reconcile: its journal, the OS state of the process tree it can
// identify, and the workspace pre/postimage for declared file effects. It never reads `ghost`.
//
// Each action maps to one contract message (mapping.yaml).

module workspace {
  // Switches for planted breaks. The values of the real protocol are in module `protocol`.
  const FREEZE_AT_DISPATCH: bool   // no new mutation while an unknown or undecided call is outstanding
  const ADMIT_ATOMIC: bool         // admission re-checks its guard in the one workspace authority
  const CHECK_DIGEST: bool         // an admitted ID keeps its argument digest; a changed resend is rejected
  const CLAIM_BEFORE_SPAWN: bool   // durable claim (ID, digest, kind, tree label) before the OS spawn
  const QUIESCENCE: str            // how the runner decides a tree is gone:
                                   //   "tree"       by a label written in the claim: parent and descendants (real protocol)
                                   //   "registered" only children whose pid it journaled after spawning
                                   //   "parent"     parent exit only
                                   //   "none"       no check
  const RECONCILE: str             // "evidence": file postimage or else ask the user (real protocol)
                                   // "assume_not_run": no visible change means it did not run
  const BIND_RESULTS: bool         // results accepted only for the trusted epoch; terminal receipts never rewritten
  const STAMP_LAUNCH_EPOCH: bool   // a receipt carries the epoch that claimed the call, not the epoch reporting it

  pure val CHATS = Set("chatA", "chatB")
  pure val IDS = Set(1, 2, 3)
  pure val INTENTS = Set("X", "Y")
  pure val DIGESTS = Set("d1", "d2")
  pure val KINDS = Set("file", "external")   // declared file effect in the checkout | effect outside it
  pure val MAX_EPOCH = 3
  pure val SYSTEM_VERDICTS = Set("ok", "ran", "notran")
  pure val OUTSTANDING = Set("unknown", "needs_user")

  type Call = { status: str, chat: str, intent: str, digest: str, kind: str, rEpoch: int, rDigest: str }
  type Proposal = { id: int, intent: str, digest: str, kind: str }
  type Entry = { state: str, epoch: int, digest: str, kind: str, registered: bool }
  type Msg = { id: int, epoch: int, launchEpoch: int, digest: str, outcome: str }
  type Tree = { parent: str, child: bool }
  type Seen = { status: str, rEpoch: int, rDigest: str }
  type Ghost = {
    launches: int -> int, launchedDigest: int -> str, effects: int -> int, admittedDigest: int -> str,
    firstTerminal: int -> Seen, staleAccepted: bool, resends: int,
  }

  // Sessions (one DO per chat): a request a chat has checked and not yet admitted.
  var prop: str -> Proposal       // id 0 = none
  // Workspace dispatcher. Durable.
  var cloud: int -> Call          // status: none | pending | ok | unknown | needs_user | ran | notran | user_resolved
  var cloudEpoch: int             // runner epoch the dispatcher currently trusts
  var net: Set[Msg]               // result messages in flight
  // Runner (device daemon).
  var runnerEpoch: int
  var journal: int -> Entry       // durable. state: absent | claimed | done | unknown | needs_user | ran | notran | user_resolved
  var active: int                 // in-memory slot, lost on crash. 0 = none
  // The world, observable by the runner only as stated in `seesAlive` and `Reconcile`.
  var tree: int -> Tree           // parent: none | running | exited
  var fileChanged: int -> bool    // workspace postimage differs from the claim's preimage
  // Ground truth and history, used only by the laws.
  var ghost: Ghost

  def outstandingAtDispatcher = IDS.exists(j => OUTSTANDING.contains(cloud.get(j).status))
  def pendingAtDispatcher = IDS.exists(j => cloud.get(j).status == "pending")
  def outstandingInJournal = IDS.exists(j => OUTSTANDING.contains(journal.get(j).state))
  def reallyAlive(id) = tree.get(id).parent == "running" or tree.get(id).child

  // What the runner can observe about a call's process tree.
  def seesAlive(id) =
    if (QUIESCENCE == "none") false
    else if (QUIESCENCE == "parent") tree.get(id).parent == "running"
    else if (QUIESCENCE == "registered" and active != id) journal.get(id).registered and reallyAlive(id)
    else reallyAlive(id)
  def seesAnyAlive = IDS.exists(j => seesAlive(j))

  // The environment assumption about retries: an intent is re-issued only if no earlier call
  // for it is in flight or known to have happened. Models do retry after "unknown" (spike T6-E).
  def mayIssue(intent) = IDS.forall(j => cloud.get(j).intent != intent
    or Set("notran", "unknown", "needs_user", "user_resolved").contains(cloud.get(j).status))
  def workspaceFree = not(pendingAtDispatcher) and (FREEZE_AT_DISPATCH implies not(outstandingAtDispatcher))

  action init = all {
    prop' = CHATS.mapBy(_ => { id: 0, intent: "", digest: "", kind: "" }),
    cloud' = IDS.mapBy(_ => { status: "none", chat: "", intent: "", digest: "", kind: "", rEpoch: 0, rDigest: "" }),
    cloudEpoch' = 1,
    net' = Set(),
    runnerEpoch' = 1,
    journal' = IDS.mapBy(_ => { state: "absent", epoch: 0, digest: "", kind: "", registered: false }),
    active' = 0,
    tree' = IDS.mapBy(_ => { parent: "none", child: false }),
    fileChanged' = IDS.mapBy(_ => false),
    ghost' = {
      launches: IDS.mapBy(_ => 0), launchedDigest: IDS.mapBy(_ => ""), effects: IDS.mapBy(_ => 0),
      admittedDigest: IDS.mapBy(_ => ""), firstTerminal: IDS.mapBy(_ => { status: "", rEpoch: 0, rDigest: "" }),
      staleAccepted: false, resends: 0,
    },
  }

  // A chat's session checks the workspace and prepares a mutation under a fresh call ID.
  action Propose(chat: str, id: int, intent: str, digest: str, kind: str): bool = all {
    prop.get(chat).id == 0,
    cloud.get(id).status == "none",
    CHATS.forall(c => prop.get(c).id != id),
    mayIssue(intent),
    workspaceFree,
    prop' = prop.set(chat, { id: id, intent: intent, digest: digest, kind: kind }),
    cloud' = cloud, cloudEpoch' = cloudEpoch, net' = net, runnerEpoch' = runnerEpoch, journal' = journal,
    active' = active, tree' = tree, fileChanged' = fileChanged, ghost' = ghost,
  }

  // The dispatcher admits the proposal, or refuses it.
  action Admit(chat: str): bool = {
    val p = prop.get(chat)
    val ok = mayIssue(p.intent) and (ADMIT_ATOMIC implies workspaceFree)
    all {
      p.id != 0,
      cloud.get(p.id).status == "none",
      prop' = prop.set(chat, { id: 0, intent: "", digest: "", kind: "" }),
      cloud' = if (ok) cloud.set(p.id, { status: "pending", chat: chat, intent: p.intent, digest: p.digest, kind: p.kind, rEpoch: 0, rDigest: "" }) else cloud,
      ghost' = if (ok) { ...ghost, admittedDigest: ghost.admittedDigest.set(p.id, p.digest) } else ghost,
      cloudEpoch' = cloudEpoch, net' = net, runnerEpoch' = runnerEpoch, journal' = journal,
      active' = active, tree' = tree, fileChanged' = fileChanged,
    }
  }

  // Someone re-sends an admitted ID with different arguments. The dispatcher must refuse.
  action ResendChanged(id: int): bool = all {
    cloud.get(id).status == "pending",
    ghost.resends < 1,
    cloud' = if (CHECK_DIGEST) cloud else cloud.setBy(id, c => { ...c, digest: if (c.digest == "d1") "d2" else "d1" }),
    ghost' = { ...ghost, resends: ghost.resends + 1 },
    prop' = prop, cloudEpoch' = cloudEpoch, net' = net, runnerEpoch' = runnerEpoch, journal' = journal,
    active' = active, tree' = tree, fileChanged' = fileChanged,
  }

  // Runner writes the durable claim: ID, argument digest, kind, and the label its process tree will carry.
  action Claim(id: int): bool = all {
    CLAIM_BEFORE_SPAWN,
    cloud.get(id).status == "pending",
    journal.get(id).state == "absent",
    active == 0,
    not(outstandingInJournal),
    not(seesAnyAlive),
    journal' = journal.set(id, { state: "claimed", epoch: runnerEpoch, digest: cloud.get(id).digest, kind: cloud.get(id).kind, registered: false }),
    prop' = prop, cloud' = cloud, cloudEpoch' = cloudEpoch, net' = net, runnerEpoch' = runnerEpoch,
    active' = active, tree' = tree, fileChanged' = fileChanged, ghost' = ghost,
  }

  // Runner spawns the command (the OS call returns; the child is not yet registered).
  action Spawn(id: int): bool = all {
    cloud.get(id).status == "pending",
    active == 0,
    tree.get(id).parent == "none" or not(CLAIM_BEFORE_SPAWN),
    if (CLAIM_BEFORE_SPAWN) all {
      journal.get(id).state == "claimed",
      journal.get(id).epoch == runnerEpoch,
      CHECK_DIGEST implies cloud.get(id).digest == journal.get(id).digest,
    } else all {
      journal.get(id).state == "absent",
      not(outstandingInJournal),
      not(seesAnyAlive),
    },
    active' = id,
    tree' = tree.set(id, { parent: "running", child: false }),
    ghost' = { ...ghost,
      launches: ghost.launches.setBy(id, n => n + 1),
      launchedDigest: ghost.launchedDigest.set(id, if (CHECK_DIGEST and CLAIM_BEFORE_SPAWN) journal.get(id).digest else cloud.get(id).digest) },
    prop' = prop, cloud' = cloud, cloudEpoch' = cloudEpoch, net' = net, runnerEpoch' = runnerEpoch,
    journal' = journal, fileChanged' = fileChanged,
  }

  // Runner journals the child's pid. Only the "registered" break depends on this.
  action Register(id: int): bool = all {
    active == id,
    journal.get(id).state == "claimed",
    not(journal.get(id).registered),
    journal' = journal.setBy(id, e => { ...e, registered: true }),
    prop' = prop, cloud' = cloud, cloudEpoch' = cloudEpoch, net' = net, runnerEpoch' = runnerEpoch,
    active' = active, tree' = tree, fileChanged' = fileChanged, ghost' = ghost,
  }

  // The command takes effect and its parent process exits, possibly leaving a descendant behind.
  // Needs no runner. A "file" command changes the checkout; an "external" one leaves it untouched.
  action ParentExit(id: int, leavesChild: bool): bool = all {
    tree.get(id).parent == "running",
    tree' = tree.set(id, { parent: "exited", child: leavesChild }),
    fileChanged' = fileChanged.set(id, cloud.get(id).kind == "file"),
    ghost' = { ...ghost, effects: ghost.effects.setBy(id, n => n + 1) },
    prop' = prop, cloud' = cloud, cloudEpoch' = cloudEpoch, net' = net, runnerEpoch' = runnerEpoch,
    journal' = journal, active' = active,
  }

  // A descendant exits by itself.
  action ChildExit(id: int): bool = all {
    tree.get(id).child,
    tree' = tree.setBy(id, t => { ...t, child: false }),
    prop' = prop, cloud' = cloud, cloudEpoch' = cloudEpoch, net' = net, runnerEpoch' = runnerEpoch,
    journal' = journal, active' = active, fileChanged' = fileChanged, ghost' = ghost,
  }

  // After a restart the runner kills what is left of an unknown call's tree, if it can see it.
  action KillTree(id: int): bool = all {
    journal.get(id).state == "unknown",
    seesAlive(id),
    tree' = tree.setBy(id, t => { parent: if (t.parent == "running") "exited" else t.parent, child: false }),
    prop' = prop, cloud' = cloud, cloudEpoch' = cloudEpoch, net' = net, runnerEpoch' = runnerEpoch,
    journal' = journal, active' = active, fileChanged' = fileChanged, ghost' = ghost,
  }

  // Runner journals the receipt and sends it, once the whole tree it launched is gone.
  action Receipt(id: int): bool = all {
    active == id,
    tree.get(id).parent == "exited",
    not(seesAlive(id)),
    val claimed = journal.get(id).state == "claimed"
    val entry = if (claimed) { ...journal.get(id), state: "done" }
                else { state: "done", epoch: runnerEpoch, digest: cloud.get(id).digest, kind: cloud.get(id).kind, registered: false }
    all {
      journal' = journal.set(id, entry),
      net' = net.union(Set({ id: id, epoch: runnerEpoch, launchEpoch: entry.epoch, digest: entry.digest, outcome: "ok" })),
    },
    active' = 0,
    prop' = prop, cloud' = cloud, cloudEpoch' = cloudEpoch, runnerEpoch' = runnerEpoch,
    tree' = tree, fileChanged' = fileChanged, ghost' = ghost,
  }

  // Runner dies and restarts in a new epoch. Memory is lost; processes are not killed.
  // Every claim without a receipt becomes unknown.
  action Crash = all {
    runnerEpoch < MAX_EPOCH,
    runnerEpoch' = runnerEpoch + 1,
    active' = 0,
    journal' = journal.keys().mapBy(j =>
      if (journal.get(j).state == "claimed") { ...journal.get(j), state: "unknown" } else journal.get(j)),
    prop' = prop, cloud' = cloud, cloudEpoch' = cloudEpoch, net' = net,
    tree' = tree, fileChanged' = fileChanged, ghost' = ghost,
  }

  // The restarted runner connects; the dispatcher moves to its epoch.
  action Hello = all {
    cloudEpoch < runnerEpoch,
    cloudEpoch' = runnerEpoch,
    prop' = prop, cloud' = cloud, net' = net, runnerEpoch' = runnerEpoch, journal' = journal,
    active' = active, tree' = tree, fileChanged' = fileChanged, ghost' = ghost,
  }

  // Runner sends what its journal says about a call.
  action Report(id: int): bool = {
    val e = journal.get(id)
    val m = { id: id, epoch: runnerEpoch, launchEpoch: if (STAMP_LAUNCH_EPOCH) e.epoch else runnerEpoch,
              digest: e.digest, outcome: if (e.state == "done") "ok" else e.state }
    all {
      Set("done", "unknown", "needs_user", "ran", "notran").contains(e.state),
      not(net.contains(m)),
      net' = net.union(Set(m)),
      prop' = prop, cloud' = cloud, cloudEpoch' = cloudEpoch, runnerEpoch' = runnerEpoch, journal' = journal,
      active' = active, tree' = tree, fileChanged' = fileChanged, ghost' = ghost,
    }
  }

  // A result message is lost.
  action Drop(m: Msg): bool = all {
    net.contains(m),
    net' = net.exclude(Set(m)),
    prop' = prop, cloud' = cloud, cloudEpoch' = cloudEpoch, runnerEpoch' = runnerEpoch, journal' = journal,
    active' = active, tree' = tree, fileChanged' = fileChanged, ghost' = ghost,
  }

  // A result message arrives, in any order. The dispatcher accepts or rejects it.
  action Deliver(m: Msg): bool = {
    val cur = cloud.get(m.id).status
    val accept =
      if (BIND_RESULTS)
        m.epoch == cloudEpoch and (cur == "pending" or (cur == "unknown" and Set("needs_user", "ran", "notran").contains(m.outcome)))
      else cur != "none"
    val seen = { status: m.outcome, rEpoch: m.launchEpoch, rDigest: m.digest }
    all {
      net.contains(m),
      net' = net.exclude(Set(m)),
      cloud' = if (accept) cloud.setBy(m.id, c => { ...c, status: m.outcome, rEpoch: m.launchEpoch, rDigest: m.digest }) else cloud,
      ghost' = { ...ghost,
        firstTerminal: if (accept and SYSTEM_VERDICTS.contains(m.outcome) and ghost.firstTerminal.get(m.id).status == "")
                         ghost.firstTerminal.set(m.id, seen) else ghost.firstTerminal,
        staleAccepted: ghost.staleAccepted or (accept and m.epoch != cloudEpoch) },
      prop' = prop, cloudEpoch' = cloudEpoch, runnerEpoch' = runnerEpoch, journal' = journal,
      active' = active, tree' = tree, fileChanged' = fileChanged,
    }
  }

  // Local inspection of an unknown call, using only what the runner can observe:
  // the tree it can identify is gone, and the checkout's postimage.
  //   postimage changed                      -> "ran"
  //   declared file effect, postimage intact -> "notran"
  //   effect outside the checkout            -> "needs_user" (the runner cannot tell)
  action Reconcile(id: int): bool = all {
    journal.get(id).state == "unknown",
    not(seesAlive(id)),
    val verdict =
      if (fileChanged.get(id)) "ran"
      else if (journal.get(id).kind == "file" or RECONCILE == "assume_not_run") "notran"
      else "needs_user"
    journal' = journal.setBy(id, e => { ...e, state: verdict }),
    prop' = prop, cloud' = cloud, cloudEpoch' = cloudEpoch, net' = net, runnerEpoch' = runnerEpoch,
    active' = active, tree' = tree, fileChanged' = fileChanged, ghost' = ghost,
  }

  // The user, shown an undecided call, resolves it. The system makes no claim about what ran.
  action UserDecides(id: int): bool = all {
    cloud.get(id).status == "needs_user",
    cloud' = cloud.setBy(id, c => { ...c, status: "user_resolved" }),
    prop' = prop, cloudEpoch' = cloudEpoch, net' = net, runnerEpoch' = runnerEpoch, journal' = journal,
    active' = active, tree' = tree, fileChanged' = fileChanged, ghost' = ghost,
  }

  // The runner learns the user's decision and unfreezes.
  action LearnDecision(id: int): bool = all {
    journal.get(id).state == "needs_user",
    cloud.get(id).status == "user_resolved",
    journal' = journal.setBy(id, e => { ...e, state: "user_resolved" }),
    prop' = prop, cloud' = cloud, cloudEpoch' = cloudEpoch, net' = net, runnerEpoch' = runnerEpoch,
    active' = active, tree' = tree, fileChanged' = fileChanged, ghost' = ghost,
  }

  action step = any {
    nondet chat = CHATS.oneOf()
    nondet id = IDS.oneOf()
    nondet intent = INTENTS.oneOf()
    nondet digest = DIGESTS.oneOf()
    nondet kind = KINDS.oneOf()
    Propose(chat, id, intent, digest, kind),
    nondet chat = CHATS.oneOf()
    Admit(chat),
    nondet id = IDS.oneOf()
    nondet leaves = Set(true, false).oneOf()
    any {
      ResendChanged(id), Claim(id), Spawn(id), Register(id), ParentExit(id, leaves), ChildExit(id), KillTree(id),
      Receipt(id), Report(id), Reconcile(id), UserDecides(id), LearnDecision(id),
    },
    Crash,
    Hello,
    all { net != Set(), nondet m = net.oneOf() any { Drop(m), Deliver(m) } },
  }

  // ---- The laws ----

  // Law 1. A mutation ID launches at most once, and with the arguments it was admitted with.
  val law1_launchOnceWithAdmittedArguments = IDS.forall(id => and {
    ghost.launches.get(id) <= 1,
    ghost.launches.get(id) == 0 or ghost.launchedDigest.get(id) == ghost.admittedDigest.get(id),
  })

  // Law 2. While any call on the workspace is unknown or awaiting the user, no other mutation is
  // admitted, from any chat; and at most one mutation is in flight.
  val law2_unknownFreezesWorkspace = and {
    outstandingAtDispatcher implies not(pendingAtDispatcher),
    IDS.filter(id => cloud.get(id).status == "pending").size() <= 1,
  }
  // The harm law 2 prevents: one intended change applied twice without the user having decided.
  val law2_noIntentAppliedTwice = INTENTS.forall(x => {
    val calls = IDS.filter(id => cloud.get(id).intent == x)
    calls.exists(id => cloud.get(id).status == "user_resolved")
      or calls.fold(0, (sum, id) => sum + ghost.effects.get(id)) <= 1
  })

  // Law 3. One process tree mutates the workspace at a time: parents and descendants both count.
  val law3_oneProcessTree = IDS.filter(id => reallyAlive(id)).size() <= 1

  // Law 4. A result is accepted only from the trusted reporting epoch. A system verdict never
  // changes, in status or payload; its payload names the epoch that claimed the call and the
  // admitted arguments; and it tells the truth.
  val law4_boundImmutableTruthful = and {
    not(ghost.staleAccepted),
    IDS.forall(id => {
      val c = cloud.get(id)
      val first = ghost.firstTerminal.get(id)
      and {
        first.status == "" or (c.status == first.status and c.rEpoch == first.rEpoch and c.rDigest == first.rDigest),
        SYSTEM_VERDICTS.contains(c.status) implies (c.rEpoch == journal.get(id).epoch and c.rDigest == ghost.admittedDigest.get(id)),
        Set("ok", "ran").contains(c.status) implies ghost.effects.get(id) >= 1,
        c.status == "notran" implies ghost.effects.get(id) == 0,
      }
    }),
  }

  // Law 5, safety half. The system never issues its own verdict on a command whose effect it
  // cannot observe: after a lost receipt, such a call can only end with the user.
  val law5_ambiguousGoesToUser = IDS.forall(id =>
    (cloud.get(id).kind == "external" and journal.get(id).state != "done")
      implies not(SYSTEM_VERDICTS.contains(cloud.get(id).status)))

  val safety = and {
    law1_launchOnceWithAdmittedArguments, law2_unknownFreezesWorkspace, law2_noIntentAppliedTwice,
    law3_oneProcessTree, law4_boundImmutableTruthful, law5_ambiguousGoesToUser,
  }

  // Law 5, liveness half. NOT checked by `quint run`; needs TLC or Apalache (Java). UNRUN.
  // Premises (weak fairness unless stated):
  //   F1 the runner keeps doing its local work: KillTree, Reconcile, Report, LearnDecision
  //   F2 a restarted runner reconnects: Hello
  //   F3 delivery is fair: a result that keeps being re-sent is eventually accepted (strong fairness,
  //      because Drop can disable Deliver again and again)
  //   F4 crashes stop (true here: MAX_EPOCH)
  // Promises:
  //   P1 eventual local inspection: every unknown journal entry leaves "unknown"
  //   P2 eventual notification: the dispatcher eventually shows what the journal settled on
  //   P3 a user decision is reachable: an undecided call is shown as "needs_user", where
  //      UserDecides is enabled. The user is not assumed to act.
  def settledLocally(id) = Set("ran", "notran", "needs_user", "user_resolved").contains(journal.get(id).state)
  action DeliverAccepted(id: int): bool = {
    nondet m = net.filter(x => x.id == id and x.epoch == cloudEpoch).oneOf()
    Deliver(m)
  }
  temporal fairness = and {
    IDS.forall(id => and {
      weakFair(KillTree(id), ghost), weakFair(Reconcile(id), ghost), weakFair(Report(id), ghost),
      weakFair(LearnDecision(id), ghost), strongFair(DeliverAccepted(id), ghost),
    }),
    weakFair(Hello, ghost),
  }
  temporal law5_unknownIsResolvedOrHandedToUser = fairness implies IDS.forall(id => and {
    always(journal.get(id).state == "unknown" implies eventually(settledLocally(id))),
    always((settledLocally(id) and cloud.get(id).status != "none") implies
      eventually(Set("ran", "notran", "needs_user", "user_resolved").contains(cloud.get(id).status))),
  })

  // Witnesses: each must be VIOLATED, proving the state it names is reachable. Their
  // counterexamples are the replay corpus.
  val witness_unknown = not(outstandingAtDispatcher)
  val witness_reconciledNotRun = IDS.forall(id => cloud.get(id).status != "notran")
  val witness_reconciledRan = IDS.forall(id => cloud.get(id).status != "ran")
  val witness_userDecided = IDS.forall(id => journal.get(id).state != "user_resolved")
  val witness_childOutlivesRunner = not(runnerEpoch > 1 and IDS.exists(id => tree.get(id).child))
  val witness_secondCrash = runnerEpoch < 3
  val witness_changedResendRefused = not(ghost.resends == 1 and IDS.exists(id => ghost.launches.get(id) == 1))
  val witness_admissionRefused = not(CHATS.exists(c => prop.get(c).id != 0) and pendingAtDispatcher)
}

// The protocol as designed.
module protocol {
  import workspace(FREEZE_AT_DISPATCH = true, ADMIT_ATOMIC = true, CHECK_DIGEST = true, CLAIM_BEFORE_SPAWN = true,
    QUIESCENCE = "tree", RECONCILE = "evidence", BIND_RESULTS = true, STAMP_LAUNCH_EPOCH = true).*

  pure val lostUnknown = { id: 1, epoch: 2, launchEpoch: 1, digest: "d1", outcome: "unknown" }
  def stuck = and {
    journal.get(1).state == "unknown", cloud.get(1).status == "pending", net == Set(),
    not(seesAlive(1)), runnerEpoch == 2, cloudEpoch == 2,
  }

  // Astra's starvation run (round 4). Report/Drop returns to the same state for ever while
  // Reconcile(1) stays enabled and is never taken. Legal without fairness; excluded by F1
  // (Reconcile continuously enabled) and by F3 (Deliver enabled infinitely often).
  run starvationWithoutFairnessTest =
    init.then(Propose("chatA", 1, "X", "d1", "file")).then(Admit("chatA")).then(Claim(1))
      .then(Crash).then(Hello).expect(stuck)
      .then(Report(1)).then(Drop(lostUnknown)).expect(stuck)
      .then(Report(1)).then(Drop(lostUnknown)).expect(stuck)

  // The same prefix under a fair schedule: inspected locally, then the dispatcher is told.
  run fairScheduleResolvesTest =
    init.then(Propose("chatA", 1, "X", "d1", "file")).then(Admit("chatA")).then(Claim(1))
      .then(Crash).then(Hello).expect(stuck)
      .then(Reconcile(1)).then(Report(1))
      .then(Deliver({ id: 1, epoch: 2, launchEpoch: 1, digest: "d1", outcome: "notran" }))
      .expect(cloud.get(1).status == "notran" and not(outstandingAtDispatcher))

  // A command with an effect outside the checkout: the runner cannot tell, so the user decides.
  run ambiguousReachesUserTest =
    init.then(Propose("chatA", 1, "X", "d1", "external")).then(Admit("chatA")).then(Claim(1)).then(Spawn(1))
      .then(ParentExit(1, false)).then(Crash).then(Hello)
      .then(Reconcile(1)).expect(journal.get(1).state == "needs_user")
      .then(Report(1)).then(Deliver({ id: 1, epoch: 2, launchEpoch: 1, digest: "d1", outcome: "needs_user" }))
      .expect(cloud.get(1).status == "needs_user" and not(workspaceFree))
      .then(UserDecides(1)).then(LearnDecision(1))
      .expect(workspaceFree and not(outstandingInJournal))
}

// Planted breaks. Each must violate the law named in check.sh.
module break_fresh_id_retry {
  import workspace(FREEZE_AT_DISPATCH = false, ADMIT_ATOMIC = true, CHECK_DIGEST = true, CLAIM_BEFORE_SPAWN = true,
    QUIESCENCE = "tree", RECONCILE = "evidence", BIND_RESULTS = true, STAMP_LAUNCH_EPOCH = true).*
}
module break_racing_admission {
  import workspace(FREEZE_AT_DISPATCH = true, ADMIT_ATOMIC = false, CHECK_DIGEST = true, CLAIM_BEFORE_SPAWN = true,
    QUIESCENCE = "tree", RECONCILE = "evidence", BIND_RESULTS = true, STAMP_LAUNCH_EPOCH = true).*
}
module break_changed_arguments {
  import workspace(FREEZE_AT_DISPATCH = true, ADMIT_ATOMIC = true, CHECK_DIGEST = false, CLAIM_BEFORE_SPAWN = true,
    QUIESCENCE = "tree", RECONCILE = "evidence", BIND_RESULTS = true, STAMP_LAUNCH_EPOCH = true).*
}
module break_claim_after_effect {
  import workspace(FREEZE_AT_DISPATCH = true, ADMIT_ATOMIC = true, CHECK_DIGEST = true, CLAIM_BEFORE_SPAWN = false,
    QUIESCENCE = "tree", RECONCILE = "evidence", BIND_RESULTS = true, STAMP_LAUNCH_EPOCH = true).*
}
module break_no_quiescence {
  import workspace(FREEZE_AT_DISPATCH = true, ADMIT_ATOMIC = true, CHECK_DIGEST = true, CLAIM_BEFORE_SPAWN = true,
    QUIESCENCE = "none", RECONCILE = "evidence", BIND_RESULTS = true, STAMP_LAUNCH_EPOCH = true).*
}
module break_parent_exit_is_quiescence {
  import workspace(FREEZE_AT_DISPATCH = true, ADMIT_ATOMIC = true, CHECK_DIGEST = true, CLAIM_BEFORE_SPAWN = true,
    QUIESCENCE = "parent", RECONCILE = "evidence", BIND_RESULTS = true, STAMP_LAUNCH_EPOCH = true).*
}
module break_unregistered_child_invisible {
  import workspace(FREEZE_AT_DISPATCH = true, ADMIT_ATOMIC = true, CHECK_DIGEST = true, CLAIM_BEFORE_SPAWN = true,
    QUIESCENCE = "registered", RECONCILE = "evidence", BIND_RESULTS = true, STAMP_LAUNCH_EPOCH = true).*
}
module break_reconcile_assumes_not_run {
  import workspace(FREEZE_AT_DISPATCH = true, ADMIT_ATOMIC = true, CHECK_DIGEST = true, CLAIM_BEFORE_SPAWN = true,
    QUIESCENCE = "tree", RECONCILE = "assume_not_run", BIND_RESULTS = true, STAMP_LAUNCH_EPOCH = true).*
}
module break_unbound_results {
  import workspace(FREEZE_AT_DISPATCH = true, ADMIT_ATOMIC = true, CHECK_DIGEST = true, CLAIM_BEFORE_SPAWN = true,
    QUIESCENCE = "tree", RECONCILE = "evidence", BIND_RESULTS = false, STAMP_LAUNCH_EPOCH = true).*
}
module break_conflated_epochs {
  import workspace(FREEZE_AT_DISPATCH = true, ADMIT_ATOMIC = true, CHECK_DIGEST = true, CLAIM_BEFORE_SPAWN = true,
    QUIESCENCE = "tree", RECONCILE = "evidence", BIND_RESULTS = true, STAMP_LAUNCH_EPOCH = false).*
}
