// The suite's adapter to the app: boot a real daemon process in a throwaway home, talk contracts, inject faults.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ChatEvent, ChatSummary, SubmitResult } from "../../../app/packages/contracts/src/index.ts";

const CLI = fileURLToPath(new URL("../../../app/packages/host-node/src/cli.ts", import.meta.url));

export function tempHome(prefix = "neander-suite-"): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

export type Daemon = {
  home: string;
  port: number;
  token: string;
  child: ChildProcess;
  url: (path: string) => string;
  api: <T = unknown>(method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<{ status: number; body: T }>;
  kill9: () => Promise<void>;
  stop: () => Promise<void>;
};

export async function boot(home = tempHome(), port = 0): Promise<Daemon> {
  const child = spawn(process.execPath, [CLI, "serve", "--port", String(port), "--home", home], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ANTHROPIC_API_KEY: "" },
  });
  let log = "";
  const ready = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`daemon did not start:\n${log}`)), 15_000);
    child.stdout!.on("data", (chunk) => {
      log += chunk;
      const match = /READY (\d+)/.exec(log);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
    child.stderr!.on("data", (chunk) => (log += chunk));
    child.on("exit", (code) => reject(new Error(`daemon exited ${code}:\n${log}`)));
  });
  const token = readFileSync(join(home, "state", "token"), "utf8").trim();
  const url = (path: string) => `http://127.0.0.1:${ready}${path}`;
  const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()));
  return {
    home,
    port: ready,
    token,
    child,
    url,
    async api(method, path, body, headers = {}) {
      const res = await fetch(url(path), {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      return { status: res.status, body: (text ? JSON.parse(text) : undefined) as never };
    },
    async kill9() {
      child.kill("SIGKILL");
      await exited;
    },
    async stop() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await exited;
      }
    },
  };
}

export async function createChat(d: Daemon, body: Record<string, unknown> = {}): Promise<ChatSummary> {
  const res = await d.api<ChatSummary>("POST", "/v0/chats", body);
  if (res.status !== 201) throw new Error(`create chat: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

export async function submit(d: Daemon, chatId: string, text: string, requestId: string): Promise<SubmitResult> {
  const res = await d.api<SubmitResult>("POST", `/v0/chats/${chatId}/submit`, { requestId, text });
  if (res.status !== 200) throw new Error(`submit: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

/** Collects a chat's event stream until `until` returns true (or the timeout). */
export async function events(d: Daemon, chatId: string, until: (seen: ChatEvent[]) => boolean, timeoutMs = 15_000): Promise<ChatEvent[]> {
  const controller = new AbortController();
  const seen: ChatEvent[] = [];
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(d.url(`/v0/chats/${chatId}/events`), { headers: { authorization: `Bearer ${d.token}` }, signal: controller.signal });
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += value;
      let i: number;
      while ((i = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        if (!line) continue;
        const event = JSON.parse(line) as ChatEvent | { type: "ping" };
        if (event.type === "ping") continue;
        seen.push(event);
        if (until(seen)) return seen;
      }
    }
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    throw new Error(`timed out waiting; saw ${JSON.stringify(seen).slice(0, 2000)}`);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  return seen;
}

export const entriesOf = (seen: ChatEvent[]) =>
  seen.flatMap((event) => (event.type === "snapshot" || event.type === "entries" ? event.entries : []));
