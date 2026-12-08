// The neander daemon: host-node. It owns device chats (placement "device") and serves the `contracts` API on
// 127.0.0.1 (decision 0003). Later the same API reaches it through the DeviceDO relay.
//
// Files under the daemon home (default ~/.neander, mode 0700):
//   state/token            the bearer token local clients present (0600)
//   state/host-id          this daemon's stable ID
//   state/neander.sqlite   the chat directory
//   chats/<id>/pi.sqlite   one Pi storage per chat: its history, submissions and tasks (the single writer, law 16)
//   workspaces/<id>/       default workspace for a chat created without one
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createRegistry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import {
  parseCreateChat,
  parseSubmit,
  PROTOCOL_VERSION,
  type ApiError,
  type ChatEvent,
  type ChatSummary,
  type Hello,
  type ModelChoice,
} from "@neander/contracts";
import { ChatSession } from "@neander/session-core";
import { createModelSet, type ModelSet } from "./models.ts";
import { SeatbeltExecutionEnv } from "./sandbox.ts";
import { serveStatic } from "./static.ts";

export type DaemonOptions = { home?: string; port?: number; log?: (line: string) => void };

type ChatRow = { id: string; title: string; placement: string; workspace: string; model: string; created_at: number };

const MAX_BODY = 256 * 1024;

export class Daemon {
  readonly home: string;
  readonly hostId: string;
  readonly token: string;
  private readonly db: DatabaseSync;
  private readonly modelSet: ModelSet;
  private readonly sessions = new Map<string, Promise<ChatSession>>();
  private server?: Server;
  private readonly log: (line: string) => void;
  port = 0;

  constructor(options: DaemonOptions = {}) {
    this.home = resolve(options.home ?? process.env.NEANDER_HOME ?? join(homedir(), ".neander"));
    this.log = options.log ?? ((line) => console.log(line));
    mkdirSync(join(this.home, "state"), { recursive: true, mode: 0o700 });
    mkdirSync(join(this.home, "chats"), { recursive: true, mode: 0o700 });
    mkdirSync(join(this.home, "workspaces"), { recursive: true, mode: 0o700 });
    chmodSync(this.home, 0o700);
    this.token = this.readOrCreate("state/token", () => randomBytes(32).toString("base64url"));
    this.hostId = this.readOrCreate("state/host-id", () => randomUUID());
    this.db = new DatabaseSync(join(this.home, "state", "neander.sqlite"));
    this.db.exec(`create table if not exists chats (
      id text primary key, title text not null, placement text not null check (placement in ('device','cloud')),
      workspace text not null, model text not null, created_at integer not null)`);
    this.modelSet = createModelSet();
  }

