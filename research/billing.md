# Billing for neander-v2: BYOK subscription, then a universal balance

Researched 2026-12-03. Vendor facts carry links; "verify" marks claims that a spike must confirm.

## Bottom line

- **"Stig" is Stigg** ([stigg.io](https://www.stigg.io/product/entitlements)), a pricing and entitlements platform:
  - Its catalog has plans, add-ons, and boolean, config and metered features.
  - It syncs subscriptions to Stripe, and Stripe collects the money ([Stripe integration](https://docs.stigg.io/documentation/native-integrations/billing/stripe/overview.md)).
- **Split of authority:**
  - Stigg owns the catalog and entitlements.
  - Stripe moves money.
  - We own the balance. One ledger in a per-payer Durable Object is the only monetary authority. Production's own rule is "Do not run two monetary authorities for the same usage" (`neander_backend/docs/phase-one-billing-rollout.md`, "Phase two").
- **Why not a vendor ledger:** Stigg prepaid credits deduct "in real time" ([docs](https://docs.stigg.io/documentation/modeling-your-pricing-in-stigg/credits/prepaid-credits)), but neither Stigg nor Stripe offers per-call holds. Stripe billing credits apply only at invoice finalization and may not be used as stored value ([billing credits](https://docs.stripe.com/billing/subscriptions/usage-based/billing-credits)).
- **Stripe LLM token billing** exists only through Metronome, acquired January 2026 ([newsroom](https://stripe.com/newsroom/news/stripe-completes-metronome-acquisition)). It is in "public preview… available to all users with a Metronome account," syncs OpenAI, Anthropic and Google prices, and supports credit packs ([token billing](https://docs.stripe.com/billing/token-billing)). Stripe calls Metronome "the recommended starting point for all new integrations" ([usage-based](https://docs.stripe.com/billing/subscriptions/usage-based)). We decline it: it bills after the fact, has no holds, and would be a third authority. Production already pays its cost (a 34-day ingest window, quarantine runbooks). Revisit for enterprise commit contracts.
- **Stripe Entitlements overlaps Stigg** with boolean product features and `entitlements.active_entitlement_summary.updated` ([Entitlements](https://docs.stripe.com/billing/entitlements)), but has no metered limits, config values or plan versioning. Put Stigg behind an Effect `Entitlements` service so Stripe could replace it.

## What production does (and what we learned)

- **Payer order:** ChatGPT plan, then credits or allowance, then BYOK, in one function shared by funding and Auto routing (`backend/modules/managed_inference/payer_policy.py:9-10`). The rollout doc contradicts it: the UI "always prefers available personal credentials."
- **Wallet** (`billing/wallet.py`, Mongo): integer micro-dollars; writes idempotent by identity (`stripe:{payment_id}`, `monthly:{period}`, `coupon:{redemption}`); refunds applied once as a cumulative total, capped at principal; monthly credits expire, purchased never.
- **Admission:** since 2026-09-27, positive capacity without holds; actual cost is charged afterward and zero balance blocks the *next* call. States: `admitted → provider_started → settled | rejected | reconciliation_required` (`managed_inference/repository.py`).
- **Elsewhere:** Metronome holds Free allowance ledgers (`billing/metronome_ledger.py`). `costing.py` freezes rates per call and fails closed on tiered or unknown pricing. BYOK keys are AES-GCM-sealed under a key derived from `SIDECAR_TOKEN_SECRET`, AAD `[purpose, user_id]` (`cloud_credentials/vault.py`). A gateway mints JWT grants because the loop ran on the device.

## How the MVP calls models

- `worker/chat.ts` runs Pi in `ChatObject` (a DO) on Workers AI via `createAI({ binding: env.AI })`, with no key.
- pi-ai 1.6.1 takes a per-request key as `ProviderRequestOptions.apiKey`, alongside `fetch?: FetchFunction` (`pi-ai/dist/types.d.ts:47-70`; WebSocket transports ignore `fetch`), or through a `CredentialStore` in `createModels({ credentials })` (`models.d.ts:215`).
- Usage surfaces as `AssistantMessage.usage` (input, output, cacheRead, cacheWrite, cacheWrite1h, `cost.total`, `totalFromProvider`; `types.d.ts:295-320`), and pi-durable records it in `pi.usage` (`UsageDoc`, `recordUsage`) "in the commit that records the response." `GenerationHooks.afterResponse` sees every terminal message; `beforeRequest` runs per attempt but can only rewrite messages.
- Because holds must *block* a call, metering should be a decorator around the pi-ai `Provider` given to `models.setProvider`: hold before `stream`, settle on the terminal message. Verify in a spike.

## Phase 1: BYOK plus a subscription gated by Stigg

**Stigg catalog** (example):

| Feature | Type | Free | Pro | Team |
|---|---|---|---|---|
| `byok` | boolean | ✓ | ✓ | ✓ |
| `allowed-providers` | config | 1 | all | all |
| `concurrent-sessions` | config | 1 | 5 | 10/seat |
| `agent-turns` | metered, monthly reset | 300 | unlimited | unlimited |
| `cloud-sandbox-minutes` | metered | 0 | 600 | pooled |
| `seats` | metered | 1 | 1 | n |

**Integration:**

- **Stigg from Workers:** call the REST and Edge APIs with `fetch`. `@stigg/node-server-sdk` depends on `ioredis`, `axios` and Apollo ([package.json](https://unpkg.com/@stigg/node-server-sdk/package.json)), and the Sidecar is a long-running service ([sidecar](https://docs.stigg.io/documentation/high-availability-and-scale/sidecar)). The Edge API allows 6,000 requests per minute per key ([limits](https://docs.stigg.io/api-and-sdks/integration/rest/edge-api-rate-limits)) and a miss costs about 100 ms, so caching is mandatory.
- **Entitlement cache:** each PayerDO keeps an `EntitlementSnapshot {version, fetchedAt, features}`, refreshed on a 5-minute TTL and on Stigg webhooks (`entitlements.updated`, `subscription.updated`). Those webhooks carry only a shared secret in `Stigg-Webhooks-Secret`, not an HMAC, and need deduplication by `messageId` ([webhooks](https://docs.stigg.io/api-and-sdks/api-reference/webhooks/introduction.md)). Compare with `crypto.subtle.timingSafeEqual` and treat each webhook as an invalidation hint that triggers a re-fetch.
- **Outage policy:** serve the last-known-good snapshot for up to 24 hours; with no snapshot, fall back to Free plan defaults.
- **Payments:** Stigg provisions subscriptions into Stripe (Checkout and the portal, via Stigg's provisioning flow; verify). In Phase 1 we handle no Stripe webhooks ourselves.

**Where the checks sit in the turn lifecycle:**

1. **Submit.** The Worker authenticates with Better Auth. `SessionDO.submit` calls `PayerDO.admitTurn({sessionId, turnId, model, funding})`, which checks from the snapshot:
   - plan active
   - `byok`
   - provider in `allowed-providers`
   - `concurrent-sessions`, using a lease counted in the DO
   - `agent-turns` remaining

   On success it increments the turn counter and returns an `admissionEpoch`. On denial the turn is rejected with a typed `EntitlementDenied` before Pi starts.
2. **Each model call.** The provider decorator checks that the epoch is still valid. If the plan is canceled mid-turn, the current turn finishes and the next one is blocked, so we never cut off a turn halfway through.
3. **Terminal message.** The decorator emits a `UsageEvent` with tokens, a shadow cost from our frozen price snapshot, and `totalFromProvider`.
   - The idempotency key is `sessionId/turnId/callSeq/attempt`. `attempt` is persisted *before* sending, so replay after an eviction reuses it.
   - The event goes to the Session DO outbox, then to the PayerDO, which keeps limit counters and is the authority for enforcement.
   - From there it goes to Postgres for analytics and to Stigg `reportEvent` with `idempotencyKey` ([usage](https://docs.stigg.io/api-and-sdks/integration/backend/usage-and-billing)), which is eventually consistent within about 10 s.
4. **Executor or sandbox start.** Check `cloud-sandbox-minutes`, and meter minutes the same way.

Shadow cost in Phase 1 gives us real data to set Phase 2 prices and markup.

**BYOK key security** (no fallback to our keys, unlike the OpenRouter and Vercel defaults ([OpenRouter](https://openrouter.ai/docs/features/byok), [Vercel](https://vercel.com/docs/ai-gateway/authentication-and-byok/byok))):

- **Envelope encryption.** One AES-256-GCM DEK per owner (user, or org for team keys), wrapped with AES-KW by a KEK in a Worker secret or Secrets Store ([Workers Web Crypto](https://developers.cloudflare.com/workers/runtime-apis/web-crypto/)). Secrets Store holds 100 account-level secrets and appears to still be in beta ([Secrets Store](https://developers.cloudflare.com/secrets-store/manage-secrets/)): fine for KEK versions, not per-user keys. For the same reason AI Gateway's stored-key BYOK suits operator keys only ([AI Gateway BYOK](https://developers.cloudflare.com/ai-gateway/configuration/bring-your-own-keys/)).
  - Postgres: `user_deks(owner_id, wrapped_dek, kek_version)` and `provider_credentials(id, owner_id, provider, ciphertext, nonce, dek_id, last4, fingerprint, validated_at)`. AAD `[purpose, owner_id, provider, credential_id]` keeps production's binding.
  - KEK rotation re-wraps DEKs only; deleting a DEK crypto-shreds the owner's keys.
- **Key-injecting egress.** A `KeyVault` Worker behind a service binding is the only code bound to the KEK. The Session DO gives pi-ai a vault-routed `fetch` and a placeholder `apiKey` (`byok:{credentialId}`); the vault decrypts, sets the auth header and streams the response back. Plaintext keys never enter Pi state, DO storage, logs or the Session DO heap. HTTP transports only, not WebSocket.
- **Write-only API**, as at OpenRouter: validate with a cheap provider call on save; show only `last4`. Cline and Zed use the OS keychain ([Zed](https://zed.dev/docs/ai/configuration)), impossible for cloud loops; Cursor, now Grok Build, proxies BYOK through its servers without storing keys ([docs](https://docs.grok.com/build/agents-window/help/models-and-usage/api-keys)).
- **Logging.** Type keys as Effect `Redacted` ([docs](https://effect.website/docs/data-types/redacted/)). Error serializers drop headers. Add a test that greps captured logs for `sk-` and `sk-ant-` prefixes.

## Phase 2: universal balance

**Units and scope.** The balance is held in micro-USD and shown as credits. It is "universal" because the same balance pays for managed model calls, sandbox minutes and deploys. BYOK calls never debit it.

**Placement.**

- **`PayerDO`, one per org or user,** is the authority for balance, holds and limits, with a double-entry journal in DO SQLite; its single writer serializes holds. A very hot org can later sub-allocate budgets to child DOs.
- **Postgres (Neon) via Hyperdrive** holds membership, Stripe and Stigg customer IDs, an append-only `ledger_entries` mirror with `UNIQUE(entry_id)`, and analytics.
- **Outbox rows** are written in the same DO transaction as each journal entry and drained by an alarm to Postgres, Stigg and Queues.
- **Stripe webhooks** are verified in the Worker with stripe-node's fetch client and SubtleCrypto provider ([stripe-node](https://github.com/stripe/stripe-node)), then applied by `PayerDO.applyPayment`, idempotent on the PaymentIntent ID.

**Accounts.** For each payer:

- `available` and `held` (liabilities to the customer)
- `lots`: grants with an expiry and a kind of included, promo or purchased

Platform accounts are `stripe_clearing`, `revenue_usage`, `promo_expense`, `fees` and `breakage`. Every transaction sums to zero.

**Flows:**

- **Top-up.** Stripe Checkout in `payment` mode, with `setup_future_usage` saving the card for auto-recharge ([Checkout](https://docs.stripe.com/payments/checkout/how-checkout-works)).
  - On `checkout.session.completed` (paid): debit `stripe_clearing`, credit `available` and `fees`.
  - On `charge.refunded`: apply production's cumulative-refund rule.
- **Included credits.** On a paid period from Stigg `subscription.updated`, grant the lot `monthly:{subId}:{periodStart}`, which expires at period end. The amount comes from the Stigg config feature `monthly-credits`.
- **Funding selection.** One pure `selectFunding(model, keys, snapshot, balances)` serves turn funding and Auto routing, like `first_payer`. It defaults to BYOK when a key covers the model (no surprise spend), then the balance, which settles production's contradiction. Payer order is org, then user; within a payer, lots burn soonest-expiry first (included, promo, purchased). Promo *last*, as the user asked, should be a policy flag, since it increases breakage.
- **No split holds.** A hold lives entirely in the first payer that can cover it, and settlement overflow lands on that payer as overdraft, so no operation spans two DOs.

**Each model call:**

1. **Hold.** The decorator calls `PayerDO.hold({key, payer, estimate, priceSnapshotId, leaseUntil})`. Estimate = input tokens × input price + `max_output_tokens` × output price, pricing cache reads as uncached. Denial parks the turn with `payment_required` (a Pi deferred tool or yield) rather than failing it; a top-up resumes it.
2. **Settle.** Compute `actual` from *our* snapshot and the token counts, or use the provider total when `totalFromProvider` is true. Debit `held`, credit `revenue_usage`, and return the remainder to `available`. Any excess over the hold comes from `available`, which may go down to `-overdraftLimit` (say $1, or one maximum call); further holds are then blocked.
3. **Abort.** Settle known partial usage. If the stream was cut with usage unknown, settle at the hold, mark the call `reconcile`, and repair it later from the OpenRouter generation ID or provider usage APIs, as production's `reconciliation_required` does.
4. **Eviction or crash.** Every hold has a lease. A PayerDO alarm sweeps expired leases and asks the Session DO, by persisted attempt, whether the call started: if not, **release**; if so, settle at the hold and reconcile.

**Sandboxes** use rolling holds of 5 minutes ahead, settled each minute.

**Why add holds when production removed them.** Positive-capacity admission lets N concurrent calls each overshoot. Org pooling plus subagents makes N large.

## Ledger invariants for the Quint model

**Actions:** `Deposit`, `Refund`, `Grant`, `ExpireLot`, `Hold`, `StartCall`, `Settle(actual)`, `Abort(usageKnown)`, `Evict`, `LeaseSweep`, `OutboxDeliver(dup, reorder)`, `EntitlementChange`.

**Safety invariants.** Each needs a mutant that must fail; suggested mutants are in parentheses.

1. **Conservation.** Every transaction sums to zero, and the sum over all accounts is zero. (Mutant: a settle that drops the remainder.)
2. **BoundedOverdraft.** `available(p) ≥ -overdraftLimit(p)`, and `available(p) ≥ 0` after any `Hold`. Only `Settle` overflow may go negative. (Mutant: hold without a check.)
3. **HeldMatchesHolds.** `held(p) = Σ amount(h)` over active holds of `p`.
4. **ChargedOnce.** For each usage key, at most one terminal `Settle` or `Release`, and the key is never charged again after a replay. (Mutant: remove the idempotency lookup.)
5. **NoUnfundedCall.** `StartCall(k)` on balance funding implies an active hold for `k` with a matching price snapshot.
6. **ByokNeverDebits.** BYOK-funded keys create no balance entries.
7. **DepositOnce and RefundBounded.** At most one deposit per PaymentIntent, and cumulative refunds never exceed principal.
8. **PayerOrder.** A hold is placed on payer `k` only if every higher-ranked eligible payer had `available < estimate` at that moment.
9. **LotOrder and Expiry.** Debits consume lots by expiry, and expired lots move to `breakage` without being spent.
10. **AdmissionEpoch.** No `admitTurn` succeeds while the snapshot says the plan is inactive, the feature is off, or turns are exhausted.

**Liveness (under fairness of alarms):**

- **HoldsTerminate.** Every hold reaches Settled or Released within `lease + grace`, including after `Abort` and `Evict`.
- **OutboxConverges.** Every journal entry appears exactly once in the Postgres mirror, despite duplicates and reordering.

**Conformance.** Each action maps to one exported decide/evolve transition and one structured event, which feeds R9 monitoring (`verification.md`). fast-check replays Quint ITF traces against `PayerDO`'s pure core.

## Port vs. drop

**Port** (as ideas, re-expressed in Effect and decide/evolve): one payer-order function shared with Auto routing (`payer_policy.py`); idempotent identities (`stripe:`, `monthly:`, `coupon:`) and cumulative refunds capped at principal (`wallet.py`); integer micro-dollars with expiring and non-expiring lots; frozen, fail-closed, cache-TTL-aware price snapshots (`costing.py`); the invocation state machine with a `reconcile` state and a pre-output 402 for BYOK fallback; service periods only from verified paid invoices, reconciled from source state rather than webhook order; quarantine of undeliverable usage without rewriting IDs; owner- and purpose-bound AAD (`vault.py`), upgraded to KEK/DEK envelopes.

**Drop:** Metronome (`metronome_ledger.py`, ingest windows); Mongo transactions, `reserved_micros` and wallet schema versions; JWT grants and the separate gateway, since the loop is now server-side; the catalog compiler, drafts, `stripe-catalog-app` and entitlement policy documents (Stigg replaces them); LaunchDarkly billing flags; the litellm price source; Free daily and weekly Metronome windows (use Stigg metered resets); positive-capacity admission without holds.

**Defer:** ChatGPT sign-in as a payer (pi-ai's `CredentialStore` supports OAuth, so it returns as a BYOK variant); coupons as Stigg promotional entitlements plus promo lots.

## Open risks

- Stigg pricing: the Build tier is free (10K entities, 5M events), Pro is about $499/mo ([pricing](https://stigg.io/pricing)), and the page shows inconsistent figures. Its REST API may still be beta.
- Spike the provider decorator: a blocking hold before `stream`, and persisting the attempt number before sending.
- Confirm that Stigg's provisioning hands off to Stripe Checkout, and which side wins on conflicting fields.
