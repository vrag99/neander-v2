# Our method on a real app: Super Productivity's sync

[Super Productivity](https://github.com/super-productivity/super-productivity) is an open-source, offline-first to-do app (★24k, MIT, TypeScript). It syncs devices through an operation log ("SuperSync"), and its issue tracker holds more than 1,600 sync issues.

We applied the todo-next method to it: laws, an executable model and an exhaustive search. The model was written **only from the project's public design docs and two bug reports**; no code was copied from the app. We read revision `17756a0` (8 Dec 2026).

The question was whether our method, knowing nothing but the design, would find the bugs their users and fuzzer found, and whether it would clear the fixes they shipped.

```sh
node examples/sp-sync-model/explore.ts                      # every design under every bounds (~2 min)
node examples/sp-sync-model/explore.ts --bounds=mixed --design=fixed
node examples/sp-sync-model/issues.ts                        # the scoreboard below (~4 min)
node --test examples/sp-sync-model/                          # all assertions (~6 min)
node --max-old-space-size=12000 examples/sp-sync-model/explore.ts --combined   # fixes against one another (~4 min)
```

## What the model covers

- One task (`title`, `notes`, `done` with `doneOn`, `today`, `project`, `time`, and whether it exists), whether project `p2` exists, three devices, and the SuperSync server.
- **Device actions:**
  - rename, notes, done/undone, plan for Today, move to another project, track time, start a timer (plan plus time);
  - delete the task, delete the project, let the stopwatch tick without saving it yet;
  - force overwrite, and answer the keep-local / keep-remote dialog.
- A restart rebuilds the task by replaying the device's log over its base. Selected bounds also allow:
  - uploads that race (download and upload as separate steps);
  - transient upload failures.
- Each device has a vector clock, pending ops and a cursor. A sync is atomic: download, resolve, apply, upload, and retry after a rejection. Their fuzz harness also treats a sync as one step.
- The server keeps an ordered log, rejects an op that is concurrent with the task's latest clock, and accepts full-state checkpoints (`REPAIR`). Retention prunes the history before a checkpoint.
- Conflicts: ops on disjoint fields commute, and time deltas commute. Anything else is last-write-wins by timestamp, and a local winner is re-uploaded.
- Laws are checked after **healing**: from every reachable state, everyone syncs until nothing changes. This mirrors their fuzzer's final oracle.

| Law | Says | Their fuzzer's name for the same failure |
|---|---|---|
| settles | Nothing stays pending; everyone reaches the server head | `stop` |
| convergence | All devices show the same task | `divergence` |
| freshDeviceAgrees | A new device that syncs from the server sees the same task | convergence with a fresh device |
| restartAgrees | Replaying a device's log gives what it shows | `restart-changed` |
| doneOnConsistent | A done task has a `doneOn`; an undone one has none | — |
| timePreserved | Shown time equals the sum of all time tracked | `time-loss` |
| latestWriteWins(field) | Each field shows its latest user write | `older-write-won`, `field-reverted`, `field-unwritten` |

**Not modelled:** archive, tags, subtasks, notes and habits as entities, local compaction, encryption, file-based providers, effects, and clock-size caps.

## The scoreboard: 20 real bugs

`node examples/sp-sync-model/issues.ts` (about 4 minutes). Each entry has three parts:

1. **The buggy design**: the behaviour the report describes. Exhaustive search must break the named law.
2. **The fix**: the shipped fix for closed issues, or our proposal for open ones. It must hold **every** law under the same bounds.
3. **A control**, for entries whose buggy design combines several switches: the same design with only this issue's switch flipped back. The law must hold there, which shows the catch belongs to this bug and not to a neighbouring one.

Every fix is the same design, `FIXED`. All the fixes are switched on together, so the scoreboard also shows that they don't undo one another.

| # | Status | Bug, in short | Caught by | Shortest trace (then everyone syncs) | Fix that holds |
|---|---|---|---|---|---|
| 12203 | closed | A checkpoint over pruned history is silently skipped by a device with offline edits | latestWriteWins | A renames, syncs, uploads a checkpoint; B renames; server prunes | ask when the clock doesn't cover it (826926e) |
| 12280 | open | A winner's absolute time total overwrites another device's unsynced time | timePreserved | A tracks, B notes, A notes, B syncs, C tracks | time travels only as deltas |
| 12280 (notes) | open | A whole-task winner snapshot reverts a notes edit it never made | latestWriteWins | A renames, B notes, C renames | re-send only fields the side wrote |
| 10437 | open | An older notes edit wins because its device tracked time later | latestWriteWins | A notes, C notes, A tracks, C syncs | per-field timestamps |
| 10422 | closed | A re-sent patch carries the loser's fields at the winner's time | latestWriteWins | A notes, C notes, A renames, C syncs | per-field patch (679e1ca) |
| 10408 | closed | Tracked time never reaches others when a concurrent edit wins | timePreserved | B tracks, B done, A done | reject only overwritten ops (cf20b80) |
| 10438 | closed | One batch is a local and a remote win: a title only one device has | convergence | A renames, A tracks, C renames | post-batch re-upload (e71a06e) |
| 10421 | open | A pre-batch re-upload reverts incoming edits; restart disagrees with live | restartAgrees | A notes, C notes, A notes | post-batch field patch |
| 11892 | open | A whole-task row beside an unsynced delta overwrites edits | latestWriteWins | A renames, A moves, C done | readable rows, field patches |
| 11883 | closed | Done vs "add to Today" loses one edit | latestWriteWins | A done, B plans | plan commutes (2d7ac63) |
| 12050 | open | Done vs timer start (plan + time) still conflict | latestWriteWins | A done, B starts timer | the timer's plan readable too |
| 11685 | closed | A move beside a rename or time loses one of them | latestWriteWins | A moves, B tracks | move read as `{projectId}` (b653fc8) |
| 10861 | open | A delete that wins once and loses once stays on one device | convergence | B tracks, A deletes, B tracks, B syncs | decide a delete once per batch |
| 10862 | open | A recreated task copies fields; derived `doneOn` goes stale | doneOnConsistent | B done, sync, A sync, A deletes, B undone, B syncs | rebuild through the reducer |
| 10423 | closed | An incoming edit is applied after the newer row that superseded it | convergence | B tracks, C notes, A notes, C syncs | apply in server order (00a8aaf) |
| 11495 | closed | A deleted running stopwatch comes back with unsynced time | convergence | A stopwatch ticks, A deletes, B renames, B syncs | snapshot holds flushed time only (6433723) |
| 10744 | open | A task moved into a deleted project is deleted on one device only | convergence | A deletes project, B moves task into it | the delete lists its tasks by id; late arrivals go to the inbox |
| 10614 | closed | A rejected delta folded into a whole-task row loses time and a rename | timePreserved | A renames, syncs; B tracks; B uploads (rejected) | re-stamp in place (28b118c) |
| 11256 | open | Upload continues after a failed batch; failed ops are superseded | settles | A renames twice; A syncs, first upload fails | stop after a failed batch |
| ⚠ 11651 | closed | The first change after "Force overwrite" is skipped elsewhere | convergence | C forces overwrite, C renames | keep the force upload's clock tick |

**Result: 20 of 20 caught; every fix holds; every control clears.** The traces are as short as, or shorter than, the reports' own reproductions. Several match them step for step (#12203, #10861, #10862, #11495).

**⚠ #11651 is a disagreement, not a match.** The report reproduces it on file sync and says the same replays were clean on SuperSync. Our SuperSync model predicts the failure there too. Either the real receiver compares clocks in a way our model doesn't (per entity rather than per device, say), or the server handles the duplicate counter. Only a run against the real code can settle it.

**Not modelled:** #11228 (the same mechanism as #11256, with an unconfirmed cause), #11564 (needs a server rollback), #11486 (archive store; closed as harmless).

## The fixes checked against one another

The scoreboard runs each fix under its own issue's small bounds. `explore.ts --combined` runs `FIXED` under bounds where every mechanism can meet every other:

| Bounds | States | Result |
|---|---|---|
| every intent (all ten), one op per device, three devices | 628,910 | all laws hold |
| rename, notes, track, delete; one op per device; a checkpoint and pruning | 918,107 | all laws hold |

The first run of these bounds did **not** pass. It found four more errors, all in our model of the fixes, none in a scoreboard entry (the next section, items 6 to 9). Larger combinations (racing uploads with every intent, or `done` and `move` beside checkpoints) run out of a 12 GB heap and are not checked.

## The model was wrong nine times, and the search showed each one

Every time, the **fixed** design failed with a short trace that looked impossible, and a hand trace showed the error was ours:

1. **Fresh-device probe.** It reused device A's slot, so it skipped A's ops as its own.
2. **Re-stamping pending ops.** It copied the device's own newest counter onto older ops, so receivers dropped a later op.
3. **Empty placeholder.** A device's re-upload had no fields until the end of the batch, so a later op in the same batch didn't see the conflict.
4. **Two missing behaviours.**
   - `doneOn` was computed separately on each device; it should travel with "done". This was found because two "done" writes diverged.
   - Beating a delete didn't re-create the task everywhere ("LWW recreate" is documented). This was found because the task existed on one device only.
5. **Upload-only cursor.** The split upload step advanced the cursor past another device's op that had landed in between.

Found by the combined bounds, after the scoreboard passed:

6. **A re-created task claimed fields it never wrote.** Beating a delete re-uploads the whole task; it stamped every field with the winner's time, so it overrode a newer write elsewhere. Fields the side never wrote now carry time 0. A `||` that read time 0 as "missing" had hidden this (now `??`).
7. **A re-created task lost tracked time.** The re-upload dropped `time` when the op it superseded carried an absolute total.
8. **A restore resurrected a deleted project.** Restoring from a delete's snapshot brought back `p2`.
9. **Two project deletes depended on order.** The proposed #10744 fix deleted "tasks in p2"; with a move in between, two devices deleted different tasks. It now deletes the tasks it lists by id, wherever they are, and rescues unlisted ones to the inbox.

Items 6 to 9 are the point of the combined run: each fix held alone, and only their combination showed where our encoding of them was wrong.

That is the method working as intended. A counterexample is a claim about the model first: check it by hand, then fix the model or report the bug.

## What this does and does not show

**Be clear about what is circular.** Each buggy design encodes the *mechanism* a report describes, so the search finding *a* failure there is partly by construction. The parts that are not circular:

- **The traces.** We gave the search a mechanism, never a scenario. It found the shortest interleaving on its own, and those interleavings match the reporters' reproductions, often step for step.
- **The fixes compose.** One design with all 20 fixes switched on holds every law under every issue's bounds, and under the broader `time`, `checkpoint` and `mixed` bounds. Nothing in the reports promises that.
- **Attribution.** The controls show each catch belongs to its own switch, not a neighbouring bug.
- **Two cases where the search taught us something.**
  - It rejected the fix *proposed* in #12203 (replay pending edits over the checkpoint). That explains the maintainers' choice to ask the user instead.
  - It flagged #11651 as a model-versus-reality disagreement on SuperSync.

**What it does not show:** that Super Productivity's code is correct. We checked our model of their design, not their code (about 570 lines of our own TypeScript). The next step is trace validation against their real code:

1. Translate each shortest trace into their fuzz-trace JSON (`[{"d":"A","a":["editTaskNotes","t3","A9"]}, …]`).
2. Run it in their harness (`sync-fuzz-pinned.integration.spec.ts`, Angular with Karma and Chrome).
3. Compare the final values with what our model predicts. Settle #11651 first.

That requires installing their dependencies and running their test toolchain locally.