  private readOrCreate(name: string, make: () => string): string {
    const path = join(this.home, name);
    if (!existsSync(path)) writeFileSync(path, make() + "\n", { mode: 0o600, flag: "wx" });
    if ((statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600);
    return readFileSync(path, "utf8").trim();
  }

  // ---------- Chats ----------

  listChats(): ChatSummary[] {
    const rows = this.db.prepare("select * from chats order by created_at desc").all() as unknown as ChatRow[];
    return rows.map(toSummary);
  }

  getChat(id: string): ChatSummary | undefined {
    const row = this.db.prepare("select * from chats where id = ?").get(id) as unknown as ChatRow | undefined;
    return row ? toSummary(row) : undefined;
  }

  createChat(input: { title?: string; workspace?: string; model?: ModelChoice }): ChatSummary {
    const id = randomUUID();
    const model = input.model ?? "scripted";
    if (!this.modelSet.available.includes(model)) throw new HttpError(400, `model ${model} is not configured on this device`);
    let workspace = input.workspace;
    if (workspace === undefined) {
      workspace = join(this.home, "workspaces", id);
      mkdirSync(workspace, { recursive: true });
    } else if (!existsSync(workspace) || !statSync(workspace).isDirectory()) {
      throw new HttpError(400, "workspace must be an existing directory");
    } else if (resolve(workspace) === this.home || (resolve(workspace).startsWith(this.home + "/") && !resolve(workspace).startsWith(join(this.home, "workspaces") + "/"))) {
      throw new HttpError(400, "workspace may not be the daemon's own state");
    }
    const summary: ChatSummary = {
      id,
      title: input.title?.trim() || "New chat",
      // v0 creates device chats only; "cloud" exists so the directory and the wire already carry it (law 16).
      placement: "device",
      workspace,
      model,
      createdAt: Date.now(),
    };
    this.db.prepare("insert into chats values (?, ?, ?, ?, ?, ?)").run(
      summary.id, summary.title, summary.placement, summary.workspace, summary.model, summary.createdAt,
    );
    return summary;
  }

  /** Opens (once) the chat's session. Only device chats are written here: a cloud chat is never opened (law 16). */
  session(id: string): Promise<ChatSession> {
    const existing = this.sessions.get(id);
    if (existing) return existing;
    const chat = this.getChat(id);
    if (!chat) return Promise.reject(new HttpError(404, "no such chat"));
    if (chat.placement !== "device") return Promise.reject(new HttpError(409, "this chat is written by another host"));
    const opening = (async () => {
      mkdirSync(join(this.home, "chats", id), { recursive: true, mode: 0o700 });
      const storage = await openNodeSqliteStorage(join(this.home, "chats", id, "pi.sqlite"));
      const registry = createRegistry();
      registry.install(createCodingTools());
      return ChatSession.open(id, {
        storage,
        models: this.modelSet.models,
        registry,
        env: () => new SeatbeltExecutionEnv({ workspace: chat.workspace, neanderHome: this.home }),
        model: this.modelSet.ref(chat.model),
        workspace: chat.workspace,
        onReport: (report) => this.log(`[chat ${id}] pi report ${report.kind}: ${String(report.error ?? "")}`),
      });
    })();
    opening.catch(() => this.sessions.delete(id));
    this.sessions.set(id, opening);
    return opening;
  }

  /** Reopens every device chat, so runs a crash left unfinished resume without waiting for a client. */
  async resumeAll(): Promise<void> {
    for (const chat of this.listChats()) {
      if (chat.placement !== "device") continue;
      await this.session(chat.id).catch((error) => this.log(`[chat ${chat.id}] resume failed: ${String(error)}`));
    }
  }

  hello(): Hello {
    return {
      protocolVersion: PROTOCOL_VERSION,
      host: "device",
      hostId: this.hostId,
      capabilities: ["chats", "submit", "stop", "events"],
      models: this.modelSet.available,
    };
  }

  // ---------- HTTP ----------

  async listen(port = 0): Promise<number> {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((error) => {
        const status = error instanceof HttpError ? error.status : 500;
        if (status === 500) this.log(`[http] ${req.method} ${req.url}: ${String(error?.stack ?? error)}`);
        if (!res.headersSent) sendJson(res, status, { error: error instanceof HttpError ? error.message : "internal error" });
        else res.end();
      });
    });
    await new Promise<void>((done) => this.server!.listen(port, "127.0.0.1", done));
    const address = this.server.address();
    this.port = typeof address === "object" && address ? address.port : port;
    return this.port;
  }

  private checkOrigin(req: IncomingMessage) {
    // DNS-rebinding and cross-site defence: only our own loopback origin may talk to the daemon.
    const host = req.headers.host ?? "";
    const allowedHosts = [`127.0.0.1:${this.port}`, `localhost:${this.port}`];
    if (!allowedHosts.includes(host)) throw new HttpError(403, "bad host");
    const origin = req.headers.origin;
    if (origin !== undefined && !allowedHosts.some((h) => origin === `http://${h}`)) throw new HttpError(403, "bad origin");
  }

  private checkToken(req: IncomingMessage) {
    const header = req.headers.authorization ?? "";
    const given = Buffer.from(header.startsWith("Bearer ") ? header.slice(7) : "");
    const expected = Buffer.from(this.token);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new HttpError(401, "missing or bad token");
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    this.checkOrigin(req);
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${this.port}`);
    if (req.method === "GET" && !url.pathname.startsWith("/v0/")) return serveStatic(url.pathname, res);
    this.checkToken(req);
    const parts = url.pathname.split("/").filter(Boolean); // ["v0", "chats", id, action]
    if (parts[0] !== "v0") throw new HttpError(404, "not found");

    if (parts[1] === "hello" && parts.length === 2 && req.method === "GET") return sendJson(res, 200, this.hello());

    if (parts[1] === "chats" && parts.length === 2) {
      if (req.method === "GET") return sendJson(res, 200, this.listChats());
      if (req.method === "POST") {
        const parsed = parseCreateChat(await readJson(req));
        if (!parsed.ok) throw new HttpError(400, parsed.error);
        return sendJson(res, 201, this.createChat(parsed.value));
      }
    }

    if (parts[1] === "chats" && parts[2]) {
      const id = decodeURIComponent(parts[2]);
      const action = parts[3];
      if (action === undefined && req.method === "GET") {
        const chat = this.getChat(id);
        if (!chat) throw new HttpError(404, "no such chat");
        return sendJson(res, 200, chat);
      }
      if (action === "submit" && req.method === "POST") {
        const parsed = parseSubmit(await readJson(req));
        if (!parsed.ok) throw new HttpError(400, parsed.error);
        const session = await this.session(id);
        return sendJson(res, 200, await session.submit(parsed.value));
      }
      if (action === "stop" && req.method === "POST") {
        await (await this.session(id)).stop();
        return sendJson(res, 200, { ok: true });
      }
      if (action === "events" && req.method === "GET") return this.stream(await this.session(id), req, res);
    }
    throw new HttpError(404, "not found");
  }

  /** NDJSON stream: a snapshot, then deltas. Clients reconnect and get a fresh snapshot (no cursor in M0). */
  private stream(session: ChatSession, req: IncomingMessage, res: ServerResponse) {
    res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store", "x-accel-buffering": "no" });
    const write = (event: ChatEvent | { type: "ping" }) => res.write(JSON.stringify(event) + "\n");
    const unsubscribe = session.subscribe(write);
    const ping = setInterval(() => write({ type: "ping" }), 15_000);
    req.on("close", () => {
      clearInterval(ping);
      unsubscribe();
    });
  }

  async close(): Promise<void> {
    await new Promise<void>((done) => (this.server ? this.server.close(() => done()) : done()));
    this.server?.closeAllConnections();
    for (const opening of this.sessions.values()) await (await opening.catch(() => undefined))?.close();
    this.sessions.clear();
    this.db.close();
  }
}

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function toSummary(row: ChatRow): ChatSummary {
  return {
    id: row.id,
    title: row.title,
    placement: row.placement === "cloud" ? "cloud" : "device",
    workspace: row.workspace,
    model: row.model === "anthropic" ? "anthropic" : "scripted",
    createdAt: row.created_at,
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown | ApiError) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "body too large");
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "body is not JSON");
  }
}
