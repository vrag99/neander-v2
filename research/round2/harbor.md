# Harbor for the neander-v2 spec repo (2026-12-08)

I read `harbor-framework/harbor` at `88861296` (2026-12-04, v0.28.0) from a shallow clone. Read-only; docs read from `docs-mintlify/` (the source of docs.harborframework.com). Paths below are relative to the repo root. **(Inference)** marks my own conclusions.

## 1. What it is

- A framework for evaluating agents in containers, made "from the creators of Terminal-Bench". It is the official harness for Terminal-Bench 2.0 (`README.md`).
- Apache-2.0 (`LICENSE`, `pyproject.toml`). The pyproject author is Alex Shaw. It is a Python ≥3.12 CLI (`harbor`).
- Maturity: still 0.x, and fast-moving. The changelog shows 8 releases between Aug 10 and Dec 3, 2026 (`docs-mintlify/changelog.mdx`). Stable releases come out "usually biweekly" and nightly builds every day (`docs-mintlify/contributing/release-policy.mdx`). Breaking renames do happen: v0.28.0 renamed `n_attempts` to `n_samples`.

## 2. Core model

- **Task** = a directory holding `instruction.md`, `task.toml`, `environment/Dockerfile` (or compose), `tests/test.sh` and `solution/solve.sh`. The verifier must write `/logs/verifier/reward.txt` or `reward.json`, which allows several reward dimensions (`docs-mintlify/tasks/overview.mdx`). `task.toml` covers timeouts, agent and verifier users, `network_mode` and resources (`docs-mintlify/tasks/configuration.mdx`).
- **Agents**: `BaseAgent` (`src/harbor/agents/base.py`) has `setup(env)` and `run(instruction, env, context)`. `BaseInstalledAgent` installs a CLI inside the container (`src/harbor/agents/installed/base.py`). About 50 harnesses come built in (`agents/installed/`), including `claude_code.py`, `codex.py`, `openhands.py` and **`pi.py`**, which runs `@earendil-works/pi-coding-agent`. Custom agents load with `-a module.path:Class` (`docs-mintlify/agents/custom-agents.mdx`).
- **Environments**: `BaseEnvironment` (`src/harbor/environments/base.py`) provides `exec(command, cwd, env, timeout_sec, user)`, `upload_file/dir`, `download_file/dir` and an optional `ssh_handle`. Docker is the default. Remote: Daytona, Modal, E2B, Vercel, GKE and ~20 more (`docs-mintlify/sandboxes/pre-integrated-sandboxes.mdx`). The default concurrency is `-n 4`.
- **Jobs and results**: a job is the cross product of datasets × agents × models × `-k` samples, plus retries (`src/harbor/models/job/config.py`). Each trial directory holds `agent/`, `verifier/`, `artifacts/manifest.json`, `config.json`, `lock.json`, `results.json` and `trial.log` (`src/harbor/models/trial/paths.py`). `AgentContext` records tokens, cost and `rollout_details` (`src/harbor/models/agent/context.py`). Trajectories use the ATIF format (`rfcs/0001-trajectory-format`, `docs-mintlify/agents/atif.mdx`).
- **Datasets**: tasks can come from Harbor Hub, a custom `registry.json` (git URL + commit + path; `docs-mintlify/datasets/registries.mdx`), or `--repo org/repo@sha` (`datasets/git-repos.mdx`). By default the aggregate is the mean, and `metric.py` can replace it (`datasets/metrics.mdx`).

## 3. Verification isolation and anti-cheating

- In shared mode the tests are **uploaded after the agent finishes**: "`/tests/` Copied over by the Verifier after the agent runs" (`models/trial/paths.py`; `verifier/verifier.py` deletes any stale reward file and then uploads). `/solution` is uploaded only by the oracle (`agents/oracle.py`).
- **Separate verifier** mode is the default for `harbor init`. A fresh sandbox, optionally with its own `tests/Dockerfile`, receives only the declared `artifacts`. Those are sanitized: escaping symlinks are dropped, FIFOs are skipped, and setuid bits are cleared (`docs-mintlify/tasks/separate-verifier.mdx`).
- `harbor run -a oracle` proves a task is solvable. A task can ship several solutions to avoid overfitting the tests to one of them (`examples/tasks/hello-world-multiple-solutions`).
- Other anti-cheat features (`docs-mintlify/news/reward-hacking.mdx`):
  - `harbor lint` has rules such as `agent-image-test-leak`, `shared-verifier` and `unpinned-image`.
  - Agents can run as a non-root user.
  - Web search is turned off when the network is restricted.
  - Paths and env vars use **neutral names to reduce eval awareness**.
  - `harbor analyze` flags reward hacking in trajectories.

