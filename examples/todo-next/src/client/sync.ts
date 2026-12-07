// The browser-side sync client. It owns the device's state, persists it after every change, and
// talks to the server only through an injected Transport. Replies come back as receiveAck /
// receiveSnapshot calls, so the simulator can deliver, drop, repeat or reorder them.

import {
  checkClient, head, onAck, onSnapshot, persist, restore, userDoes,
  type ClientId, type ClientState, type Msg, type Persisted, type Rejection, type Seq, type Snapshot, type UserCommand,
} from "../domain/todo.ts";

export type Storage = { load(): Persisted | undefined; save(p: Persisted): void };
export const memoryStorage = (): Storage => {
  let p: Persisted | undefined;
  return { load: () => p, save: (x) => { p = structuredClone(x); } };
};
export type Transport = {
  send(msg: Msg): void; // POST /api/ops; the reply arrives later through receiveAck
  pull(): void; // GET /api/state; the reply arrives later through receiveSnapshot
};
// The pure functions the client is built from. Injectable only so tests can plant a broken one.
export type ClientDomain = { userDoes: typeof userDoes; onAck: typeof onAck; onSnapshot: typeof onSnapshot };
export const realDomain: ClientDomain = { userDoes, onAck, onSnapshot };

export function createSyncClient(opts: { client: ClientId; storage: Storage; transport: Transport; domain?: ClientDomain; assertLaws?: boolean; onChange?: (s: ClientState) => void }) {
  const domain = opts.domain ?? realDomain;
  let s: ClientState = restore(opts.client, opts.storage.load()); // a reload is just this constructor running again
  const commit = (next: ClientState) => {
    if (opts.assertLaws !== false) checkClient(next);
    s = next;
    opts.storage.save(persist(s)); // persist before anything is sent
    opts.onChange?.(s);
  };
  return {
    state: (): ClientState => s,
    do(cmd: UserCommand): { ok: true } | { ok: false; error: Rejection } {
      const r = domain.userDoes(s, cmd);
      if (!r.ok) return r;
      commit(r.state);
      return { ok: true };
    },
    flush(): boolean {
      const m = head(s);
      if (m) opts.transport.send(m);
      return !!m;
    },
    pull: () => opts.transport.pull(),
    receiveAck: (seq: Seq) => commit(domain.onAck(s, seq)),
    receiveSnapshot: (snap: Snapshot) => commit(domain.onSnapshot(s, snap)),
  };
}
export type SyncClient = ReturnType<typeof createSyncClient>;

// The real browser transport: fetch, with replies fed back into the client.
export function fetchTransport(base: string, deliver: () => SyncClient): Transport {
  return {
    send(msg) {
      fetch(`${base}/api/ops`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(msg) })
        .then(async (r) => { if (r.ok) deliver().receiveAck((await r.json()).ack); })
        .catch(() => {}); // unknown outcome: the op stays in the outbox and is resent with the same seq
    },
    pull() {
      fetch(`${base}/api/state`).then(async (r) => { if (r.ok) deliver().receiveSnapshot(await r.json()); }).catch(() => {});
    },
  };
}
