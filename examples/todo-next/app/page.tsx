// The todo page: wires the domain and the two UI machines into React.
// ILLUSTRATIVE: not compiled in this repo (no Next.js install here); see app/api/ops/route.ts.
// React only renders state and runs effects. Every transition happens in a tested pure function.
"use client";

import { useEffect, useReducer, useState } from "react";
import { initialClient, nextToSend, onAck, userDoes, type ClientState, type UserCommand } from "../src/domain/todo.ts";
import {
  editor, editorInitial, sync, syncInitial,
  type EditorEvent, type EditorState, type SyncEffect, type SyncEvent, type SyncState,
} from "../src/ui/machines.ts";

type App = { client: ClientState; editor: EditorState; sync: SyncState; effects: SyncEffect[]; error?: string };
type Action =
  | { type: "user"; cmd: UserCommand }
  | { type: "editor"; e: EditorEvent }
  | { type: "sync"; e: SyncEvent }
  | { type: "online" }
  | { type: "effectsDone" };

function reducer(s: App, a: Action): App {
  switch (a.type) {
    case "user": {
      const r = userDoes(s.client, a.cmd);
      if (!r.ok) return { ...s, error: r.error };
      let next: App = { ...s, client: r.state, error: undefined };
      if (a.cmd.kind === "delete") next = reducer(next, { type: "editor", e: { type: "TODO_DELETED", todo: a.cmd.todo } });
      return reducer(next, { type: "sync", e: { type: "OUTBOX_HEAD", msg: nextToSend(next.client) } });
    }
    case "editor": {
      const { state, effects } = editor(s.editor, a.e);
      let next: App = { ...s, editor: state };
      for (const eff of effects) next = reducer(next, { type: "user", cmd: { kind: "rename", todo: eff.todo, title: eff.title } });
      return next;
    }
    case "sync": {
      const { state, effects } = sync(s.sync, a.e);
      let next: App = { ...s, sync: state, effects: [...s.effects, ...effects.filter((x) => x.type !== "ack")] };
      for (const eff of effects) if (eff.type === "ack") {
        next = { ...next, client: onAck(next.client, eff.opId) };
        next = reducer(next, { type: "sync", e: { type: "OUTBOX_HEAD", msg: nextToSend(next.client) } });
      }
      return next;
    }
    case "online":
      return reducer(s, { type: "sync", e: { type: "ONLINE", head: nextToSend(s.client) } });
    case "effectsDone":
      return { ...s, effects: [] };
  }
}

export default function Page() {
  const [s, dispatch] = useReducer(reducer, { client: initialClient, editor: editorInitial, sync: syncInitial, effects: [] });
  const [title, setTitle] = useState("");
  const [nextId, setNextId] = useState(1); // a real app would use a client-generated unique ID

  // Run the sync machine's effects: I/O lives here and nowhere else.
  // (React StrictMode may run this twice in development; a duplicate send is harmless because the server dedupes on opId.)
  useEffect(() => {
    if (s.effects.length === 0) return;
    const effects = s.effects;
    dispatch({ type: "effectsDone" });
    for (const eff of effects) {
      if (eff.type === "send") {
        fetch("/api/ops", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(eff.msg) })
          .then(async (r) => {
            if (r.ok) dispatch({ type: "sync", e: { type: "ACK", opId: (await r.json()).ack } });
            else if (r.status === 400) dispatch({ type: "sync", e: { type: "OFFLINE" } }); // spec §9: blocked, needs a decision
            else dispatch({ type: "sync", e: { type: "SEND_FAILED" } });
          })
          .catch(() => dispatch({ type: "sync", e: { type: "SEND_FAILED" } }));
      } else if (eff.type === "startTimer") {
        setTimeout(() => dispatch({ type: "sync", e: { type: "RETRY_TIMER" } }), eff.ms);
      }
    }
  }, [s.effects]);

  useEffect(() => {
    const off = () => dispatch({ type: "sync", e: { type: "OFFLINE" } });
    const on = () => dispatch({ type: "online" }); // the reducer resumes from the outbox head
    window.addEventListener("offline", off);
    window.addEventListener("online", on);
    return () => { window.removeEventListener("offline", off); window.removeEventListener("online", on); };
  }, []);

  const pending = s.client.outbox.length;
  return (
    <main style={{ maxWidth: 480, margin: "2rem auto", fontFamily: "system-ui" }}>
      <h1>Todos</h1>
      <p aria-live="polite">{s.sync.tag === "offline" ? "Offline" : pending ? `Saving ${pending}…` : "Saved"}</p>
      <form onSubmit={(e) => { e.preventDefault(); dispatch({ type: "user", cmd: { kind: "add", todo: nextId, title } }); setNextId(nextId + 1); setTitle(""); }}>
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="What needs doing?" />
        <button type="submit">Add</button>
      </form>
      {s.error && <p role="alert">{s.error}</p>}
      <ul>
        {[...s.client.todos].map(([id, t]) => (
          <li key={id}>
            <input type="checkbox" checked={t.done} onChange={() => dispatch({ type: "user", cmd: { kind: "toggle", todo: id } })} />
            {s.editor.tag === "editing" && s.editor.todo === id ? (
              <>
                <input autoFocus value={s.editor.draft}
                  onChange={(e) => dispatch({ type: "editor", e: { type: "CHANGE", draft: e.target.value } })}
                  onKeyDown={(e) => { if (e.key === "Enter") dispatch({ type: "editor", e: { type: "COMMIT" } }); if (e.key === "Escape") dispatch({ type: "editor", e: { type: "CANCEL" } }); }} />
                {s.editor.error && <span role="alert"> {s.editor.error}</span>}
              </>
            ) : (
              <span onDoubleClick={() => dispatch({ type: "editor", e: { type: "START_EDIT", todo: id, title: t.title } })}>{t.title}</span>
            )}
            <button onClick={() => dispatch({ type: "user", cmd: { kind: "delete", todo: id } })}>Delete</button>
          </li>
        ))}
      </ul>
    </main>
  );
}