## 4. RL, multi-turn and remote agents

- **RL**: `RolloutDetail` stores token IDs and logprobs (`models/agent/rollout_detail.py`), and there is a Tinker LLM backend (`llms/tinker.py`).
- **Multi-turn**: a simulated user (`--user-agent`) talks to the target agent over an ACP bridge (`trial/simulated_user.py`, `docs-mintlify/jobs/simulate-a-user.mdx`). As targets it supports only Claude Code, Gemini CLI, Codex, OpenCode and Copilot CLI.
- **Remote brain, local hands**: `BaseAgent` is exactly this case. `run()` receives a live `BaseEnvironment` handle with exec, upload and download. Separately, the **ASP** RFC draft (`docs-mintlify/sandboxes/asp.mdx`, PR #3023) standardizes "decouple the brain from the hands" over SSH using a `.asp.json` file, and its examples include a pi extension. It is unmerged and its schema is "subject to change".
- **(Inference) How to plug in Neander:** write a ~200-line Python `NeanderBridgeAgent(BaseAgent)`. In `run()` it would:
  1. create a Neander session on a staging Worker;
  2. register itself as a **device daemon** over the same protocol the real daemon uses;
  3. turn each tool call into `environment.exec`, `upload_file` or `download_file`;
  4. after the run, write an ATIF trajectory and token and cost data into `context`.

  The container then needs **no egress** (`network_mode = "no-network"`), because all traffic leaves from the Harbor host. That closes the internet-cheating channel and exercises the real device-tool path. Later, ASP or SSH could stand in for the cloud-sandbox path.

## 5. Fit for neander-v2

**Harbor should own** **(inference)**:
- **Product-agent evals**: the `evals/` tree of the spec repo, in Harbor task format.
- **Build-agent evals**: running our build-agent configurations on frozen app-repo snapshots, with the target spec tests as the verifier.
- **The eval half of the hidden tests**: tasks kept in a private path or repo that only CI's `--repo …@sha` can read.

**Harbor should not own** conformance tests, Quint/TLA+ specs and mutants, or fault fixtures. These need control of Neander's clock and faults, not of a container.

**Example task: "add a search page to this Next.js starter"**

```
evals/nextjs-search-page/
  instruction.md        # user-voice request only; no "test/eval/rubric" words
  task.toml             # agent.user="agent"; network_mode="no-network";
                        # artifacts=["/app"]; [verifier] environment_mode="separate";
                        # timeouts; metadata.preregistration = "prereg/2026-12-xx.md"
  environment/
    Dockerfile          # node:22 pinned by digest; COPY starter/ /app; npm ci (offline cache)
    starter/            # the seeded Next.js app (git-initialized)
  tests/
    Dockerfile          # verifier image: same Node + Playwright + deps baked in
    test.sh             # build /app, start it, run Playwright, write reward.json
    search.spec.ts      # hidden acceptance: /search?q= renders, filters, empty state, a11y
    judge.toml          # rewardkit judge, other vendor (e.g. openai/...), reads /app/src
    .harborignore       # verifier unit tests, fixtures for authoring
  solution/
    solve.sh            # applies a reference patch (oracle proves solvability)
    solution-2.patch    # second solution to avoid overfit
```

`reward.json` would hold dimensions such as `{acceptance, build, judge_quality}`. A separate verifier gets no live state, so `test.sh` rebuilds and starts the app from `/app`.

**pstack eval playbook mapping**:
- **Blinding**: covered by tests being invisible during the trial, neutral names, and a neutrally worded instruction.
- **Control arm**: add a second agent to the same job, such as plain `pi` in the container or the previous Neander build.
- **k ≥ 2**: `-k 2`.
- **pass^k**: Harbor computes only **pass@k** (`src/harbor/utils/pass_at_k.py`). pass^k means compute it ourselves from `results.json` **(inference: `metric.py` receives only a rewards JSONL)**.
- **Blinded judge from another vendor**: a rewardkit judge with any LiteLLM model string (`docs-mintlify/rewardkit/judge-criteria.mdx`).
- **Deterministic first**: Playwright, then the judge.
- **Adherence from transcripts**: `harbor analyze --rubric`, or declare `/logs/agent/trajectory.json` as an artifact.
- **Preregistration**: Harbor has nothing for it. Commit the job config and hypothesis to the spec repo before the run.

## 6. Risks and gaps

- **Python-centric host**: the CLI, agent adapters and metrics are Python, so our bridge is a Python island in a TypeScript/Effect org.
- **macOS**: a local runtime is needed (Docker Desktop, OrbStack or `apple-container`). arm64 versus amd64 image drift is a risk. Next.js and Playwright are heavy; run concurrency on Daytona or Modal.
- **Cost**: tokens × tasks × agents × k, plus a judge call per trial, plus sandbox minutes.
- **Cloudflare-hosted agent**:
  - There is no Cloudflare sandbox provider.
  - The bridge must keep a long-lived connection from the Harbor host to a Durable Object for the length of the agent timeout.
  - ASP is only a draft.
  - Harbor's simulated-user and ACP features don't support custom targets.
- **Churn**: renames between 0.x versions, so pin the version and lock the job config.

## 7. Agreed scope after round 4 (supersedes the bridge in sections 4 and 5)

Astra's objection ([astra-round4.md](astra-round4.md)) holds, and I agree with the scope below ([fable-round4.md](fable-round4.md)). Nothing here has been run.

**Why the bridge is dropped.** A `NeanderBridgeAgent` that turns device frames into Harbor `exec` calls would itself decide redelivery, journal durability and child ownership. Those are the daemon's hardest jobs, and the spike duplicated a write in 10/10 crash-after-effect trials (`spikes/latency/RESULTS.md`, T6 B2). A run through the bridge would grade the bridge.

**What Harbor owns.**
1. *Frozen build-agent tasks.* Build-agent configurations run on pinned app-repo snapshots, with the target spec tests as the verifier.
2. *Independent grading* for both kinds of eval.
3. *Provisioning* for product evals: the container, the seeded starter, resource and network limits.

**What Harbor does not own: tool execution in product evals.** Neander's real daemon runs inside the task container and dials the staging Worker. The task sets `network_mode = "allowlist"` with the staging host in `allowed_hosts` (`docs-mintlify/tasks/configuration.mdx:32,51-52`), in place of `no-network`. Scripted provider transcripts and disconnect cases (lost receipt, daemon kill) run against that same daemon alongside the open-ended tasks.

**The verifier drives a service, not a rebuilt tree.**
- Set `verifier.environment_mode = "separate"` explicitly. Omitting the verifier settings selects shared mode (`docs-mintlify/tasks/separate-verifier.mdx:5-9`).
- Do not build or start candidate code next to the private tests. Artifact sanitization clears setuid bits and escaping symlinks, but the candidate's build scripts still execute. Run the app as an isolated service, and have a private verifier drive it with Playwright over one scoped connection.
- Test images, rewards and detailed verifier logs stay unreadable to candidates and staging sessions. Maintainers get a minimized public reproduction.

**Limits to state with every result.**
- A Linux container does not exercise the macOS Seatbelt profile. Harbor product evals say nothing about the sandbox; the escape tests do.
- If any result is ever produced through a bridge or other stand-in executor, label it "artifact quality only".
- Whether Harbor's allowlist mode holds on the chosen sandbox provider is unverified.

**First check (Astra's, adopted).** Grade one known-good and one known-bad search artifact three times each, with a private canary and deterministic Playwright assertions: all six grades must match, and the candidate must not be able to read the canary. Replay one scripted lost-receipt turn through the real daemon and check launch count, receipts and file contents. Before scaling, set a budget for sandbox minutes and tokens, count infrastructure failures separately from agent failures, and keep first attempts.
