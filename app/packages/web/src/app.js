import { createClient } from "./client.js";

const $ = (id) => document.getElementById(id);
const tokenFromHash = new URLSearchParams(location.hash.slice(1)).get("token");
if (tokenFromHash) {
  sessionStorage.setItem("neander-token", tokenFromHash);
  history.replaceState(null, "", location.pathname);
}
const token = sessionStorage.getItem("neander-token") ?? "";
const client = createClient({ baseUrl: location.origin, token });

let current = null;
let stopEvents = null;

const showError = (error) => ($("error").textContent = error ? String(error.message ?? error) : "");

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  for (const child of children) node.append(child);
  return node;
}

function renderEntry(entry) {
  if (entry.kind === "user") return el("li", { class: "user" }, el("span", { class: "who" }, "you"), entry.text);
  if (entry.kind === "assistant") {
    const calls = entry.toolCalls.map((c) => `→ ${c.name} ${JSON.stringify(c.args)}`).join("\n");
    return el("li", { class: "assistant" }, el("span", { class: "who" }, "agent"), [entry.text, calls].filter(Boolean).join("\n"));
  }
  if (entry.kind === "tool-result") {
    return el("li", { class: `tool-result${entry.isError ? " error" : ""}` }, el("span", { class: "who" }, `${entry.name} result`), entry.text);
  }
  return null;
}

function renderLive(live) {
  if (!live?.running) return ($("live").textContent = "");
  const tools = live.tools.map((t) => t.name).join(", ");
  $("live").textContent = tools ? `running ${tools}…` : live.partialText ? `… ${live.partialText}` : "thinking…";
}

async function refreshChats() {
  const chats = await client.listChats();
  $("chats").replaceChildren(
    ...chats.map((chat) => {
      const li = el("li", { "aria-current": String(chat.id === current?.id) }, chat.title, el("div", { class: "muted" }, `${chat.model} · ${chat.placement}`));
      li.onclick = () => openChat(chat);
      return li;
    }),
  );
}

function openChat(chat) {
  current = chat;
  stopEvents?.();
  $("empty").hidden = true;
  $("chat").hidden = false;
  $("chat-meta").textContent = `${chat.title} · ${chat.model} · workspace ${chat.workspace}`;
  $("entries").replaceChildren();
  stopEvents = client.events(chat.id, (event) => {
    if (event.type === "snapshot") {
      $("entries").replaceChildren(...event.entries.map(renderEntry).filter(Boolean));
      renderLive(event.live);
    } else if (event.type === "entries") {
      $("entries").append(...event.entries.map(renderEntry).filter(Boolean));
    } else if (event.type === "live") {
      renderLive(event.live);
    } else if (event.type === "settled" && event.end !== "done") {
      $("live").textContent = `ended: ${event.end}`;
    } else if (event.type === "disconnected") {
      $("live").textContent = "reconnecting…";
    }
    $("entries").lastElementChild?.scrollIntoView({ block: "end" });
  });
  void refreshChats();
}

$("new-chat").onsubmit = async (event) => {
  event.preventDefault();
  showError(null);
  try {
    const workspace = $("workspace").value.trim();
    const chat = await client.createChat({ model: $("model").value, ...(workspace ? { workspace } : {}) });
    openChat(chat);
  } catch (error) {
    showError(error);
  }
};

$("composer").onsubmit = async (event) => {
  event.preventDefault();
  const text = $("text").value.trim();
  if (!text || !current) return;
  showError(null);
  try {
    await client.submit(current.id, text);
    $("text").value = "";
  } catch (error) {
    showError(error);
  }
};
$("text").onkeydown = (event) => {
  if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) $("composer").requestSubmit();
};
$("stop").onclick = () => current && client.stop(current.id).catch(showError);

try {
  const hello = await client.hello();
  $("host").textContent = `· ${hello.host} · protocol ${hello.protocolVersion}`;
  $("model").replaceChildren(...hello.models.map((m) => el("option", { value: m }, m)));
  await refreshChats();
} catch (error) {
  showError(token ? error : "Open the URL the daemon printed (it carries the token).");
}
