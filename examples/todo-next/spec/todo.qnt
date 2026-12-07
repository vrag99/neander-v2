// Todo app: client with optimistic updates + an outbox, an unreliable network,
// and a server that applies operations. Checked with `quint run`.
//
// Design switches (each `false` is a deliberately broken design, a "mutant"):
//   DEDUPE   : server remembers applied op IDs and ignores repeats
//   IN_ORDER : client sends only the head of its outbox, next one after the ack
module todo {
  const DEDUPE: bool
  const IN_ORDER: bool

  // ---- Small domains keep the state space checkable ----
  pure val TODO_IDS = Set(1, 2)
  pure val TITLES = Set("milk", "eggs")
  pure val MAX_OPS = 5

  type Todo = { title: str, done: bool }
  type Op =
    | Add({ todo: int, title: str })
    | Toggle(int)
    | Rename({ todo: int, title: str })
    | Delete(int)
  type Msg = { opId: int, op: Op }

  // ---- State ----
  var clientTodos: int -> Todo   // what the user sees (optimistic)
  var outbox: List[Msg]          // ops not yet acknowledged, in user order
  var usedIds: Set[int]          // todo IDs ever created (IDs are never reused)
  var nextOpId: int
  var toServer: Set[Msg]         // in flight; a set, so delivery can repeat or reorder
  var serverTodos: int -> Todo   // the source of truth
  var applied: Set[int]          // op IDs the server has applied
  var acks: Set[int]             // acknowledgements in flight to the client

  // ---- Pure domain function, shared by client and server ----
  pure def apply(todos: int -> Todo, op: Op): int -> Todo =
    match op {
      | Add(a) => if (todos.keys().contains(a.todo)) todos
                  else todos.put(a.todo, { title: a.title, done: false })
      | Toggle(id) => if (todos.keys().contains(id))
                        todos.set(id, { ...todos.get(id), done: not(todos.get(id).done) })
                      else todos
      | Rename(r) => if (todos.keys().contains(r.todo))
                       todos.set(r.todo, { ...todos.get(r.todo), title: r.title })
                     else todos
      | Delete(id) => todos.keys().exclude(Set(id)).mapBy(k => todos.get(k))
    }

  action init = all {
    clientTodos' = Map(),
    outbox' = List(),
    usedIds' = Set(),
    nextOpId' = 1,
    toServer' = Set(),
    serverTodos' = Map(),
    applied' = Set(),
    acks' = Set(),
  }

  // A user command: update the view optimistically and append to the outbox.
  action userDoes(op: Op): bool = all {
    nextOpId <= MAX_OPS,
    clientTodos' = apply(clientTodos, op),
    outbox' = outbox.append({ opId: nextOpId, op: op }),
    nextOpId' = nextOpId + 1,
    toServer' = toServer, serverTodos' = serverTodos, applied' = applied, acks' = acks,
  }

  action userAdd = nondet id = TODO_IDS.exclude(usedIds).oneOf()
                   nondet t = TITLES.oneOf()
                   all { userDoes(Add({ todo: id, title: t })), usedIds' = usedIds.union(Set(id)) }
  action userToggle = all { clientTodos.keys() != Set(),
                            nondet id = clientTodos.keys().oneOf()
                            all { userDoes(Toggle(id)), usedIds' = usedIds } }
  action userRename = all { clientTodos.keys() != Set(),
                            nondet id = clientTodos.keys().oneOf()
                            nondet t = TITLES.oneOf()
                            all { userDoes(Rename({ todo: id, title: t })), usedIds' = usedIds } }
  action userDelete = all { clientTodos.keys() != Set(),
                            nondet id = clientTodos.keys().oneOf()
                            all { userDoes(Delete(id)), usedIds' = usedIds } }

  // The client (re)sends an outbox message. Resending is always allowed (timeouts).
  action send = all {
    outbox.length() > 0,
    nondet i = (if (IN_ORDER) Set(0) else outbox.indices()).oneOf()
    toServer' = toServer.union(Set(outbox[i])),
    clientTodos' = clientTodos, outbox' = outbox, usedIds' = usedIds, nextOpId' = nextOpId,
    serverTodos' = serverTodos, applied' = applied, acks' = acks,
  }

  // The server receives a message. The message stays in the set: it may arrive again.
  action serverReceive = all {
    toServer != Set(),
    nondet m = toServer.oneOf()
    all {
      serverTodos' = if (DEDUPE and applied.contains(m.opId)) serverTodos
                     else apply(serverTodos, m.op),
      applied' = applied.union(Set(m.opId)),
      acks' = acks.union(Set(m.opId)),
    },
    clientTodos' = clientTodos, outbox' = outbox, usedIds' = usedIds, nextOpId' = nextOpId,
    toServer' = toServer,
  }

  // The network loses a message.
  action dropRequest = all {
    toServer != Set(),
    nondet m = toServer.oneOf()
    toServer' = toServer.exclude(Set(m)),
    clientTodos' = clientTodos, outbox' = outbox, usedIds' = usedIds, nextOpId' = nextOpId,
    serverTodos' = serverTodos, applied' = applied, acks' = acks,
  }

  // The client receives an ack and removes that op from its outbox.
  action clientAck = all {
    acks != Set(),
    nondet a = acks.oneOf()
    all {
      outbox' = outbox.select(m => m.opId != a),
      acks' = acks.exclude(Set(a)),
    },
    clientTodos' = clientTodos, usedIds' = usedIds, nextOpId' = nextOpId,
    toServer' = toServer, serverTodos' = serverTodos, applied' = applied,
  }

  action step = any {
    userAdd, userToggle, userRename, userDelete,
    send, serverReceive, dropRequest, clientAck,
  }

  // ---- Invariants ----
  // I1: every title is from the allowed set (stands in for "non-empty, trimmed, ≤ 200 chars").
  val validTitles = clientTodos.keys().forall(k => TITLES.contains(clientTodos.get(k).title))
                    and serverTodos.keys().forall(k => TITLES.contains(serverTodos.get(k).title))
  // I2: an acknowledged op was really applied by the server.
  val ackedMeansApplied = acks.forall(a => applied.contains(a))
  // I3 (convergence): once the outbox is empty, the user sees exactly the server's state.
  val converged = outbox.length() == 0 implies clientTodos == serverTodos
  // I4: the outbox holds op IDs in increasing order (user order is preserved).
  val outboxOrdered = outbox.indices().forall(i => i == 0 or outbox[i - 1].opId < outbox[i].opId)

  val inv = validTitles and ackedMeansApplied and converged and outboxOrdered
}

// The correct design, and the two mutants the checker must catch.
module correct {
  import todo(DEDUPE = true, IN_ORDER = true).*
}
module noDedupe {
  import todo(DEDUPE = false, IN_ORDER = true).*
}
module outOfOrder {
  import todo(DEDUPE = true, IN_ORDER = false).*
}
