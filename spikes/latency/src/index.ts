import type { Env } from "./env.ts";
import { executorFor, type DropPolicy, type ExecRequest } from "./executor.ts";

export { ChatDO } from "./chat.ts";
export { ExecutorDO } from "./executor-do.ts";

const HINTS = new Set(["wnam", "enam", "sam", "weur", "eeur", "apac", "apac-ne", "apac-se", "oc", "afr", "me"]);

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

function authorized(request: Request, env: Env): boolean {
  if (!env.BENCH_TOKEN) return false;
  const header = request.headers.get("authorization") ?? "";
  const expected = `Bearer ${env.BENCH_TOKEN}`;
  if (header.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < header.length; i++) diff |= header.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    // Baseline: the Worker alone, no Durable Object.
    if (url.pathname === "/ping") return new Response("ok");
    // One bearer token stands in for device auth and for the bench's control routes.
    if (!authorized(request, env)) return json({ error: "unauthorized" }, 401);

    const match = url.pathname.match(/^\/(chat|executor)\/([\w.:-]{1,128})\/(\w+)$/);
    if (!match) return json({ error: "not found" }, 404);
    const [, kind, id, action] = match as unknown as [string, string, string, string];

    // `?hint=` places a NEW object (a hint applies only on an id's first get()). Hosted real-model run only.
    const hint = url.searchParams.get("hint");
    const options = hint && HINTS.has(hint) ? { locationHint: hint as DurableObjectLocationHint } : undefined;
    if (kind === "chat") return env.CHATS.getByName(id, options).fetch(request);

    const executor = env.EXECUTORS.getByName(id, options);
    switch (action) {
      case "socket":
        if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return json({ error: "expected websocket" }, 426);
        return executor.fetch(request);
      case "call": {
        // `transport` picks the executor per request, so one deploy can compare both: "ws" (default) goes through
        // the ExecutorDO's WebSocket, "tunnel" through the TunnelExecutor (VPC binding / plain HTTP locally).
        const body = await request.json<{
          callId?: string; req: ExecRequest; policy?: DropPolicy; transport?: "ws" | "tunnel"; rpcRetries?: number;
        }>();
        const callId = body.callId ?? crypto.randomUUID();
        const started = Date.now();
        const result = body.transport === "tunnel"
          ? await executorFor(env, { kind: "tunnel", id, rpcRetries: body.rpcRetries }).call(callId, body.req)
          : await executor.call(callId, body.req, body.policy ?? "fail");
        return json({ ...result, serverMs: Date.now() - started });
      }
      case "where":
        return json(await executor.where());
      case "stats":
        return json(await executor.stats());
      case "kick":
        try {
          await executor.kick();
        } catch {
          // ctx.abort() surfaces to the caller as an exception; that is the point.
        }
        return json({ ok: true });
    }
    return json({ error: "not found" }, 404);
  },
} satisfies ExportedHandler<Env>;
