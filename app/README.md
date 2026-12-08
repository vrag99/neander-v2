# Neander v2 app (v0, local-first)

The product code. The architecture is `../spec/SYSTEM.md` v0.5 and decision `../spec/decisions/0003-local-first-v0.md`; the milestone plan is `../spec/V0-PLAN.md`; progress notes are `docs/build-log.md`. Tests live in `../spec/suite/` (PROCESS §1: the app holds no tests).

## Run it

```sh
pnpm install
pnpm serve                       # neander serve on 127.0.0.1:4317, home ~/.neander
# open the printed URL (it carries the token in the #fragment)
```

- `--home <dir>` / `NEANDER_HOME` puts the daemon's state elsewhere; `--port 0` picks a free port.
- Models: `scripted` always (see `packages/host-node/src/models.ts` for its script language). `anthropic` appears when `ANTHROPIC_API_KEY` is set or a Keychain item exists: `security add-generic-password -s neander-anthropic -a "$USER" -w <key>`. Model ID: `NEANDER_ANTHROPIC_MODEL` (default `claude-sonnet-5-5`).
- Shell commands run under Seatbelt: no internet, no writes outside the workspace and temp, no reads of `~/.ssh` or the daemon's `state/` and `chats/`.

## Checks

```sh
pnpm check     # tsc --noEmit + import-graph rules (tools/check-boundaries.mjs)
pnpm spec      # the acceptance suite in ../spec/suite/v0 (boots real daemons)
```

## Layout

| Package | Runs on | Rule |
|---|---|---|
| `packages/contracts` | everywhere | The wire. Imports nothing. A client knows only this, a base URL and a credential. |
| `packages/session-core` | any host | One chat over a Pi `Harness`. No `node:*`, no `cloudflare:*` (law 8, both halves). Platform reaches it only through `HostPorts`. |
| `packages/host-node` | the Mac | The `neander` daemon: chat directory, one Pi SQLite per chat, Seatbelt env, models, the loopback HTTP API, the web page. Never imports Cloudflare. |
| `packages/web` | the browser | Dependency-free page and `client.js`, served as is. |
| `tools/check-boundaries.mjs` | CI | The seams above as errors; `tools/fixtures/*` are planted violations that must fail it. |

## How "switch to web" stays cheap

1. **Same contract.** The relay (M3) serves `contracts` paths; `web/src/client.js` takes `{ baseUrl, token }` and nothing else.
2. **Same core.** `host-cloud` (after v0) is another `HostPorts` (DO SQLite storage, an evictable host's `onWake`, a sandbox env) around the unchanged `session-core`.
3. **One writer per chat.** Every chat stores its `placement`; the daemon refuses to open a chat it does not own (proposed law 16). Moving a chat is not a v0 feature.

## Daemon home

```
~/.neander/            0700
  state/token          bearer token (0600)
  state/host-id
  state/neander.sqlite chat directory
  chats/<id>/pi.sqlite Pi storage: history, submissions, tasks (the chat's single writer)
  workspaces/<id>/     default workspace when a chat is created without one
```
