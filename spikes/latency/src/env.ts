import type { ChatDO } from "./chat.ts";
import type { ExecutorDO } from "./executor-do.ts";

export interface Env {
  CHATS: DurableObjectNamespace<ChatDO>;
  EXECUTORS: DurableObjectNamespace<ExecutorDO>;
  BENCH_TOKEN?: string;
  /** Hosted real-model run only (`wrangler secret put`). Never logged or returned. */
  ANTHROPIC_API_KEY?: string;
  /** Workers VPC service binding to the device's tunnel (hosted tunnel variant only). */
  TUNNEL?: Fetcher;
  /** Origin the daemon's HTTP server listens on, as the VPC service sees it (e.g. http://127.0.0.1:7777). Without the
   * TUNNEL binding (local `wrangler dev`), the Worker fetches this origin directly over plain HTTP. */
  TUNNEL_TARGET?: string;
  /** Shared secret the daemon's HTTP server requires in `x-neander-bench-secret`. */
  TUNNEL_SECRET?: string;
}
