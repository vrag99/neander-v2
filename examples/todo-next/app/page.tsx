// The todo page: the real sync client (src/client/sync.ts) plus the editor machine, wired into React.
// ILLUSTRATIVE: not compiled in this repo (no Next.js install here); see app/api/server.ts.
// React only renders state and runs effects. Every transition happens in a tested pure function,
// and the same client code is what the simulator checks against the model (src/sim/simulator.ts).
"use client";

import { useEffect, useRef, useState } from "react";
import { createSyncClient, fetchTransport, type Storage, type SyncClient } from "../src/client/sync.ts";
import type { ClientState, Persisted } from "../src/domain/todo.ts";
import { editor, editorInitial, type EditorEvent, type EditorState } from "../src/ui/machines.ts";

const RETRY_MS = 2_000;
const PULL_MS = 5_000;

// One device per tab. Two tabs sharing a device id would each number their ops 1, 2, 3… and the
// server would drop one tab's op as a "duplicate" of the other's: a lost write. sessionStorage is
// per tab and survives a reload, which is exactly the model's `reload`.
// Todo ids are `${device}${n}`, so device ids must also be prefix-free ("ab" + 12 and "ab1" + 2
// both give "ab12"). Every id here has the same length, which rules that out.
function deviceId(): string {
  let id = sessionStorage.getItem("todo.device");
  if (!id) {
    id = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
    sessionStorage.setItem("todo.device", id);
  }
  return id;
}
const browserStorage = (key: string): Storage => ({
  load: () => { const raw = localStorage.getItem(key); return raw ? (JSON.parse(raw) as Persisted) : undefined; },
  save: (p) => localStorage.setItem(key, JSON.stringify(p)),
});

export default function Page() {
  const clientRef = useRef<SyncClient | null>(null);
  const [s, setS] = useState<ClientState | null>(null);
  const [ed, setEd] = useState<EditorState>(editorInitial);
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string>();

  // One sync client per page load. A reload rebuilds it from localStorage: that is the spec's `reload`.
  useEffect(() => {
    const id = deviceId();
    let sentHead = 0; // seq of the head last sent; a new head is sent at once, an old one on the retry timer
    const c: SyncClient = createSyncClient({
      client: id,
      storage: browserStorage(`todo.client.${id}`),
      transport: fetchTransport("", () => c),
      onChange: (next) => {
        setS(next);
        const h = next.outbox[0];
        if (h && h.seq !== sentHead) { sentHead = h.seq; c.flush(); }
      },
    });
    clientRef.current = c;
    setS(c.state());
    c.flush();
    c.pull();
    const retry = setInterval(() => c.flush(), RETRY_MS); // resend the head with the same seq; the server dedupes
    const poll = setInterval(() => c.pull(), PULL_MS);
    const online = () => { c.flush(); c.pull(); };
    window.addEventListener("online", online);
    window.addEventListener("focus", online);
    return () => { clearInterval(retry); clearInterval(poll); window.removeEventListener("online", online); window.removeEventListener("focus", online); };
  }, []);

  const run = (cmd: Parameters<SyncClient["do"]>[0]) => {
    const r = clientRef.current!.do(cmd);
    setError(r.ok ? undefined : r.error);
    return r.ok;
  };
  const edit = (e: EditorEvent) => {
    const { state, effects } = editor(ed, e);
    setEd(state);
    for (const eff of effects) run({ kind: "rename", todo: eff.todo, title: eff.title });
  };

  if (!s) return null;
  const pending = s.outbox.length;
  return (
    <main style={{ maxWidth: 480, margin: "2rem auto", fontFamily: "system-ui" }}>
      <h1>Todos</h1>
      <p aria-live="polite">{pending ? `Saving ${pending}…` : "Saved"}</p>
      <form onSubmit={(e) => { e.preventDefault(); if (run({ kind: "add", title })) setTitle(""); }}>
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="What needs doing?" />
        <button type="submit">Add</button>
      </form>
      {error && <p role="alert">{error}</p>}
      <ul>
        {[...s.view].map(([id, t]) => (
          <li key={id}>
            <input type="checkbox" checked={t.done} onChange={() => run({ kind: "toggle", todo: id })} />
            {ed.tag === "editing" && ed.todo === id ? (
              <>
                <input autoFocus value={ed.draft}
                  onChange={(e) => edit({ type: "CHANGE", draft: e.target.value })}
                  onKeyDown={(e) => { if (e.key === "Enter") edit({ type: "COMMIT" }); if (e.key === "Escape") edit({ type: "CANCEL" }); }} />
                {ed.error && <span role="alert"> {ed.error}</span>}
              </>
            ) : (
              <span onDoubleClick={() => edit({ type: "START_EDIT", todo: id, title: t.title })}>{t.title}</span>
            )}
            <button onClick={() => { edit({ type: "TODO_DELETED", todo: id }); run({ kind: "delete", todo: id }); }}>Delete</button>
          </li>
        ))}
      </ul>
    </main>
  );
}
