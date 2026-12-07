# ChatGPT / Codex subscription sign-in for neander-v2 (2026-12-08)

Sources: a read-only survey of OpenCode (`05099eaa0b`), neander_backend and pi-ai 1.6.1, plus OpenAI's SIWC terms and developer docs (fetched 2026-12-08). Inferences are marked.

## How the three compare

| | OpenCode | neander_backend (production) | pi-ai |
|---|---|---|---|
| Flow | "Sign in with ChatGPT": PKCE, `127.0.0.1:<port>/auth/callback`, nonce + ID-token check (`core/src/plugin/provider/chatgpt.ts:102,152,186`). Codex-client methods labelled "(legacy)" (`openai.ts:61,180`). | Desktop: PKCE on `localhost:1455` (`protocol.ts:8-10`). Web: **the server runs the Codex CLI device-code flow** (`cloud_credentials/chatgpt.py:1-20,107-157`). | `openai-chatgpt.js` = OpenCode's flow; `openai-codex.js` = the Codex CLI flow. |
| Client ID | `dynamic_agent_client` → a user-owned client ID issued in the callback, `agent_name_hint: "OpenCode"` (`chatgpt.ts:21-27,143,175`). | **The Codex CLI public client `app_EMoam…`** with `codex_cli_simplified_flow` (`protocol.ts:4-6,124-127`). | chatgpt: `dynamic_agent_client`; codex: `app_EMoam…`. |
| Scope | `… offline_access resource.invoke chatgpt.tokens.use.direct`, `resource=https://api.openai.com/v1`. Sign-in fails without the plan scope (`chatgpt.ts:179-184`). | `openid profile email offline_access` only. | Same as the corresponding flow. |
| Endpoint | `api.openai.com/v1` (`chatgpt.ts:26`). | `chatgpt.com/backend-api/codex` with `originator=neander`. | chatgpt: `api.openai.com`; codex: `chatgpt.com/backend-api/codex`, `originator: "pi"` by default (`openai-codex-responses.js:189`). |
| Storage | Local SQLite, plain JSON (`credential/sql.ts:5-14`). | Desktop: 0600 JSON files. **Web: sealed in the backend DB** (`cloud_credentials/vault.py`). | Caller's choice. |
| Where requests originate | Local process. No code found that sends tokens to an opencode.ai service. | Desktop sidecar **and Neander-operated cloud hosts**. Tokens are exported at handoff, including `~/.codex/auth.json`, sealed in Redis and installed in the cloud host (`sidecar/cloud_credentials.py:16-58`, `execution_placement/runtime_credentials.py`, `neander-cloud-host/src/cloud-coding-credentials.ts`). | Wherever the library runs. `options.fetch` can carry SSE. |
| Cost | Plan models show zero cost (`chatgpt.ts:326`). | Payer order SUBSCRIPTION → MANAGED → BYOK. No subscription debit found (unverified in billing). | n/a |

## Against the SIWC terms (effective 2026-11-04)

- **Production neander_backend likely conflicts with the terms in three ways (inference, needs legal review):**
  - it signs in as the Codex CLI's client, which the terms forbid as impersonating another app;
  - it stores tokens on servers;
  - it runs requests from Neander-operated cloud hosts, not a runtime only the user controls.
- OpenCode's current path matches what the docs describe for **open-source, locally hosted** apps. Neander is closed-source and paid, so OpenAI's interest form is the only route the docs give. Whether a hosted orchestrator may direct calls that the device sends isn't addressed anywhere.

## v2 design

1. **Flow:** pi-ai `openaiChatGPTOAuth` with `agentName: "Neander"`: `dynamic_agent_client`, PKCE, loopback `127.0.0.1` (not `localhost`), the plan scope required, `api.openai.com/v1`. The Codex CLI client is never used.
2. **Where:** in the device daemon (later the desktop app). The daemon opens the browser, catches the callback and keeps the tokens in the OS keychain, with a 0600 file as fallback. Tokens never reach a DO, the backend, a cloud sandbox, or any log. Refreshes happen on the device and are serialized; refresh tokens last 30 days and each refresh issues a new one.
3. **Request path:** `ModelRoute { payer: "subscription", location: "device" }`. The ChatDO keeps the Pi loop and sends a `generate` frame to the daemon. The daemon makes the streaming call and relays deltas, which the DO commits. A desktop app running Pi locally removes the relay entirely.
4. **No paywall:** the plan route works on Neander's free tier and never debits credits (invariant 9).
5. **Errors:** HTTP 429 `subscription_sharing_usage_limit_exceeded` pauses the turn and links to https://chatgpt.com/settings/usage. Never infer a reset time from it.
6. **Unavailable:** web users without the daemon, and cloud sandboxes, unless OpenAI approves a hosted shape.
7. **Gate:** a feature flag, off in production until OpenAI answers the commercial-partner interest form (https://openai.com/form/sign-in-with-chatgpt-interest/). On for internal development.
8. **Suite tests:** tokens never leave the device (canary token plus egress inspection), only the dynamic client ID is used, a plan call debits nothing, and a 429 pauses the turn instead of retrying.

## Round 3 amendments (after Astra's critique, [astra-round3.md](astra-round3.md))

1. **The relay settles where tokens are kept, not where requests originate.** While the ChatDO decides the prompt, tools and next step, it's unverified whether OpenAI counts a hosted Pi loop as "the user's local runtime". The fallback: run the Pi loop on the daemon for subscription turns, and sync events to the DO.
2. **Release gate:** ask OpenAI to approve the exact sequence, including who starts retries. An acknowledgement of the interest form doesn't count. Hosted v1 ships BYOK until the answer is yes.
3. **Correction:** `dynamic_agent_client` is used only for the first registration. Token exchange and refresh use the client ID that was issued (OpenCode `chatgpt.ts:175-186,380,398-400`). The suite test should check that, not "only the dynamic ID".
4. **Daemon offline:**
   - Before dispatch: keep the draft and show "Connect your device to use ChatGPT", with zero provider calls.
   - After dispatch: keep partial output, mark the turn interrupted, and reconcile the device's attempt record on reconnect.
   - If the result is still unknown, the user explicitly starts another attempt. Switching payer needs a new turn. Never replay automatically, never switch payer silently, and never spend Neander credits.
5. **Drill (half a day):** use a fake provider that counts calls. Disconnect once before Send, and once after the provider accepts but before the first delta. Then restart the DO and reconnect twice. Pass: no calls in the first case, and exactly one call followed by an interruption in the second.
