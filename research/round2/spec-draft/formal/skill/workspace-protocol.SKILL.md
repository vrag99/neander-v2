---
name: workspace-protocol
description: "Check a change against the workspace mutation laws (launch once with fixed arguments, unknown freezes the workspace, one process tree, bound immutable truthful receipts, unknowns are settled or handed to the user). Use when a change touches the paths or dependencies in formal/workspace-protocol/coverage.yaml."
---

# Workspace protocol

Draft of the area-named skill `create-formal-verification-skill` would leave in the spec repo at
`.claude/skills/workspace-protocol/SKILL.md`. Paths assume `formal/workspace-protocol/`.

**Promise.** Neander does not launch the same requested change twice by itself. When it loses track
of a command, it freezes the workspace and then says one of three things: "it ran" or "it did not
run", only when the checkout shows which; otherwise "we cannot tell", and the user decides.
**What it does not promise.** That it can always tell. A command whose effect is outside the checkout
(a network call, a notification) is never given a verdict by the system after a lost receipt.
**Harm if broken.** A change is applied twice, or a retry is allowed on top of a change that already
happened, or the user is told "did not run" about something that ran.

**Does my change touch it?** Compare your diff with `covered_paths` and `covered_dependencies` in
`coverage.yaml`.

**Run it.** `./check.sh` (about a minute; `VERBOSE=1` prints each counterexample as numbered steps).
It passes only if the directed runs pass, the protocol breaks no law, every planted break is caught
by its law, and every witness state is reached.

**Real bug or modelling error?** Walk the printed steps against the code. If a step cannot happen in
the code, fix the model and say what was wrong. If every step can happen, it is a bug: report it and
do not weaken a law.

**Intended change?** Change `workspace.qnt` from the code, update `mapping.yaml`, rerun, and confirm
each `break_*` module is still caught. Move `sync_commit` only after that.

**Not covered.** See `not_covered`, `assumptions` and `unrun` in `coverage.yaml`. `Reconcile` may read
only the journal, the process tree and the checkout; a change that makes it read anything else needs
a new assumption, reviewed by the invariant owner.
