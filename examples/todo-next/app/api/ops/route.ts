// POST /api/ops: apply one client operation (spec: serverReceive).
// ILLUSTRATIVE: this file is not compiled in this repo (no Next.js install here).
// It assumes a create-next-app project with this folder's src/ copied in, and
// `allowImportingTsExtensions` in tsconfig (the domain files import with .ts).

import { NextResponse } from "next/server";
import { decideServer, evolveServer, initialServer, parseMsg, type ServerState } from "../../../src/domain/todo.ts";

// Demo store: in memory, one per server instance (spec §7 non-guarantee).
// A real store applies the op and records its opId in one transaction.
let state: ServerState = initialServer;

export async function POST(req: Request) {
  const msg = parseMsg(await req.json().catch(() => null)); // R6: never trust the client
  if (!msg) return NextResponse.json({ error: "invalid_op" }, { status: 400 });

  for (const ev of decideServer(state, msg)) {
    state = evolveServer(state, ev);
    console.log(JSON.stringify({ event: ev.type === "OpApplied" ? "todo.server.applied" : "todo.server.duplicate", opId: msg.opId }));
  }
  return NextResponse.json({ ack: msg.opId }); // acknowledge duplicates too: the client may have lost the first ack
}

export async function GET() {
  return NextResponse.json({ todos: [...state.todos].map(([id, t]) => ({ id, ...t })) });
}
