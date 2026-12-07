// ExecutorDO: one per device. Owns the daemon's outbound WebSocket via the hibernation API, and turns `call()` RPCs
// from ChatDOs into messages on that socket.
//
// Wire protocol (JSON text frames; "ping"/"pong" are bare strings answered by the runtime without waking the DO):
//   daemon -> DO  {type:"hello", daemonId, pid}   {type:"result", id, ok, output, execMs, dedup}   {type:"probe", seq}
//   DO -> daemon  {type:"ready", instance, wakes} {type:"tool", id, req}                           {type:"probe-ack", ...}
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env.ts";
import { cfTrace } from "./trace.ts";
import type { DropPolicy, ExecRequest, ExecResult } from "./executor.ts";

const CALL_TIMEOUT_MS = 30_000;

type Attachment = { connectedAt: number; ready?: boolean; daemonId?: string };
type Pending = {
  id: string;
  req: ExecRequest;
  policy: DropPolicy;
  waiters: ((result: ExecResult) => void)[];
  socket?: WebSocket;
  sends: number;
  timer: ReturnType<typeof setTimeout>;
};

export class ExecutorDO extends DurableObject<Env> {
  private readonly instance = crypto.randomUUID();
  private readonly constructedAt = Date.now();
  private readonly wakes: number;
  private readonly pending = new Map<string, Pending>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Counts constructions: a hibernated object that wakes for a socket message is constructed again.
    this.wakes = (ctx.storage.kv.get<number>("wakes") ?? 0) + 1;
    ctx.storage.kv.put("wakes", this.wakes);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  override fetch(request: Request): Response {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("Expected WebSocket", { status: 426 });
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ connectedAt: Date.now() } satisfies Attachment);
    return new Response(null, { status: 101, webSocket: client });
  }

  private liveSocket(): WebSocket | undefined {
    let best: WebSocket | undefined;
    let bestAt = -1;
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = socket.deserializeAttachment() as Attachment | null;
      if (socket.readyState !== WebSocket.OPEN || !attachment?.ready) continue;
      if (attachment.connectedAt > bestAt) [best, bestAt] = [socket, attachment.connectedAt];
    }
    return best;
  }

  /** RPC from a ChatDO (or the bench). `id` is the idempotency key; a second call with a pending ID joins it. */
  call(id: string, req: ExecRequest, policy: DropPolicy): Promise<ExecResult> {
    const existing = this.pending.get(id);
    if (existing) {
      // Same idempotency key while still pending (e.g. a pi-durable replay after a ChatDO reset): join, don't resend.
      this.ctx.storage.kv.put("joins", (this.ctx.storage.kv.get<number>("joins") ?? 0) + 1);
      return new Promise((resolve) => existing.waiters.push(resolve));
    }
    const socket = this.liveSocket();
    if (!socket && policy === "fail") return Promise.resolve({ ok: false, output: "The executor is offline." });
    return new Promise((resolve) => {
      const call: Pending = {
        id, req, policy, waiters: [resolve], sends: 0,
        timer: setTimeout(() => this.finish(id, { ok: false, output: "The executor timed out." }), CALL_TIMEOUT_MS),
      };
      this.pending.set(id, call);
      if (socket) this.send(call, socket);
    });
  }

  private send(call: Pending, socket: WebSocket) {
    call.socket = socket;
    call.sends++;
    try {
      socket.send(JSON.stringify({ type: "tool", id: call.id, req: call.req }));
    } catch {
      this.dropped(socket);
    }
  }

  private finish(id: string, result: ExecResult) {
    const call = this.pending.get(id);
    if (!call) return;
    clearTimeout(call.timer);
    this.pending.delete(id);
    for (const waiter of call.waiters) waiter({ ...result, meta: { ...result.meta, sends: call.sends } });
  }

  /** A socket is gone (closed, errored, or replaced). Apply each affected call's drop policy. */
  private dropped(socket: WebSocket) {
    for (const call of [...this.pending.values()]) {
      if (call.socket !== socket) continue;
      if (call.policy === "fail") {
        this.finish(call.id, { ok: false, output: "The executor disconnected while the tool was running. Its outcome is unknown." });
      } else {
        call.socket = undefined; // redelivered on the next hello
      }
    }
  }

  override webSocketMessage(socket: WebSocket, data: string | ArrayBuffer) {
    if (typeof data !== "string") return;
    let message: { type?: string; [key: string]: unknown };
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (message.type === "hello") {
      const attachment = socket.deserializeAttachment() as Attachment;
      socket.serializeAttachment({ ...attachment, ready: true, daemonId: String(message.daemonId) } satisfies Attachment);
      // Newest connection wins: older sockets (possibly half-open) are replaced and their calls handled by policy.
      for (const other of this.ctx.getWebSockets()) {
        if (other === socket) continue;
        this.dropped(other);
        try { other.close(4000, "Replaced by a newer connection"); } catch { /* already gone */ }
      }
      socket.send(JSON.stringify({ type: "ready", instance: this.instance, wakes: this.wakes }));
      for (const call of this.pending.values()) if (!call.socket) this.send(call, socket);
      return;
    }
    if (message.type === "result" && typeof message.id === "string") {
      if (!this.pending.has(message.id)) {
        // A result for a call nobody waits for any more (already failed by policy, or timed out): it is lost.
        this.ctx.storage.kv.put("orphans", (this.ctx.storage.kv.get<number>("orphans") ?? 0) + 1);
        return;
      }
      this.finish(message.id, {
        ok: message.ok === true,
        output: String(message.output ?? "").slice(0, 32_000),
        meta: { execMs: Number(message.execMs), dedup: message.dedup === true, daemonId: String(message.daemonId ?? "") },
      });
      return;
    }
    if (message.type === "probe") {
      socket.send(JSON.stringify({
        type: "probe-ack", seq: message.seq, instance: this.instance, constructedAt: this.constructedAt, wakes: this.wakes,
      }));
    }
  }

  override webSocketClose(socket: WebSocket, code: number, reason: string) {
    this.dropped(socket);
    if (socket.readyState !== WebSocket.CLOSING) return;
    if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) socket.close(code, reason);
    else socket.close();
  }

  override webSocketError(socket: WebSocket) {
    this.dropped(socket);
  }

  stats() {
    const sockets = this.ctx.getWebSockets();
    return {
      instance: this.instance,
      constructedAt: this.constructedAt,
      wakes: this.wakes,
      sockets: sockets.length,
      ready: sockets.filter((s) => s.readyState === WebSocket.OPEN && (s.deserializeAttachment() as Attachment | null)?.ready).length,
      pending: this.pending.size,
      orphans: this.ctx.storage.kv.get<number>("orphans") ?? 0,
      joins: this.ctx.storage.kv.get<number>("joins") ?? 0,
    };
  }

  /** Egress colo of this object (Cloudflare trace fetched from inside it). */
  async where() {
    return { ...(await cfTrace()), instance: this.instance };
  }

  /** Reset the object, as a deploy or an eviction would: every socket drops, in-memory pending calls are lost. */
  kick() {
    this.ctx.abort("bench kick");
  }
}
