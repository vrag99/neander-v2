// The session core: one chat, one Pi Harness, one writer (proposed law 16).
//
// Platform-free (law 8 and its reverse half, decision 0003): no node:*, no cloudflare:*. Everything that touches a
// platform comes in through HostPorts, so host-node (the daemon, v0) and host-cloud (a DO, later) run this same file.
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import {
  Harness,
  type Conversation,
  type ConversationView,
  type HarnessOptions,
  type LiveState,
  type Registry,
  type Storage,
} from "@earendil-works/pi-durable";
import type { ChatEvent, EntryView, LiveView, Submit, SubmissionEnd, SubmitResult } from "@neander/contracts";

export type ModelRef = { provider: string; modelId: string };

/** What a host supplies. The core never reaches past these. */
export type HostPorts = {
  /** The chat's own storage: one SQLite file on the device, the DO's SQLite in the cloud. */
  storage: Storage;
  models: Models;
  registry: Registry;
  /** Builds the execution environment for each tool call (Seatbelt-wrapped on the device). */
  env: NonNullable<HarnessOptions["env"]>;
  model: ModelRef;
  /** The workspace the chat's tools run in. */
  workspace: string;
  /** Hosts that can be evicted (a DO) arm their own alarm; a Node process leaves this out and Pi keeps timers. */
  onWake?: HarnessOptions["onWake"];
  /** Reports Pi failures (storage, faulted tasks) to the host's log. */
  onReport?: HarnessOptions["onReport"];
  maxTurns?: number;
};

type Listener = (event: ChatEvent) => void;

