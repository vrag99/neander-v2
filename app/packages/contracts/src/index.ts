// The one wire contract between a client (browser, CLI) and a session host, wherever the host runs.
// Platform-free: no node:*, no cloudflare:*, no DOM. The same shapes travel over 127.0.0.1 (v0) and later through
// the DeviceDO relay, so a client changes only its base URL and its credential (decision 0003).

export const PROTOCOL_VERSION = 1;

/** Where a chat's single writer runs. Fixed at creation (proposed law 16). */
export type Placement = "device" | "cloud";

/** Which model a chat runs. `scripted` is the deterministic test model; the others are BYOK. */
export type ModelChoice = "scripted" | "anthropic";

export type Hello = {
  protocolVersion: number;
  host: Placement;
  hostId: string;
  capabilities: readonly string[];
  models: readonly ModelChoice[];
};

export type ChatSummary = {
  id: string;
  title: string;
  placement: Placement;
  workspace: string;
  model: ModelChoice;
  createdAt: number;
};

export type CreateChat = { title?: string; workspace?: string; model?: ModelChoice };

/** A user input. `requestId` is the idempotency key: a retry with the same ID is the same submission (law 10). */
export type Submit = { requestId: string; text: string };

/** A retry with the same requestId returns the same submissionId, before and after a host restart. */
export type SubmitResult = { submissionId: string };

/** How a submission ended: law 10 says every admitted one ends in one of these. */
export type SubmissionEnd = "done" | "unanswered" | "stopped";

/** One history entry, flattened for display. Hosts map their native entries to this. */
export type EntryView =
  | { id: string; kind: "user"; text: string }
  | { id: string; kind: "assistant"; text: string; toolCalls: readonly { id: string; name: string; args: unknown }[] }
  | { id: string; kind: "tool-result"; toolCallId: string; name: string; text: string; isError: boolean }
  | { id: string; kind: "other"; nativeKind: string };

/** What is happening right now. Not history: it is replaced, never appended. */
export type LiveView = {
  running: boolean;
  generating: boolean;
  partialText?: string;
  tools: readonly { id: string; name: string }[];
};

export type ChatEvent =
  | { type: "snapshot"; chatId: string; entries: readonly EntryView[]; live: LiveView }
  | { type: "entries"; chatId: string; entries: readonly EntryView[] }
  | { type: "live"; chatId: string; live: LiveView }
  | { type: "settled"; chatId: string; submissionId: string; end: SubmissionEnd };

export type ApiError = { error: string; detail?: string };

// ---------- Validation (closed frames: no extra fields, bounded sizes; SYSTEM §6) ----------

export const LIMITS = { textBytes: 64 * 1024, requestIdChars: 128, titleChars: 200, pathChars: 1024 } as const;

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function closed(v: Record<string, unknown>, allowed: readonly string[]): string | undefined {
  const extra = Object.keys(v).filter((key) => !allowed.includes(key));
  return extra.length ? `unknown field(s): ${extra.join(", ")}` : undefined;
}

const utf8Length = (s: string) => new TextEncoder().encode(s).length;

export function parseSubmit(v: unknown): Parsed<Submit> {
  if (!isRecord(v)) return { ok: false, error: "body must be an object" };
  const extra = closed(v, ["requestId", "text"]);
  if (extra) return { ok: false, error: extra };
  const { requestId, text } = v;
  if (typeof requestId !== "string" || !/^[A-Za-z0-9._:-]+$/.test(requestId) || requestId.length > LIMITS.requestIdChars) {
    return { ok: false, error: "requestId must be 1-128 chars of [A-Za-z0-9._:-]" };
  }
  if (typeof text !== "string" || text.trim() === "") return { ok: false, error: "text must be a non-empty string" };
  if (utf8Length(text) > LIMITS.textBytes) return { ok: false, error: `text is over ${LIMITS.textBytes} bytes` };
  return { ok: true, value: { requestId, text } };
}

export function parseCreateChat(v: unknown): Parsed<CreateChat> {
  if (v === undefined || v === null) return { ok: true, value: {} };
  if (!isRecord(v)) return { ok: false, error: "body must be an object" };
  const extra = closed(v, ["title", "workspace", "model"]);
  if (extra) return { ok: false, error: extra };
  const out: CreateChat = {};
  if (v.title !== undefined) {
    if (typeof v.title !== "string" || v.title.length > LIMITS.titleChars) return { ok: false, error: "bad title" };
    out.title = v.title;
  }
  if (v.workspace !== undefined) {
    if (typeof v.workspace !== "string" || v.workspace.length > LIMITS.pathChars || !v.workspace.startsWith("/")) {
      return { ok: false, error: "workspace must be an absolute path" };
    }
    out.workspace = v.workspace;
  }
  if (v.model !== undefined) {
    if (v.model !== "scripted" && v.model !== "anthropic") return { ok: false, error: "model must be scripted or anthropic" };
    out.model = v.model;
  }
  return { ok: true, value: out };
}

/** API paths. The relay serves the same paths under its own origin. */
export const paths = {
  hello: "/v0/hello",
  chats: "/v0/chats",
  chat: (id: string) => `/v0/chats/${encodeURIComponent(id)}`,
  submit: (id: string) => `/v0/chats/${encodeURIComponent(id)}/submit`,
  stop: (id: string) => `/v0/chats/${encodeURIComponent(id)}/stop`,
  events: (id: string) => `/v0/chats/${encodeURIComponent(id)}/events`,
} as const;
