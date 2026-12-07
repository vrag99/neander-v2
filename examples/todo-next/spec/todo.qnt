// Todo sync protocol, v2: two devices, one server, a lossy network.
//
// Twin of src/model/model.ts (the executable model). The two are kept in step by
// test/quint-conformance.test.ts, which replays traces from this file through the
// TypeScript model and compares every state.
//
// Design switches. All true is the correct design; each planted break flips one:
//   SEQUENCED           client sends only its outbox head; server applies seq = last+1 only
//   DEDUPE              server ignores ops it already applied (and re-acks them)
//   PERSIST_OUTBOX      the outbox survives a page reload
//   PULL_FILTERS        on pull, drop outbox ops the snapshot says were applied
//   PULL_KEEPS_PENDING  on pull, re-apply pending ops on top of the snapshot
//   SCOPED_IDS          todo ids carry the client id
module todo {
  const SEQUENCED: bool
  const DEDUPE: bool
  const PERSIST_OUTBOX: bool
  const PULL_FILTERS: bool
  const PULL_KEEPS_PENDING: bool
  const SCOPED_IDS: bool

  // ---- Bounds (same as DEFAULT_CONFIG in src/model/model.ts) ----
  pure val CLIENTS = Set("A", "B")
  pure val TITLES = Set("milk", "eggs")
  pure val MAX_OPS: str -> int = Map("A" -> 2, "B" -> 1)
  pure val MAX_TODOS = 1

  // A todo id is (client, n); with SCOPED_IDS = false the client part is empty: ("", n).
  type TodoId = (str, int)
  type Todo = { title: str, done: bool }
  type Op =
    | Add({ todo: TodoId, title: str })
    | Toggle(TodoId)
    | Rename({ todo: TodoId, title: str })
    | Delete(TodoId)
  type Msg = { client: str, seq: int, op: Op }
  type Ack = { client: str, seq: int }
  type Client = {
    view: TodoId -> Todo,     // what the user sees
    base: TodoId -> Todo,     // last snapshot plus own confirmed ops (persisted)
    baseVersion: int,         // server version of the last snapshot (persisted)
    outbox: List[Msg],        // ops not yet confirmed, in user order (persisted)
    nextSeq: int,
    nextTodo: int,
  }
  type Server = { todos: TodoId -> Todo, version: int, applied: str -> Set[int] }
  // Ghost state: facts no real component can see, kept so the laws can judge the truth.
  type Ghost = {
    applyCount: (str, int) -> int,
    log: str -> List[int],
    deleted: Set[TodoId],
    addIgnored: bool,
    opOnMissing: bool,
    reloadedWithPending: bool,
  }

  var clients: str -> Client
  var server: Server
  var requests: Set[Msg]   // in flight to the server; a set, so delivery may repeat or reorder
  var acks: Set[Ack]       // in flight to clients
  var ghost: Ghost

  // ---- Pure functions ----
  type Applied = { todos: TodoId -> Todo, missing: bool, addIgnored: bool }
  pure def applyOp(todos: TodoId -> Todo, op: Op): Applied =
    match op {
      | Add(a) =>
          if (todos.keys().contains(a.todo)) { todos: todos, missing: false, addIgnored: true }
          else { todos: todos.put(a.todo, { title: a.title, done: false }), missing: false, addIgnored: false }
      | Toggle(id) =>
          if (todos.keys().contains(id)) { todos: todos.set(id, { ...todos.get(id), done: not(todos.get(id).done) }), missing: false, addIgnored: false }
          else { todos: todos, missing: true, addIgnored: false }
      | Rename(r) =>
          if (todos.keys().contains(r.todo)) { todos: todos.set(r.todo, { ...todos.get(r.todo), title: r.title }), missing: false, addIgnored: false }
          else { todos: todos, missing: true, addIgnored: false }
      | Delete(id) =>
          if (todos.keys().contains(id)) { todos: todos.keys().exclude(Set(id)).mapBy(k => todos.get(k)), missing: false, addIgnored: false }
          else { todos: todos, missing: true, addIgnored: false }
    }
  pure def rebase(base: TodoId -> Todo, outbox: List[Msg]): TodoId -> Todo =
    outbox.foldl(base, (t, m) => applyOp(t, m.op).todos)
  pure def lastSeq(s: Server, c: str): int = s.applied.get(c).fold(0, (a, b) => if (b > a) b else a)
  pure def isApplied(s: Server, c: str, seq: int): bool =
    if (SEQUENCED) seq <= lastSeq(s, c) else s.applied.get(c).contains(seq)
  pure def todoIdFor(c: str, n: int): TodoId = if (SCOPED_IDS) (c, n) else ("", n)