type NativeEntry = { id: number | string; kind: string; model?: readonly NativeMessage[] };
type NativeMessage = {
  role: string;
  content?: string | readonly { type?: string; text?: string; id?: string; name?: string; arguments?: unknown }[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
};

function textOf(content: NativeMessage["content"]): string {
  if (typeof content === "string") return content;
  if (!content) return "";
  return content.map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("");
}

/** Maps Pi's native entries to the wire's flat view. System entries and other bookkeeping become `other`. */
export function toEntryView(entry: NativeEntry): EntryView {
  const id = String(entry.id);
  const message = entry.model?.[0];
  if (entry.kind === "pi.user" && message) return { id, kind: "user", text: textOf(message.content) };
  if (entry.kind === "pi.assistant" && message) {
    const parts = typeof message.content === "string" ? [] : (message.content ?? []);
    const toolCalls = parts
      .filter((part) => part.type === "toolCall")
      .map((part) => ({ id: String(part.id), name: String(part.name), args: part.arguments ?? {} }));
    return { id, kind: "assistant", text: textOf(message.content), toolCalls };
  }
  if (entry.kind === "pi.tool-result" && message) {
    return {
      id,
      kind: "tool-result",
      toolCallId: String(message.toolCallId),
      name: String(message.toolName),
      text: textOf(message.content),
      isError: message.isError === true,
    };
  }
  return { id, kind: "other", nativeKind: entry.kind };
}

export function toLiveView(live: LiveState | undefined): LiveView {
  const partial = live?.generation?.message as { content?: NativeMessage["content"] } | undefined;
  const partialText = partial ? textOf(partial.content) : "";
  return {
    running: live?.run !== undefined,
    generating: live?.generation !== undefined,
    ...(partialText ? { partialText } : {}),
    tools: (live?.tools ?? []).filter((slot) => slot.status !== "done").map((slot) => ({ id: slot.callId, name: slot.name })),
  };
}

const visible = (entry: EntryView) => entry.kind !== "other";

export class ChatSession {
  readonly chatId: string;
  private readonly harness: Harness;
  private readonly root: Conversation;
  private readonly listeners = new Set<Listener>();
  private lastView?: ConversationView;
  private seen = new Set<string>();
  private lastLive = "";
  private stopWatch?: () => Promise<unknown>;

  private constructor(chatId: string, harness: Harness, root: Conversation) {
    this.chatId = chatId;
    this.harness = harness;
    this.root = root;
  }

  /** Opens the chat's Harness, resumes any run a crash left unfinished, and starts watching. */
  static async open(chatId: string, ports: HostPorts): Promise<ChatSession> {
    const harness = await Harness.open(ports.storage, {
      models: ports.models,
      registry: ports.registry,
      env: ports.env,
      ...(ports.onWake ? { onWake: ports.onWake } : {}),
      ...(ports.onReport ? { onReport: ports.onReport } : {}),
      // One tool at a time per chat: law 3's "one process tree mutates a workspace" starts here.
      settings: { toolExecution: "sequential" },
    }, BG);
    const root = await harness.root(BG, {
      agent: { model: ports.model, cwd: ports.workspace, maxTurns: ports.maxTurns ?? 64 },
    });
    const session = new ChatSession(chatId, harness, root);
    await session.startWatch();
    harness.resume();
    return session;
  }

  private async startWatch() {
    const watch = await this.root.watch(BG, { min: 50, max: 500 });
    this.lastView = watch.value;
    for (const entry of watch.value.entries) this.seen.add(String(entry.id));
    this.lastLive = JSON.stringify(toLiveView(watch.value.docs["pi.live"] as LiveState | undefined));
    watch.start(async (call) => {
      if (call.kind !== "value") return;
      this.lastView = call.value;
      const fresh = call.value.entries.filter((entry) => !this.seen.has(String(entry.id)));
      for (const entry of fresh) this.seen.add(String(entry.id));
      const views = fresh.map((entry) => toEntryView(entry as unknown as NativeEntry)).filter(visible);
      if (views.length) this.emit({ type: "entries", chatId: this.chatId, entries: views });
      const live = toLiveView(call.value.docs["pi.live"] as LiveState | undefined);
      const liveKey = JSON.stringify(live);
      if (liveKey !== this.lastLive) {
        this.lastLive = liveKey;
        this.emit({ type: "live", chatId: this.chatId, live });
      }
    });
    this.stopWatch = () => watch.stop();
  }

  private emit(event: ChatEvent) {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A failing client never stops the chat.
      }
    }
  }

  snapshot(): Extract<ChatEvent, { type: "snapshot" }> {
    const view = this.lastView;
    return {
      type: "snapshot",
      chatId: this.chatId,
      entries: (view?.entries ?? []).map((entry) => toEntryView(entry as unknown as NativeEntry)).filter(visible),
      live: toLiveView(view?.docs["pi.live"] as LiveState | undefined),
    };
  }

  /** Subscribes to deltas. The first event is always a snapshot, so a client never misses what came before. */
  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener(this.snapshot());
    return () => this.listeners.delete(listener);
  }

  /**
   * Submits a user input. The same requestId always names the same submission, across retries and restarts (law 10).
   * Resolves once the submission is stored; its end arrives later as a `settled` event.
   */
  async submit(input: Submit): Promise<SubmitResult> {
    const submission = await this.root.submit({ type: "input", content: input.text, requestId: input.requestId }, BG);
    const submissionId = String(submission.id);
    if (!this.awaiting.has(submissionId)) {
      // One settlement watcher per submission, also for a retry after a restart, so every admitted submission's end
      // reaches the clients (law 10).
      this.awaiting.add(submissionId);
      void submission.wait(BG).then(
        (settled) => this.settle(submissionId, settled.status === "done" ? "done" : "unanswered"),
        () => this.settle(submissionId, "unanswered"),
      );
    }
    return { submissionId };
  }

  private readonly awaiting = new Set<string>();

  private settle(submissionId: string, status: "done" | "unanswered") {
    const end: SubmissionEnd = status === "unanswered" && this.stopping ? "stopped" : status;
    this.emit({ type: "settled", chatId: this.chatId, submissionId, end });
  }

  private stopping = false;

  /** Stops the chat: queued inputs are withdrawn and running work is aborted; nothing is dispatched after (law 11). */
  async stop(): Promise<void> {
    this.stopping = true;
    try {
      await this.root.abort(BG);
    } finally {
      // Settlement callbacks run before abort resolves; clear the flag on the next turn of the loop.
      setTimeout(() => (this.stopping = false), 0);
    }
  }

  /** Resolves when the chat has no live work. */
  idle(): Promise<void> {
    return this.root.waitForIdle(BG);
  }

  async close(): Promise<void> {
    this.listeners.clear();
    await this.stopWatch?.().catch(() => {});
    await this.harness.close(BG);
  }
}
