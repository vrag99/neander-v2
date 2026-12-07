// A scripted model (pi-ai's faux provider) so timings measure runtime overhead, not LLM time. No token pacing.
// The last user message is a script:
//   "hello"                          -> one text answer, no tools
//   "read <k> <path>"                -> k sequential read_file calls, then an answer
//   "append <path> <line> <delayMs> [crash]"
//                                    -> one slow_append; on an error result it retries ONCE (as a real model
//                                       often would) after a 1 s "think" delay standing in for LLM latency,
//                                       then answers with what it saw
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai/providers/faux";

type AnyMessage = { role: string; content?: unknown; isError?: boolean };

function textOf(message: AnyMessage | undefined): string {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content.map((part: { type?: string; text?: string }) => (part.type === "text" ? part.text : "")).join("");
  }
  return "";
}

const RETRY_THINK_MS = 1000;

export function scriptedModel() {
  const faux = fauxProvider();
  const respond: FauxResponseFactory = async ({ messages }) => {
    faux.appendResponses([respond]);
    const all = messages as unknown as AnyMessage[];
    const promptIndex = all.findLastIndex((message) => message.role === "user");
    const script = textOf(all[promptIndex]).trim().split(/\s+/);
    const results = all.slice(promptIndex + 1).filter((message) => message.role === "toolResult");
    const summary = () => JSON.stringify(results.map((r) => ({ isError: !!r.isError, text: textOf(r).slice(0, 200) })));

    if (script[0] === "read") {
      const count = Number(script[1] ?? 1);
      if (results.length < count) {
        return fauxAssistantMessage([fauxToolCall("read_file", { path: script[2] ?? "hello.txt" })], { stopReason: "toolUse" });
      }
      return fauxAssistantMessage(`done ${summary()}`);
    }
    if (script[0] === "append") {
      const args = { path: script[1]!, line: script[2]!, delayMs: Number(script[3] ?? 0), crashAfterEffect: script[4] === "crash" };
      const retry = results.length === 1 && results[0]!.isError;
      if (retry) await new Promise((resolve) => setTimeout(resolve, RETRY_THINK_MS));
      if (results.length === 0 || retry) {
        return fauxAssistantMessage([fauxToolCall("slow_append", args)], { stopReason: "toolUse" });
      }
      return fauxAssistantMessage(`done ${summary()}`);
    }
    return fauxAssistantMessage("hi");
  };
  faux.setResponses([respond]);
  return { provider: faux.provider, model: faux.getModel() };
}

// ---------- Real model (hosted real-model run) ----------
// Anthropic through pi-ai's own anthropic-messages implementation, with two bench-only hooks on every request:
// the request payload is captured (so the direct-call controls can replay the exact same body) and max_tokens is
// forced small, and the DO clock is stamped at dispatch, response headers and the first text delta.
import { createProvider } from "@earendil-works/pi-ai/models";
import type { Model, ProviderStreams, SimpleStreamOptions, StreamOptions } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";

export const REAL_MODEL_ID = "claude-haiku-5-5";
export const REAL_MAX_TOKENS = 16;

export type LlmMark = { phase: "payload" | "headers" | "first_text" | "error"; at: number; status?: number; detail?: string };

export function realModel(getKey: () => string | undefined, hooks: { mark(mark: LlmMark): void; payload(body: unknown): void }) {
  const catalog = Object.values(ANTHROPIC_MODELS as unknown as Record<string, Model<"anthropic-messages">>);
  const base = catalog.find((model) => model.id === REAL_MODEL_ID);
  if (!base) throw new Error(`pi-ai catalog has no ${REAL_MODEL_ID}`);
  const api = anthropicMessagesApi();
  const hook = <O extends StreamOptions | SimpleStreamOptions | undefined>(options: O): O => {
    let sawText = false;
    return {
      ...options,
      onPayload: async (payload: unknown, model: Model<"anthropic-messages">) => {
        const replaced = await options?.onPayload?.(payload, model as never);
        const next = { ...((replaced ?? payload) as Record<string, unknown>), max_tokens: REAL_MAX_TOKENS };
        hooks.payload(next);
        hooks.mark({ phase: "payload", at: Date.now() });
        return next;
      },
      onResponse: async (response: { status: number }, model: Model<"anthropic-messages">) => {
        hooks.mark({ phase: "headers", at: Date.now(), status: response.status });
        await options?.onResponse?.(response as never, model as never);
      },
      onProviderStreamEvent: async (data: unknown, model: Model<"anthropic-messages">) => {
        const event = data as { type?: string; delta?: { type?: string; text?: string } };
        if (!sawText && event.type === "content_block_delta" && event.delta?.type === "text_delta" && event.delta.text) {
          sawText = true;
          hooks.mark({ phase: "first_text", at: Date.now() });
        }
        await options?.onProviderStreamEvent?.(data, model as never);
      },
    } as O;
  };
  const streams: ProviderStreams = {
    stream: (model, context, options) => api.stream(model, context, hook(options)),
    streamSimple: (model, context, options) => api.streamSimple(model, context, hook(options)),
  };
  const provider = createProvider({
    id: "anthropic",
    name: "Anthropic (bench)",
    baseUrl: "https://api.anthropic.com",
    auth: {
      apiKey: {
        name: "Anthropic API key (Worker secret)",
        resolve: async () => {
          const key = getKey();
          return key ? { auth: { apiKey: key }, source: "ANTHROPIC_API_KEY secret" } : undefined;
        },
      },
    },
    models: [base],
    api: streams,
  });
  return { provider, model: base };
}
