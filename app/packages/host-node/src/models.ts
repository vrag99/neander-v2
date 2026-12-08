// Models the daemon offers. All model calls leave from the device (decision 0003 item 5).
//
// `scripted` is pi-ai's faux provider driven by a tiny script language in the last user message, so the suite runs
// without a network or a key:
//   bash <command…>           one `bash` call, then an answer quoting its result
//   write <path> <content…>   one `write` call, then an answer
//   read <path>               one `read` call, then an answer
//   anything else             answers "echo: <text>"
// `anthropic` is BYOK through pi-ai's own provider (ANTHROPIC_API_KEY in the daemon's environment for now; the
// Keychain in M1).
import { execFileSync } from "node:child_process";
import type { Models } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import type { ModelChoice } from "@neander/contracts";
import type { ModelRef } from "@neander/session-core";

export const ANTHROPIC_MODEL_ID = process.env.NEANDER_ANTHROPIC_MODEL ?? "claude-sonnet-5-5";

type AnyMessage = { role: string; content?: unknown; isError?: boolean };

function textOf(message: AnyMessage | undefined): string {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content.map((part: { type?: string; text?: string }) => (part.type === "text" ? (part.text ?? "") : "")).join("");
  }
  return "";
}

function scripted() {
  const faux = fauxProvider();
  const respond: FauxResponseFactory = async ({ messages }) => {
    faux.appendResponses([respond]);
    const all = messages as unknown as AnyMessage[];
    const promptIndex = all.findLastIndex((message) => message.role === "user");
    const prompt = textOf(all[promptIndex]).trim();
    const [verb = "", ...rest] = prompt.split(/\s+/);
    const results = all.slice(promptIndex + 1).filter((message) => message.role === "toolResult");
    const last = results.at(-1);
    if (last) return fauxAssistantMessage(`${last.isError ? "error" : "ok"}: ${textOf(last).trim().slice(0, 500)}`);
    if (verb === "bash") return fauxAssistantMessage([fauxToolCall("bash", { command: prompt.slice(5) })], { stopReason: "toolUse" });
    if (verb === "write") {
      return fauxAssistantMessage([fauxToolCall("write", { path: rest[0] ?? "out.txt", content: rest.slice(1).join(" ") + "\n" })], { stopReason: "toolUse" });
    }
    if (verb === "read") return fauxAssistantMessage([fauxToolCall("read", { path: rest[0] ?? "out.txt" })], { stopReason: "toolUse" });
    return fauxAssistantMessage(`echo: ${prompt}`);
  };
  faux.setResponses([respond]);
  return { provider: faux.provider, model: faux.getModel() };
}

/** The Anthropic key: the environment first, then the macOS Keychain item `neander-anthropic` (if present). */
export function anthropicKey(): string | undefined {
  if (process.env.ANTHROPIC_API_KEY) return process.env.ANTHROPIC_API_KEY;
  try {
    const key = execFileSync("/usr/bin/security", ["find-generic-password", "-s", "neander-anthropic", "-w"], {
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    }).toString().trim();
    return key || undefined;
  } catch {
    return undefined;
  }
}

export type ModelSet = { models: Models; available: ModelChoice[]; ref(choice: ModelChoice): ModelRef };

export function createModelSet(): ModelSet {
  const models = createModels();
  const script = scripted();
  models.setProvider(script.provider);
  const available: ModelChoice[] = ["scripted"];
  const key = anthropicKey();
  if (key) {
    // pi-ai's provider reads ANTHROPIC_API_KEY; a Keychain key is handed over through the daemon's own environment.
    process.env.ANTHROPIC_API_KEY ??= key;
    models.setProvider(anthropicProvider());
    available.push("anthropic");
  }
  return {
    models,
    available,
    ref: (choice) =>
      choice === "anthropic"
        ? { provider: "anthropic", modelId: ANTHROPIC_MODEL_ID }
        : { provider: script.model.provider, modelId: script.model.id },
  };
}
