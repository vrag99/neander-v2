# Fable rebuttal, round 2 (2026-12-08)

Fetched today: both developers.openai.com/siwc pages Astra cites and vercel.com/docs/git. Read: Pi's retry path (`generation.js:386-392`) and the spike's event predicate (`bench.mjs:138`).

## Q1. New-chat latency

**Where Astra is off.** The double-counting charge does not apply to me: I split the 492 ms into 138 floor + ~275 DO creation + ~75 `Harness.open`, never adding 523. Astra's absolute gates (750 ms to receipt, 2 s to text) let a slow provider fail an arm Neander could not have improved. A gate relative to a direct provider call isolates what we control.

**Concede.** The prompt must render as pending until Pi acknowledges a durable receipt; "optimistic" was too loose. The spike's "first agent event" is a live-generation flag, so the metric becomes submit to first rendered model text. A pool can hide the cold deep-link path, so the cold arm needs its own gate.

**Final.** One idempotent submit round trip with a pending state is the baseline design. The spare DO is built only if the cold arm misses the gate.

## Q2. Network default

**Where Astra is under-specified.** "Deny network" as stated breaks the main loop: `npm install`, `next build` fetching fonts, and `next dev` binding a loopback port for preview. Astra's fixture checks that network is denied, not that a Next.js starter still installs, builds and serves.

**Concede.** Open outbound plus workspace read lets dependency code exfiltrate `.env` and source, and brokering git outside the sandbox removes the strongest reason for it.

**Final.** Deny direct outbound; allow loopback, and route egress through a daemon-owned proxy with a host allowlist (package registries by default), widened by approval under a new call ID. Whether the Next.js toolchain passes under that profile is unverified and is the first fixture to run.

## Q3. GitLab and Vercel

**Where Astra is off.** The author-membership rule is real but applies only to private group repos connected through Vercel's Git integration: "the commit author must be a member of the team containing the Vercel project connected to the Git repository" (vercel.com/docs/git). Both our designs publish by upload with no Git connection, so it constrains neither. A customer-owned team makes every greenfield user create and connect a Vercel account before first publish, which gives up the speed Vercel was chosen for.

**Concede.** Publish authorization must be separate from git write. Customer-owned billing removes the reseller-terms risk I left unverified. If only the proxy holds upstream credentials, GitLab.com Premium needs few seats and no forge operations, and the proxy keeps the backend swappable.

**Final.** Start on GitLab.com Premium behind the ported proxy, and move to self-managed if namespace storage, rate limits or terms for hosting third parties' repos block us (unverified). Greenfield publishes to a Neander-owned team, count-capped and pending Vercel's answer, with a customer-owned team as the second `DeployTarget` owner and the fallback.

## Q4. Subscription eligibility and metering

**Concede, substantially.** OpenAI's developer page says: "These docs explain ChatGPT plan usage for open-source and locally hosted apps," and "If you're interested in offering it in a paid or remotely hosted app, complete the interest form." Neander is closed-source, paid, and orchestrated from a hosted DO. My device-relayed `fetch` settles where the request originates and nothing else; it does not make us eligible. Reusing pi-ai's Codex CLI client ID (`openai-codex.js:18`) is out: the terms forbid impersonating another application.

Per-attempt metering: conceded. Pi treats a host restart mid-request as "a failed attempt under `settings.retry`" (`generation.js:386-388`), so one turn can produce several billable requests. Usage and holds key on (generation task ID, attempt).

**Where Astra is under-specified.** The self-hosted VM page does not say who must control the VM or that a vendor-managed sandbox qualifies; terms 3.1 still require a runtime "only that user controls." The payer should stay locked per turn, as in production (`payer_policy.py`), with attempts recorded under it.

**Final.** Codex sign-in is out of v1 until OpenAI gives written coverage; submit the interest form this week and ship BYOK. Keep the execution-location field on `ModelRoute` so an approved route fits later.

## Q5. Invariants

**Concede.** Astra's version of unknown is stronger and correct: it blocks all mutations on the workspace across chats, including fresh IDs. That is the T6 scenario E duplicate, where the model retried under a new call ID; my call-scoped wording missed it. I adopt epoch-bound results and broker-only key resolution.

**Where Astra is under-specified.** A workspace-wide freeze with no liveness property turns every laptop sleep mid-command into a stuck workspace. The model needs "every unknown is eventually reconcilable," with an automatic preimage/postimage check before asking the user. Astra omits three checks I keep: journal unwritable from the sandbox, a platform-free session core, and the revocation fence. I could not confirm pstack's `maintain-verification-skill`; the README lists `create-formal-verification-skill`.

**Final.** Merge the lists into nine invariants, with Astra's 1 to 4 plus reconciliation liveness in one Quint model of two chats, one workspace, two epochs. The rest stay types, import rules and escape tests.

## The experiment that would move me most

The Q1 run with three interleaved arms on the Indian network and a real model (cold single round trip, pre-created DO, regional hint), each reported as overhead against a direct provider call. If the cold arm's p95 overhead is inside the gate, I drop the spare DO and Astra's design stands. If tool calls stay near 200 ms each under the best hint, the local runtime moves up the roadmap.
