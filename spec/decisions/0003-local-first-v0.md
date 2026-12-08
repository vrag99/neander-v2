# 0003. v0 is local-first: Pi runs in the device daemon; the cloud host comes later

Status: **proposed** (2026-12-08). Laws 9 and 12 are reworded and law 16 is added (§ Law amendments below). That part needs human code-owner approval before it reaches `SYSTEM.md` §5.

## Context

`SYSTEM.md` v0 runs Pi in a `SessionDO` per chat and runs every tool on an enrolled Mac through the `neander` daemon. Several findings weigh against that for v0:

1. **v0 cannot work without the device anyway.** Every tool runs on the enrolled Mac (§1), so a cloud-hosted loop adds no capability in v0. It only adds a network hop.
2. **Tool calls pay a round trip.** 180 ms p50 per tool call, 2.0 s for ten in a row (§8). A coding session makes dozens of tool calls. The research already names this as the stronger reason for a local runtime (`research/round2/synthesis.md`).
3. **The table-stakes operation misses its budget.** A cold new chat fails the p50 target at every placement tested. It passes only with a pool of pre-created DOs near the ingress colo, which is extra machinery to build and pay for.
4. **ChatGPT/Codex sign-in.** OpenAI's terms (§1, §3.1) need tokens stored locally and requests coming from "the user's local runtime". Round 3 (`research/round2/codex-oauth.md`, amendment 1) found it unverified whether a DO-hosted loop qualifies, and named running Pi on the daemon as the fallback. Local-first makes that the default.
5. **Pi supports it without changes.** `pi-durable` 1.6.1 ships `openNodeSqliteStorage` and `NodeExecutionEnv`. Durability, `requestId` dedupe, resume after a crash and restart limits behave the same on Node SQLite as on DO SQLite. Law 8 already keeps the session core free of `cloudflare:*`.

The cost: the device holds the authoritative history, and nothing runs while it is off. Both are already true of v0's tools.

## Decision

1. **Hosts.** The session core runs behind a `Host` seam with two adapters.
   - **v0:** `host-node`, inside the `neander` daemon. It owns Pi's storage (one SQLite file per chat) and the workspace.
   - **Later:** `host-cloud`, a DO or a sandbox running the same core, when cloud executors arrive.
2. **One owner per chat, fixed at creation.** Each chat records its `placement` (`device` in v0, `cloud` later). Exactly one host writes a chat's history. No live handoff between placements in v0: production's handoff stack (`runtime_handoff`, `cloud_start`, `execution_placement`) is the cautionary example. A later move is a new decision.
3. **One wire contract for every client.** The browser talks to the chat through `contracts`: `hello`, chats, `submit` with a `requestId`, `stop`, and an event stream of a snapshot plus deltas. It makes no assumption about where the host runs.
   - In v0 the daemon serves it on `127.0.0.1`.
   - "Switch to web" means a `DeviceDO` relay serves the same contract over the internet, and the browser changes only its base URL and its credential.
4. **Cloud role in v0:** none needed for the local slice. Next, in order:
   - Google sign-in and pairing (law 13);
   - the `DeviceDO` relay: presence, the revocation fence, forwarding;
   - a read-only cloud copy of each chat's history, used for backup, the web view and search.
5. **Models are called from the device.**
   - BYOK keys live in the macOS Keychain (`ANTHROPIC_API_KEY` in the environment for development).
   - ChatGPT sign-in uses pi-ai's `openaiChatGPTOAuth` with `agentName: "Neander"` (dynamic client, loopback PKCE) and keeps its tokens in the Keychain. The feature flag stays off in production until OpenAI answers the interest form. Local-first fixes where requests originate; it does not replace OpenAI's approval of a closed-source, paid app.
6. **Tools run in the daemon under Seatbelt.**
   - A `SeatbeltExecutionEnv` wraps `NodeExecutionEnv`.
   - Shell commands run under `sandbox-exec`. The profile denies outbound network except loopback, denies writes outside the workspace and temp, and denies reads of `~/.ssh` and `~/.neander`.
   - File tools resolve paths inside the workspace only.

## Law amendments (need approval)

| Law | Today | Proposed |
|---|---|---|
| 9 | A revoked device gets no new dispatch or result acceptance; the durable fence precedes the projection | A revoked device's relay connection is refused and nothing is forwarded to or from it. The fence in `DeviceDO` precedes the Postgres projection. *(The funding half is unchanged.)* |
| 12 | A call dispatches only to a device owned by the chat's owner | A client command reaches a chat only through the device of the chat's owner. Locally, only a holder of the daemon's token can send one. |
| **16** (new) | — | **One writer per chat.** Only the host named by the chat's `placement` writes its history. Every other copy is read-only and never writes back. A client command is a submission with a `requestId`, never a history edit. *Checked by:* the session reference model, and an import-graph rule that cloud-copy code imports no write API. *Mutant:* the cloud copy appending an entry. |

Laws 1–5 keep their wording. Their **faults shrink**: Pi and the tool runner share one process and one SQLite file, so F4 (duplicated or reordered messages between DO and device) and F6 (lossy link) no longer apply to tool calls. F1 becomes "the daemon process dies at any step", and F11 (leftover children) stays. Law 2's workspace freeze stays, because a crash mid-command still leaves an unknown outcome.

Law 8 gains a reverse half: the session core imports no `node:*` either, so `host-cloud` stays possible. The same import-graph rule checks both.

## Consequences

- `SYSTEM.md`:
  - §1 moves the local Node runtime into v0 and the cloud-hosted session out;
  - §2 gains the host seam and `placement`;
  - §8's new-chat budget is measured locally;
  - §11's transport question shrinks to relay-only, where an outbound WebSocket is still the candidate.

  Applied in the same change as this record, marked as depending on it.
- `ExecutorDO` as specified (a cloud-to-device tool-call queue) is not built in v0. Its presence and revocation duties move to `DeviceDO`.
- The spare-DO pool and `locationHint` placement work are dropped from v0.
- The workspace Quint model (`research/round2/spec-draft/formal/`) needs its fault set revisited: a single-process crash model, plus F11.
- Web-only users (no Mac) cannot use v0. That was already true.
- Research files are not edited (PROCESS §5, "research is history"). This record supersedes `research/round2/codex-oauth.md` v2 design item 3, the relay path.

## Build plan

[`../V0-PLAN.md`](../V0-PLAN.md).
