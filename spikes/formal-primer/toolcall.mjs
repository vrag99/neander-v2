// A tiny ToolCall model, checked two ways:
//   1. Model checking: explore EVERY reachable state from Init, check invariants.
//   2. Induction proof: for EVERY state in the domain (reachable or not) that
//      satisfies the invariant, check every step preserves it.
// One call ID, one device. Faults: duplicate/redelivery, daemon crash at any point.
//
// Run: node spikes/formal-primer/toolcall.mjs

// ---- State --------------------------------------------------------------
// cloud    : what ExecutorDO believes   queued | delivered | done | unknown
// inbox    : deliveries in flight         0..2   (duplicates allowed)
// journal  : daemon's DURABLE journal     none | claimed | finished
// running  : daemon is executing (memory, lost on crash)
// memDone  : effect happened, not yet journaled (memory, lost on crash)
// effects  : how many times the side effect really happened (ghost variable)
// reply    : reply in flight              none | ok | unknown

const DOM = {
  cloud: ["queued", "delivered", "done", "unknown"],
  inbox: [0, 1, 2],
  journal: ["none", "claimed", "finished"],
  running: [false, true],
  memDone: [false, true],
  effects: [0, 1, 2, 3],
  reply: ["none", "ok", "unknown"],
};

const init = { cloud: "queued", inbox: 0, journal: "none", running: false, memDone: false, effects: 0, reply: "none" };

// ---- Transitions (Next = the union of these actions) ----------------------
// Each action: (state, design) -> next state, or null if not enabled.
const actions = {
  // Cloud (re)sends the call. Covers redelivery after reconnect and duplicates.
  Deliver: (s) =>
    (s.cloud === "queued" || s.cloud === "delivered") && s.inbox < 2
      ? { ...s, cloud: "delivered", inbox: s.inbox + 1 } : null,

  // Daemon takes one delivery. THIS is where the designs differ.
  Receive: (s, design) => {
    if (s.inbox === 0) return null;
    const t = { ...s, inbox: s.inbox - 1 };
    if (design === "naive") {                    // no journal at all
      return s.running ? t : { ...t, running: true };
    }
    if (design === "journal-after") {            // journal only records results
      if (s.journal === "finished") return { ...t, reply: "ok" };
      return s.running ? t : { ...t, running: true };
    }
    // design === "claim-first": journal the claim BEFORE launching
    if (s.journal === "none") return { ...t, journal: "claimed", running: true };
    if (s.journal === "claimed") return s.running ? t : { ...t, reply: "unknown" };
    return { ...t, reply: "ok" };                // finished: replay stored result
  },

  // The side effect happens (e.g. a shell command appends a line).
  Effect: (s) => s.running && !s.memDone && s.effects < 3
    ? { ...s, memDone: true, effects: s.effects + 1 } : null,

  // Daemon records the result and replies.
  Finish: (s, design) => {
    if (!(s.running && s.memDone)) return null;
    const t = { ...s, running: false, memDone: false, reply: "ok" };
    return design === "naive" ? t : { ...t, journal: "finished" };
  },

  // Crash: memory and socket are lost; the journal survives.
  Crash: (s) => (s.running || s.inbox > 0)
    ? { ...s, running: false, memDone: false, inbox: 0 } : null,

  // Cloud receives the reply.
  CloudGetsReply: (s) => {
    if (s.reply === "none") return null;
    if (s.cloud === "done" || s.cloud === "unknown") return { ...s, reply: "none" };
    return { ...s, cloud: s.reply === "ok" ? "done" : "unknown", reply: "none" };
  },
};

// ---- Properties -------------------------------------------------------------
const S1_AtMostOnce = (s) => s.effects <= 1;
const Honest = (s) => s.cloud !== "done" || s.effects === 1; // "done" means it really ran once
const Safety = (s) => S1_AtMostOnce(s) && Honest(s);

// A strengthened invariant that IS inductive for "claim-first".
// Finding these extra conjuncts is the real work of a proof.
const IndInv = (s) =>
  Safety(s) &&
  (s.journal !== "none" || (s.effects === 0 && !s.running && !s.memDone)) &&
  (!s.running || s.journal === "claimed") &&
  (!(s.running && !s.memDone) || s.effects === 0) &&
  (!s.memDone || (s.running && s.effects === 1)) &&
  (s.journal !== "finished" || (s.effects === 1 && !s.running)) &&
  (s.reply !== "ok" || s.journal === "finished") &&
  (s.cloud !== "done" || s.journal === "finished");

// ---- 1. Model checking: BFS over reachable states -----------------------------
const key = (s) => JSON.stringify(s);
function modelCheck(design, inv) {
  const seen = new Map([[key(init), null]]);
  const queue = [init];
  while (queue.length) {
    const s = queue.shift();
    if (!inv(s)) return { ok: false, trace: traceTo(seen, s), states: seen.size };
    for (const [name, act] of Object.entries(actions)) {
      const t = act(s, design);
      if (t && !seen.has(key(t))) { seen.set(key(t), [s, name]); queue.push(t); }
    }
  }
  return { ok: true, states: seen.size };
}
function traceTo(seen, s) {
  const out = [];
  for (let cur = s; cur; ) {
    const prev = seen.get(key(cur));
    out.unshift(prev ? `${prev[1]} -> effects=${cur.effects} journal=${cur.journal} cloud=${cur.cloud}` : "Init");
    cur = prev && prev[0];
  }
  return out;
}

// ---- 2. Induction: Init ⇒ Inv  and  Inv ∧ Next ⇒ Inv' over the WHOLE domain ----
function* allStates() {
  const ks = Object.keys(DOM);
  const rec = function* (i, acc) {
    if (i === ks.length) { yield acc; return; }
    for (const v of DOM[ks[i]]) yield* rec(i + 1, { ...acc, [ks[i]]: v });
  };
  yield* rec(0, {});
}
function inductive(design, inv) {
  if (!inv(init)) return { ok: false, why: "Init does not satisfy the invariant" };
  let checked = 0;
  for (const s of allStates()) {
    if (!inv(s)) continue;
    checked++;
    for (const [name, act] of Object.entries(actions)) {
      const t = act(s, design);
      if (t && !inv(t)) return { ok: false, why: `${name} breaks it`, from: s, to: t, checked };
    }
  }
  return { ok: true, checked };
}

// ---- Report ------------------------------------------------------------------
for (const design of ["naive", "journal-after", "claim-first"]) {
  const r = modelCheck(design, Safety);
  console.log(`\n[model check] design=${design}: ${r.ok ? "Safety holds" : "VIOLATION"} (${r.states} states explored)`);
  if (!r.ok) r.trace.forEach((l, i) => console.log(`   ${i}. ${l}`));
}

const a = inductive("claim-first", Safety);
console.log(`\n[induction] claim-first, Safety alone: ${a.ok ? "inductive" : "NOT inductive: " + a.why}`);
if (!a.ok) console.log("   unreachable state that breaks it:", JSON.stringify(a.from));

const b = inductive("claim-first", IndInv);
console.log(`[induction] claim-first, strengthened IndInv: ${b.ok ? "INDUCTIVE (proof complete)" : "NOT inductive: " + b.why} — ${b.checked} invariant states checked`);
