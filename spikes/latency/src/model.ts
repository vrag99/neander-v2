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
