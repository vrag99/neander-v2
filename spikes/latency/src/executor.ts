// The executor seam. The agent runtime (ChatDO + pi-durable) only sees `Executor`; it never touches sockets,
// tunnels, or sandboxes. A device daemon over a hibernatable WebSocket is the first implementation; a cloud
// sandbox, a tunnel-reached HTTP server, or a pool of machines would be others behind the same interface.
import type { Env } from "./env.ts";

export type ExecRequest =
  | { op: "read_file"; path: string }
  // Non-idempotent on purpose: every execution appends a line, so duplicates are countable (T6).
  // `crashAfterEffect` is a test hook: the daemon SIGKILLs itself once after the append, before journaling/replying.
  | { op: "slow_append"; path: string; line: string; delayMs: number; crashAfterEffect?: boolean };

export type ExecResult = {
  ok: boolean;
  output: string;
  meta?: {
    /** Time the daemon spent executing (daemon clock). */
    execMs?: number;
    /** The daemon answered from its journal instead of executing again. */
    dedup?: boolean;
    /** How many times the ExecutorDO sent this call to a socket. */
    sends?: number;
    daemonId?: string;
  };
};

/**
 * What happens to a call whose socket drops before its result arrives.
 * - `fail`: resolve it as an error at once (the neander-2 MVP behavior).
 * - `redeliver`: keep it, and send it again (same call ID) when a daemon reconnects; the daemon dedups by call ID.
 */
export type DropPolicy = "fail" | "redeliver";

export type ExecutorTarget = DeviceTarget | TunnelTarget;

/** Tunnel transport: the executor is an HTTP server on the device, reached through cloudflared (Workers VPC binding). */
export type TunnelTarget = {
  kind: "tunnel";
  id: string;
  /** Retries of a failed request, under the same call ID (the daemon dedups). Default 0. */
  rpcRetries?: number;
};

export type DeviceTarget = {
  kind: "device";
  id: string;
  policy: DropPolicy;
  /**
   * Retry a failed RPC to the ExecutorDO (e.g. the DO was reset by a deploy) with the SAME call ID. Safe only because the
   * daemon dedups by call ID. Default 0 (what T1-T6 A-D measured); T6-E2 measures 3.
   */
  rpcRetries?: number;
};

export interface Executor {
  readonly kind: string;
  readonly id: string;
  /** `callId` must be stable across retries/replays of the same logical call: it is the idempotency key. */
  call(callId: string, request: ExecRequest, signal?: AbortSignal): Promise<ExecResult>;
}

/** Device executor: an RPC into the per-device ExecutorDO, which owns the daemon's WebSocket. */
export class DeviceExecutor implements Executor {
  readonly kind = "device";
  constructor(
    private readonly env: Env,
    readonly id: string,
    private readonly policy: DropPolicy,
    private readonly rpcRetries = 0,
  ) {}

  async call(callId: string, request: ExecRequest, signal?: AbortSignal): Promise<ExecResult> {
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) return { ok: false, output: "Tool canceled." };
      try {
        // A fresh stub per attempt: a stub whose object was reset stays broken.
        return await this.env.EXECUTORS.getByName(this.id).call(callId, request, this.policy);
      } catch (error) {
        if (attempt >= this.rpcRetries) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt));
      }
    }
  }
}

/**
 * Tunnel executor: one HTTP request per call. There is no server-side queue or presence: a request made while the tunnel
 * or daemon is down fails (or is retried here, same call ID, with backoff up to ~2 s apart).
 */
export class TunnelExecutor implements Executor {
  readonly kind = "tunnel";
  constructor(private readonly env: Env, readonly id: string, private readonly rpcRetries = 0) {}

  async call(callId: string, request: ExecRequest, signal?: AbortSignal): Promise<ExecResult> {
    const origin = this.env.TUNNEL_TARGET;
    if (!origin || !this.env.TUNNEL_SECRET) return { ok: false, output: "The tunnel executor is not configured." };
    let last = "";
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) return { ok: false, output: "Tool canceled." };
      try {
        const init: RequestInit = {
          method: "POST",
          headers: { "content-type": "application/json", "x-neander-bench-secret": this.env.TUNNEL_SECRET },
          body: JSON.stringify({ id: callId, req: request }),
          signal: AbortSignal.timeout(30_000),
        };
        const url = `${origin}/exec`;
        const response = await (this.env.TUNNEL ? this.env.TUNNEL.fetch(url, init) : fetch(url, init));
        if (response.ok) {
          const body = await response.json<{ ok: boolean; output: string; execMs?: number; dedup?: boolean; joined?: boolean; daemonId?: string }>();
          return {
            ok: body.ok === true,
            output: String(body.output ?? "").slice(0, 32_000),
            meta: { execMs: body.execMs, dedup: body.dedup === true || body.joined === true, daemonId: body.daemonId, sends: attempt + 1 },
          };
        }
        last = `HTTP ${response.status} ${(await response.text()).slice(0, 200)}`;
        if (response.status < 500) return { ok: false, output: `The tunnel executor refused the call: ${last}` };
      } catch (error) {
        last = String(error);
      }
      if (attempt >= this.rpcRetries) {
        return { ok: false, output: `The tunnel executor is unreachable; outcome unknown. (${last})`, meta: { sends: attempt + 1 } };
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(2_000, 200 * 2 ** attempt)));
    }
  }
}

export function executorFor(env: Env, target: ExecutorTarget): Executor {
  switch (target.kind) {
    case "device":
      return new DeviceExecutor(env, target.id, target.policy, target.rpcRetries ?? 0);
    case "tunnel":
      return new TunnelExecutor(env, target.id, target.rpcRetries ?? 0);
  }
}
