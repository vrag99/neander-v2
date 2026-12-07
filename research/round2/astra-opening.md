# Astra’s opening

The checks below are proposed experiments. I inspected the cited code, samples and documentation without running a new deployment.

## Q1. Give the first prompt one round trip to Neander

Keep one Pi owner per chat in a Durable Object (DO) and let the browser open the composer immediately. Submit the first prompt with an idempotency key in one request. Share tool schemas and provider interfaces with desktop now, and take on a second runtime’s recovery, upgrades and transcript handoff when a local workload justifies them.

**Evidence.** I recomputed the hosted percentiles from the raw samples. On the India→Marseille route, median Worker ping was 138 ms, a trivial fresh DO 448 ms, and a fresh DO opened through Pi 523 ms. The separate first-prompt benchmark already opens Pi internally. Its 30 fresh chats reached both first agent event and completion at 492 ms median, versus 210 ms warm. Adding 523 to 492 double-counts startup. The spike streams a start marker before opening Pi and counts a live generation as an agent event. Neither measures the first visible word. Ten sequential device reads took 2,273 ms versus 230 ms for zero reads, a better reason to investigate local Pi for desktop. [Hosted log](../../spikes/latency/results/hosted-run.log#L85) · [Prompt handler](../../spikes/latency/src/chat.ts#L128) · [Event predicate](../../spikes/latency/bench/bench.mjs#L138)

**Consensus failure.** A pre-created pool can make a warm benchmark green while a user submitting by deep link still waits for a fresh chat. Optimistic “thinking” can also conceal a prompt that never committed. Show a pending prompt until Pi acknowledges it.

**One-day check.** Interleave 50 fresh chats per arm on the target Indian network, default placement versus a regional hint. Use the same real model and short prompt, log ingress colo, and measure browser submit→durable receipt and submit→first rendered model text. Time provider dispatch→first text at the DO and sample a direct provider call as a control. Proposed p95 gates per arm are 750 ms to receipt and 2 s to text. Use the hint only if it turns a failing arm into a pass. If both miss, the span breakdown decides whether to move initialization earlier or address the provider path. Actual DO location, real-model latency and hint benefit remain unverified.

## Q2. Ship a narrower Mac sandbox than production

Enable Seatbelt by default for Mac device execution, including file tools and all command descendants. Grant the selected checkout, private scratch and required read-only toolchain paths, deny network by default, and broker Git outside the sandbox. Offer a cloud checkout on unsupported hosts or failed policy self-tests, with explicit user selection before moving local files.

**Evidence.** The production “deny default” profile explicitly reads the user’s SSH directory, permits the SSH agent socket and ends with unrestricted networking. An approved build can therefore run dependency code with access to unrelated credentials. Pi binds file serialization to environment ID and path, and QuickJS confines the Code Mode script. The host still owns the authority of each invoked tool. [Seatbelt profile](../../../../neander_backend/agent/neander_tools/sandbox_profiles/macos.sb.tmpl#L54) · [Pi environment](../../spikes/latency/node_modules/@earendil-works/pi-durable/README.md#L545) · [Code Mode](../../spikes/latency/node_modules/@earendil-works/pi-durable/README.md#L458)

**Consensus failure.** Sandboxing limits what a command can change. It still permits two writes to an authorized file. The spike appends before journaling. Killing it in that interval produced two effects in 10/10 hosted trials under *each* retry policy. Commit the workspace, call ID, argument digest and policy grant to a runner-owned journal before spawn. Replay completed receipts, reject changed arguments, and mark a stranded claim unknown. Freeze workspace mutations across all chats until the old process tree is quiescent and a user or independently checked postcondition resolves the ambiguity. A model issuing a fresh ID has no retry authority. [Daemon](../../spikes/latency/daemon/daemon.mjs#L97) · [Fault results](../../spikes/latency/results/hosted-run.log#L123)

**One-day check.** Run one fixture build with disposable canaries for sibling files, SSH material and network access. Kill the runner after its authorized marker append and before receipt. Pass only if the build can write inside the checkout, each prohibited access is denied, the marker remains exactly one after same-ID and fresh-ID attempts, and the UI reports unknown. This proposed profile has yet to pass that fixture.

## Q3. Make Git hosting and publication independent operations

Start with one private project per repository in a Neander-owned GitLab.com paid group, with explicit GitHub import at a chosen ref and export to a user-authorized branch through a GitHub App. For greenfield, publish a clean snapshot of the chosen commit to a customer-owned Vercel team and project, so Vercel bills the customer directly. Brownfield starts with the customer’s existing deployment pipeline.

**Evidence.** Production caps its forge credential at 300 seconds. Its push implementation freezes Git configuration, checks the effective destination, pushes a specific SHA and confirms the remote ref. Keep that behavior for device and cloud through the same broker. Issue a short-lived workspace-, operation- and repository-bound grant. Only the proxy holds the upstream GitLab project credential. GitLab.com requires Premium or Ultimate for project access tokens. Self-management buys access on any license at the cost of operating the forge. [Minting](../../../../neander_backend/backend/modules/forge_tokens/service.py#L104) · [Pinned push](../../../../neander_backend/neander-cloud-host/src/project-git.ts#L420) · [GitLab licensing](https://docs.gitlab.com/user/project/settings/project_access_tokens/)

**Consensus failure.** Connecting every managed repo directly to Vercel assumes a Neander commit author is deployable in the customer’s team. Private group repositories face Hobby restrictions and Pro checks author membership. A successful Git push can leave the old site live. Separate publish authorization from Git write access. Vercel accepts source deployments without a linked remote. Defer OpenNext until a named template needs Workers hosting. [Vercel Git rules](https://vercel.com/docs/git) · [Deployment methods](https://vercel.com/docs/deployments)

**One-day check.** On disposable paid test accounts, import a GitHub fixture, push a device edit through the broker and fetch it from a cloud checkout. Try the same grant against a second private project. Publish the chosen SHA to the customer’s Vercel preview after advancing the branch. Pass if the second project denies access, the preview serves the chosen SHA’s marker, Vercel attributes the deployment to the customer team and a GitHub export preserves that commit. Account availability, end-to-end behavior and unit economics are unverified.

## Q4. Pin funding before every outbound model attempt

Ship Anthropic and OpenRouter BYOK through credential-injecting egress. Treat ChatGPT subscription use as a distinct route with its own consent, permitted execution location and revocation. Persist the owner, payer choice, model, credential reference and attempt ID before dispatch, then record provider request ID and usage when available or an explicit unknown outcome for interrupted streams.

**Evidence.** Pi increments its attempt across retries, and a host restart during inference enters its retry policy. A receipt per chat turn loses the distinction between two potentially billable provider requests. Put authorization around actual outbound attempts, including SDK retries. Later the same boundary takes a payer-ledger hold before dispatch and settles once per attempt. Stripe purchases and Stigg plan-period grants can fund that ledger independently. BYOK and subscription calls never debit it. [Pi retry](../../spikes/latency/node_modules/@earendil-works/pi-durable/dist/harness/generation.js#L387) · [Provider dispatch](../../spikes/latency/node_modules/@earendil-works/pi-durable/dist/harness/generation.js#L594)

**Consensus failure.** Copying a working Codex login into a DO treats possession as permission. OpenAI documents plan-backed Responses calls for open-source, locally hosted apps and directs paid or remotely hosted apps to an interest form. A user-controlled VM is documented too. Device-only execution is therefore no universal legal requirement, and moving inference to a laptop alone cannot establish eligibility for a paid hosted product. Keep tokens on the authorized host. Neander’s specific approval is unverified. [Integration scope](https://developers.openai.com/siwc/token-sharing-open-source.md) · [Self-hosted VMs](https://developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms.md) · [Account terms](https://openai.com/policies/terms-of-use/)

**One-day check.** Review the exact distribution, token custody and call path against the published grant or Neander’s written agreement. Pass a subscription route only with affirmative coverage and a consented streamed turn on that route. Otherwise keep it gated, keep BYOK usable and surface the subscription launch dependency. A successful HTTP response alone cannot clear it.

## Q5. Model who can authorize the next write

Start with one bounded Quint model for two chats, one workspace, two runner epochs and a lost receipt. Put the executable rules at the few interfaces that grant authority, then make pstack direct contributors to those checks.

| Invariant | Enforcement |
|---|---|
| 1. A mutation ID launches at most once with fixed arguments. | Quint crash transitions, SQLite uniqueness and digest checks. |
| 2. An unknown mutation blocks further mutations until reconciled. | Quint interleavings including fresh IDs, real-runner crash fixture. |
| 3. Only one Neander process tree may mutate a workspace at a time. | Quint handoff, host quiescence check and overlap monitor. Lease expiry alone cannot stop a child. |
| 4. A result belongs to its dispatched call and epoch. Terminal receipts are immutable. | Quint stale replies and property tests over duplicates and reordering. |
| 5. A workspace grant reaches only its owner’s authorized repo and operation. | Typed grants, runtime ownership checks and cross-tenant denial tests. |
| 6. Only the credential broker can resolve raw provider keys. | Package import rules, restricted deployment bindings and secret-canary tests. |
| 7. External funding never debits Neander credits. Later, one managed attempt settles at most once. | Exhaustive funding types now, ledger conservation and duplicate-settlement properties with billing. |

**Consensus failure.** The existing broker model skips every used ID at dispatch. A green proof over that action set cannot expose the runner’s duplicate launch. Bounded exploration also cannot establish OS containment or what an external provider charged. [Dispatch guard](../../../neander-2/verification/model.mjs#L86)

**One-day check.** Have the protocol author use pstack’s `architect` for the claim transition and `maintain-verification-skill` to record the crash command. Replay a model trace against the real runner and inspect the marker independently. CI must pass the correct implementation and fail a mutant that moves the durable claim after the append. Keep the trace as a regression. On subsequent protocol PRs, fail CI on an unmapped transition or divergent receipt. Require the protocol owner’s review for changed invariants or assumptions. This gate is proposed and unrun. [pstack skills](https://github.com/michael-denyer/pstack-claude/tree/main/plugins/pstack/skills)
