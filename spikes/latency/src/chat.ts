// ChatDO: one Durable Object per chat, hosting a pi-durable Harness directly (no `agents` wrapper) on the DO's
// SQLite storage. Tools reach code only through the `Executor` seam.
import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  type ConversationView,
  type LiveState,
  type Wake,
} from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { bool, num, obj, str } from "@earendil-works/pi-schema";
import type { Env } from "./env.ts";
import { executorFor, type ExecRequest, type ExecResult, type ExecutorTarget } from "./executor.ts";
import { scriptedModel } from "./model.ts";

type ToolTiming = { callId: string; op: string; executorMs: number; ok: boolean; meta?: ExecResult["meta"] };
type EntryLike = { kind: string; model?: readonly { role: string; content?: unknown }[] };

function assistantText(entries: readonly EntryLike[]): string | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.kind !== "pi.assistant") continue;
    const content = entry.model?.[0]?.content;
    if (Array.isArray(content)) return content.map((part: { type?: string; text?: string }) => part.text ?? "").join("");
  }
  return undefined;
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

export class ChatDO extends DurableObject<Env> {
  private readonly instance = crypto.randomUUID();
  private readonly bornAt = Date.now();
  private readonly model = scriptedModel();
  private opening?: Promise<Harness>;
  private toolListener?: (timing: ToolTiming) => void;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // A chat that already has a session reopens it on start, so work a reset/evicted instance left is resumed.
    if (ctx.storage.kv.get<boolean>("opened")) void ctx.blockConcurrencyWhile(async () => void (await this.open()));
  }

  private open(): Promise<Harness> {
    this.opening ??= (async () => {
      const storage = await openDurableObjectSqliteStorage(this.ctx.storage);
      const models = createModels();
      models.setProvider(this.model.provider);
      const registry = createRegistry();
      registry.install(defineExtension({ name: "workspace", tools: this.tools() }));
      const harness = await Harness.open(storage, {
        models,
        registry,
        onWake: (wake) => void this.arm(wake).catch(() => this.ctx.abort("Alarm write failed")),
        settings: { toolExecution: "sequential" },
      }, BG);
      this.ctx.storage.kv.put("opened", true);
      await this.arm(harness.wake());
      harness.resume();
      return harness;
    })().catch((error) => {
      this.opening = undefined;
      throw error;
    });
    return this.opening;
  }

  private async root(harness: Harness) {
    return harness.root(BG, {
      agent: { model: { provider: this.model.model.provider, modelId: this.model.model.id }, maxTurns: 64 },
    });
  }

  private async arm(wake: Wake) {
    const heartbeat = wake.active ? Date.now() + 60_000 : undefined;
    const at = heartbeat === undefined || wake.at === undefined ? (heartbeat ?? wake.at) : Math.min(heartbeat, wake.at);
    if (at === undefined) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(at);
  }

  override async alarm() {
    const harness = await this.open();
    await this.arm({ ...harness.wake(), active: true });
    harness.resume();
  }

  override async fetch(request: Request): Promise<Response> {
    const action = new URL(request.url).pathname.split("/").pop();
    switch (action) {
      case "ping":
        return json({ instance: this.instance, bornAt: this.bornAt, opened: this.opening !== undefined });
      case "open": {
        const started = Date.now();
        await this.root(await this.open());
        return json({ instance: this.instance, serverMs: Date.now() - started });
      }
      case "prompt":
        return this.prompt(await request.json());
      case "crash":
        // Reset this object (as an eviction or a deploy would), dropping in-memory state mid-turn.
        this.ctx.abort("bench crash");
        return json({ ok: true });
      case "wait": {
        const started = Date.now();
        const root = await this.root(await this.open());
        await root.waitForIdle(BG);
        const view = await root.context(BG);
        return json({ instance: this.instance, serverMs: Date.now() - started, final: assistantText(view.entries as readonly EntryLike[]) });
      }
    }
    return json({ error: "not found" }, 404);
  }

  private prompt(body: { text: string; requestId?: string; target: ExecutorTarget }): Response {
    const encoder = new TextEncoder();
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    const started = Date.now();
    // `st` is the DO clock relative to request start. Workers clocks only advance across I/O, so it is coarse.
    const send = (event: Record<string, unknown>) =>
      void writer.write(encoder.encode(JSON.stringify({ ...event, st: Date.now() - started }) + "\n")).catch(() => {});
    send({ ev: "start", instance: this.instance, fresh: this.opening === undefined });

    void (async () => {
      try {
        this.ctx.storage.kv.put("target", body.target);
        const harness = await this.open();
        send({ ev: "harness_open" });
        const root = await this.root(harness);
        send({ ev: "root" });
        const watch = await root.watch(BG, { min: 5, max: 40 });
        const seen = new Set(watch.value.entries.map((entry) => entry.id));
        let latest: ConversationView = watch.value;
        watch.start(async (call) => {
          if (call.kind !== "value") return;
          latest = call.value;
          const fresh = call.value.entries.filter((entry) => !seen.has(entry.id));
          for (const entry of fresh) seen.add(entry.id);
          const live = call.value.docs["pi.live"] as LiveState | undefined;
          send({
            ev: "view",
            kinds: fresh.map((entry) => entry.kind),
            run: !!live?.run,
            gen: !!live?.generation,
            tools: live?.tools?.length ?? 0,
          });
        });
        this.toolListener = (timing) => send({ ev: "tool", ...timing });
        await this.arm({ ...harness.wake(), active: true });
        const submission = await root.submit({ type: "input", content: body.text, requestId: body.requestId }, BG);
        send({ ev: "submitted", id: submission.id });
        const settled = await submission.wait(BG);
        send({ ev: "settled", status: settled.status, final: assistantText(latest.entries as readonly EntryLike[]) });
        await watch.stop();
      } catch (error) {
        send({ ev: "error", message: String(error) });
      } finally {
        this.toolListener = undefined;
        await writer.close().catch(() => {});
      }
    })();

    return new Response(readable, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
  }

  private tools() {
    return [
      defineTool({
        name: "read_file",
        description: "Read a small UTF-8 file from the executor's workspace.",
        parameters: obj({ path: str() }),
        replay: "safe",
        execute: (args, api, context) => this.exec({ op: "read_file", path: args.path }, String(api.taskId), context.abortSignal),
      }),
      defineTool({
        name: "slow_append",
        description: "Append a line to a workspace file after a delay (test tool).",
        parameters: obj({ path: str(), line: str(), delayMs: num(), crashAfterEffect: bool() }),
        // Safe to replay only because the call ID is a stable idempotency key that the daemon dedups on.
        replay: "safe",
        execute: (args, api, context) => this.exec({ op: "slow_append", ...args }, String(api.taskId), context.abortSignal),
      }),
    ];
  }

  private async exec(request: ExecRequest, taskId: string, signal?: AbortSignal) {
    const target = this.ctx.storage.kv.get<ExecutorTarget>("target");
    if (!target) return { output: [{ type: "text" as const, text: "This chat has no executor." }], isError: true };
    // Stable across pi-durable replays of the same tool task: the daemon's idempotency key.
    const callId = `${this.ctx.id.toString()}:${taskId}`;
    const started = Date.now();
    let result: ExecResult;
    try {
      result = await executorFor(this.env, target).call(callId, request, signal);
    } catch (error) {
      result = { ok: false, output: `Executor error: ${String(error)}` };
    }
    this.toolListener?.({ callId, op: request.op, executorMs: Date.now() - started, ok: result.ok, meta: result.meta });
    return { output: [{ type: "text" as const, text: result.output }], isError: !result.ok };
  }
}