  action init = all {
    clients' = CLIENTS.mapBy(c => { view: Map(), base: Map(), baseVersion: 0, outbox: List(), nextSeq: 1, nextTodo: 1 }),
    server' = { todos: Map(), version: 0, applied: CLIENTS.mapBy(c => Set()) },
    requests' = Set(),
    acks' = Set(),
    ghost' = { applyCount: Map(), log: CLIENTS.mapBy(c => List()), deleted: Set(),
               addIgnored: false, opOnMissing: false, reloadedWithPending: false },
  }

  // ---- User actions: optimistic view + outbox ----
  action userOp(c: str, op: Op): bool = {
    val cs = clients.get(c)
    all {
      cs.nextSeq <= MAX_OPS.get(c),
      clients' = clients.set(c, { ...cs,
        view: applyOp(cs.view, op).todos,
        outbox: cs.outbox.append({ client: c, seq: cs.nextSeq, op: op }),
        nextSeq: cs.nextSeq + 1,
        nextTodo: match op { | Add(_) => cs.nextTodo + 1 | _ => cs.nextTodo },
      }),
      server' = server, requests' = requests, acks' = acks, ghost' = ghost,
    }
  }
  action userAdd(c: str): bool = all {
    clients.get(c).nextTodo <= MAX_TODOS,
    nondet t = TITLES.oneOf()
    userOp(c, Add({ todo: todoIdFor(c, clients.get(c).nextTodo), title: t })),
  }
  action userToggle(c: str): bool = all {
    clients.get(c).view.keys() != Set(),
    nondet id = clients.get(c).view.keys().oneOf()
    userOp(c, Toggle(id)),
  }
  action userRename(c: str): bool = all {
    clients.get(c).view.keys() != Set(),
    nondet id = clients.get(c).view.keys().oneOf()
    nondet t = TITLES.oneOf()
    all { t != clients.get(c).view.get(id).title, userOp(c, Rename({ todo: id, title: t })) },
  }
  action userDelete(c: str): bool = all {
    clients.get(c).view.keys() != Set(),
    nondet id = clients.get(c).view.keys().oneOf()
    userOp(c, Delete(id)),
  }

  // ---- Network and server ----
  action send(c: str): bool = {
    val ob = clients.get(c).outbox
    all {
      ob.length() > 0,
      nondet i = (if (SEQUENCED) Set(0) else ob.indices()).oneOf()
      requests' = requests.union(Set(ob[i])),
      clients' = clients, server' = server, acks' = acks, ghost' = ghost,
    }
  }

  action serverReceive = all {
    requests != Set(),
    nondet m = requests.oneOf()
    val last = lastSeq(server, m.client)
    val seen = isApplied(server, m.client, m.seq)
    val apply = if (SEQUENCED) (if (DEDUPE) m.seq == last + 1 else m.seq <= last + 1)
                else not(DEDUPE and seen)
    val r = applyOp(server.todos, m.op)
    val k = (m.client, m.seq)
    all {
      server' = if (apply) { todos: r.todos, version: server.version + 1,
                             applied: server.applied.set(m.client, server.applied.get(m.client).union(Set(m.seq))) }
                else server,
      acks' = if (apply or seen) acks.union(Set({ client: m.client, seq: m.seq })) else acks,
      ghost' = if (apply) { ...ghost,
                 applyCount: ghost.applyCount.put(k, if (ghost.applyCount.keys().contains(k)) ghost.applyCount.get(k) + 1 else 1),
                 log: ghost.log.set(m.client, ghost.log.get(m.client).append(m.seq)),
                 deleted: match m.op { | Delete(id) => if (r.missing) ghost.deleted else ghost.deleted.union(Set(id)) | _ => ghost.deleted },
                 addIgnored: ghost.addIgnored or r.addIgnored,
                 opOnMissing: ghost.opOnMissing or r.missing,
               } else ghost,
      clients' = clients, requests' = requests,
    }
  }

  action dropRequest = all {
    requests != Set(),
    nondet m = requests.oneOf()
    requests' = requests.exclude(Set(m)),
    clients' = clients, server' = server, acks' = acks, ghost' = ghost,
  }

  action clientAck = all {
    acks != Set(),
    nondet a = acks.oneOf()
    val cs = clients.get(a.client)
    val confirmed = cs.outbox.select(m => if (SEQUENCED) m.seq <= a.seq else m.seq == a.seq)
    val rest = cs.outbox.select(m => not(if (SEQUENCED) m.seq <= a.seq else m.seq == a.seq))
    val base = rebase(cs.base, confirmed)
    all {
      clients' = clients.set(a.client, { ...cs, base: base, outbox: rest, view: rebase(base, rest) }),
      acks' = acks.exclude(Set(a)),
      server' = server, requests' = requests, ghost' = ghost,
    }
  }

  action dropAck = all {
    acks != Set(),
    nondet a = acks.oneOf()
    acks' = acks.exclude(Set(a)),
    clients' = clients, server' = server, requests' = requests, ghost' = ghost,
  }

  // The client fetches a snapshot (an atomic read).
  action pull(c: str): bool = {
    val cs = clients.get(c)
    val ob = if (PULL_FILTERS) cs.outbox.select(m => not(isApplied(server, c, m.seq))) else cs.outbox
    all {
      clients' = clients.set(c, { ...cs, base: server.todos, baseVersion: server.version, outbox: ob,
                                   view: if (PULL_KEEPS_PENDING) rebase(server.todos, ob) else server.todos }),
      server' = server, requests' = requests, acks' = acks, ghost' = ghost,
    }
  }

  // The page reloads: memory and the connection are lost; persisted state survives.
  action reload(c: str): bool = {
    val cs = clients.get(c)
    val ob = if (PERSIST_OUTBOX) cs.outbox else List()
    all {
      clients' = clients.set(c, { ...cs, outbox: ob, view: rebase(cs.base, ob) }),
      acks' = acks.filter(a => a.client != c),
      ghost' = { ...ghost, reloadedWithPending: ghost.reloadedWithPending or cs.outbox.length() > 0 },
      server' = server, requests' = requests,
    }
  }

  action step = any {
    nondet c = CLIENTS.oneOf()
    any { userAdd(c), userToggle(c), userRename(c), userDelete(c), send(c), pull(c), reload(c) },
    serverReceive, dropRequest, clientAck, dropAck,
  }

  // ---- Laws ----
  val appliedOnce = ghost.applyCount.keys().forall(k => ghost.applyCount.get(k) <= 1)
  val noLostWrite = CLIENTS.forall(c => 1.to(clients.get(c).nextSeq - 1).forall(q =>
    isApplied(server, c, q) or clients.get(c).outbox.indices().exists(i => clients.get(c).outbox[i].seq == q)))
  val perClientOrder = CLIENTS.forall(c => {
    val l = ghost.log.get(c)
    l.indices().forall(i => i == 0 or l[i] > l[i - 1])
  })
  val ackedMeansApplied = acks.forall(a => isApplied(server, a.client, a.seq))
  val noResurrection = server.todos.keys().forall(id => not(ghost.deleted.contains(id)))
  val noAddIgnored = not(ghost.addIgnored)
  val viewIsRebase = CLIENTS.forall(c => clients.get(c).view == rebase(clients.get(c).base, clients.get(c).outbox))
  val pullSkipsApplied = CLIENTS.forall(c => {
    val cs = clients.get(c)
    cs.baseVersion != server.version or cs.outbox.indices().forall(i => not(isApplied(server, c, cs.outbox[i].seq)))
  })
  val convergence = CLIENTS.forall(c => {
    val cs = clients.get(c)
    cs.outbox.length() > 0 or cs.baseVersion != server.version or cs.view == server.todos
  })
  val laws = and {
    appliedOnce, noLostWrite, perClientOrder, ackedMeansApplied, noResurrection,
    noAddIgnored, viewIsRebase, pullSkipsApplied, convergence,
  }

  // ---- Witnesses: each must be VIOLATED, proving the situation is reachable ----
  val witness_editOfDeletedTodo = not(ghost.opOnMissing)
  val witness_bothPending = not(CLIENTS.forall(c => clients.get(c).outbox.length() > 0))
  val witness_reloadWithPending = not(ghost.reloadedWithPending)
  val witness_ackLost = not(CLIENTS.exists(c => clients.get(c).outbox.indices().exists(i =>
    isApplied(server, c, clients.get(c).outbox[i].seq))))
}

