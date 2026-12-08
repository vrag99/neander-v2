# Our method on a real app: Super Productivity's sync

[Super Productivity](https://github.com/super-productivity/super-productivity) is an open-source, offline-first to-do app (★24k, MIT, TypeScript). It syncs devices through an operation log ("SuperSync"), and its issue tracker holds more than 1,600 sync issues.

We applied the todo-next method to it: laws, an executable model and an exhaustive search. The model was written **only from the project's public design docs and two bug reports**; no code was copied from the app. We read revision `17756a0` (8 Dec 2026).

The question was whether our method, knowing nothing but the design, would find the bugs their users and fuzzer found, and whether it would clear the fixes they shipped.

```sh
node examples/sp-sync-model/explore.ts                      # every design under every bounds (~2 min)
node examples/sp-sync-model/explore.ts --bounds=mixed --design=fixed
node --test examples/sp-sync-model/                          # the assertions below (~45 s)
```

## What the model covers

- One task with `title`, `notes` and `time`, three devices, and the SuperSync server.
- Each device has a vector clock, pending ops and a cursor. A sync is atomic: download, resolve, apply, upload, and retry after a rejection. Their fuzz harness also treats a sync as one step.
- The server keeps an ordered log, rejects an op that is concurrent with the task's latest clock, and accepts full-state checkpoints (`REPAIR`). Retention prunes the history before a checkpoint.
- Conflicts: ops on disjoint fields commute, and time deltas commute. Anything else is last-write-wins by timestamp, and a local winner is re-uploaded.
- Laws are checked after **healing**: from every reachable state, everyone syncs until nothing changes. This mirrors their fuzzer's final oracle.

| Law | Says | Their fuzzer's name for the same failure |
|---|---|---|
| settles | Nothing stays pending; everyone reaches the server head | `stop` |
| convergence | All devices show the same task | `divergence` |
| freshDeviceAgrees | A new device that syncs from the server sees the same task | convergence with a fresh device |
| timePreserved | Shown time equals the sum of all time tracked | `time-loss` |
| latestWriteWins(field) | Each field shows its latest user write | `older-write-won`, `field-reverted`, `field-unwritten` |

**Not modelled:** archive, delete, projects, tags, subtasks, multi-entity ops, local compaction, encryption, file-based providers, effects, and clock-size caps.

## Results

| Design | What it is | Result | Shortest counterexample |
|---|---|---|---|
| **fixed** | What their docs describe: ask on an uncovered checkpoint, time as deltas, field patches | **All laws hold** in 44k + 2k + 206k states | — |
| `v20_2_checkpointDefer` | 20.2.0: a device with pending work silently skips a checkpoint | **Caught.** The remote rename is lost and nobody is told. This is **#12203** | 5 steps: A edits offline, B renames, B syncs, B uploads a checkpoint, the server prunes. Then everyone syncs |
| `checkpointReplay` | The fix *proposed* in #12203: adopt the checkpoint and replay pending ops on top | **Caught.** An older offline edit beats a newer remote one | Same 5 steps. Pruning erased the timestamps, so LWW can't be decided. This is why the shipped fix (`826926e`) **asks the user** instead |
| `absoluteWinnerTime` | A local winner uploads an absolute time total | **Caught:** tracked time is lost (5 tracked, 4 shown). This is **#12280** | 5 steps: A tracks, B edits notes, A edits notes, B syncs, C tracks |
| `wholeTaskSnapshot` | A local winner uploads the whole task, not just the fields it wrote | **Caught:** a notes edit is lost on a field the winner never touched. This is the note-loss half of **#12280** | 3 steps: A renames, B edits notes, C renames |
| `noDisjointMerge` | Skip merging an incoming op's non-conflicting fields | Not distinguishable under these bounds. It only matters when an incoming op is a multi-field snapshot, which the patch-shaped winners no longer produce | — |

**Comparison with their reproductions.**

- **#12280 (time loss).** Their shrunk trace has 4 steps across 3 devices: two note edits and two tracked deltas. Ours has 5 steps with the same ingredients and the same cause: an absolute total from a local winner overwrites another device's unsynced delta.
- **#12203.** Their reproduction (sync to 104, offline edit, remote rename at 105, checkpoint at 106, prune, reconnect) is our trace step for step.

## Our own model was wrong twice, and the search showed it

1. **The fresh-device probe** reused device A's slot, so it skipped A's ops as "its own". The search reported `freshDeviceAgrees` broken after a single rename, which is impossible. Fixed by recognising ops by vector clock only.
2. **Re-stamping pending ops** copied the device's own newest counter onto older pending ops. A receiver then believed it had already seen the later snapshot op, and dropped it. The search reported a 4-step divergence in the "fixed" design. A hand trace showed the bug was ours, and the fix matches what their docs describe: merge only the other devices' clock entries.

The lesson is the one in SPEC §5 of todo-next. A counterexample is a claim about the model first. Check it by hand before blaming the system, and only then go to the real code.

## What this does and does not show

- **It shows** that, from the design docs alone, a 300-line model and an exhaustive search reach the same bugs their users and their 3-device fuzzer reached, with traces just as short. It also explains why the shipped fix asks instead of auto-merging.
- **It does not show** that Super Productivity's code is correct. We checked our model of their design, not their code. The next step is trace validation:
  1. translate each of our shortest traces into their fuzz-trace JSON (`[{"d":"A","a":["editTaskNotes","t3","A9"]}, …]`);
  2. run them in their real harness (`sync-fuzz-pinned.integration.spec.ts`, Angular with Karma and Chrome);
  3. compare the final values with what our model predicts.

  That requires installing their dependencies and running their test toolchain locally.
