// The contracts client. It knows a base URL and a credential, nothing about where the host runs: today the daemon on
// 127.0.0.1, after M3 the DeviceDO relay (decision 0003, "switchable to web"). Plain JS so the daemon serves it as is.

/** @param {{ baseUrl: string, token: string }} options */
export function createClient({ baseUrl, token }) {
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const call = async (method, path, body) => {
    const res = await fetch(baseUrl + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  };
  const chatPath = (id) => `/v0/chats/${encodeURIComponent(id)}`;
  return {
    hello: () => call("GET", "/v0/hello"),
    listChats: () => call("GET", "/v0/chats"),
    createChat: (input) => call("POST", "/v0/chats", input),
    submit: (chatId, text, requestId = crypto.randomUUID()) => call("POST", `${chatPath(chatId)}/submit`, { requestId, text }),
    stop: (chatId) => call("POST", `${chatPath(chatId)}/stop`),
    /** Streams events; reconnects with backoff and starts again from a snapshot. Returns a function that stops it. */
    events(chatId, onEvent) {
      let stopped = false;
      let controller;
      (async () => {
        let delay = 250;
        while (!stopped) {
          controller = new AbortController();
          try {
            const res = await fetch(baseUrl + `${chatPath(chatId)}/events`, { headers, signal: controller.signal });
            if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
            delay = 250;
            const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
            let buffer = "";
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              buffer += value;
              let i;
              while ((i = buffer.indexOf("\n")) >= 0) {
                const line = buffer.slice(0, i);
                buffer = buffer.slice(i + 1);
                if (line) onEvent(JSON.parse(line));
              }
            }
          } catch {
            if (stopped) return;
          }
          onEvent({ type: "disconnected" });
          await new Promise((r) => setTimeout(r, delay));
          delay = Math.min(delay * 2, 5000);
        }
      })();
      return () => {
        stopped = true;
        controller?.abort();
      };
    },
  };
}
