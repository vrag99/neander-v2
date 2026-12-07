# Astra’s rebuttal

## Q1. New-chat latency

Fable’s 350 ms saving combines medians from different endpoints. The comparable scripted turns took 492 ms cold and 210 ms warm, a 282 ms gap. The warm benchmark sent three prompts immediately before sampling. A spare left idle since sign-in has never been timed. I adopt Fable’s direct-provider baseline and sub-100 ms target for showing the user’s message. Neither requires allocating a spare. [Hosted samples](../../spikes/latency/results/hosted-run.log#L85) · [Warmup loop](../../spikes/latency/bench/bench.mjs#L279)

**Final position.** Show the message immediately as pending and create the chat with its first prompt in one idempotent request. Mark it accepted on durable receipt and introduce a spare only if it improves first rendered text after realistic idle periods.

## Q2. Device network access

A package install needs particular artifacts. Giving every build script unrestricted outbound access also lets it send the private checkout elsewhere. Removing the SSH directory rule still leaves the production profile’s separate SSH-agent socket grant. I accept Fable’s distinction between refusal before launch and denial after launch, when partial effects are possible, and would record the approved profile digest with the claim. [Seatbelt grants](../../../../neander_backend/agent/neander_tools/sandbox_profiles/macos.sb.tmpl#L54) · [Journal proposal](fable-opening.md#L30)

**Final position.** Deny network access and SSH-agent access to sandboxed tools by default, and let a broker fetch approved dependencies for offline installation. A broader network grant requires explicit authorization and a fresh call ID, with any earlier unknown mutation reconciled first.

## Q3. Who owns Git and deployment

Fable is right that CE supports project tokens without a Premium license and that the helper contract survives a forge change. That establishes feature parity for this operation. It leaves the cost of upgrades, recovery and on-call ownership unmeasured. A Neander-owned Vercel team saves a customer onboarding step, but even one deployed site can incur traffic and compute charges beyond its plan allowance. A project-count cap cannot bound that bill. I would adopt Fable’s deletion requirement and revoke the project credential when deletion starts. [GitLab token tiers](https://docs.gitlab.com/user/project/settings/project_access_tokens/) · [Vercel billing units](https://vercel.com/docs/pricing)

**Final position.** Start with GitLab.com Premium behind the broker and reconsider CE once a restore drill and operating budget justify it. Deploy the selected SHA into a customer-owned Vercel team so the customer controls publication and pays Vercel directly.

## Q4. Subscription eligibility and metering

Fable’s terms citation changes my recommendation. Sections 1 and 3.1 require persistent tokens to stay local under user control, requests to originate on a local or exclusively user-controlled remote runtime, and access without a Neander payment. Whether a DO directing a device fetch satisfies the origin rule remains unverified. Even technically, Pi extracts an account ID from the credential *before* invoking custom fetch. Substituting a socket for fetch alone leaves token handling unresolved. The terms require Neander’s own name at sign-in and say nothing specific about Codex client-ID reuse. The integration guide directs paid or remotely hosted apps to an interest form. I accept Fable’s turn-level payer lock. Pi increments the attempt within a generation, so deduplicating usage by generation ID can erase a second provider request. [SIWC terms](https://openai.com/policies/sign-in-with-chatgpt-terms/) · [Integration guide](https://developers.openai.com/siwc/token-sharing-open-source.md) · [Pi credential handling](../../spikes/latency/node_modules/@earendil-works/pi-ai/dist/api/openai-codex-responses.js#L174) · [Pi retry](../../spikes/latency/node_modules/@earendil-works/pi-durable/dist/harness/generation.js#L179)

**Final position.** Ship BYOK and gate the free subscription route until the supported Neander sign-in and precise division of authority between DO and device are covered. Lock the payer per turn, persist an ID before each outbound inference attempt, and retain unknown usage after interruption.

## Q5. What the invariants actually protect

Fable’s monotonic epoch can fence a reply while an old subprocess still writes. Production explicitly checks process-tree quiescence and treats missing ownership records as unknown. I would add two checks my list omitted. A revoked device cannot receive new dispatches, and sandboxed code cannot write its own journal. Fable’s workspace scope fits Git grants. A provider key can belong to a user across workspaces. [Process ownership](../../../../neander_backend/agent/neander_tools/process_ownership.py#L237) · [Fable’s invariants](fable-opening.md#L77)

**Final position.** Model handoff, unknown outcomes and retry authority in Quint, including a surviving child and a second chat requesting a fresh ID. Gate protocol changes on trace replay plus a real-runner crash fixture, and test journal isolation at the OS boundary.

## The experiment that would change my mind most

Randomize 100 first prompts per arm from India between on-demand creation and a per-user spare, including sign-in misses and spares idle for 30 minutes. Use one real model, paired direct calls and identical pending UI. I would ship the spare if it cuts p95 submit-to-first-rendered-text by at least 200 ms, meets Fable’s 600 ms p95 overhead budget, and two tabs racing to submit independently receive the correct durable receipts. This threshold is proposed and the experiment is unrun.
