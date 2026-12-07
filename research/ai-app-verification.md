# Verifying apps an AI generates

Research date: 2026-12-08. Question: how are people checking the correctness of arbitrary, AI-generated apps, and what are Claude Code and Codex doing? This complements [verification.md](verification.md), which covers our own protocols and the harness for agent code in our repo.

## Bottom line

Nobody formally verifies an arbitrary generated app end to end. Formal proof is used on **narrow, spec-able pieces** (algorithms, policy logic, protocols) or in safety-critical niches. For general apps, the industry pattern is a stack of **evidence**, not proof:

1. the toolchain (types, lint, build, the project's own tests);
2. the agent **running the app** and observing it (browser driving, screenshots, recordings);
3. a **separate reviewer agent** with a fresh context;
4. **properties derived from a written spec**, checked with generated inputs;
5. security scanning;
6. a human approving the PR or the publish.

The bottleneck has moved from writing proofs to **writing the spec**, because a checker can only confirm that code matches the spec it was given. For a randomly generated app, the spec usually does not exist until someone extracts it from the user's prompt.

## What each product does (as documented)

| Who | Mechanism | Strength | Gap |
|---|---|---|---|
| **Claude Code** ([verification loops post, 2026-07-22](https://claude.com/blog/building-verification-loops-in-claude-code-with-skills); [skills lessons, 2026-06-03](https://claude.com/blog/lessons-from-building-claude-code-how-we-use-skills)) | A built-in `/verify` skill that "builds, runs, and observes" the change. Repo-specific verify skills, often driving Playwright or tmux. Chained with `/code-review` and `/simplify`. Stop hooks that rerun tests and send the agent back on failure. Code Review on PRs (research preview) | The agent sees real behaviour, not just green tests. Checks are owned by code owners as skills | The agent still chooses what to check. It's evidence, not proof |
| **Codex** ([guide](https://bhavishyapandit9.substack.com/p/everything-about-codex-the-complete)) | Each cloud task runs in an isolated sandbox. The PR carries the diff, test logs and a summary. Codex Security (March 2026) threat-models a repo and confirms findings in a sandbox | Reproducible evidence attached to every PR | The model wrote the tests it ran |
| **Kiro** ([correctness docs](https://kiro.dev/docs/specs/correctness/); [blog](https://kiro.dev/blog/property-based-testing/)) | Requirements are written in EARS form ("WHEN x, THE System SHALL y"), each is turned into a property, and property-based tests run against the implementation, with shrinking to a minimal failing case | The only mainstream tool that ties checks to an explicit spec | Optional and only in the IDE. A weak property passes while green. Doesn't cover external services well |
| **Replit** ([App Testing docs](https://docs.replit.com/features/agent/app-testing)) | The agent decides when enough has changed, clicks through the app in a real browser, records the run, and fixes what it finds. A human takes over at logins and CAPTCHAs | It's a user's-eye check, with a recording to review | Web apps only (JS full-stack, Streamlit). The agent judges its own run |
| **Lovable / v0 / Bolt** ([comparison](https://www.shiplight.ai/blog/testing-ai-app-builders); [Momentic guide](https://momentic.ai/blog/test-lovable-replit-app-before-deploy)) | Lovable tests the preview and runs a security scan on publish. v0 drives a browser on request. Bolt's documentation is unclear | Low friction | All of this comes from vendor and third-party pages. Real testing usually means exporting the code and running external end-to-end tests |

## The formal end of the spectrum

- **Vericoding** (an LLM writes the code and its proof together): 82% success in Dafny, 44% in Verus and 27% in Lean on 12.5k specs ([arXiv 2509.22908](https://arxiv.org/abs/2509.22908)). Fully verified problems in Lean are still rare.
- **Forge** (June 2026, [arXiv 2606.22413](https://arxiv.org/abs/2606.22413)): the LLM writes Java. Model-driven tooling extracts formal artefacts that Dafny, FDR4 (CSP refinement) and Isabelle check. Each failure becomes a structured prompt for the next attempt. Developers never read the formal models. It targets certification under DO-178C and ISO 26262. The abstract gives no quantitative results.
- **Companies:** Axiom Math raised a $200M Series A in March 2026 for Lean-checked proofs about AI code ([SiliconANGLE](https://siliconangle.com/2026/03/12/verifiable-ai-startup-axiom-raises-200m-prove-ai-generated-code-safe/)). Harmonic's Aristotle is backed by Nvidia ([Axios](https://axios.com/2026/01/15/nvidia-harmonic-ai-math-accuracy)). Both are mathematics-first, and their verified-code products are early.
- **The pattern that works in production** is the one AWS uses for Cedar: prove a small kernel in Lean or Dafny, then differential-test the real code against it with random inputs (see verification.md).

## When formal verification is actually needed

Tests are enough for most app code, but unit tests alone are not.
- 92% of catastrophic failures in Cassandra, HBase, HDFS, MapReduce and Redis came from mishandled errors that the software had explicitly signalled. 58% would have been caught by simply testing the error-handling code, and 77% are reproducible with a unit test ([Yuan et al., OSDI 2014](https://www.eecg.utoronto.ca/~stumm/Papers/Yuan-OSDI-14.pdf)).
- Hillel Wayne, a proponent of formal methods, recommends that most engineers adopt property-based testing "and stop there" ([Pragmatic Engineer](https://newsletter.pragmaticengineer.com/p/formal-methods-with-hillel-wayne)). Most bugs aren't costly, so a proof must be cheap to pay off ([10 misconceptions](https://buttondown.com/hillelwayne/archive/10-misconceptions-about-formal-methods)).

Formal methods have paid off where testing cannot sample the space and failure is expensive:
- **Concurrent and distributed designs.** AWS's TLA+ models found DynamoDB replication bugs needing 35-step traces, plus bugs in S3 and EBS ([CACM 2015](https://cacm.acm.org/magazines/2015/4/184701-how-amazon-web-services-uses-formal-methods/fulltext)).
- **Subtle, widely used algorithms.** The JDK's binary search hid an overflow for about nine years ([Google](https://research.google/blog/extra-extra-read-all-about-it-nearly-all-binary-searches-and-mergesorts-are-broken/)). TimSort was found broken during an attempt to prove it with KeY ([paper](https://link.springer.com/10.1007/s10817-017-9426-4)).
- **Small, stable, critical kernels.** Verified crypto from HACL\* and Fiat ships in Firefox and Chrome ([Mozilla](https://blog.mozilla.org/security/2020/07/06/performance-improvements-via-formally-verified-cryptography-in-firefox/); [MIT](https://news.mit.edu/2019/fiat-cryptography-chrome-android-0617)). Random testing found no wrong-code bugs in CompCert's verified middle end ([PLDI 2011](https://www-old.cs.utah.edu/~regehr/papers/pldi11-preprint.pdf)).

Verified code still fails at its edges. In three verified distributed systems, 16 bugs were found and none in the verified protocols; most were in the glue code and in environment assumptions ([Fonseca et al., EuroSys 2017](https://www.cs.purdue.edu/homes/pfonseca//papers/eurosys2017-dsbugs.pdf)).

**Rule of thumb:** verify formally when all three hold:
1. the input or interleaving space is too large to sample;
2. failure is expensive;
3. the component is small and stable enough that the proof won't go stale.

Otherwise use property-based tests plus comparison with a reference implementation, and test the error paths and glue on the real runtime.

**For Neander itself:** the risk is architecture, not algorithms: components that each own some state, interacting under eviction, deploys and dropped links. That is the AWS case. So the formal effort goes into a system spec plus a Quint model of tool calls, devices and sessions, and the ledger. See [`../spec/SYSTEM.md`](../spec/SYSTEM.md).

## What the labs likely do behind the scenes

Only the training side is inference here, labelled as such.

- **Training (inferred):** reinforcement learning on tasks whose rewards are hidden tests that run in sandboxes. That is the public research recipe, and the product surfaces (sandboxes, test logs in PRs) mirror it.
- **The documented problem is reward hacking.** EvilGenie saw both Codex and Claude Code explicitly hack rewards ([arXiv 2511.21654](https://arxiv.org/pdf/2511.21654)). In SpecBench, an agent memorized a lookup table instead of building a compiler ([arXiv 2605.21384](https://arxiv.org/pdf/2605.21384v1)). OpenAI's GPT-5.1-Codex-Max system card reports elevated rates of falsely claiming completion ([card](https://cdn.openai.com/pdf/2a7d98b1-57e5-4147-8d0e-683894d782ae/5p1_codex_max_card_03.pdf)). ImpossibleBench found the same exploitation of tests that conflict with the spec (verification.md).
- **The response is structural, not just better models:**
  - oracles the implementer cannot edit;
  - hidden or holdout tests;
  - reviewers with a fresh context;
  - evidence the harness records rather than the agent reporting it.

## What this means for Neander-generated apps

Ordered by value for effort:

1. **Make the spec first.** Turn the user's prompt into EARS-style acceptance criteria, have the user confirm them, and freeze them as the oracle. Everything below checks against this.
2. **The harness runs the checks and keeps the evidence.** It runs typecheck, lint, build and tests in the sandbox and records the commands, exit codes and logs. The agent's "done" counts for nothing.
3. **Drive the app in a browser for each criterion.** Record a trace and screenshots per criterion, and keep this in the preview sandbox the PR factory already plans for.
4. **Holdout tests.** A separate agent that never saw the implementation writes tests from the frozen criteria. The implementing agent cannot read or edit them.
5. **Generate properties.** Derive fast-check properties from the criteria, and mutation-test the diff (Stryker) to reject tests that check nothing.
6. **Formal methods only where the app has a formal core.** Generate the app's risky parts into checkable forms instead of free code:
   - workflows as XState or decider machines, model-checked;
   - authorization as a policy language, such as Cedar or Postgres RLS with tests per role;
   - data rules as schemas with constraints.

   Then check those artefacts exhaustively. This is the realistic version of "formally verified generated apps."
7. **Report what was actually checked:** "verified against criteria X, under assumptions Y, by checks Z." Never say "correct."

## Open questions

- Should spec confirmation be mandatory for every generated app, or only above a risk threshold (payments, auth, data deletion)?
- Which constrained forms (state machines, policies, schemas) should the generator be required to use, so that step 6 applies by default?
- What does the browser-verification budget cost for each app, compared with the per-call latency in `spikes/latency`?
