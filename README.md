<img src="docs/assets/mark.svg" width="92" height="61" alt="T3 Workflows mark: one procedure that branches and reconverges">

# T3 workflows

Executable engineering procedures for [T3 Code](https://t3.codes), written in TypeScript.

Each workflow encodes one procedure as a program on T3's workflow engine. Code decides the order, the
checks and the stopping conditions. Language models answer the questions that need judgment.

[![Workflows](https://img.shields.io/badge/workflows-10-52525b?style=flat-square)](#workflows)
[![TypeScript](https://img.shields.io/badge/TypeScript-erasable-3178c6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![T3 Code](https://img.shields.io/badge/T3%20Code-native%20workflows-7c3aed?style=flat-square)](https://t3.codes)

A prompt asks a model to remember how work is done: which check runs first, what counts as evidence,
when to stop. That memory changes between runs and leaves no record. This repository puts the procedure
in code. The model receives one bounded question and returns typed data. The workflow decides what
happens next.

Four mechanisms implement that:

- A model's output is checked against a schema before a later step reads it.
- Every named step is journaled. A restart replays stored results instead of repeating side effects.
- Workflows ask for a `primary` or `strong` model. One configuration file maps those names to models.
- Continuous integration (CI) evidence must come from the exact commit under test, and a merge is pinned
  to an expected commit hash.

[At a glance](#the-system-at-a-glance) | [Workflows](#workflows) | [Quick start](#quick-start) |
[How they work](#how-the-workflows-work) | [Architecture](#architecture) | [Model policy](#model-policy) |
[Safety](#verification-and-safety) | [Validation](#validation) | [Limitations](#limitations) |
[Docs](#documentation-and-development)

---

## The system at a glance

Ten workflow names cover the path between a GitHub issue and a merged pull request. You can start any
of them on its own. None requires the others to have run first, and `issue-delivery` composes them
end to end when you want one command for one issue.

```mermaid
%%{init: {"theme":"base","themeVariables":{"fontFamily":"ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif","fontSize":"12px","lineColor":"#71717A","edgeLabelBackground":"#FFFFFF","primaryTextColor":"#18181B"},"flowchart":{"nodeSpacing":26,"rankSpacing":26,"curve":"basis"}}}%%
flowchart TB
  issue([GitHub issue]) --> triage[issue-triage]
  triage -->|"unclassified, needs evidence"| assess[issue-assess]
  triage -->|"already routed"| implement
  assess -->|"needs decomposition"| decompose[issue-decompose]
  decompose -->|"native sub-issues"| backlog["Backlog"]
  backlog -.->|"scheduled later"| implement
  assess -->|"ready"| implement[issue-implement]
  assess -->|"blocked, needs info,<br/>needs a person"| hold([Wait for a person])
  implement --> ready(["Review-ready pull request<br/>never merged"])
  ready --> review[pr-review]
  review -->|"blocking findings"| prepare[pr-prepare<br/>+ review findings]
  prepare --> review
  review -->|"approved"| delivery[pr-delivery]
  delivery --> merged(["Merged"])
  merged --> verified(["Integrity verified<br/>on the merged commit"])
  merged --> unverified(["Merged, verification<br/>incomplete"])
  compose[issue-delivery]:::compose -.->|"invokes each stage"| triage
  compose -.-> assess
  compose -.-> implement
  compose -.-> review
  compose -.-> delivery
  classDef step fill:#F4F4F5,stroke:#52525B,color:#18181B,stroke-width:1.5px
  classDef data fill:#EFF6FF,stroke:#2563EB,color:#0C2D6B,stroke-width:1.5px
  classDef wait fill:#FFFBEB,stroke:#B45309,color:#451A03,stroke-width:1.5px
  classDef ok fill:#F0FDF4,stroke:#15803D,color:#052E16,stroke-width:1.5px
  classDef compose fill:#F3F0FF,stroke:#7C3AED,color:#3B0764,stroke-width:1.5px
  class issue,triage,assess,decompose,implement,review,prepare,delivery step
  class backlog data
  class hold,unverified wait
  class ready,merged,verified ok
  class compose compose
```

- `issue-implement` stops at a review-ready pull request. `pr-review` judges it without changing it.
- `pr-review` can reject a pull request whose CI is already green; `pr-prepare` corrects from those
  findings, and the new head needs a new review.
- `issue-decompose` creates sub-issues and stops. It does not schedule or implement them.
- `pr-merge` performs the merge. `pr-delivery` calls it after `pr-prepare` reports ready.
- `issue-delivery` runs the whole lifecycle for one issue. Review-only by default; a merge needs an
  explicit authorization in the payload.
- `codebase-analysis` is a read-only investigation outside this path.

## Workflows

| Workflow | What it does | Models | Writes | Runtime evidence |
| --- | --- | --- | --- | --- |
| [`codebase-analysis`](workflows/codebase-analysis.ts) | Read-only investigation. One model collects evidence, a stronger one verifies it, code assembles the report. | `primary`, then `strong` | Nothing | Complete two-model run |
| [`issue-triage`](workflows/issue-triage.ts) | Routes backlog work: implementation, assessment, decomposition, missing information, a human, a duplicate or an already-delivered issue. Preview by default. | `primary`, `strong` on a consequential escalation | Nothing in preview; labels and native relationships when published | Native read-only run |
| [`issue-assess`](workflows/issue-assess-v9.ts) | Read-only readiness assessment over six dimensions, with evidence for each acceptance criterion. | `primary`, `strong` on escalation | Nothing | Live read-only runs |
| [`issue-decompose`](workflows/issue-decompose.ts) | Turns an oversized issue into native sub-issues with blocked-by edges. | `primary`, `strong` advisory | GitHub issues | Preview runs only |
| [`issue-implement`](workflows/issue-implement.ts) | Implements one assessed issue with test-driven development on remote CI, and leaves a review-ready pull request. Never merges. | `primary`, `strong` on escalation | Branch, worktree, draft pull request | Full end-to-end runs |
| [`pr-review`](workflows/pr-review.ts) | Independent, evidence-driven review of an existing pull request. Read-only. Approves nothing on green CI alone. | `strong` | Nothing | Native review of a green PR with blocking findings |
| [`pr-prepare`](workflows/pr-delivery.ts) | Brings an existing pull request to a verified, merge-ready state, including from review findings. Never merges. | `primary`, `strong` on stagnation | Branch, worktree | `ready` on a real PR |
| [`pr-merge`](workflows/pr-delivery.ts) | Merges a ready pull request with an expected commit hash, then verifies the merged commit. | None | GitHub, worktree | Blocked-path probes |
| [`pr-delivery`](workflows/pr-delivery.ts) | Calls `pr-prepare`, then `pr-merge` when preparation is ready. | Inherited | Through its children | Blocked-path probes |
| [`issue-delivery`](workflows/zz-issue-delivery.ts) | The whole lifecycle of one issue, composed from the workflows above. Review-only unless a merge is explicitly authorized. | Inherited | Through its children | Native composition runs |

All ten take the target project as payload. Repository, issue and pull request come from the input.
Model profiles come from one configuration file outside the repository.

Each workflow's input and output:

| Workflow | Input | Output |
| --- | --- | --- |
| `codebase-analysis` | project, question | findings, assessment, model attempts |
| `issue-triage` | project, repository, issue, optional mode | action, requirements state, delivery state, residual, proposed or applied changes, freshness |
| `issue-assess` | project, repository, issue | outcome, six dimensions, completion evidence, staleness keys |
| `issue-decompose` | parent issue, optional fresh assessment | sub-issues and edges, classified as actionable, blocked, needs-info or human-only |
| `issue-implement` | assessed issue | review-ready pull request, RED and GREEN evidence per group, requirement coverage |
| `pr-review` | pull request, expected head, requirements, CI evidence | outcome, severity-classified findings, per-requirement verdicts, exact snapshot |
| `pr-prepare` | pull request, verification policy, optional review findings | `ready` at an exact head, or blockers with CI evidence |
| `pr-merge` | pull request, expected head, policy | merged, classified as validated, CI failed or unverified |
| `pr-delivery` | pull request, policy | the preparation result and the delivery result |
| `issue-delivery` | issue, optional fresh assessment, merge authorization | the whole lifecycle: triage, assessment, PR, review, corrections, merge and integrated verification |

> Starting `pr-merge` or `pr-delivery` authorizes the merge. Neither takes a separate flag, and
> `pr-delivery` has no prepare-only mode. Run `pr-prepare` when you want a readiness verdict without
> merging.

> `issue-delivery` is review-only unless its payload says
> `"merge": {"authorize": true, "mode": "authorized"}`. A `ready-for-agent` label is never merge
> authorization.

## Quick start

### Requirements

- T3 Code with Settings, Labs, Workflows enabled, and the `t3` command line tool it ships with.
- Node 22 for the local test suite.
- A registered T3 project for the target repository, and the provider instance your models use. The
  examples assume `opencode`.
- The `gh` command line tool, authenticated, for anything that reads or writes issues and pull requests.
  CircleCI log retrieval and retries read `CIRCLE_TOKEN` or `~/.circleci/api-token`.

### 1. Link the workflow directory

T3 watches `~/.t3/workflows`, or the path in `T3CODE_WORKFLOWS`. Point that path at this repository's
`workflows` directory with a directory symlink, so the repository is the only source of truth. A
per-file symlink does not work, because T3 watches the directory and not the link targets.

Run this from the repository root. It does not delete anything:

```sh
target="$PWD/workflows"
link="$HOME/.t3/workflows"

if [ -L "$link" ]; then
  printf 'Existing symlink -> %s\n' "$(readlink "$link")"
  [ "$(readlink "$link")" = "$target" ] || { rm "$link" && ln -s "$target" "$link"; }
elif [ -e "$link" ]; then
  mv "$link" "$link.pre-repo"
  ln -s "$target" "$link"
else
  mkdir -p "$(dirname "$link")"
  ln -s "$target" "$link"
fi
```

Four cases, four outcomes. A missing path is created. A symlink pointing elsewhere is replaced and its
target is untouched. A symlink that already points here is left alone. A real directory is renamed to
`workflows.pre-repo` before the link is created.

Restart T3 Code once so its watcher binds to the new target, then check discovery:

```sh
t3 workflow list
```

All seven names should appear. After that, T3 discovers a new workflow file without a restart. See
[reload behavior](#reload-behavior) for the case where an edit to a loaded definition needs more.

### 2. Configure models

Model policy is stored outside the repository, in `~/.config/t3-workflows/models.json`. Copy the
template and replace the placeholders with ids from `opencode models`:

```sh
mkdir -p ~/.config/t3-workflows
cp docs/models.example.json ~/.config/t3-workflows/models.json
opencode models
```

A missing file, profile, workflow or role stops the journaled `models` step and reports the path and
the options it found. No silent fallback to another provider. The format and the precedence rules are
in [Model policy](#model-policy).

### 3. Run a read-only workflow

`codebase-analysis` needs no GitHub access and writes nothing:

```sh
t3 workflow start codebase-analysis \
  --input '{"project":"/absolute/path/to/registered/project","question":"How does authentication work?"}' \
  --key "codebase-analysis/auth"
```

Inspect the result:

```sh
t3 workflow list
t3 workflow show <run-id>
t3 workflow show <run-id> --json
```

`--key` is idempotent. The same key returns the same run, including after a version bump. Use a new key
for a new question or a new delivery attempt.

### 4. Move to GitHub-backed workflows

`issue-assess` is still read-only, but it reads an issue and the repository through `gh`:

```sh
t3 workflow start issue-assess \
  --input '{"project":"/absolute/path/to/registered/project","repository":"owner/repo","issue":42}' \
  --key "issue-assess/owner-repo-42"
```

The remaining workflows ask for more permission, in this order: `issue-decompose` writes issues and
accepts `"publication":{"mode":"preview"}`; `issue-implement` writes a branch and a draft pull request;
`pr-prepare` pushes corrections; `pr-merge` and `pr-delivery` merge.

## How the workflows work

Each section states the purpose, shows the control flow, lists the decisions that change the outcome,
and ends at the boundary the workflow does not cross. Contracts and payload schemas live in `docs/`.

### Diagram conventions

The diagrams are Mermaid source in this file. Colour is a second cue. Every step is also readable from
its shape and its label.

| Element | Meaning |
| --- | --- |
| Violet card | A language model turn, with the profile and the session mode |
| Blue parallelogram | Typed data or evidence passed to the next step |
| Graphite card | Deterministic code: I/O, commits, API calls, or a whole workflow |
| Diamond | A deterministic decision, never a model judgment |
| Amber card | A wait, a retry, an escalation, or a result that waits for a person |
| Green terminal | A verified, successful outcome |
| Red terminal | A blocker, a failure or an explicit stop |
| Dashed border | Optional or planned |

### codebase-analysis

One model explores, another checks the claims, and code assembles the answer. This is the smallest
workflow and the quickest test that model resolution and agent steps work on your installation.

```mermaid
%%{init: {"theme":"base","themeVariables":{"fontFamily":"ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif","fontSize":"12px","lineColor":"#71717A","edgeLabelBackground":"#FFFFFF","primaryTextColor":"#18181B"},"flowchart":{"nodeSpacing":26,"rankSpacing":26,"curve":"basis"}}}%%
flowchart LR
  q([Project + question]) --> ex["explore<br/>primary"]
  ex --> f[/"findings<br/>+ evidence"/]
  f --> an["analyze<br/>strong"]
  an --> a[/"assessment<br/>+ verification"/]
  a --> out([Typed answer<br/>assembled by code])
  classDef agent fill:#F3F0FF,stroke:#7C3AED,color:#3B0764,stroke-width:1.5px
  classDef data fill:#EFF6FF,stroke:#2563EB,color:#0C2D6B,stroke-width:1.5px
  classDef ok fill:#F0FDF4,stroke:#15803D,color:#052E16,stroke-width:1.5px
  class q,out ok
  class ex,an agent
  class f,a data
```

- The second model receives the first model's findings as JSON and is told to treat them as hypotheses.
- Both turns run in `plan` mode with a read-only brief. That is an instruction to the model, not a
  sandbox.
- Nothing is written to the target repository and no project checks run.

```sh
t3 workflow start codebase-analysis \
  --input '{"project":"/absolute/path/to/repo","question":"How does authentication work?"}' \
  --key "codebase-analysis/auth"
```

Definition: [`workflows/codebase-analysis.ts`](workflows/codebase-analysis.ts).

### issue-assess

Read-only assessment of whether an issue is defined well enough, still relevant, sized for one model
session and safe to hand to an inexpensive model. The result keeps six dimensions separate and maps
them to one outcome. The dimensions cover relevance, requirements, granularity, dependencies,
decomposition and execution eligibility.

```mermaid
%%{init: {"theme":"base","themeVariables":{"fontFamily":"ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif","fontSize":"12px","lineColor":"#71717A","edgeLabelBackground":"#FFFFFF","primaryTextColor":"#18181B"},"flowchart":{"nodeSpacing":26,"rankSpacing":26,"curve":"basis"}}}%%
flowchart TB
  s([Issue]) --> ctx["read issue, labels, pull requests,<br/>base commit, bounded docs"]
  ctx --> ext["extract criteria<br/>route labels"]
  ext --> route{"deterministic routing"}
  route -->|"excluded, unlabelled,<br/>in progress, blocked"| det([Typed outcome<br/>no model call])
  route -->|"ready label"| as["assessment<br/>primary, plan mode"]
  as --> strong{"low confidence,<br/>contradiction, unclear<br/>relevance, oversized?"}
  strong -->|no| out([Typed outcome])
  strong -->|yes| rev["independent assessment<br/>strong"]
  rev --> agree{"same outcome?"}
  agree -->|yes| out
  agree -->|no| inc([Inconclusive<br/>human review])
  classDef agent fill:#F3F0FF,stroke:#7C3AED,color:#3B0764,stroke-width:1.5px
  classDef step fill:#F4F4F5,stroke:#52525B,color:#18181B,stroke-width:1.5px
  classDef wait fill:#FFFBEB,stroke:#B45309,color:#451A03,stroke-width:1.5px
  classDef ok fill:#F0FDF4,stroke:#15803D,color:#052E16,stroke-width:1.5px
  classDef bad fill:#FEF2F2,stroke:#B91C1C,color:#450A0A,stroke-width:1.5px
  class s,ctx,ext,route,strong,agree step
  class as,rev agent
  class out ok
  class det wait
  class inc bad
```

Label routing runs before any model call and wins over model judgment. It covers Wayfinder and wontfix
labels, needs-triage, needs-info, ready-for-human, open pull requests, live runs and explicit open
dependencies. A missing label is not evidence of readiness.

The `strong` profile runs only when the first assessment reports low confidence, contradictory
requirements, unclear relevance or oversized granularity.

Readiness and completion are separate answers. A missing feature with clear criteria is `ready` while
its completion evidence stays `unverified`. The reverse is also true. A merged pull request, passing CI
or documentation the implementer wrote shows what was delivered, not that the original requirement was
met, and not that a narrower claim was authorized.

Optional questions go in `unresolvedQuestions` and do not block. Ambiguities, missing decisions and
contradictions block, even when the summary says the requirements are sufficient. The result records
`baseSha`, `issueUpdatedAt` and `issueRevision`. A downstream workflow compares them. This workflow
reports staleness and leaves the rejection to its caller.

Full contract: [`docs/issue-assess.md`](docs/issue-assess.md).

### issue-decompose

Turns an oversized issue into vertical slices and publishes them as native GitHub sub-issues. The model
proposes the slices. Deterministic steps validate, publish and verify them. The workflow does not
implement a slice, edit the target repository or close the parent issue.

```mermaid
%%{init: {"theme":"base","themeVariables":{"fontFamily":"ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif","fontSize":"12px","lineColor":"#71717A","edgeLabelBackground":"#FFFFFF","primaryTextColor":"#18181B"},"flowchart":{"nodeSpacing":26,"rankSpacing":26,"curve":"basis"}}}%%
flowchart TB
  s([Oversized issue]) --> ctx["read parent, children,<br/>blockers, docs, capabilities"]
  ctx --> assess["assessment<br/>reused if fresh, else child"]
  assess --> guard{"decomposable?"}
  guard -->|no| stop([Typed stop])
  guard -->|ok| draft["draft vertical slices<br/>primary, plan mode"]
  draft --> val{"deterministic<br/>validation"}
  val -->|errors| fix["bounded revision<br/>same thread"]
  fix --> val
  val -->|ok| audit["semantic audit<br/>same agent, same thread"]
  audit -->|"missing<br/>obligation"| fix
  audit -->|"all<br/>covered"| review["advisory review<br/>strong, when triggered"]
  review --> pre{"parent unchanged?"}
  pre -->|no| stop2([Blocked: re-run])
  pre -->|yes| pub{"publish?"}
  pub -->|preview| prev([Preview result<br/>no GitHub writes])
  pub -->|publish| create["persist intent, create or<br/>adopt, link, block"]
  create --> verify["verify sub-issues<br/>and blocked-by edges"]
  verify --> out([Typed result])
  classDef agent fill:#F3F0FF,stroke:#7C3AED,color:#3B0764,stroke-width:1.5px
  classDef step fill:#F4F4F5,stroke:#52525B,color:#18181B,stroke-width:1.5px
  classDef wait fill:#FFFBEB,stroke:#B45309,color:#451A03,stroke-width:1.5px
  classDef ok fill:#F0FDF4,stroke:#15803D,color:#052E16,stroke-width:1.5px
  classDef bad fill:#FEF2F2,stroke:#B91C1C,color:#450A0A,stroke-width:1.5px
  classDef optional fill:#F3F0FF,stroke:#7C3AED,color:#3B0764,stroke-width:1.5px,stroke-dasharray:4 3
  class s,ctx,guard,val,pre,pub,create,verify step
  class assess,draft,audit,fix agent
  class review optional
  class prev,out ok
  class stop,stop2 bad
```

Three review steps run here, and they differ. Validation is pure code. The semantic audit is the same
agent on the same thread, checking that each obligation from the original requirement reached a
concrete acceptance criterion. The `strong` review is a separate model, and it is advisory. It runs when
validation reports warnings, when the plan's confidence is low, when there are six or more slices, when
the criteria came from the model rather than from extraction, or when validation fails.

Revisions stop at two turns by default, and each revision continues the draft thread instead of
starting a new session.

Publish mode takes an exclusive lease on the parent issue before the assessment, re-reads the parent
immediately before publication, and releases the lease on exit. Preview mode takes no lease and writes
nothing, so run it first.

Publication saves an intent before each remote create, then reuses, adopts or creates at most one issue
per slice. If a run stops between the create call and the record write, the next run finds the issue by
its marker. Create is not idempotent at the GitHub API level, so recovery is a reconciliation and not a
guarantee of one issue.

```sh
t3 workflow start issue-decompose \
  --input '{"project":"/absolute/path/to/project","repository":"owner/repo","issue":143,"publication":{"mode":"preview"}}' \
  --key "issue-decompose/owner-repo-143"
```

Full contract: [`docs/issue-decompose.md`](docs/issue-decompose.md).

### issue-implement

This is the largest workflow and the only one that changes code. It implements one assessed issue as a
series of test-driven cycles on remote CI in an isolated worktree, then leaves a review-ready pull
request. It does not merge and does not perform the independent review.

```mermaid
%%{init: {"theme":"base","themeVariables":{"fontFamily":"ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif","fontSize":"12px","lineColor":"#71717A","edgeLabelBackground":"#FFFFFF","primaryTextColor":"#18181B"},"flowchart":{"nodeSpacing":26,"rankSpacing":26,"curve":"basis"}}}%%
flowchart TB
  s([Issue + optional assessment]) --> gate{"pre-gate<br/>labels, state, blockers, leases"}
  gate -->|blocked| stop([Typed blocker])
  gate -->|ok| as["assessment gate<br/>reuse fresh, else issue-assess v8"]
  as --> own["issue lease + isolated worktree<br/>at the verified base commit"]
  own --> plan["technical plan<br/>primary, structurally validated"]
  plan --> tdd["adaptive test-first groups<br/>remote RED then GREEN"]
  tdd --> fin["final verification<br/>fresh, read-only"]
  fin --> cov{"every requirement<br/>verified?"}
  cov -->|"gap within budget"| tdd
  cov -->|yes| ready(["Review-ready pull request<br/>phase=ready, never merged"])
  cov -->|no| inc(["Draft pull request<br/>+ typed blocker"])
  esc["strong escalation<br/>evidence-backed only"] -.-> tdd
  classDef agent fill:#F3F0FF,stroke:#7C3AED,color:#3B0764,stroke-width:1.5px
  classDef step fill:#F4F4F5,stroke:#52525B,color:#18181B,stroke-width:1.5px
  classDef wait fill:#FFFBEB,stroke:#B45309,color:#451A03,stroke-width:1.5px
  classDef ok fill:#F0FDF4,stroke:#15803D,color:#052E16,stroke-width:1.5px
  classDef bad fill:#FEF2F2,stroke:#B91C1C,color:#450A0A,stroke-width:1.5px
  class s,gate,cov step
  class as,plan,fin agent
  class tdd step
  class esc wait
  class own step
  class ready ok
  class stop,inc bad
```

Three mechanisms keep one owner per issue and per pull request. The workflow takes a shared lease on
the issue and a shared lease on the pull request. It also writes a phase marker into the pull request
body, and only deterministic steps write that marker. `pr-prepare` and `pr-merge` reject a marked pull
request whose phase is not `ready`, so clearing the draft flag by hand cannot make an incomplete
implementation deliverable.

A supplied assessment is reused only while its base commit and issue revision still match. Otherwise
`issue-assess` version 8 runs as a child workflow. Planning is validated before any code is written:
each behavior must belong to exactly one group and each criterion must be mapped. A rejected plan gets
one revision on the same thread. A plan that fails again ends the run instead of continuing with a
scope nobody can verify.

The loop below runs once per behavioral group.

```mermaid
%%{init: {"theme":"base","themeVariables":{"fontFamily":"ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif","fontSize":"12px","lineColor":"#71717A","edgeLabelBackground":"#FFFFFF","primaryTextColor":"#18181B"},"flowchart":{"nodeSpacing":26,"rankSpacing":26,"curve":"basis"}}}%%
flowchart TB
  sel([Next behavioral group]) --> red["RED: tests only<br/>primary, fresh session"]
  red --> rci["commit, push, observe the exact commit"]
  rci --> rv{"RED verdict"}
  rv -->|"expected failure"| green["GREEN: implement the behavior<br/>primary, fresh session"]
  rv -->|"already passing"| ap["read-only investigation<br/>record as already implemented"]
  rv -->|"invalid setup, undiscovered"| red
  rv -->|"infrastructure"| infra["retry the provider run<br/>no correction consumed"] --> rci
  ap --> integ
  green --> gci["commit, push, observe the exact commit"]
  gci --> gv{"remote result"}
  gv -->|passing| integ["test integrity +<br/>semantic review of each test"]
  gv -->|failing| prog{"progress classification"}
  prog -->|"progress, regression"| green
  prog -->|"no progress at threshold"| esc["one diagnosis, strong"] --> green
  integ --> next{"groups remaining?"}
  next -->|yes| sel
  next -->|no| fin(["final verification"])
  classDef agent fill:#F3F0FF,stroke:#7C3AED,color:#3B0764,stroke-width:1.5px
  classDef data fill:#EFF6FF,stroke:#2563EB,color:#0C2D6B,stroke-width:1.5px
  classDef step fill:#F4F4F5,stroke:#52525B,color:#18181B,stroke-width:1.5px
  classDef wait fill:#FFFBEB,stroke:#B45309,color:#451A03,stroke-width:1.5px
  classDef ok fill:#F0FDF4,stroke:#15803D,color:#052E16,stroke-width:1.5px
  class sel,rci,gci,rv,gv,prog,next step
  class red,green,ap agent
  class infra,esc wait
  class integ data
  class fin ok
```

A failing pipeline is not RED evidence. The verdict separates an expected failure from an unrelated
failure, an undiscovered test, an already-passing behavior, an infrastructure failure and missing
evidence. A test that failed before its assertion ran, because of a module resolution, import or syntax
error, is rejected as an invalid setup. The workflow retries instead of implementing.

An already-passing behavior is recorded as already implemented after a read-only investigation. The
workflow does not manufacture a RED cycle.

Progress is computed in TypeScript from real failures, never by a model. Infrastructure failures,
pending results and provider unavailability cost no correction and do not raise the stagnation count.

The `strong` profile is an exception, not a stage. An ordinary implementation finishes without it. It
runs for an evidence-backed planning uncertainty, an evidence-backed architectural signal, or two
meaningful attempts without progress.

Removing or skipping a test that was observed failing blocks the group unless a written reason exists.
Final verification also reviews each touched test for meaning, because a green test with the old name
and a deleted assertion is still green.

The target project's tests, build, lint and typecheck never run locally. Every observation comes from
CI on the exact commit. The workflow opens a draft pull request on the first commit and marks it ready
only after verification reports every criterion verified. A `ready` outcome means the pull request is
ready for review, not delivered.

```sh
t3 workflow start issue-implement \
  --input '{"project":"/absolute/path/to/project","repository":"owner/repo","issue":42}' \
  --key "issue-implement/owner-repo-42"
```

Full contract: [`docs/issue-implement.md`](docs/issue-implement.md).

### issue-triage

Turns an insufficiently classified issue into a routed decision. It reads evidence, it does not
invent requirements.

```mermaid
%%{init: {"theme":"base","themeVariables":{"fontFamily":"ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif","fontSize":"12px","lineColor":"#71717A","edgeLabelBackground":"#FFFFFF","primaryTextColor":"#18181B"},"flowchart":{"nodeSpacing":26,"rankSpacing":26,"curve":"basis"}}}%%
flowchart TB
  s([Issue]) --> gate{"deterministic gate<br/>labels, state, blockers,<br/>children, active work"}
  gate -->|"excluded, blocked,<br/>human, needs info"| stop([Typed route])
  gate -->|assess| as["issue-assess v10<br/>evidence-only"]
  as --> route{"combine"}
  ev["triage session<br/>primary, read-only"] --> route
  route -->|"ready evidence"| impl([implement])
  route -->|"oversized, residual,<br/>duplicate, delivered"| other([Typed route])
  route -->|"publication authorized"| mut["labels, residual sub-issue<br/>and blocked-by edges"]
  mut --> pub([published])
```

A `ready-for-agent` label is routing information, never authorization. The issue this workflow
exists to solve is circular routing: an unlabelled issue used to bounce back as `needs-triage`
before any evidence was read, so triage could never decide anything. `issue-assess` version 10 reads
the evidence without treating a missing label as an input; triage still needs the assessment's own
`ready` outcome before it may route to implementation.

Preview is the default and changes nothing. Publication needs both `mode: "publish"` and
`publication.authorize: true`, takes the shared issue lease, and applies only validated changes.

```sh
# preview
t3 workflow start issue-triage \
  --input '{"project":"/absolute/path/to/project","repository":"owner/repo","issue":42}' \
  --key "issue-triage/owner-repo-42"

# publish, including a residual sub-issue when a real obligation remains
t3 workflow start issue-triage \
  --input '{"project":"/absolute/path/to/project","repository":"owner/repo","issue":42,
            "mode":"publish","publication":{"authorize":true,"createResidualIssue":true}}' \
  --key "issue-triage/owner-repo-42-publish"
```

Full contract: [`docs/issue-triage.md`](docs/issue-triage.md).

### pr-review

An independent review of an existing pull request. It is read-only, and green CI is evidence it
weighs rather than an answer it may give.

```mermaid
%%{init: {"theme":"base","themeVariables":{"fontFamily":"ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif","fontSize":"12px","lineColor":"#71717A","edgeLabelBackground":"#FFFFFF","primaryTextColor":"#18181B"},"flowchart":{"nodeSpacing":26,"rankSpacing":26,"curve":"basis"}}}%%
flowchart TB
  s([PR + requirements]) --> snap["exact head, base,<br/>CI for that head"]
  snap --> co["detached checkout at the head"]
  co --> ev["diff, issues, criteria,<br/>instructions, ADRs"]
  ev --> rev["one fresh review session<br/>strong, plan mode, read-only"]
  rev --> dec{"decide in TypeScript"}
  dec -->|"blocking finding"| cr([changes-required])
  dec -->|"all verified"| ap([approved])
  dec -->|"unverified, unsupported"| inc([inconclusive])
  dec -->|"head moved"| bl([blocked])
  cr --> persist["persist exact snapshot"]
  ap --> persist
  inc --> persist
  bl --> persist
```

A finding carries a stable id, a severity, the requirement it threatens, a file and line, concrete
evidence, the defect and an actionable correction. Style preferences, hypothetical problems without
evidence and unrelated improvements are explicitly out of scope.

Every result binds to repository, pull request, reviewed head, base and issue revision. A changed
head is never reusable; a changed base or issue revision needs a new review. The record is stored
under its head, so a correction cannot inherit an approval for an older commit.

```sh
t3 workflow start pr-review \
  --input '{"project":"/absolute/path/to/project","repository":"owner/repo","pullRequest":41,
            "issues":[42],
            "verification":{"require":["test"],"branchProtection":"none","reviewsRequired":false}}' \
  --key "pr-review/owner-repo-41"
```

Full contract: [`docs/pr-review.md`](docs/pr-review.md).

### issue-delivery

The complete lifecycle of one issue, composed from the workflows above. It duplicates no
assessment, implementation, review or merge logic, takes no lease of its own and starts no model of
its own.

```mermaid
%%{init: {"theme":"base","themeVariables":{"fontFamily":"ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif","fontSize":"12px","lineColor":"#71717A","edgeLabelBackground":"#FFFFFF","primaryTextColor":"#18181B"},"flowchart":{"nodeSpacing":26,"rankSpacing":26,"curve":"basis"}}}%%
flowchart TB
  s([Issue]) --> t["triage<br/>when needed"]
  t --> a["assess<br/>reuse fresh, else invoke"]
  a --> d{"decompose?<br/>publication authorized"}
  d -->|yes| dec([Validated slices<br/>returned, not implemented])
  d -->|no| impl["issue-implement"]
  impl --> rv["pr-review<br/>fresh, independent"]
  rv --> q{"blocking findings?"}
  q -->|yes| corr["pr-prepare<br/>with the findings"]
  corr --> rv
  q -->|no| prep["pr-prepare<br/>may move the head"]
  prep --> appr{"approval for the<br/>prepared head?"}
  appr -->|no| rv
  appr -->|yes| merge{"merge authorized?"}
  merge -->|no| revonly([reviewed, not merged])
  merge -->|yes| m["pr-merge<br/>expected head"]
  m --> v["integrated verification"]
  v --> out([delivered])
```

Two modes, deliberately distinct:

| Mode | Payload | Result |
| --- | --- | --- |
| Review-only (default) | no `merge`, or `authorize: false` | Independently reviewed, CI-verified PR, not merged |
| Authorized | `"merge": {"authorize": true, "mode": "authorized"}` | The full lifecycle, including the merge |

`pr-prepare` may move the head, so an approval obtained before it is never reused after it. The
review record is revalidated for the prepared head immediately before `pr-merge`, and that head is
passed as `expectedHead`. A stale approval cannot authorize a merge.

Corrections are bounded and must show progress. An unresolved blocking finding prevents delivery.
A human decision returns a structured blocked result; no session waits for an answer.

```sh
# review-only, one command for one issue
t3 workflow start issue-delivery \
  --input '{"project":"/absolute/path/to/project","repository":"owner/repo","issue":42,
            "verification":{"require":["test"],"branchProtection":"none","reviewsRequired":false}}' \
  --key "issue-delivery/owner-repo-42-review"

# authorized delivery, including the merge
t3 workflow start issue-delivery \
  --input '{"project":"/absolute/path/to/project","repository":"owner/repo","issue":42,
            "merge":{"authorize":true,"mode":"authorized"},
            "verification":{"require":["test"],"branchProtection":"none","reviewsRequired":false}}' \
  --key "issue-delivery/owner-repo-42-merge"
```

Full contract: [`docs/issue-delivery.md`](docs/issue-delivery.md).

### pr-prepare

Brings an existing pull request to a verified, merge-ready state. It observes CI, corrects real
failures and stops at readiness. It does not merge.

```mermaid
%%{init: {"theme":"base","themeVariables":{"fontFamily":"ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif","fontSize":"12px","lineColor":"#71717A","edgeLabelBackground":"#FFFFFF","primaryTextColor":"#18181B"},"flowchart":{"nodeSpacing":26,"rankSpacing":26,"curve":"basis"}}}%%
flowchart TB
  s([Pull request + policy]) --> init["acquire PR lease<br/>adopt or create worktree"]
  init --> obs["observe checks and statuses<br/>on the exact head"]
  obs --> st{"result"}
  st -->|"pending or<br/>infrastructure"| wait["wait, or retry the provider<br/>no correction consumed"]
  wait --> round
  st -->|failing| cls["classify progress"]
  cls -->|"stagnation<br/>threshold"| dia["diagnosis, strong"]
  dia --> corr
  cls --> corr["fresh correction<br/>primary"]
  corr --> push["inspect the real diff,<br/>commit and push"]
  push --> round(("next round"))
  round --> obs
  st -->|passing| gate{"merge gate<br/>head, reviews, draft,<br/>docs, closing refs"}
  gate -->|blockers| blocked([Typed blocked result])
  gate -->|ready| ok(["ready, no merge"])
  classDef agent fill:#F3F0FF,stroke:#7C3AED,color:#3B0764,stroke-width:1.5px
  classDef step fill:#F4F4F5,stroke:#52525B,color:#18181B,stroke-width:1.5px
  classDef wait fill:#FFFBEB,stroke:#B45309,color:#451A03,stroke-width:1.5px
  classDef ok fill:#F0FDF4,stroke:#15803D,color:#052E16,stroke-width:1.5px
  classDef bad fill:#FEF2F2,stroke:#B91C1C,color:#450A0A,stroke-width:1.5px
  class s,init,obs,st,cls,push,gate,round step
  class corr agent
  class wait,dia wait
  class ok ok
  class blocked bad
```

Each correction starts a new session with a structured attempt history instead of a transcript. The
workflow keeps the memory, and the model does not accumulate conversation.

A correction session that leaves worktree changes or moves HEAD blocks the run. The workflow does not
retry over unreconciled changes.

Escalation runs once per stagnation episode, at two meaningful corrections without progress by default.

Readiness means the merge gate passed at the exact head. It does not mean anything merged, and it does
not mean closing references were reconciled.

```sh
t3 workflow start pr-prepare \
  --input '{"project":"/absolute/path/to/project","repository":"owner/repo","pullRequest":123,
            "verification":{"require":["test"],"branchProtection":"none","reviewsRequired":false}}' \
  --key "pr-prepare/owner-repo-123"
```

Full contract: [`docs/pr-delivery.md`](docs/pr-delivery.md).

### pr-merge

This workflow runs no model. It revalidates everything instead of trusting the result of an earlier
`pr-prepare`.

```mermaid
%%{init: {"theme":"base","themeVariables":{"fontFamily":"ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif","fontSize":"12px","lineColor":"#71717A","edgeLabelBackground":"#FFFFFF","primaryTextColor":"#18181B"},"flowchart":{"nodeSpacing":26,"rankSpacing":26,"curve":"basis"}}}%%
flowchart TB
  s([Expected head + policy]) --> lock["acquire PR lease"]
  lock --> checks["revalidate open state, head,<br/>phase, CI, reviews, protection, refs"]
  checks --> q{"all clear?"}
  q -->|no| notmerged([Not merged<br/>typed blocker])
  q -->|yes| merge["gh pr merge --match-head-commit"]
  merge --> conf{"GitHub reports merged?"}
  conf -->|no| notmerged
  conf -->|yes| post["observe CI on<br/>the merged commit"]
  post --> rec["reconcile issues<br/>safe cleanup"]
  rec --> v(["Merged, CI verified"])
  rec --> f(["Merged, CI failed"])
  rec --> u(["Merged, verification<br/>insufficient"])
  classDef step fill:#F4F4F5,stroke:#52525B,color:#18181B,stroke-width:1.5px
  classDef ok fill:#F0FDF4,stroke:#15803D,color:#052E16,stroke-width:1.5px
  classDef bad fill:#FEF2F2,stroke:#B91C1C,color:#450A0A,stroke-width:1.5px
  classDef wait fill:#FFFBEB,stroke:#B45309,color:#451A03,stroke-width:1.5px
  class s,lock,checks,q,merge,conf,rec step
  class v ok
  class f,u,notmerged bad
  class post wait
```

`--match-head-commit` makes a concurrent push fail the merge instead of merging a head nobody verified.

No force push, no `--admin` flag, no protection bypass, and never an automatic takeover of an expired
lease.

A zero exit code is not success. The workflow re-reads the pull request state, the merge commit and the
merge time from GitHub.

Three outcomes stay separate. A merge with verified CI, a merge whose CI failed, and a merge whose
verification is insufficient produce different results.

```sh
t3 workflow start pr-merge \
  --input '{"project":"/absolute/path/to/project","repository":"owner/repo","pullRequest":123,
            "expectedHead":"<verified-head-sha>",
            "verification":{"require":["test"],"branchProtection":"none","reviewsRequired":false}}' \
  --key "pr-merge/owner-repo-123"
```

Full contract: [`docs/pr-delivery.md`](docs/pr-delivery.md).

### pr-delivery

Calls `pr-prepare`, then `pr-merge`. It takes no lease of its own and runs no model.

```mermaid
%%{init: {"theme":"base","themeVariables":{"fontFamily":"ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif","fontSize":"12px","lineColor":"#71717A","edgeLabelBackground":"#FFFFFF","primaryTextColor":"#18181B"},"flowchart":{"nodeSpacing":26,"rankSpacing":26,"curve":"basis"}}}%%
flowchart LR
  s([Pull request]) --> p["pr-prepare"] --> q{"ready?"}
  q -->|no| b([Return blockers])
  q -->|yes| m["pr-merge<br/>expected head"] --> r([Delivery result])
  classDef step fill:#F4F4F5,stroke:#52525B,color:#18181B,stroke-width:1.5px
  classDef ok fill:#F0FDF4,stroke:#15803D,color:#052E16,stroke-width:1.5px
  classDef bad fill:#FEF2F2,stroke:#B91C1C,color:#450A0A,stroke-width:1.5px
  class s,p,q,m step
  class r ok
  class b bad
```

Preparation runs first and always. Merge runs only when preparation returns `ready`, and it receives
the prepared head as `expectedHead`. When preparation is not ready, the run ends with its blockers. No
the workflow makes no extra model call between the two children.

```sh
t3 workflow start pr-delivery \
  --input '{"project":"/absolute/path/to/project","repository":"owner/repo","pullRequest":123,
            "verification":{"require":["test"],"branchProtection":"none","reviewsRequired":false}}' \
  --key "pr-delivery/owner-repo-123"
```

Full contract: [`docs/pr-delivery.md`](docs/pr-delivery.md).

### Progress and stagnation

`issue-implement` and `pr-prepare` share one progress policy in
`workflows/pr-delivery/engine-logic.ts`. The comparison uses test identities, written as
`file::test name`, when the provider exposes reliable test records. Without them it compares check
identities.

The outcomes are `resolved`, `progress`, `no-observable-progress`, `regression`, `inconclusive` and
`infrastructure-failure`. Only a meaningful correction without observable progress raises the
stagnation count. Pending results, inconclusive evidence, infrastructure failures and no-change
attempts leave it alone. Two increments reach the default threshold, and each episode triggers one
diagnosis.

The two workflows have different budgets. `pr-prepare` allows six corrections. `issue-implement` allows
eight, plus RED attempts per group and a final-verification count of its own. Read each workflow's input
table instead of assuming the numbers match.

## Architecture

The repository adds no engine, scheduler or memory service. It contains definitions and helper modules
on top of what T3 provides.

| Layer | Responsibility |
| --- | --- |
| T3 workflow engine | Runs the body, journals every named step, replays after a wake or restart, pauses failed runs. |
| Deterministic steps | Git, GitHub reads and writes, filesystem checks, validation, report assembly, merge gating, cleanup. No model. |
| Agent steps | T3 threads with a self-contained brief and an optional structured return schema. |
| Model policy | Two shared profiles in `~/.config/t3-workflows/models.json`, resolved once per run in a journaled step. |
| State | `T3.store` records namespaced by repository, issue or pull request. No external database and no separate memory service. |

Replay is what makes a restart safe. A named step returns its stored value, so a resumed run does not
repeat a commit, a merge or an agent turn that already completed. The same rule forces unique step
names within a run, including inside loops.

### Repository layout

```text
workflows/                 T3 definitions (only top-level .ts files are loaded)
  models/                  shared profile resolution and the fallback runner
  issue-assess/            definitions, routing, read-only context
  issue-decompose/         coverage, publication and recovery logic
  issue-implement/         body, plan validation, ownership, worktree operations
  pr-delivery/             decision logic, CI adapters, git integration
  pr-review/               review body and deterministic review decisions
  issue-triage/            triage gate, evidence, publication
  issue-delivery/          lifecycle composition and its stage decisions
  shared/                  review, triage and delivery contracts; pinned children
  codebase-analysis.ts     two-model read-only investigation
  issue-assess*.ts         entry points: v1, v2, v7 and v8 compatibility, v9, v10 evidence-only
  issue-decompose.ts       v2
  issue-implement.ts       v1, re-exported from its folder
  pr-delivery.ts           pr-prepare v1, pr-merge v1, pr-delivery v4
  zz-issue-delivery.ts     issue-delivery v1, named to load after its children
tests/                     Node test files for the deterministic decisions
archive/                   retired definitions and history T3 must not load
docs/                      contracts per workflow, API notes, model template, validation evidence
AGENTS.md                  rules for changing this repository
```

Subfolders hold helpers, not definitions. T3 discovers a file added under `workflows`. It does not
re-read an imported helper that already ran, unless the helper moves to a new path or the server
restarts.

### Reload behavior

Discovery and replacement behave differently, and the difference matters while developing.

- A new definition file under the watched directory is discovered without a restart.
- An edit to an already loaded body is not reliable. Adding or removing any file forces a rescan, which
  is a workaround, but do not assume the edit is live.
- An edit to an imported helper needs a new module path or a server restart, because Node's module cache
  returns the old module.
- T3 needs one restart after you create or change the `~/.t3/workflows` symlink, so its watcher binds to
  the new target.

The version-specific evidence is in [`docs/t3-workflow-api.md`](docs/t3-workflow-api.md). Bumping the
version is the reliable way to change a body that has unfinished runs. Never remove a version with a
live run.

### File-name order matters for composed workflows

T3 evaluates the top-level definition files **in file-name order** and refuses a `(name, version)`
registered by two of them. Node caches an imported module, so a definition module shared by several
entry files is executed once — by whichever entry loads first.

That means a workflow that imports another workflow's definition module must load **after** that
workflow's own entry; otherwise the child's entry executes the module a second time and the loader
rejects the duplicate. This is why the `issue-delivery` entry is `workflows/zz-issue-delivery.ts`
rather than `issue-delivery.ts`: the file name is not the workflow name. `tests/registration.test.ts`
enforces the rule, so a new composer that breaks it fails locally instead of failing to load.

## Model policy

Workflows name two profiles. Which provider and model back them is configuration, not workflow logic.

| Profile | Used for |
| --- | --- |
| `primary` | Assessment, decomposition, planning, test writing, implementation, correction, verification. |
| `strong` | Independent review, architectural reasoning, stagnation diagnosis, escalation. |

```json
{
  "profiles": {
    "primary": {
      "instanceId": "opencode",
      "model": "<provider>/<routine-model>",
      "fallbacks": [{ "instanceId": "opencode", "model": "<provider>/<fallback-model>" }]
    },
    "strong": {
      "instanceId": "opencode",
      "model": "<provider>/<strong-model>",
      "options": [{ "id": "reasoningEffort", "value": "medium" }],
      "fallbacks": [{ "instanceId": "opencode", "model": "<provider>/<fallback-model>" }]
    }
  },
  "workflows": {}
}
```

`instanceId` names the T3 runtime instance. `model` takes an OpenCode `provider/model` slug. Resolution
runs inside a journaled step, so a running or paused run keeps the models it resolved even if the file
changes later. The real file is never committed. [`docs/models.example.json`](docs/models.example.json)
is the template.

### Precedence

Highest first:

1. An invocation override at `payload.models.<role>`, for this run only.
2. A workflow entry at `workflows.<workflow>.<role>` in the configuration file.
3. The role's shared profile, `profiles.primary` or `profiles.strong`.

An unknown workflow or an unknown role is rejected, not ignored.

### Fallbacks and escalation

These are different mechanisms.

A fallback is infrastructure. The ordered candidates behind a profile or an override run only for rate
limits, exhausted quotas, model access or authorization errors, unreachable providers, and turns that
died before completing. A wrong implementation, a failing test, a timeout or output that did not match
its schema never triggers a fallback. The list is finite, so an identical fallback is one bounded
retry.

A session that changes code is retried on a new model only when it left the worktree unchanged. If it
left changes or moved HEAD, the run blocks with `fallback-blocked` and a person reconciles the worktree
first.

Escalation is an engineering decision, not a retry. The `strong` profile runs for a concrete
evidence-backed uncertainty, an evidence-backed architectural signal, or repeated attempts without
progress. Each workflow sets its own points and budgets.

### Roles

| Workflow | Roles |
| --- | --- |
| `codebase-analysis` | `explore` uses primary, `analyze` uses strong |
| `issue-assess` | `assessment` uses primary, `stronger` uses strong |
| `issue-decompose` | `decomposition` and `assessment` use primary, `stronger` uses strong |
| `issue-implement` | `planning`, `tests`, `implementation` and `verification` use primary, `diagnosis` uses strong |
| `pr-prepare` | `correction` uses primary, `diagnosis` uses strong |
| `pr-review` | `review` uses strong: independent challenge is the job |
| `issue-triage` | `triage` uses primary, `stronger` uses strong only for a triggered escalation |
| `issue-delivery` | None. Every model turn belongs to a child workflow. |

## Verification and safety

Six rules apply to the mutating workflows.

- Leases give one owner per issue and per pull request. The lease keys do not include a workflow
  version, so two versions cannot both hold one. An expired lease is reported for manual release and
  never taken over.
- CI evidence must come from the commit being evaluated. Missing, pending, skipped, neutral, cancelled,
  stale and unreadable results never count as a pass.
- A worktree must belong to the expected repository, be clean, and be at the expected commit. The
  workflow preserves a worktree the caller supplied unless cleanup was authorized.
- No `--admin` flag, no force push and no protection bypass. The merge is pinned to the expected commit hash.
- A merge counts only after a re-read of the pull request and a CI check on the merged commit.
- The `issue-implement` phase marker is written by deterministic steps only, so the GitHub interface
  cannot make an incomplete implementation deliverable.

### CI observation

Observation is provider-neutral over GitHub check runs and commit statuses. GitHub Actions and CircleCI
also have log and retry adapters. Other providers are read-only. A failure is reported with the
evidence that exists. The workflow never assumes a failure is transient and never assumes it passed.

| Provider | Observed from | Failure logs | Infrastructure retry |
| --- | --- | --- | --- |
| GitHub Actions | Check runs | `gh run view --log-failed` | `gh run rerun --failed` |
| CircleCI | Commit status or check run | CircleCI CLI failure report | Workflow rerun from the failed job |
| Other statuses | Commit status | Description only | Unsupported, reported |

Only the GitHub Actions path has run live. CircleCI support has deterministic tests and a recorded
earlier implementation, not a current live run.

## Validation

Deterministic tests cover the decisions taken in code. Live runs cover what tests cannot reach. The table
separates the two.

| Area | Deterministic tests | Live runtime evidence | Not yet exercised live |
| --- | --- | --- | --- |
| Test suite | 239 passing, see [Tests](#tests) | None | Nothing |
| Model policy | 23 | Profile resolution, payload override, availability fallback | Nothing |
| `codebase-analysis` | Resolution only | Complete primary then strong run | Nothing |
| `issue-assess` | 49 | Read-only routing and readiness runs | Nothing |
| `issue-decompose` | 34 | Three preview runs, one accepted | Publication, native links, interrupted publish |
| `issue-implement` | 101 | Two end-to-end campaigns, one corrected build | Third-party CI providers |
| `pr-prepare`, `pr-merge` | 32 | Blocked-path probes, and an earlier finalization implementation | A successful merge through the current `pr-merge` |
| `pr-delivery` | Shared with its children | Composition returning blockers | End-to-end delivery |

`issue-implement` has the strongest evidence. A corrected-build campaign on a disposable repository
reached `ready` with five behavioral groups. Three groups produced a real RED then GREEN cycle and two
were already passing. Every recorded commit is an ancestor of the delivered head, and CI ran on each
exact commit.

An earlier `ready` run from the same campaign had lost its earlier test-first commits after a resume defect.
The README does not present that run as a success. Recorded commits must now be ancestors of the branch
head before a group counts, and stale groups replay.

`pr-delivery` has exercised composition and the blocked path. It has not produced a live successful
merge. The refactored `pr-merge` reuses a finalization path that an earlier implementation validated.

The live evidence comes from private fixtures. This page describes it instead of linking to it as
publicly reproducible proof. Run ids, commit hashes, defect history and per-workflow evidence are in
[`docs/validation.md`](docs/validation.md).

## Limitations

- Issues and pull requests must live on GitHub, through `gh`. CI observation is provider-neutral, but
  only GitHub Actions has live coverage.
- Fork pull requests are rejected. The workflows push to `origin`, which works only for branches in the
  same repository.
- A model can return a wrong but schema-valid assessment. Deterministic steps check structure and
  evidence, not judgment.
- The RED verdict relies on the provider exposing test identities. Without them the workflow compares
  normalized failure signatures and reports the limit instead of claiming certainty.
- Skill loading is reported by the agent. T3 exposes no provider skill event, so availability is checked
  on disk and loading is recorded as reported. Skill text is inlined into the brief so the method
  reaches the model either way.
- Branch protection can be unreadable. When GitHub does not expose protection or review policy, the
  caller states it. Without that, merge eligibility stays blocked.
- A run advances only while the T3 server that started it is alive. A paused run waits for an operator,
  and a cancelled run cannot resume.
- Choosing which issue or pull request to work on, and running several at once, is outside this
  repository.
- `pr-review`, `issue-triage` and deployment do not exist here. Implementation stops at a review-ready
  pull request, and delivery stops after merge verification and cleanup.

## Documentation and development

- [`docs/issue-assess.md`](docs/issue-assess.md) covers dimensions, completion evidence, outcomes and limitations.
- [`docs/issue-decompose.md`](docs/issue-decompose.md) covers the decomposition contract, validation, semantic audit, publication and recovery.
- [`docs/issue-implement.md`](docs/issue-implement.md) covers inputs, the test-first procedure, escalation, durable state and handoff.
- [`docs/pr-delivery.md`](docs/pr-delivery.md) covers inputs, memory, decision policy, merge gates and provider adapters.
- [`docs/validation.md`](docs/validation.md) records runs, commits, defects and unverified paths.
- [`docs/t3-workflow-api.md`](docs/t3-workflow-api.md) has API notes checked against the installed build.
- [`docs/models.example.json`](docs/models.example.json) is the model configuration template.
- [`AGENTS.md`](AGENTS.md) has the rules for contributors.
- [`archive/README.md`](archive/README.md) explains the retired definitions T3 must not load.

### Tests

```sh
node --test --experimental-strip-types tests/*.test.ts
```

The suite uses temporary disposable Git repositories to check diffs, fingerprints, worktree identity
and commit recovery. It never runs a target project's test suite. This repository has no remote CI.

### Changing a workflow

1. Read [`AGENTS.md`](AGENTS.md), then [`docs/t3-workflow-api.md`](docs/t3-workflow-api.md).
2. Keep the procedure in TypeScript and the model policy in the shared profiles. Do not add an
   orchestration layer, an event bus or a scheduler.
3. Use T3's calls and only erasable TypeScript. Never import from `effect`. `T3`, `Effect`, `Schema`,
   `Option`, `Duration` and `Schedule` are globals.
4. Put I/O, clock reads, randomness and store or API access inside a step or `onEnd`.
5. Keep step names unique within a run, including inside loops.
6. Bump `version` when you change a body that has unfinished runs, and keep the old version until they
   end.
7. Add deterministic tests for the decisions taken in code, then run the workflow against a safe target and
   record what you validated.

Add a workflow only for a concrete need. Do not build the workflows named in the limitations.

## Acknowledgments

- [T3 Code](https://t3.codes) and its workflow engine.
- Matt Pocock's engineering skills, inlined into agent briefs:
  [`diagnosing-bugs`](https://github.com/mattpocock/skills) and `tdd`.
- The r/DeepSeek post
  [*"You guys asked about my DSV4.1 Flash 1017 + Orca setup"*](https://www.reddit.com/r/DeepSeek/comments/1xg0ymi/you_guys_asked_about_my_dsv41_flash_1017_orca/)
  for the approach that inspired this collection.
- The earlier README layout came from
  [othneildrew/Best-README-Template](https://github.com/othneildrew/Best-README-Template), MIT licensed.
  This version replaces that layout with a structure built around the workflows.
