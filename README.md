<a id="readme-top"></a>

# T3 workflows

**Executable, repository-agnostic software-engineering procedures for [T3 Code](https://t3.codes).**

A workflow here is a TypeScript program the T3 Code server runs durably. T3 owns scheduling,
retries, persistence and agent sessions; this repository owns the procedures. There is no custom
workflow engine, no orchestration framework and no prompt-only automation.

> **Personal collection.** These are my personal T3 workflows, used in my own development
> workflow. They are not a supported product or a general-purpose platform. They are inspired by
> Matt Pocock's engineering approach and use his
> [engineering skills](https://github.com/mattpocock/skills), especially `diagnosing-bugs` and
> `tdd`. The overall approach is inspired by
> [this r/DeepSeek post](https://www.reddit.com/r/DeepSeek/comments/1xg0ymi/you_guys_asked_about_my_dsv41_flash_1017_orca/):
> *"You guys asked about my DSV4.1 Flash 1017 + Orca setup. Here's exactly how I'm getting so much
> done for so cheap."*

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<details>
  <summary>Table of Contents</summary>
  <ol>
    <li><a href="#why-this-exists">Why this exists</a></li>
    <li><a href="#what-is-in-the-box">What is in the box</a></li>
    <li><a href="#workflow-graphs">Workflow graphs</a>
      <ul>
        <li><a href="#codebase-analysis-graph">codebase-analysis</a></li>
        <li><a href="#pr-delivery-graph">pr-delivery</a></li>
        <li><a href="#progress-and-stagnation">Progress and stagnation</a></li>
      </ul>
    </li>
    <li><a href="#architecture">Architecture</a></li>
    <li><a href="#repository-layout">Repository layout</a></li>
    <li><a href="#getting-started">Getting started</a>
      <ul>
        <li><a href="#prerequisites">Prerequisites</a></li>
        <li><a href="#connect-the-repository-to-t3">Connect the repository to T3</a></li>
        <li><a href="#start-a-run">Start a run</a></li>
      </ul>
    </li>
    <li><a href="#workflows">Workflows</a>
      <ul>
        <li><a href="#codebase-analysis">codebase-analysis</a></li>
        <li><a href="#pr-delivery">pr-delivery</a></li>
      </ul>
    </li>
    <li><a href="#development">Development</a></li>
    <li><a href="#safety-model">Safety model</a></li>
    <li><a href="#validation-status">Validation status</a></li>
    <li><a href="#limitations">Limitations</a></li>
    <li><a href="#documentation">Documentation</a></li>
    <li><a href="#contributing">Contributing</a></li>
    <li><a href="#acknowledgments">Acknowledgments</a></li>
  </ol>
</details>

## Why this exists

Procedural prompts depend on an agent remembering and following instructions across a long session.
A workflow moves the procedure into code:

- stages are explicit and ordered;
- data passed between stages is typed and validated;
- side effects are journaled, so a restart resumes instead of repeating blindly;
- a failed stage pauses the run instead of losing the work before it;
- model choice is configuration, not a hardcoded provider decision.

The result is automation that can be inspected, tested and replayed like software.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## What is in the box

| Workflow | Purpose | Models | Writes |
| --- | --- | --- | --- |
| [`codebase-analysis`](workflows/codebase-analysis.ts) | Read-only investigation that passes structured evidence from one model to another. | DeepSeek → GPT | No |
| [`pr-delivery`](workflows/pr-delivery.ts) | CircleCI-driven pull-request delivery: corrections, progress detection, merge gate and post-merge finalization. | DeepSeek, optional GPT | Yes, only in an isolated worktree |

Both workflows accept the target project as payload. Repository and branch come from the input;
model ids are configuration data, not branching logic.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Workflow graphs

The diagrams describe the implemented control flow. Every step is journaled by T3; completed steps
return their stored value when a run replays after a restart or a durable wait.

### codebase-analysis graph

```mermaid
flowchart LR
  A[Start: project + question] --> B[Explore<br/>DeepSeek via OpenCode<br/>read-only]
  B --> C[Structured findings<br/>summary, files, evidence, uncertainty]
  C --> D[Analyze<br/>GPT via Codex<br/>read-only verification]
  D --> E[Assessment<br/>claims, risks, recommendations]
  E --> F[Report step<br/>deterministic assembly]
  F --> G[Typed result]
```

Both agent steps use `interactionMode: "plan"` and an explicit read-only brief. The workflow never
writes to the target repository.

### pr-delivery graph

```mermaid
flowchart TD
  A[Start: project, repository, PR number] --> B[Acquire version-independent PR lease]
  B -->|held or expired| BLOCK1[Blocked:<br/>lock-held / manual release]
  B --> C[Read PR, base, head, issues, merge state]
  C -->|closed, fork or unreadable| BLOCK2[Blocked]
  C --> D[Prepare isolated worktree<br/>repo identity, clean, exact head]
  D --> E[Resolve skills + load attempt memory]
  E --> F[Inspect CircleCI at the exact head]
  F -->|pending / none / unknown| W[Wait with durable sleep]
  W --> F
  F -->|infrastructure failure| IR[Retry CircleCI workflow]
  IR -->|retry failed| BLOCK3[Blocked:<br/>infrastructure]
  IR -->|rerun requested| F
  F -->|failing| G[Classify against last verified attempt]
  G --> H{Stagnation or configured regression?}
  H -->|yes, once per episode| GPT[Optional GPT diagnosis<br/>fresh, read-only]
  H -->|no| DS[Fresh DeepSeek correction]
  GPT --> DS
  DS --> I[Attempt diff<br/>tracked, untracked, deleted]
  I -->|no actual change| N[Record no-change attempt]
  N --> BUDGET{Correction budget?}
  BUDGET -->|remaining| F
  BUDGET -->|exhausted| BLOCK4[Budget exhausted]
  I -->|change| J[Record pending attempt]
  J --> K[Commit + push deterministically]
  K --> F
  G -->|resolved| L[Persist resolved observation]
  F -->|passing| L
  L --> M[Revalidate the complete merge gate]
  M -->|blockers| BLOCK5[Blocked with exact blockers]
  M -->|merge disabled| READY[Return ready]
  M -->|authorized and clean| O[gh pr merge<br/>--match-head-commit]
  O --> P[Confirm MERGED + merge commit + merge time]
  P --> Q[Wait for CircleCI on the merge commit]
  Q --> R[Reconcile issues<br/>idempotent comments]
  R --> S[Safe cleanup<br/>owned, clean, integrated]
  S --> T[Result:<br/>merged-validated / merged-ci-failed / merged-unverified]
```

`pr-delivery` never merges unless `merge.authorized` is `true`. The exact-head guard is passed to
`gh pr merge`; a successful exit code alone is not enough, the resulting PR state is re-read.

### Progress and stagnation

```mermaid
stateDiagram-v2
  [*] --> Baseline
  Baseline --> Resolved: authoritative CircleCI passed
  Baseline --> Failing: code failure
  Failing --> Progress: prior failures disappear
  Failing --> NoProgress: same failure identities persist
  Failing --> Regression: a previously passing check or test now fails
  Failing --> Inconclusive: pending, missing, skipped, stale or disjoint evidence
  Failing --> Infrastructure: execution failure, not code
  Progress --> [*]: stagnation reset
  NoProgress --> [*]: stagnation +1 for a meaningful correction
  Regression --> [*]: stagnation reset; optional immediate diagnosis
  Inconclusive --> [*]: no stagnation; bounded by the inconclusive budget
  Infrastructure --> [*]: CI retry; not a correction attempt
```

When reliable test logs exist, identity is `file::test name`; otherwise comparison falls back to
check-level identities. Two consecutive meaningful corrections without observable progress reach the
default stagnation threshold and trigger one diagnosis request per episode. No-change attempts,
infrastructure retries and provider-availability failures do not increment the stagnation counter.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Architecture

| Layer | Responsibility |
| --- | --- |
| **T3 Workflow Engine** | Executes the body, journals every named primitive, replays after a wake or restart, pauses failed runs. |
| **Deterministic steps** | Git, GitHub, CircleCI, filesystem inspection, report assembly, merge gating, cleanup. No model involved. |
| **Agent steps** | Ordinary T3 threads with a self-contained brief and an optional structured return schema. Every invocation starts a fresh session. |
| **Model policy** | `{ instanceId, model, options? }` supplied as data. Callers can override it per run. |
| **Persistent memory** | `T3.store` key-value records namespaced by repository and PR. No external database, RAG system or custom memory service. |
| **Strategic orchestrator** | Outside this repository for now. Chooses which PRs/issues to work on; workflows stay independent of any one project. |

Agent steps never continue an earlier thread in `pr-delivery`. The workflow owns memory, and each
correction receives a compact representation of the attempt history instead of a transcript.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Repository layout

```text
workflows/                    T3 workflow definitions (loaded by T3)
  codebase-analysis.ts        read-only DeepSeek -> GPT investigation
  pr-delivery.ts              CircleCI-driven PR delivery (version 2)
  pr-delivery/
    logic.ts                  pure progress, merge-gate and cleanup decisions
    git.ts                    async Git/process integration
tests/
  pr-delivery.test.ts         Node tests for the pure logic and Git boundaries
archive/                      definitions and history T3 must not load
docs/
  pr-delivery.md              inputs, memory, policy, limitations
  t3-workflow-api.md          verified notes for the installed T3 build
AGENTS.md                     rules for agents changing this repository
```

Only top-level `.ts` files under `workflows/` are loaded as definitions. Subfolders are helpers;
dot-files and folders are ignored by the loader.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Getting started

### Prerequisites

- **T3 Code** with **Settings → Labs → Workflows** enabled.
- The **`t3` CLI** installed by T3 Code.
- **Provider instances** enabled for the models a workflow uses:
  - `codebase-analysis` defaults to `opencode` (DeepSeek) and `codex` (GPT);
  - `pr-delivery` requires a correction model, for example `opencode`.
- **A registered T3 project** for the target repository. Agent steps accept a project id or an
  absolute folder, but a local folder must already be registered.
- For `pr-delivery`: an authenticated **`gh`** CLI and CircleCI access (`CIRCLE_TOKEN` in the
  server environment or `~/.circleci/api-token`).
- **Node 22** for the local tests.

### Connect the repository to T3

T3 watches `~/.t3/workflows` (or `$T3CODE_HOME/workflows`). Make that path a **directory symlink** to
`workflows/` here, so this repository is the only source of truth:

```sh
# only if a real folder already exists
mv ~/.t3/workflows ~/.t3/workflows.pre-repo
ln -s "/absolute/path/to/t3-workflows/workflows" ~/.t3/workflows
```

Restart T3 Code once after creating the link so its watcher binds to the new target. After that,
adding or editing a file under `workflows/` is hot-reloaded. There is no copy, sync script or
background watcher.

A per-file symlink is **not** sufficient: T3 watches the directory, not symlink targets. Moving the
whole watched directory to a symlink makes T3 watch the repository's real files.

Use the same one-time setup on every machine. Files in `archive/` are preserved but never loaded.

### Start a run

```sh
t3 workflow start <name> --input '<json>' --key "<name>/<unique-slug>"
```

`--key` is idempotent across retries and version bumps: the same key returns the same run. Use a new
key for a new question or a new delivery attempt.

```sh
t3 workflow list
t3 workflow show <run-id>
t3 workflow show <run-id> --json
```

`pr-delivery` uses one run per PR attempt. Starting a second run while the first holds the PR lease
returns a structured blocked result instead of touching the same worktree.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Workflows

### codebase-analysis

A minimal, read-only workflow that demonstrates typed communication between two models:

1. **explore** — DeepSeek via OpenCode reads the repository and returns structured findings:
   summary, relevant files, evidence (path, line range, quote), uncertainties.
2. **analyze** — GPT via Codex receives those findings as data, treats them as hypotheses, verifies
   the important claims in the same repository, and returns an assessment.
3. **report** — a deterministic step assembles both results into the workflow's typed return value.

```sh
t3 workflow start codebase-analysis \
  --input '{"project":"/absolute/path/to/repo","question":"How does authentication work?"}' \
  --key "codebase-analysis/auth"
```

Override models per run without changing the body:

```sh
t3 workflow start codebase-analysis \
  --input '{
    "project":"/absolute/path/to/repo",
    "question":"How does authentication work?",
    "models":{
      "explore":{"instanceId":"opencode","model":"opencode-go/deepseek-v4-pro"},
      "analyze":{"instanceId":"codex","model":"gpt-6.1-sol","options":[{"id":"reasoningEffort","value":"high"}]}
    }
  }' \
  --key "codebase-analysis/auth-strong"
```

### pr-delivery

Takes an **existing** pull request to a verified, mergeable state and, when authorized, merges it
and finalizes the delivery.

- **CircleCI is authoritative.** The workflow never runs the target project's test suite locally.
- **Exact head.** CI evidence is read for the current PR head; merge uses `--match-head-commit`.
- **Fresh sessions.** Every correction and diagnosis starts a new T3 thread.
- **Persistent memory.** Attempts, hypotheses, changes, verified CI outcomes and availability
  failures are stored in `T3.store`; history is revalidated against the current head.
- **Deterministic policy.** Progress, stagnation, merge eligibility and cleanup are decided in
  TypeScript, not by a model.
- **Safe by default.** Automatic merging is off unless `merge.authorized` is `true`.

Minimal invocation:

```sh
t3 workflow start pr-delivery \
  --input '{
    "project":"/absolute/path/to/registered/project",
    "worktree":"/absolute/path/to/isolated/worktree",
    "repository":"owner/repo",
    "pullRequest":123,
    "models":{
      "correction":{"instanceId":"opencode","model":"opencode-go/deepseek-v4.1-flash"}
    },
    "verification":{
      "require":["ci/circleci: check"],
      "branchProtection":"none",
      "reviewsRequired":false
    },
    "merge":{"authorized":false}
  }' \
  --key "pr-delivery/owner-repo-123-20261128"
```

`verification.require` names the CircleCI checks that must execute and pass. `branchProtection:
"none"` plus `reviewsRequired` is the explicit policy for repositories whose protection API is not
available, such as free private repositories. Without that policy, unknown requirements block merge
eligibility instead of being treated as absent.

Full inputs, memory keys, merge gates, failure classification, cleanup rules and limitations are in
[`docs/pr-delivery.md`](docs/pr-delivery.md).

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Development

Run the local decision tests:

```sh
node --test --experimental-strip-types tests/pr-delivery.test.ts
```

The tests use temporary disposable Git repositories for diff, fingerprint, worktree-identity and
commit/push recovery checks. They never run a target project's test suite.

Rules for changing a workflow:

- Read [`AGENTS.md`](AGENTS.md) and [`docs/t3-workflow-api.md`](docs/t3-workflow-api.md) first.
- Keep the procedure in TypeScript and model policy in data.
- Use T3 primitives; do not add an orchestration layer.
- Never import from `effect`; `T3`, `Effect`, `Schema`, `Option`, `Duration` and `Schedule` are globals.
- Only erasable TypeScript: no `enum`, `namespace` or parameter properties.
- Put I/O, clock reads, randomness and store/API reads inside `step` or `onEnd`.
- Keep primitive names unique within a run; loops need distinct names.
- Bump `version` when changing a body that has unfinished runs, and keep the old version until those
  runs end.
- Accept the target project as payload; never hardcode a repository, branch or model id.

`pr-delivery` is the current production-oriented workflow. Version 1 was retired after its last run
ended blocked with no active, paused or awaiting-recovery run; its final state is preserved in
[`archive/pr-delivery-v1-history.json`](archive/pr-delivery-v1-history.json). Version 2 keeps the
journal-compatible version number.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Safety model

`pr-delivery` is designed to fail closed:

- **One owner per PR.** A version-independent `T3.store` lease blocks concurrent runs. An expired
  lease is never taken over automatically; it returns an explicit manual-recovery blocker.
- **No silent overwrite.** The worktree must belong to the expected repository, be clean and be at
  the exact PR head. A caller-owned worktree is preserved.
- **No deadlock by CLI.** Server-callback CLI operations such as `t3 project add` run asynchronously;
  synchronous process calls are not used in the workflow path.
- **No forced merge.** No `--admin`, no force-push, no protection bypass. A successful CLI exit is
  verified against the actual PR state and merge commit.
- **No false success.** Missing, pending, skipped, neutral, cancelled, stale or unreadable CI
  evidence never counts as a pass.
- **No unsafe cleanup.** Cleanup removes only a clean, workflow-owned, integrated worktree whose
  remote branch has not advanced. Caller-owned worktrees require explicit authorization.
- **No post-merge side effects.** The workflow does not deploy, migrate, publish, regenerate reports
  or update roadmaps.

A merged PR is not reported as fully validated unless CircleCI passes on the **merge commit**.
Post-merge CI failure or an unverifiable integrated commit is reported explicitly.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Validation status

Validated against T3 Code `v0.1.14-nightly.20261128.5385`:

- **Discovery and hot reload:** a new file under `workflows/` became a startable workflow; deleting
  it removed it; title edits were visible without re-linking.
- **`codebase-analysis`:** a full DeepSeek → GPT → report run completed with a schema-valid result.
- **`pr-delivery` decision logic:** 21 local tests pass, including CircleCI authority, merge-gate
  failures, attempt diffs, partial test resolution, lock ownership, cleanup and commit/push recovery.
- **`pr-delivery` finalization:** post-merge CircleCI verification completed on merged PRs,
  including two concurrent finalization runs against different PRs while the server stayed
  responsive.
- **`pr-delivery` correction loop:** exercised by deterministic tests but not yet by a live failing
  PR with an agent-produced correction. Do not treat the loop as production-validated until that run
  exists.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Limitations

- **GitHub only** for issue/PR integration (`gh`); **CircleCI only** as the authoritative CI.
- **Fork PRs are blocked.** The workflow pushes the head branch to `origin`, which is correct only
  for same-repository branches.
- **Skill loading is agent-reported.** T3 exposes no provider skill event. Skill availability is
  verified on disk; whether the provider loaded it is recorded as `reported`, not `verified`.
- **TDD red-to-green is partial.** Existing failing CI tests are verified red evidence; a separate
  test-only commit followed by a fresh green session is not automated yet.
- **Branch protection may be unavailable.** Callers must state `branchProtection` and
  `reviewsRequired` when GitHub cannot expose them; otherwise merge eligibility stays blocked.
- **Cleanup does not remove temporary T3 project registrations.** It removes the worktree and local
  branch only.
- **Runs advance only while the T3 server that started them is alive.** A paused run waits for an
  operator; a cancelled run cannot resume.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Documentation

- [`docs/pr-delivery.md`](docs/pr-delivery.md) — inputs, memory structure, decision policy, merge
  gates and limitations.
- [`docs/t3-workflow-api.md`](docs/t3-workflow-api.md) — API notes verified against the installed T3
  build, including persistence, concurrency, agent behavior and version-specific findings.
- [`AGENTS.md`](AGENTS.md) — repository rules for agents and contributors.
- [`archive/README.md`](archive/README.md) — preserved definitions and retired history.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Contributing

This repository is intentionally small. Add a workflow only for a concrete need, keep it
composable, and do not pre-build speculative workflows.

1. Read the existing workflow and `docs/t3-workflow-api.md`.
2. Write the procedure as a T3 workflow; keep model policy in payload data.
3. Add deterministic tests for the decision surface, using temporary repositories where Git is
   involved.
4. Run a real T3 run against a safe target and record what was actually validated.

Do not add a generic plugin architecture, dependency-injection framework, event bus, custom
scheduler or workflow abstraction layer.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Acknowledgments

- [T3 Code](https://t3.codes) and its durable workflow engine.
- The README structure is adapted from
  [othneildrew/Best-README-Template](https://github.com/othneildrew/Best-README-Template) (MIT).
- Matt Pocock's engineering skills, used inside agent steps for diagnosis and test-driven work:
  [`diagnosing-bugs`](https://github.com/mattpocock/skills) and `tdd`.
- The r/DeepSeek post
  [*"You guys asked about my DSV4.1 Flash 1017 + Orca setup"*](https://www.reddit.com/r/DeepSeek/comments/1xg0ymi/you_guys_asked_about_my_dsv41_flash_1017_orca/)
  for the approach that inspired this collection.

<p align="right">(<a href="#readme-top">back to top</a>)</p>
