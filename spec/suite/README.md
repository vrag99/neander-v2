# Suite (staging copy of `neander-spec`)

Tests that hold the app to `../SYSTEM.md`. Per PROCESS §1 they live with the spec, not in the app; they drive the app
only through its adapter (`driver.ts`: boot a real daemon process, call the `contracts` API, inject faults such as
`kill -9`). When `neander-spec` exists this folder moves there unchanged.

Run from `../../app`: `pnpm spec` (Node's test runner, one file at a time, since tests start daemons).

| File | Checks | Laws / items |
|---|---|---|
| `v0/chat.test.ts` | hello, chats, submit, events, settle; requestId dedupe; closed frames; token, Host and Origin checks | 10, 12 (local form), §6 |
| `v0/crash.test.ts` | `kill -9` mid-tool, restart: the run ends, the interrupted call is an error, at most one effect, retry returns the same submission | 1, 5, 10; F1, F11 (known gap) |
| `v0/sandbox.test.ts` | Seatbelt denies the internet, writes outside the workspace, reads of `~/.ssh` and daemon state; file tools refuse paths and symlinks out of the workspace; loopback works | 8, decision 0003 item 6 |
| `v0/boundaries.test.ts` | the import-graph rules pass on the tree and fail on each planted fixture | 8 (both halves), 0003 seams |
