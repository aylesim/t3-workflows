<a id="readme-top"></a>

# T3 workflows

[![T3 Code workflows](https://img.shields.io/badge/T3_Code-durable_workflows-8b5cf6?style=flat-square)](https://t3.codes)
[![TypeScript](https://img.shields.io/badge/TypeScript-workflows-3178c6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Workflow count](https://img.shields.io/badge/workflows-4-22c55e?style=flat-square)](#what-is-in-the-box)
[![GitHub stars](https://img.shields.io/github/stars/aylesim/t3-workflows?style=flat-square&logo=github)](https://github.com/aylesim/t3-workflows/stargazers)

A personal collection of executable software engineering workflows for T3 Code.

Instead of asking AI agents to remember complex procedural instructions, these workflows encode the procedure in TypeScript and delegate only the tasks that require intelligence to language models.

Designed around four principles:

- **Deterministic orchestration:** code controls the procedure, not the model.
- **Cost-efficient execution:** inexpensive models handle routine work; frontier models intervene when necessary.
- **Persistent memory, fresh sessions:** agents retain relevant knowledge without accumulating conversation history.
- **Evidence-driven decisions:** progress is measured through independently verified results.

Built on T3's native durable workflow engine and inspired by Matt Pocock's engineering methodology.

No custom orchestration engine. No external memory service. No prompt-only automation.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<details>
  <summary>Table of Contents</summary>
  <ol>
    <li><a href="#why-this-exists">Why this exists</a></li>
    <li><a href="#what-is-in-the-box">What is in the box</a></li>
    <li><a href="#workflow-graphs">Workflow graphs</a>
      <ul>
        <li><a href="#codebase-analysis-graph">codebase-analysis</a></li>
        <li><a href="#issue-assess-graph">issue-assess</a></li>
        <li><a href="#issue-decompose-graph">issue-decompose</a></li>
        <li><a href="#issue-implement-graph">issue-implement</a></li>
        <li><a href="#pr-prepare-at-a-glance">pr-prepare</a></li>
        <li><a href="#pr-merge-graph">pr-merge</a></li>
        <li><a href="#pr-delivery-composition">pr-delivery</a></li>
        <li><a href="#progress-and-stagnation">Progress and stagnation</a></li>
      </ul>
    </li>
    <li><a href="#architecture">Architecture</a></li>
    <li><a href="#model-configuration">Model configuration</a></li>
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
        <li><a href="#issue-assess">issue-assess</a></li>
        <li><a href="#issue-decompose">issue-decompose</a></li>
        <li><a href="#issue-implement">issue-implement</a></li>
        <li><a href="#pr-prepare">pr-prepare</a></li>
        <li><a href="#pr-merge">pr-merge</a></li>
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
| [`codebase-analysis`](workflows/codebase-analysis.ts) | Read-only investigation that passes structured evidence from one model to another. | primary → strong | No |
| [`issue-assess`](workflows/issue-assess-v9.ts) | Read-only assessment of issue readiness, relevance, dependencies, granularity and criterion-level completion. | primary + strong | No |
| [`issue-decompose`](workflows/issue-decompose.ts) | Turn an oversized issue into validated, native GitHub sub-issues with dependency edges. | primary + strong | GitHub issues |
| [`issue-implement`](workflows/issue-implement.ts) | Implement one assessed issue as a TDD procedure and leave a remotely verified PR ready for review. Never merges. | primary, strong only on escalation | Branch, worktree, draft PR |
| [`pr-prepare`](workflows/pr-delivery.ts) | Bring a PR to a verified, merge-ready state. Never merges. | primary + strong | Worktree only |
| [`pr-merge`](workflows/pr-delivery.ts) | Deterministically merge a ready PR and verify the integrated commit. No model. | None | GitHub |
| [`pr-delivery`](workflows/pr-delivery.ts) | Thin composition: `pr-prepare` then `pr-merge`. | primary + strong | Via children |

All workflows accept the target project as payload. Repository and branch come from the input;
model profiles come from one shared configuration file, and per-run overrides stay data, not
branching logic. Starting `pr-merge` or `pr-delivery` is the authorization to merge; there is no
separate merge flag.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Workflow graphs

The diagrams describe the implemented control flow. Every step is journaled by T3; completed steps
return their stored value when a run replays after a restart or a durable wait.
Purple marks model work, amber marks waits and retries, green marks verified success, and red marks
blockers or regressions. Graphite cards represent deterministic workflow steps.

### codebase-analysis graph

```mermaid
%%{init: {"theme":"base","themeVariables":{"fontFamily":"Inter, ui-sans-serif, system-ui, sans-serif","fontSize":"15px","background":"#171717","primaryColor":"#202020","primaryTextColor":"#f5f5f5","primaryBorderColor":"#383838","lineColor":"#a3a3a3","secondaryColor":"#202020","tertiaryColor":"#1b1b1b","edgeLabelBackground":"#171717"}}}%%
flowchart TD
  A([Project + question]) --> B[Explore repository<br/><b>primary</b>]
  B --> C[Evidence bundle]
  C --> D[Verify findings<br/><b>strong</b>]
  D --> E[Assessment]
  E --> F[Assemble report]
  F --> G([Typed answer])
  classDef input fill:#1b1b1b,stroke:#383838,color:#f5f5f5,stroke-width:1.5px
  classDef agent fill:#1d1925,stroke:#8b5cf6,color:#e9d5ff,stroke-width:1.5px
  classDef data fill:#171717,stroke:#383838,color:#d4d4d4,stroke-width:1.5px
  classDef output fill:#171c24,stroke:#60a5fa,color:#bfdbfe,stroke-width:1.5px
  class A input
  class B,D agent
  class C,E data
  class F output
  class G output
```

Both agent steps use `interactionMode: "plan"` and an explicit read-only brief. The workflow never
writes to the target repository.

### issue-assess graph

```mermaid
flowchart TD
  S([Start]) --> C[Read issue + repository]
  C --> G[Gather bounded context]
  G --> L[Route labels]
  L -->|wayfinder / wontfix / needs-*| D[Deterministic outcome]
  L -->|ready| A[primary assessment]
  A -->|low confidence| B[strong review]
  A --> O[Typed result]
  B --> O
  D --> O
```

`issue-assess` never writes to GitHub or the repository, never creates a worktree, and never runs
target-project checks.

### issue-decompose graph

```mermaid
flowchart TD
  S([Start]) --> C[Read issue, sub-issues, decisions]
  C --> K{Assessment fresh?}
  K -->|no| A[Invoke issue-assess]
  K -->|yes| G[Guard: Wayfinder / rejects / completed]
  A --> G
  G --> D[primary vertical slices<br/>+ to-tickets method]
  D --> V{Deterministic validation}
  V -->|errors| R[One bounded revision] --> V
  V -->|ok| P[strong review]
  P --> L[Lease + parent revalidation]
  L --> I[Create / reuse sub-issues<br/>native parent + blocked-by]
  I --> X[Verify relationships]
  X --> O([Typed result])
```

`issue-decompose` only proposes in the model step. GitHub mutations are deterministic, journaled and
idempotent. A preview mode runs the full decomposition without publishing.

### issue-implement graph

```mermaid
%%{init: {"theme":"base","themeVariables":{"fontFamily":"Inter, ui-sans-serif, system-ui, sans-serif","fontSize":"15px","background":"#171717","primaryColor":"#202020","primaryTextColor":"#f5f5f5","primaryBorderColor":"#383838","lineColor":"#a3a3a3","secondaryColor":"#202020","tertiaryColor":"#1b1b1b","edgeLabelBackground":"#171717"}}}%%
flowchart TD
  S([Issue + optional assessment]) --> G{Deterministic pre-gate}
  G -->|wayfinder / wontfix / blocked / decomposed| X([Typed blocker])
  G -->|ok| A[issue-assess v8 if stale]
  A --> E{Eligibility}
  E -->|inconclusive / oversized| X
  E -->|ok| L[Issue lease + worktree]
  L --> P[primary planning]
  P --> V{Plan validation}
  V -->|errors| R[One bounded revision] --> V
  V -->|ok| H{Architectural risk}
  H -->|evidence-backed| D[strong diagnosis]
  H -->|routine| T
  D --> T
  T[RED: tests only<br/><b>primary</b>] --> RC[Remote CI on exact commit]
  RC --> RV{Valid RED evidence?}
  RV -->|undiscovered / unexpected / missing| T
  RV -->|already passing| V2[Investigate, record verified]
  RV -->|expected failure| GR[GREEN: implementation<br/><b>primary</b>]
  GR --> GC[Remote CI on exact commit]
  GC -->|passing| N{More groups?}
  GC -->|failure| ST{Progress?}
  ST -->|no, at threshold| SD[strong diagnosis]
  ST -->|correct| GR
  SD --> GR
  N -->|yes| T
  N -->|no| FV[Final verification<br/><b>primary</b>, read-only]
  FV --> FC{Every requirement verified?}
  FC -->|no, within budget| GR
  FC -->|yes| PR([Draft PR marked ready])
  FC -->|mandatory gap remains| IC([Incomplete, draft stays])
  classDef input fill:#1b1b1b,stroke:#383838,color:#f5f5f5,stroke-width:1.5px
  classDef agent fill:#1d1925,stroke:#8b5cf6,color:#e9d5ff,stroke-width:1.5px
  classDef det fill:#171717,stroke:#383838,color:#d4d4d4,stroke-width:1.5px
  classDef wait fill:#211a10,stroke:#f59e0b,color:#fbbf24,stroke-width:1.5px
  classDef ok fill:#102018,stroke:#22c55e,color:#86efac,stroke-width:1.5px
  classDef stop fill:#241414,stroke:#ef4444,color:#fca5a5,stroke-width:1.5px
  class S,PR ok
  class A,P,T,GR,FV,D,SD agent
  class G,E,V,H,RC,RV,GC,ST,N,FC det
  class R,RC,GC wait
  class X,IC stop
```

`issue-implement` is the first workflow that writes code. Ownership is protected by the shared issue
lease, the shared PR lease and a phase marker in the PR body; `pr-prepare` and `pr-merge` refuse a
marked PR until its phase is `ready`. The strong profile is a bounded exception path, never a stage:
an ordinary implementation completes without it.

### pr-prepare at a glance

```mermaid
%%{init: {"theme":"base","themeVariables":{"fontFamily":"Inter, ui-sans-serif, system-ui, sans-serif","fontSize":"15px","background":"#171717","primaryColor":"#202020","primaryTextColor":"#f5f5f5","primaryBorderColor":"#383838","lineColor":"#a3a3a3","secondaryColor":"#202020","tertiaryColor":"#1b1b1b","edgeLabelBackground":"#171717"}}}%%
flowchart TD
  S([Start]) --> I[1 · Initialize]
  I --> C[2 · Check CI]
  C -->|code failure| X[3 · Diagnose + correct]
  X --> C
  C -->|pending| W[Wait for CI] --> C
  C -->|infrastructure failure| T[Retry CI] --> C
  C -->|all checks pass| G[4 · Check merge readiness]
  G --> F[5 · Finalize delivery]
  F --> R([Result])
  classDef start fill:#1b1b1b,stroke:#383838,color:#f5f5f5,stroke-width:1.5px
  classDef verify fill:#1b1b1b,stroke:#383838,color:#f5f5f5,stroke-width:1.5px
  classDef work fill:#1d1925,stroke:#8b5cf6,color:#e9d5ff,stroke-width:1.5px
  classDef wait fill:#211a10,stroke:#f59e0b,color:#fbbf24,stroke-width:1.5px
  classDef finish fill:#102018,stroke:#22c55e,color:#86efac,stroke-width:1.5px
  class S start
  class I,C,G verify
  class X work
  class W,T wait
  class F,R finish
```

| Phase | What happens |
| --- | --- |
| **Initialize** | Acquire the PR lease, read the PR, prepare the worktree, load memory and resolve skills. |
| **Inspect CI** | Read the exact head from GitHub check runs and commit statuses, wait for pending results, retry infrastructure failures through the provider adapter. |
| **Correct** | Classify progress, optionally diagnose, run a fresh primary session, diff and push. |
| **Merge gate** | Revalidate checks, reviews, mergeability, documentation and closing references. |
| **Finalize** | Confirm the merge, verify the merge commit, reconcile issues and clean up safely. |

### pr-prepare correction loop

```mermaid
%%{init: {"theme":"base","themeVariables":{"fontFamily":"Inter, ui-sans-serif, system-ui, sans-serif","fontSize":"15px","background":"#171717","primaryColor":"#202020","primaryTextColor":"#f5f5f5","primaryBorderColor":"#383838","lineColor":"#a3a3a3","secondaryColor":"#202020","tertiaryColor":"#1b1b1b","edgeLabelBackground":"#171717"}}}%%
flowchart TD
  S([New round]) --> I[Check exact PR head in CI]
  I -->|still running| W[Wait for result] --> L((Check again))
  I -->|infrastructure error| R[Retry CI within limit] --> L
  I -->|all required checks pass| M[Continue to merge gate]
  I -->|code failure| C[Compare failures with prior attempts]
  C --> B{Correction budget left?}
  B -->|no| X([Return budget exhausted])
  B -->|yes| Q{Two corrections<br/>without progress?}
  Q -->|yes| G[Ask strong profile for independent diagnosis]
  G --> D[Fresh primary correction session]
  Q -->|no| D
  D --> A[Inspect actual worktree diff]
  A -->|no meaningful change| N[Record unsuccessful attempt] --> L
  A -->|relevant change| P[Commit and push] --> L
  L --> I
  classDef start fill:#1b1b1b,stroke:#383838,color:#f5f5f5,stroke-width:1.5px
  classDef inspect fill:#1b1b1b,stroke:#383838,color:#f5f5f5,stroke-width:1.5px
  classDef wait fill:#211a10,stroke:#f59e0b,color:#fbbf24,stroke-width:1.5px
  classDef agent fill:#1d1925,stroke:#8b5cf6,color:#e9d5ff,stroke-width:1.5px
  classDef change fill:#152019,stroke:#22c55e,color:#bbf7d0,stroke-width:1.5px
  classDef stop fill:#241414,stroke:#ef4444,color:#fca5a5,stroke-width:1.5px
  class S,L start
  class I,C,M inspect
  class W,R wait
  class G,D agent
  class A,P,N change
  class X stop
```

`Wait`, `Retry CI`, `Commit + push` and a no-change attempt all return through the single
**Next round** junction, so the loop has one back edge instead of four crossing arrows.

### pr-merge graph

```mermaid
%%{init: {"theme":"base","themeVariables":{"fontFamily":"Inter, ui-sans-serif, system-ui, sans-serif","fontSize":"15px","background":"#171717","primaryColor":"#202020","primaryTextColor":"#f5f5f5","primaryBorderColor":"#383838","lineColor":"#a3a3a3","secondaryColor":"#202020","tertiaryColor":"#1b1b1b","edgeLabelBackground":"#171717"}}}%%
flowchart TD
  G[Check CI, reviews,<br/>draft state + conflicts] --> B{Any blockers?}
  B -->|yes| X([Blocked])
  B -->|no| V[Recheck current PR head]
  V -->|head changed| X
  V -->|head matches| M[Merge using expected SHA]
  M --> C[Confirm GitHub merged state]
  C --> P[Verify CI on merge commit]
  P --> I[Reconcile issues + safe cleanup]
  I --> D([Report delivery status])
  classDef gate fill:#1b1b1b,stroke:#383838,color:#f5f5f5,stroke-width:1.5px
  classDef decision fill:#1b1b1b,stroke:#383838,color:#f5f5f5,stroke-width:1.5px
  classDef action fill:#1b1b1b,stroke:#383838,color:#f5f5f5,stroke-width:1.5px
  classDef success fill:#102018,stroke:#22c55e,color:#86efac,stroke-width:1.5px
  classDef blocked fill:#241414,stroke:#ef4444,color:#fca5a5,stroke-width:1.5px
  class G,V gate
  class B,A decision
  class M,C,P,I action
  class R,D success
  class X blocked
```

A successful exit code is not enough: the resulting PR state is re-read after the merge.

### pr-delivery composition

```mermaid
flowchart LR
  S([Start]) --> P[pr-prepare]
  P -->|ready| M[pr-merge]
  P -->|blocked| B([Return blockers])
  M --> R([Delivery result])
```

`pr-delivery` acquires no lease of its own: each child acquires and releases the shared PR lease.
`pr-prepare` stops before merge; `pr-merge` revalidates everything from scratch.

### Progress and stagnation

```mermaid
%%{init: {"theme":"base","themeVariables":{"fontFamily":"Inter, ui-sans-serif, system-ui, sans-serif","fontSize":"15px","background":"#171717","primaryColor":"#202020","primaryTextColor":"#f5f5f5","primaryBorderColor":"#383838","lineColor":"#a3a3a3","secondaryColor":"#202020","tertiaryColor":"#1b1b1b","edgeLabelBackground":"#171717"}}}%%
flowchart TD
  A[Baseline CI evidence] -->|all required checks pass| R([Resolved])
  A -->|code failure| F[Compare check identities<br/>and normalized errors]
  A -->|infrastructure failure| X[Retry within CI limit]
  F -->|old failures disappear<br/>with comparable evidence| P[Progress]
  F -->|equivalent failures persist| N[No observable progress]
  F -->|previously passing check fails| G[Regression]
  F -->|evidence is incomplete<br/>or incomparable| I[Inconclusive]
  P --> P1[Reset stagnation count]
  N --> N1[Increase count<br/>strong diagnosis at two]
  G --> G1[Reset count<br/>strong only if policy allows]
  I --> I1[Do not change count<br/>use execution budget]
  X --> X1[Retry CI<br/>no correction attempt]
  classDef resolved fill:#102018,stroke:#22c55e,color:#86efac,stroke-width:1.5px
  classDef progress fill:#171c24,stroke:#60a5fa,color:#bfdbfe,stroke-width:1.5px
  classDef caution fill:#211a10,stroke:#f59e0b,color:#fbbf24,stroke-width:1.5px
  classDef error fill:#241414,stroke:#ef4444,color:#fca5a5,stroke-width:1.5px
  class A,F progress
  class R,P,P1 resolved
  class N,N1,I,I1 caution
  class G,G1,X,X1 error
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
| **Deterministic steps** | Git, GitHub checks/statuses, filesystem inspection, report assembly, merge gating, cleanup. No model involved. |
| **Agent steps** | Ordinary T3 threads with a self-contained brief and an optional structured return schema. Every invocation starts a fresh session. |
| **Model policy** | Two shared profiles in `~/.config/t3-workflows/models.json`. Callers can override any role per run. |
| **Persistent memory** | `T3.store` key-value records namespaced by repository and PR. No external database, RAG system or custom memory service. |
| **Strategic orchestrator** | Outside this repository for now. Chooses which PRs/issues to work on; workflows stay independent of any one project. |

Agent steps never continue an earlier thread in `pr-prepare` or `pr-delivery`. The workflow owns memory, and each
correction receives a compact representation of the attempt history instead of a transcript.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Model configuration

Model selection is centralized. Workflows name only two shared profiles:

| Profile | Used for |
| --- | --- |
| `primary` | Ordinary assessment, decomposition, planning, implementation and correction. |
| `strong` | Complex diagnosis, architectural reasoning, escalation and independent review. |

Personal provider and model choices live **outside the repository**:

```text
~/.config/t3-workflows/models.json
```

Format:

```json
{
  "profiles": {
    "primary": {
      "instanceId": "opencode",
      "model": "<provider>/<routine-model>",
      "fallbacks": [
        { "instanceId": "opencode", "model": "<provider>/<fallback-model>" }
      ]
    },
    "strong": {
      "instanceId": "opencode",
      "model": "<provider>/<strong-model>",
      "options": [{ "id": "reasoningEffort", "value": "medium" }],
      "fallbacks": [
        { "instanceId": "opencode", "model": "<provider>/<fallback-model>" }
      ]
    }
  },
  "workflows": {}
}
```

`instanceId` stays `opencode` (the T3 runtime instance). `model` is OpenCode's `provider/model`
slug. List the models your installation exposes:

```sh
opencode models
opencode models | grep '^commandcode/'
```

To switch a profile, edit that one file. New runs pick it up. Runs already in progress or paused
keep the models they resolved, because resolution happens inside a journaled `models` step. Optional
per-workflow overrides go under `workflows`:

```json
{
  "workflows": {
    "issue-assess": { "stronger": "primary" },
    "pr-prepare": {
      "correction": { "instanceId": "opencode", "model": "<provider>/<model>" }
    }
  }
}
```

Precedence, highest first:

1. explicit invocation override: `payload.models.<role>`
2. workflow-specific configuration: `workflows.<workflow>.<role>`
3. shared profile: `profiles.primary` or `profiles.strong`

### Fallbacks

Each profile and each workflow-specific or invocation override may declare `fallbacks`. They are
tried in order after the primary candidate. The list is finite, so an identical fallback is one
bounded retry, not a loop.

A fallback is attempted only for confirmed provider availability failures: rate limits, exhausted
quotas, model-access or authorization errors, unreachable providers and turns that died before
completing. It is **not** attempted for an agent that produced incorrect code, failed a test, timed
out or returned output that did not match its schema. The raw failure reason is recorded; T3
collapses some provider errors into “the agent’s turn was cut short”, which is treated as a bounded
availability failure.

Read-only agents retry on a fresh session. A mutating agent (for example `pr-prepare` correction)
is retried only when the failed session left the worktree unchanged; if it left changes or moved
HEAD, the workflow blocks and reports `fallback-blocked` so a caller can reconcile before trying
again. The result records every attempted model with its reason and the model that actually ran.

A missing config file, missing profile, unknown workflow or role in the config file, or malformed
model fails the `models` step with the path and the available options. There is no silent fallback
to OpenCode Go or another provider. [`docs/models.example.json`](docs/models.example.json) is a
template: replace the `<provider>/<...>` placeholders with ids printed by `opencode models`. The
real file is never committed.

Continued-thread follow-ups (for example `issue-decompose`’s audit and revision turns) keep the
session that already succeeded. Fallback applies when a fresh agent session starts; a later turn has
no self-contained plan to replay on a different model.

Only workflows listed in the role table are valid keys under `workflows`; an unknown workflow or
role is rejected rather than ignored.

Role mapping is central in [`workflows/models/config.ts`](workflows/models/config.ts):

| Workflow | Roles |
| --- | --- |
| `codebase-analysis` | `explore` → primary, `analyze` → strong |
| `issue-assess` | `assessment` → primary, `stronger` → strong |
| `issue-decompose` | `decomposition` → primary, `assessment` → primary, `stronger` → strong |
| `issue-implement` | `planning` → primary, `tests` → primary, `implementation` → primary, `verification` → primary, `diagnosis` → strong |
| `pr-prepare` | `correction` → primary, `diagnosis` → strong |

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Repository layout

```text
workflows/                    T3 workflow definitions (loaded by T3)
  models/config.ts            shared primary/strong model resolution
  models/agent.ts             bounded fallback runner and failure classification
  codebase-analysis.ts        read-only primary -> strong investigation
  issue-assess-v9.ts          read-only issue readiness assessment (current v9)
  issue-assess-v8.ts          corrected v8 entry retained for issue-implement
  issue-assess/
    definition.ts             shared v8/v9 body, schemas and v7/v8 registration
    definition-v9.ts          fresh-path re-export used by the v9 entry
    assess-v9.ts              pure routing, extraction, dimensions and outcome logic
    assess-v7.ts              compatibility re-export of the pure logic
    context-v9.ts             read-only GitHub/docs context gathering
    context-v7.ts             compatibility re-export of the context gathering
  issue-decompose.ts          oversized issue -> native GitHub sub-issues
  issue-decompose/
    decompose-core-v2.ts      semantic coverage, dependency, label and publication logic
    context-v2.ts             read-only parent/sub-issue/decision/capability context
    github-v2.ts              deterministic creation, intent recovery and relationship mutations
  issue-implement.ts          one assessed issue -> remotely verified pull request
  issue-implement/
    definition.ts             workflow body, schemas and briefs
    plan-core.ts              eligibility, plan validation, RED verdicts, progress, escalation, final coverage
    ownership.ts              shared leases' PR phase marker and delivery isolation
    workspace.ts              worktree, commit/push and pull-request mutations
    context.ts                read-only issue relationship and pull-request context
  pr-delivery.ts              three definitions: pr-prepare, pr-merge, pr-delivery
  pr-delivery/
    engine-logic.ts           pure progress, merge-gate and cleanup decisions
    engine-ci.ts              provider adapters and normalized check observations
    engine-git.ts             async Git/process integration
tests/
  models.test.ts              model profile resolution and precedence tests
  issue-assess.test.ts        issue routing and staleness tests
  issue-decompose.test.ts     semantic coverage, graph, recovery and publication tests
  issue-implement.test.ts     eligibility, plan, TDD, escalation and coverage tests
  pr-delivery.test.ts         Node tests for pure logic and Git boundaries
  pr-delivery.ci.test.ts      provider-neutral verification tests
archive/                      definitions and history T3 must not load
docs/
  models.example.json         template for ~/.config/t3-workflows/models.json
  issue-assess.md             assessment inputs, context, outcomes, limitations
  issue-decompose.md          decomposition contract, validation, publication and recovery
  issue-implement.md          implementation contract, TDD loop, escalation, handoff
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
- **Provider instances** enabled for the models in your configuration file:
  - the `opencode` runtime instance is required by the shared profile examples;
  - `pr-prepare` and `pr-delivery` use the `correction` role from the `primary` profile.
- **A registered T3 project** for the target repository. Agent steps accept a project id or an
  absolute folder, but a local folder must already be registered.
- For `pr-delivery`: an authenticated **`gh`** CLI. GitHub Actions logs and retries use `gh`.
  CircleCI logs and retries additionally need `CIRCLE_TOKEN` in the server environment or
  `~/.circleci/api-token`.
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

`pr-prepare` and `pr-merge` use the shared PR lease. Starting a second run while the first holds it
returns a structured blocked result instead of touching the same worktree. `pr-delivery` acquires
no lease itself; its children do.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Workflows

### codebase-analysis

A minimal, read-only workflow that demonstrates typed communication between two models:

1. **explore** — the `primary` profile reads the repository and returns structured findings:
   summary, relevant files, evidence (path, line range, quote), uncertainties.
2. **analyze** — the `strong` profile receives those findings as data, treats them as hypotheses,
   verifies the important claims in the same repository, and returns an assessment.
3. **report** — a deterministic step assembles both results into the workflow's typed return value.

```sh
t3 workflow start codebase-analysis \
  --input '{"project":"/absolute/path/to/repo","question":"How does authentication work?"}' \
  --key "codebase-analysis/auth"
```

Override models for one run without changing the body or the shared profiles:

```sh
t3 workflow start codebase-analysis \
  --input '{
    "project":"/absolute/path/to/repo",
    "question":"How does authentication work?",
    "models":{
      "explore":{"instanceId":"opencode","model":"<provider>/<model>"},
      "analyze":{"instanceId":"opencode","model":"<provider>/<model>","options":[{"id":"reasoningEffort","value":"medium"}]}
    }
  }' \
  --key "codebase-analysis/auth-strong"
```

### issue-assess

Read-only assessment of whether an issue is sufficiently defined, still relevant, appropriately
sized and ready for an inexpensive coding model. It retrieves the issue, labels, comments, linked
issues, PRs, base commit and a bounded set of repository documentation; extracts acceptance
requirements with configurable multilingual headings; then routes deterministic labels and runs a
fresh `primary` assessment only for `ready`/`ready-for-agent` issues. The `strong` profile reviews
low-confidence or contradictory assessments.

The result keeps six independent dimensions — relevance, requirements, granularity, dependencies,
decomposition and execution eligibility — alongside a compatible top-level outcome. Completion is
judged criterion by criterion; a merged PR, green CI or implementer-written documentation is not
proof that an original requirement was met or that a narrower claim was authorized. Decomposition
slices must record covered requirements, slice dependencies, external blockers, human authorization
and independent implementability.

```sh
t3 workflow start issue-assess \
  --input '{
    "project":"/absolute/path/to/registered/project",
    "repository":"owner/repo",
    "issue":42,
    "requirements":{"acceptanceHeadings":["criteri di accettazione"]},
    "exploration":{"timeoutMinutes":20,"advisoryToolCalls":60}
  }' \
  --key "issue-assess/owner-repo-42-20261128"
```

`models.assessment` and `models.stronger` are optional; when present they override the shared
profiles for this run. The `strong` profile is used only when the first assessment reports low
confidence, contradictory evidence or substantial architectural uncertainty.
`requirements.acceptanceHeadings`
adds to the built-in list, and `exploration` sets the agent timeout and advisory tool-call budget;
elapsed time and reported tool calls are returned, and an exhausted budget caps confidence at
medium and keeps the outcome out of `ready`. Completion evidence is judged independently from
requirement sufficiency: a clear new feature can be `ready` while its completion is honestly
`unverified`, whereas unclear relevance, contradicted evidence, partial evidence or a claimed
implementation without criterion-level proof are not. The result includes the assessed base SHA and
issue revision so downstream workflows can reject stale assessments. Details, dimensions and
outcome precedence are in [`docs/issue-assess.md`](docs/issue-assess.md).

### issue-decompose

Turns an oversized implementation issue into smaller GitHub sub-issues. It reads the parent, its
native sub-issues and blockers, the relevant ADRs/glossary and the assessment; invokes `issue-assess`
as a native child when no fresh assessment is supplied; drafts vertical slices with the installed
`to-tickets` methodology; validates coverage, dependencies and duplicates deterministically; and
publishes only the validated batch.

```sh
t3 workflow start issue-decompose \
  --input '{
    "project":"/absolute/path/to/registered/project",
    "repository":"owner/repo",
    "issue":143,
    "publication":{"mode":"preview"}
  }' \
  --key "issue-decompose/owner-repo-143-20261129"
```

Decomposition, assessment and independent review use the shared profiles; `models` can override
any role for a single run. `publication.mode` is `publish` by default; `preview` runs the full
decomposition and validation without creating anything. In publish mode the workflow takes an exclusive parent lease, revalidates
the parent, creates or reuses one issue per slice with a stable intent, links native sub-issues and
adds native blocked-by edges, then verifies them. The intent (repository + parent + slice + title)
is persisted before the remote call and embedded in the issue marker; a resumed run enumerates the
repository's recent issues and adopts a match, and stops rather than creating a second issue when
the outcome is ambiguous. Created slices get the configured ready-for-agent, needs-info or
ready-for-human label; relevant parent labels and the milestone are inherited. The parent stays
open. Slices are returned as `actionable`, `blocked`, `needsInfo` or `humanOnly`, with
created/reused/recovered URLs and the dependency graph.

Every criterion is split into constituent obligations. The plan must quote each obligation verbatim
from the original requirement and tie it to a concrete acceptance criterion; negatives,
security/privacy constraints, evidence duties and compound clauses each need their own row. A
same-agent audit reviews the semantics and may trigger one bounded revision before anything is
published. Details and recovery semantics are in
[`docs/issue-decompose.md`](docs/issue-decompose.md).

### issue-implement

Implements one assessed issue and leaves a remotely verified draft pull request ready for review. It
does not merge, it does not perform the future `pr-review`, and it never runs the target project's
checks locally.

```sh
t3 workflow start issue-implement \
  --input '{
    "project":"/absolute/path/to/registered/project",
    "repository":"owner/repo",
    "issue":42
  }' \
  --key "issue-implement/owner-repo-42-20261201"
```

A deterministic pre-gate rejects ineligible work before any model call: non-open issues, Wayfinder
and human-only labels, open native blocked-by relationships, parents with open sub-issues, slices of
an open parent, an unowned open pull request and another run's live lease. A ready label is only a
routing signal, never proof of readiness. A supplied assessment is revalidated against the base SHA
and issue revision; otherwise `issue-assess` v8 runs as a native child, excluding this run from its
own active-run check.

The workflow then takes the shared issue lease, prepares an isolated worktree at the verified base
commit, plans with the `primary` profile and validates the plan structurally (every behavior in
exactly one coherent group, every criterion mapped). Each TDD group runs a real remote cycle: RED
writes tests only, the workflow rejects any production change in that commit, and the resulting CI
observation is classified as expected failure, unrelated failure, undiscovered test, already-passing
behavior, infrastructure failure or missing evidence. A failing pipeline is never accepted as RED
evidence. GREEN implements the behavior; a failure consumes a correction, is classified as progress
or no-observable-progress from actual failures, and only two meaningful attempts without progress
reach the strong profile. The remaining groups may be revised once when verified work invalidates
them.

Final verification is a fresh read-only session that must verify every requirement with concrete
evidence, satisfy each negative obligation, confirm documentation and report any weakened behavior
or requirement drift. Missing work returns to implementation within the budget; an unresolved
mandatory item returns `implementation-incomplete` or `verification-failed`, and the pull request
stays a draft.

The PR carries a phase marker written only by deterministic steps. `pr-prepare` and `pr-merge`
refuse a marked PR whose phase is not `ready`, so a cleared draft flag or an expired lease cannot
make an incomplete implementation deliverable. Full inputs, outcomes, escalation policy, durable
state and limitations are in [`docs/issue-implement.md`](docs/issue-implement.md).

### pr-prepare

Brings an existing PR to a verified, merge-ready state and **never merges**. It owns initialization,
the worktree, CI observation, corrections, persistent memory, progress/stagnation, strong-profile
diagnosis and readiness assessment.

```sh
t3 workflow start pr-prepare \
  --input '{
    "project":"/absolute/path/to/registered/project",
    "worktree":"/absolute/path/to/isolated/worktree",
    "repository":"owner/repo",
    "pullRequest":123,
    "verification":{
      "require":["ci/circleci: check","test"],
      "providers":["circleci","github-actions"],
      "includeMergeRef":true,
      "branchProtection":"none",
      "reviewsRequired":false
    }
  }' \
  --key "pr-prepare/owner-repo-123-20261128"
```

The typed result contains readiness, exact head/base, verification policy and observations,
blockers, worktree identity/ownership and a summary. The PR lease is released on termination; the
worktree and memory remain for a later `pr-merge`.

### pr-merge

Deterministic and model-free. It can run without a previous `pr-prepare`, revalidates the complete
gate, merges with the expected head SHA, confirms GitHub's merge state, verifies the integrated
commit, reconciles issues, cleans up authorized resources and releases the lease.

Starting `pr-merge` **is** the authorization to merge. Pass `expectedHead` from a preparation result
to reject unexpected head changes.

```sh
t3 workflow start pr-merge \
  --input '{
    "project":"/absolute/path/to/registered/project",
    "repository":"owner/repo",
    "pullRequest":123,
    "expectedHead":"<verified-head-sha>",
    "verification":{
      "require":["ci/circleci: check","test"],
      "branchProtection":"none",
      "reviewsRequired":false
    }
  }' \
  --key "pr-merge/owner-repo-123-20261128"
```

Outcomes distinguish not merged, merged and verified, merged with failed verification, and merged
with incomplete/unavailable verification.

### pr-delivery

A thin composition using `T3.invoke`:

1. invoke `pr-prepare`;
2. if it is ready, invoke `pr-merge` with the verified head and policy;
3. otherwise return the preparation blockers;
4. return the combined delivery result.

It acquires **no lease of its own**; each child owns the shared, version-independent PR lease.
Selecting `pr-delivery` authorizes the complete process; there is no merge flag and no
prepare-only mode.

```sh
t3 workflow start pr-delivery \
  --input '{
    "project":"/absolute/path/to/registered/project",
    "worktree":"/absolute/path/to/isolated/worktree",
    "repository":"owner/repo",
    "pullRequest":123,
    "verification":{
      "require":["ci/circleci: check","test"],
      "providers":["circleci","github-actions"],
      "branchProtection":"none",
      "reviewsRequired":false
    }
  }' \
  --key "pr-delivery/owner-repo-123-20261128"
```

Provider-specific work is isolated behind adapters:

| Provider | Observation source | Failure logs | Infrastructure retry |
| --- | --- | --- | --- |
| GitHub Actions | GitHub check runs | `gh run view --log-failed` | `gh run rerun --failed` |
| CircleCI | GitHub commit status / check | `circleci run get` / job output | `circleci workflow rerun --from-failed` |
| Other commit statuses | GitHub commit status | description only | not supported; reported explicitly |

All providers normalize into one observation model. Required checks must be observed on the exact
head and pass; a synthetic PR merge commit is accepted for GitHub Actions only when its second parent
is the head and its base is current.

## Development

Run the local decision tests:

```sh
node --test --experimental-strip-types tests/models.test.ts tests/issue-assess.test.ts tests/issue-assess.v7.test.ts tests/issue-decompose.test.ts tests/pr-delivery.test.ts tests/pr-delivery.ci.test.ts
```

The tests use temporary disposable Git repositories for diff, fingerprint, worktree-identity and
commit/push recovery checks. They never run a target project's test suite.

Rules for changing a workflow:

- Read [`AGENTS.md`](AGENTS.md) and [`docs/t3-workflow-api.md`](docs/t3-workflow-api.md) first.
- Keep the procedure in TypeScript and model policy in the shared profiles.
- Use T3 primitives; do not add an orchestration layer.
- Never import from `effect`; `T3`, `Effect`, `Schema`, `Option`, `Duration` and `Schedule` are globals.
- Only erasable TypeScript: no `enum`, `namespace` or parameter properties.
- Put I/O, clock reads, randomness and store/API reads inside `step` or `onEnd`.
- Keep primitive names unique within a run; loops need distinct names.
- Bump `version` when changing a body that has unfinished runs, and keep the old version until those
  runs end.
- Accept the target project as payload; never hardcode a repository, branch or model id. Register
  the workflow's roles in [`workflows/models/config.ts`](workflows/models/config.ts) and resolve them in one
  journaled `models` step.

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

A merged PR is not reported as fully validated unless the configured CI checks pass on the **merge commit**.
Post-merge CI failure or an unverifiable integrated commit is reported explicitly.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Validation status

Validated against T3 Code `v0.1.14-nightly.20261128.5385`:

- **Discovery and hot reload:** a new file under `workflows/` became a startable workflow. A loaded
  definition was not replaced by overwriting its file in place, and removing the file did not remove
  the running definition until a restart; new paths with a bumped version were the reliable way to
  validate changes without restarting. The catalog reload caveat is recorded in
  [`docs/t3-workflow-api.md`](docs/t3-workflow-api.md).
- **Central model configuration (2026-11-30):** `tests/models.test.ts` covers profile defaults,
  invocation and workflow-specific precedence, missing profiles/files, malformed models, fallback
  ordering, availability classification, bounded identical retries, mutating-session reconciliation
  and a static check that every agent-driven definition resolves through the journaled `models` step
  with no hardcoded provider id. The full local suite passes 114 tests. A live T3 probe resolved the
  real `primary` profile and completed on instance `opencode` with model
  `commandcode/deepseek/deepseek-v4.1-flash`; a second run with an explicit payload override used
  `commandcode/deepseek/deepseek-v4.1-flash-fast`. The fallback probe `f4d5a85b855ecd6a3daaf29fe2e49c46`
  failed over from an invalid model to `commandcode/deepseek/deepseek-v4.1-flash` and completed; the
  identical-fallback probe `59a12b6545370a8080717640ac6fc626` made exactly two attempts and stopped.
  No active, paused or awaiting-recovery workflow existed when the bodies changed, so no run's models
  were altered.
- **`codebase-analysis`:** a full primary → strong → report run completed with a schema-valid result.
- **`issue-assess`:** 49 deterministic tests pass (14 for version 1, 35 for versions 7-9). Live
  read-only runs routed #166 (Wayfinder) to `not-implementation-issue`, #355 to `requires-human`,
  #141 to `needs-info` and #151 to `needs-triage`. Version 7 was validated on #343 and #143:
  #343 returned `assessment-inconclusive` at high confidence in 182s (17 reported tool calls) because
  the merged proof narrowed the promised fresh-browser claim without recorded authorization, even
  though all three criteria were marked verified; #143 returned `needs-decomposition` at medium
  confidence in 233s (24 tool calls) with `oversized` granularity, partial completion, contradictory
  requirements and four slices carrying dependencies, external blockers and authorization. An
  earlier DeepSeek assessment of #343 produced `already-implemented`; that result motivated the
  criterion-level completion and authorization policy in version 7. The readiness correction was
  validated on `aylesim/issue-implement-probe` issue #11 at `7d56f71`: run
  `1ae0f19176e261366141db1a3e6da72a` executed `issue-assess@9` in 59s with nine reported tool
  calls, kept every criterion `unverified`, kept requirements `sufficient`, kept the only open
  question in `unresolvedQuestions`, and returned `ready` with high confidence. Earlier runs on the
  same fixture exposed unrelated-PR matching and requirement-list handling, both fixed and covered
  by deterministic tests.
- **`issue-decompose` v2:** 34 deterministic tests pass, including semantic obligation coverage,
  verbatim preservation, compound/negative/security/privacy/evidence obligations, already-verified
  versus assigned work, intent markers, recovery decisions, publication replay, cycles, stale
  assessments, duplicate prevention and label routing. Live read-only previews on ContextNetwork
  #143 at base `b5df2e74`: `d6df61afbfbbd882a6a620be12ed7843` was correctly rejected as
  `inconclusive` by the semantic audit (the RLS/insert path for an external Discovery was not
  authorized, and a failing negative had no owning repair); `8e9cdcbeb878e4309a414dadcf6e4264`
  passed the audit after one bounded revision with 9 verbatim obligations mapped to concrete
  acceptance criteria across 6 slices; the final committed bytes (`525409048f0714a5a2b1ddf24a0da162`)
  re-ran and were rejected as `inconclusive` because the product retriever cannot produce the
  corpus's project and opportunity subjects as written. No GitHub issue was created or changed. Live publication,
  native relationship creation and interrupted-run recovery were not exercised because no
  disposable repository was available; the deterministic tests, read-only GraphQL introspection and
  the intent/recovery logic are the evidence instead.
- **`pr-prepare` / `pr-merge` decision logic:** 32 local tests pass, including provider-neutral CI
  authority, merge-gate failures, attempt diffs, partial test resolution, lock ownership, cleanup and
  commit/push recovery.
- **Workflow discovery and composition:** `pr-prepare`, `pr-merge` and `pr-delivery` are all
  registered. `pr-delivery` invoked `pr-prepare` as a child run and returned its blockers; `pr-merge`
  also ran independently. These were blocked-path runtime probes, not a real merge.
- **Finalization path:** post-merge CI verification and concurrent finalizations were validated on
  merged PRs in the earlier implementation; the refactored `pr-merge` reuses that code but has not
  been exercised through a live successful merge.
- **Correction loop:** exercised by deterministic tests but not yet by a live failing PR with an
  agent-produced correction. Do not treat it as production-validated until that run exists.
- **`issue-implement` v1 (2026-12-01):** 101 deterministic tests cover eligibility, the cheap
  pre-gate, assessment freshness, decomposed-parent exclusion, native blockers, ownership
  reservation, plan validation and bounded revision, architectural signals, every escalation trigger
  and budget, all RED verdicts including setup failures, test-only diffing, progress versus
  stagnation, removed and skipped tests, semantic test review, stale-evidence invalidation, final
  coverage fails-closed behavior, change-authorization handling, exact-commit CI reuse, the PR phase
  marker and merge-gate isolation, the commit/recovery Git boundaries, and a source-level guard that
  every helper the definition calls is imported.

  Live validation used the disposable `aylesim/issue-implement-probe` repository (a three-file
  JavaScript library with GitHub Actions running `node --test`). Evidence:

  - **Complete successful run `8ae307b2a8b5312aec7ac57aca2374c1`:** outcome `ready`,
    `readyForReview: true`, `nextWorkflow: pr-prepare`, in 6m22s. Three model calls, all
    `commandcode/deepseek/deepseek-v4.1-flash` on the `primary` profile; **zero** escalations and
    **zero** availability failures, so an ordinary implementation completed without invoking the
    strong profile. Three remote CI executions on GitHub Actions. Its delivered branch, however,
    contained only one remediation commit: the group-level RED/GREEN evidence below comes from run
    `b2c94a57a3ab22e2f91a60a509fc52ad`. That resume defect is now fixed and covered by tests.
  - **Real RED then GREEN (run `b2c94a57a3ab22e2f91a60a509fc52ad`):** group
    `reject-non-string-input` recorded `red=expected-failure` at `d7328d1ed5` (three behavioral
    tests executed and failed: `rejects a number…`, `rejects null…`, `rejects a non-string before
    calling any of its string methods`) and `green=passing` at `5b6cf06db7` after a four-line guard
    was added. Group `preserve-plain-string-slug` recorded `red=already-passing` at `ca786a3`: its
    test passed immediately, so the workflow ran a read-only investigation, recorded the behavior as
    already implemented and did **not** manufacture a RED cycle.
  - **Produced code:** a pure `isStringValue` guard using a captured `String.prototype.valueOf`
    brand check, so rejecting a value never invokes a method on it — an implementation of criterion
    C4 that the plan did not prescribe. Delivered at `7754273d73`; PR #5 was marked ready only after
    final verification reported every criterion `verified` and all six negative obligations
    satisfied.
  - **Delivery isolation, both directions:** `pr-prepare` returned `ready` for the `phase=ready` PR.
    After rewriting the marker to `phase=incomplete`, both `pr-merge` runs returned
    `blocked` with `implementation-incomplete:incomplete` — once while the PR was a draft, and again
    after the draft flag was cleared by hand — and the PR stayed open and unmerged.
  - **Fail-closed checks observed:** a RED pipeline whose intended test never executed (the
    fixture's test command could not resolve the file) was rejected as RED evidence and retried
    rather than implemented; an inconclusive assessment was refused before any model call for
    implementation; a reused worktree left dirty by a cancelled run was refused instead of
    overwritten; and an interrupted run's committed-but-unpushed state was recovered by its attempt
    marker.

  Three real defects were found only by running it and are fixed: `Schema.Struct` had no `.extend`;
  `commitAndPush` trusted a stale `origin/<branch>` ref when the remote branch had been deleted; and
  GitHub Actions log prefixes hid executed TAP tests from the shared parser, which made a genuinely
  failing test look undiscovered. A fourth was a design flaw: the verdict treated an
  issue-mandated change as unauthorized weakening, so verification now requires an explicit
  authorization verdict per reported change. A fifth was found later by reading the delivered
  commits: run `8ae307b2a8b5312aec7ac57aca2374c1` reported `ready` while its branch contained only a
  single remediation commit, because a resumed run reloaded `verified` group records while its
  worktree had been recreated from the base commit. Recorded RED and GREEN commits are now proven to
  be ancestors of the branch head before a group is trusted, and stale groups are replayed. That
  final run therefore overstates what it demonstrated: its **plan quality, RED/GREEN classification,
  already-passing handling and escalation behaviour are supported by run `b2c94a57a3ab22e2f91a60a509fc52ad`
  and the delivered commits**, but the `ready` outcome of `8ae307b2a8b5312aec7ac57aca2374c1` was
  produced by a branch that had lost its earlier TDD commits.
- **Corrected-build end-to-end validation (2026-12-01, run `60b72ed7f89aea80899cf21c5dda67fb`):** a
  fresh issue on a clean baseline (`aylesim/issue-implement-probe#6`, permalink generation, five
  acceptance criteria over a new module) reached `ready` with PR #10. Five behavioral groups; three
  produced real RED→GREEN cycles (`g1`, `g3`, `g4`) and two were legitimately `already-passing`
  (`g2`, `g5`, each recorded with a read-only investigation rather than a manufactured cycle). Every
  recorded RED and GREEN commit is an ancestor of the delivered head `3f2ee801bc`, CI ran on each
  exact SHA (RED failing, GREEN passing), and 23 CI executions were observed. All model usage was
  `primary`; **zero** escalations and **zero** availability failures. The remediation commit
  strengthened the two weakest tests and fixed a real source defect (`new Date(null)` returning the
  epoch instead of throwing); verification recorded both as `strengthened` with concrete
  justifications and no weakening.
  The same campaign also exercised recovery live: run `72d9d9ed49b9418447a62a89dc0ba73b` was started
  with five `verified` group records whose worktree and branch had been deleted. `verify-heads`
  returned no reachable commits and all five groups were reset to `pending` with an explicit note, so
  the run replayed instead of reporting ready.
  This campaign is also what exposed the remaining defects: `validateReplan` was called but never
  imported and paused the first run to reach replanning; a RED test that failed with
  `Cannot find module` was accepted as `expected-failure` although its assertion never ran; and
  semantic test review did not exist, so an assertion removed while the test name stayed could have
  passed. All three are fixed and covered.

- **Two runtime facts established during `issue-implement` development:** `Schema.Struct` has no
  `.extend`, so a step's return schema must be declared in full; and an in-place body edit was not
  picked up by the running server until it was restarted, confirming the documented reload caveat.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Limitations

- **GitHub only** for issue/PR integration (`gh`). CI observations come from GitHub check runs and
  commit statuses; GitHub Actions and CircleCI have log/retry adapters, other providers are
  read-only.
- **Fork PRs are blocked.** The workflow pushes the head branch to `origin`, which is correct only
  for same-repository branches.
- **Skill loading is agent-reported.** T3 exposes no provider skill event. Skill availability is
  verified on disk; whether the provider loaded it is recorded as `reported`, not `verified`.
- **TDD red-to-green is partial.** Existing failing CI tests are verified red evidence; a separate
  test-only commit followed by a fresh green session is not automated yet.
- **`issue-implement` is GitHub-only and single-issue.** It implements one issue; the external
  orchestrator that maintains several concurrent slots is out of scope. It cannot observe a provider
  skill event, so skill loading is recorded as reported while availability is verified on disk.
- **Branch protection may be unavailable.** Callers must state `branchProtection` and
  `reviewsRequired` when GitHub cannot expose them; otherwise merge eligibility stays blocked.
- **Cleanup does not remove temporary T3 project registrations.** It removes the worktree and local
  branch only.
- **Runs advance only while the T3 server that started them is alive.** A paused run waits for an
  operator; a cancelled run cannot resume.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Documentation

- [`docs/issue-implement.md`](docs/issue-implement.md) — implementation inputs, TDD procedure,
  eligibility, escalation policy, durable state, handoff and limitations.
- [`docs/issue-decompose.md`](docs/issue-decompose.md) — decomposition contract, validation,
  publication and recovery.
- [`docs/issue-assess.md`](docs/issue-assess.md) — assessment inputs, context, outcomes and
  limitations.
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
2. Write the procedure as a T3 workflow; keep model policy in the shared profiles.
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
