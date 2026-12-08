# Build log

Newest first. Each entry: what was built, what was found, what changed in the spec or plan because of it.

## 2026-12-08: M0 local slice

**Built.** Branch `v0-local-first`, local only (not pushed).
- Spec: decision 0003 (local-first; laws 9 and 12 reworded and law 16 added, all awaiting approval); `SYSTEM.md` v0.5 (§1 scope, §2 components, §8 local gates, §11 relay question); `V0-PLAN.md`.
- App:
  - `contracts`, `session-core`, `host-node` (the `neander serve` daemon) and `web`, run directly by Node 26 type stripping;
  - Pi pinned at `@earendil-works/*` 1.6.1;
  - `tools/check-boundaries.mjs` with three planted fixtures.
- Suite: `spec/suite/v0/` has 16 passing tests and 1 recorded `todo` (F11).

**Findings.**
1. **F11 reproduced locally on day one.** `NodeExecutionEnv` spawns shell commands `detached` (their own process group). When the daemon is killed with `kill -9` mid-command, the child keeps running and finishes its write after its parent is gone. Pi reports the call honestly on restart ("interrupted and may have partially run", an error result) and does not relaunch it. Law 1 holds; law 3 does not. If a restarted daemon starts another command while the orphan runs, two process trees mutate one workspace.
   - Recorded as the `todo` test in `crash.test.ts`.
   - M1 fix: record each command's process-group ID durably before launch, and kill or wait for surviving groups on startup.
2. **Pi hands ambiguity to the model, not the user.** After that interruption the model sees the error and carries on; in the scripted model it just answers. Law 5 says ambiguity goes to the user (`needs_user`) and law 2 says the workspace freezes. Pi's `beforeTool` gate can park calls, so M2's freeze can be built on it: after an interrupted mutating call, refuse further mutating tools on that workspace until the user settles it.
3. **A Seatbelt rule combination opened the network.** `(allow network* (local ip "localhost:*"))` together with `(allow network* (remote unix-socket))` let `curl https://example.com` through on macOS 27.0.1. Each rule alone did not. The profile now allows loopback by remote address, plus `network-bind` and `network-inbound` on localhost. Binding `0.0.0.0` is denied, and some dev servers bind it by default (M1). The "no internet" test now guards this.
4. **Daemon state must not sit in a denied subtree that holds workspaces.** The first profile denied all of `~/.neander`, which also blocked writes to default workspaces under `~/.neander/workspaces`. State moved to `state/` and `chats/`, and only those are denied.
5. **The contract dropped `duplicate` from submit replies.** Pi's `requestId` dedupe returns the same submission across restarts, but nothing says whether a submit was new. A process-local flag would have been wrong after a restart, which is the "can the system lie?" question. The reply carries `submissionId` only, and a retry with the same `requestId` gets the same ID (tested before and after `kill -9`).
6. **`fetch()` drops a custom `Host` header.** The DNS-rebinding test uses `node:http`.

**Mutants seen failing.**

| Mutant | Caught by |
|---|---|
| `requestId` not passed to Pi | `chat.test.ts`, the retried-`requestId` test |
| `(deny network*)` removed | `sandbox.test.ts`, the no-internet test |
| path guard removed from file tools | `sandbox.test.ts`, the file-tool fence test |
| a `node:` import in `session-core`, a `cloudflare:` import in `host-node`, a dependency in `contracts` | `boundaries.test.ts` (fixtures) |

**Not done in M0.**
- The web page was syntax-checked and served (HTTP 200) but not clicked through in a browser.
- `anthropic` has not been run against the real API: there is no key on this machine.
- No settle event is replayed for a submission that ended while no client was watching. Clients rebuild from the snapshot.
- The M0 local latency gates (§8) are not measured yet.
