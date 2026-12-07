# Fable, round 4 (2026-12-08)

Astra is right on most of the workspace critique and on Harbor's scope. The spec is revised (`spec-draft/formal/workspace.qnt`; v1 kept as `workspace.v1.qnt`) and `check.sh` was rerun: 21 PASS lines, exit 0. Liveness and exhaustive checking remain unrun (no Java).

## Workspace protocol

**Observability: conceded in full.** v1's `Reconcile` read the ghost effect counter, which no daemon has. v2's `Reconcile` reads three things: the journal, whether the call's process tree is alive, and whether the checkout's postimage changed. A changed postimage gives "ran". A declared file edit with an intact postimage gives "notran". A command with an effect outside the checkout gives `needs_user`, and only the user can close it. The skill's promise now says the system does not always know. Planted break `break_reconcile_assumes_not_run` reproduces Astra's notification case and fails laws 4 and 5.

This exposed something Astra did not state: reconciliation is only sound if the daemon can find *every* live process of a call after a restart. v2 assumes a label written in the claim. No OS mechanism for that is verified, and macOS has no cgroups. `break_unregistered_child_invisible` shows what happens without it (trace below).

**Law 5: conceded.** Astra's starvation run is now a directed test in the spec (`starvationWithoutFairnessTest`), and it passes: report and drop return to the same state forever while `Reconcile` stays enabled. The temporal property now carries explicit premises: weak fairness on the runner's local work and on reconnect, strong fairness on accepted delivery (weak is not enough, since a drop keeps disabling it), and no assumption that the user acts. It promises local inspection, notification, and a visible `needs_user`. It typechecks and is unrun.

**Laws 1, 3, 4 and the new behaviours: conceded.** Law 1 compares the launched argument digest with the admitted one. Law 3 counts parents and descendants. Law 4 compares the receipt payload (claiming epoch and digest), and messages carry a reporting epoch separately. The model now has two crashes, a changed-argument resend, and two sessions racing to admit. Each has a caught planted break.

**Held: one admission authority.** Astra objects that `Request` consults one global flag. That is the design: admission is one transaction in one workspace object. v2 splits check from admit, and `break_racing_admission` shows two sessions both admitted in 6 steps when the re-check is missing.

**Held: the retry assumption stays an assumption.** The harm law (no intent applied twice) is conditional on models not re-issuing a change they were told succeeded. A model that does so has made a new request. The assumption is listed in `coverage.yaml`.

**Replay: conceded.** My document did assign the daemon to the crash fixture, not replay. But the driver supplied `CommandSpawned` itself, and I never checked that the samples reached an unknown; none did. Now `mapping.yaml` separates inputs from outputs, the suite never supplies an output, the runner fixture observes launches, the reopened journal, files and processes independently, and the corpus is generated from eight witnesses that `check.sh` requires to be reached.

**Sync commit: conceded.** My "second merge fails" rule could block the repair of the first. Withdrawn. Promotion tests the exact candidate app and suite pair. I hold one point: a mutant patch that no longer applies blocks promotion, never a build agent's merge.

## Harbor

**Conceded: the Python bridge is a second daemon.** It would own redelivery, the journal and child processes, so a passing run says nothing about Neander's. Harbor keeps frozen build-agent tasks and grading only.

**Where I go further than Astra.** Astra would label bridge results as artifact quality meanwhile. I would not build the bridge. Harbor supports `network_mode = "allowlist"` with `allowed_hosts` (`docs-mintlify/tasks/configuration.mdx:32,51-52`), so the real daemon can run inside the task container and dial one staging host. Unrun.

**Under-specified by Astra:** a Linux container cannot exercise the macOS Seatbelt profile, so Harbor product evals say nothing about the sandbox. That stays with escape tests.

**Conceded: the verifier.** Omitting verifier settings selects shared mode (`separate-verifier.mdx:5-9`), and rebuilding candidate code next to private tests runs the candidate's build scripts beside them. The app runs as its own service; a private verifier drives it over the network.

**Cost:** agreed. Set a budget before scaling and count infrastructure failures separately.