module correct {
  import todo(SEQUENCED = true, DEDUPE = true, PERSIST_OUTBOX = true, PULL_FILTERS = true, PULL_KEEPS_PENDING = true, SCOPED_IDS = true).*
}
module noDedupe {
  import todo(SEQUENCED = true, DEDUPE = false, PERSIST_OUTBOX = true, PULL_FILTERS = true, PULL_KEEPS_PENDING = true, SCOPED_IDS = true).*
}
module noSequence {
  import todo(SEQUENCED = false, DEDUPE = true, PERSIST_OUTBOX = true, PULL_FILTERS = true, PULL_KEEPS_PENDING = true, SCOPED_IDS = true).*
}
module memoryOutbox {
  import todo(SEQUENCED = true, DEDUPE = true, PERSIST_OUTBOX = false, PULL_FILTERS = true, PULL_KEEPS_PENDING = true, SCOPED_IDS = true).*
}
module pullForgetsPending {
  import todo(SEQUENCED = true, DEDUPE = true, PERSIST_OUTBOX = true, PULL_FILTERS = true, PULL_KEEPS_PENDING = false, SCOPED_IDS = true).*
}
module pullNoFilter {
  import todo(SEQUENCED = true, DEDUPE = true, PERSIST_OUTBOX = true, PULL_FILTERS = false, PULL_KEEPS_PENDING = true, SCOPED_IDS = true).*
}
module sharedIds {
  import todo(SEQUENCED = true, DEDUPE = true, PERSIST_OUTBOX = true, PULL_FILTERS = true, PULL_KEEPS_PENDING = true, SCOPED_IDS = false).*
}
