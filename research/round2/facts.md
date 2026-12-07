# Round 2 facts (gathered 2026-12-08)

Paths are relative to `/Users/garv/code/neander_backend` unless absolute. These come from a read-only code survey; spot-check before relying on a line number.

## Production "Neander git" (managed forge)
- Self-hosted **Forgejo** on a GCE VM (`terraform/modules/forge_node/main.tf`), data disk with snapshots. Local dev: `docker-compose.forgejo.yml`.
- **Forge proxy** (`backend/modules/forge_proxy/`), two listeners:
  - Public, git paths only: HTTP Basic, user `x-access-token`, password a JWT checked against the backend JWKS. Scopes read/write, pr:*, member_* (`tokens.py:36-49`).
  - Private, backend subnet plus shared secret: PUT/DELETE `/repositories/{project_id}` as Forgejo admin. Repos private, sharded by owner, default branch `main` (`private.py:655-705`). PR create/comment via Sudo as a per-user identity.
- **Token minting** (`backend/modules/forge_tokens/`): JWT with thumbprint `kid`, TTL ≤ 300 s.
- **Provisioning state machine** `PENDING → READY | FAILED`, providers `github | neander`, delivered by a Pub/Sub outbox with lease or Temporal (12 retries, then fail).
- **Credentials:** desktop uses an Electron `ForgeCredentialBroker` plus a `git-credential-neander` helper that POSTs to a loopback broker with a nonce and stores nothing. Cloud uses a credential helper calling the backend with a runtime proof. By default the agent's shell gets the credential helper blanked; push is pinned and checked for remote-URL tampering (`neander-cloud-host/src/project-git.ts:420-470`). Design doc `backend/docs/trds/managed-git-repository-access.md` (Proposed): provider-neutral contract, memory-only cache, no PATs or SSH keys.
- GitHub alongside, through GitHub App user authorization (web and device flows).
- Repo deletion exists but appears to be called only by the template pool keeper. No cleanup on user or project deletion was found.

## Production deployments
- Target is **GCP Cloud Run**, not Vercel or Cloudflare: Daytona runs `gcloud run compose up`. URLs `<service>.apps.neander.ai` plus one custom domain per project. Databases from Neon. Migration profiles `nextjs-drizzle`, `fastapi-alembic`.
- Status machine `QUEUED → PREPARING → BUILDING → DEPLOYING → VERIFYING → RECONCILING → LIVE | FAILED | CANCELLED`. Temporal workflows for publish, environment, redeploy and unpublish.
- **Greenfield** (template-seeded) projects reuse a CI-verified recipe. **Brownfield** (arbitrary repos) get a model-driven recipe agent that writes `.neander/compose.yaml` in a Daytona sandbox. For GitHub repos the recipe goes back as a PR.
- Starter templates: GitHub repos pinned by commit, copied without history, catalog in GCS, plus a warm pool of pre-published copies (`filling → ready → assigned | expiring | failed`). Template contract: `.neander/compose.yaml` + `.neander/template.yaml`.
- **Costing:** deployments are not metered. Plans limit `deployed_sites` (a count). Metronome bills inference only.
- The agent deploys only through backend tools (get, logs, redeploy, repair recipe, wait, cancel, unpublish, domains, secrets). The `manage-deployment` agent may not use shell, gcloud or GitHub.
- Cloud previews run under bubblewrap (read-only root, tmpfs home, `--clearenv`, slirp4netns) as a separate `neander-preview` user.

## Production sandboxing
- macOS: `sandbox-exec` with a deny-default Seatbelt profile; network allowed (`agent/neander_tools/sandbox.py:75-131`, `sandbox_profiles/macos.sb.tmpl`). Linux and Windows fall back to the unsandboxed legacy shell.
- Shell validators forbid some redirects and `find -exec`.
- Cloud: Daytona sandboxes, or a handoff container with bubblewrap. Daytona cannot run bwrap, so web-chat commands run as the preview user with an allowlisted environment.
- Design doc: `backend/docs/trds/bash-tool-and-mac-sandbox.md`.

## Pi (pi-durable 1.6.1)
- `env(context)` builds an `ExecutionEnv` per tool call. A custom env sets `id` so equal ids see the same files. pi-env provides `LocalExecutionEnv` and `RemoteExecutionEnv`.
- No OS-level sandbox for shell commands. Code Mode runs model-written JS in a QuickJS sandbox (`RemoteCodemodeSandbox` on Cloudflare), journaled so it resumes after a restart.
- `afterRun` hooks can run tests after edits (README example 32).

## Lauren Tan, Dune and pstack (talk "All Code Is Slop (Except Mine)", AI Engineer Code 2026)
- **Dune:** internal Electron client framework for Grok Bot, "Next.js for Electron apps". Bans `useEffect` in product code (allowed only inside Dune APIs). The `electron-main` and `electron-renderer` directories cannot import each other, enforced by a dependency-graph analyzer and lint rules. About 99% of code comments banned. Not open source.
- **Ordering:** codebase design → deterministic checks (lint, types, compiler, tests) → runtime and formal verification → text rules last. "Think about how you can make that a deterministic check instead of adding another line to your rules." Ban the new pattern, then clean up the old instances so agents stop copying them.
- **Numbers:** ~11,000 PRs/month team-wide; Tan ~3,000/month; ~0.5% revert rate (reverted PRs only); ~227 contributors in October; reviews ~300 PRs/day; six months to reach that pace. After each release, a Cursor project fuzzes the build and opens auto-merged fix PRs. Summaries attribute ~70% of tokens to verification.
- **Formal methods:** TLA+ for cross-device notifications; Lean for a custom virtualization library (no flicker or jitter); property-based UI testing with Bombadil. "Certainly not a silver bullet." A "state chart" skill visualizes user-facing states. A "feature map" lists every feature from the user's view.
- **pstack:** Tan's open-source Cursor skills (`/poteto-mode` routes to playbooks; 32 to 51 skills by version). Claude Code/Codex/Pi port: `github.com/michael-denyer/pstack-claude` (MIT).
- Sources: https://ai.engineer/code/2026/talks/lauren-tan , https://www.teamday.ai/ai/lauren-tan-spacexsi-grok-bot-11000-agent-prs-lint-rules , https://cursor.com/fr/lp-team/lauren

## Spike status
- The hosted run covered outbound WebSocket only. The **cloudflared tunnel hosted run was never executed**; only a local plain-HTTP variant exists.
- `locationHint` placement and DO→LLM RTT were proposed, not measured.

## OpenAI Sign in with ChatGPT terms (fetched directly 2026-12-08, https://openai.com/policies/sign-in-with-chatgpt-terms/)
- Effective November 4, 2026.
- §3.1 (ChatGPT Plan scope): "Requests must originate from the user's local runtime or a remote runtime only that user controls." "Users must be able to use their ChatGPT plan through SIWC without paying you or upgrading to a paid version of your application." Also bars using one user's subscription for another's requests, pooling and reselling, and "Use the user's plan only for the application they connected."
- §1: "Any persistent storage of Authentication Tokens must be local and under the user's control, not in a remote or managed environment." Tokens only through OpenAI's supported sign-in flow. "Use your app's own name during sign-in... Do not impersonate OpenAI, another application or entity, or another open-source project."
- The page says nothing about client IDs, reusing the Codex CLI's client ID, or an approval process. It doesn't mention Codex.
