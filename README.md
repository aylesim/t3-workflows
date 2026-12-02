<img src="docs/assets/mark.svg" width="92" height="61" alt="T3 Workflows: one procedure that branches and reconverges">

# T3 Workflows

**Software engineering, encoded.**

Durable, composable workflows for [T3 Code](https://t3.codes). Each workflow encodes one engineering
procedure — assess an issue, decompose it, implement it, deliver a pull request — as a TypeScript
program on T3's native workflow engine. Deterministic steps own the procedure; language models handle
only the parts that require judgment.

[![Workflows](https://img.shields.io/badge/workflows-7-52525b?style=flat-square)](#workflows)
[![TypeScript](https://img.shields.io/badge/TypeScript-erasable-3178c6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![T3 Code](https://img.shields.io/badge/T3%20Code-native%20workflows-7c3aed?style=flat-square)](https://t3.codes)

A procedural prompt asks a model to remember how work is done: which checks come first, what counts as
evidence, when to stop. That memory is fragile, unauditable and different on every run. Here the
procedure lives in code. The model receives one bounded question, returns typed data, and the workflow
decides what happens next.

That changes three things in practice:

- **Handoffs are typed.** A model's output is validated against a schema before a later step can use
  it. Evidence is a field, not a paragraph someone hopes survived the conversation.
- **Progress is durable.** Every named step is journaled. A restart, a wake from a durable sleep or a
  redeploy replays stored results instead of repeating side effects.
- **Model choice is configuration.** Workflows name `primary` and `strong`, never a provider. Provider
  availability fallbacks are bounded and recorded; the workflow body stays unchanged.

[At a glance](#the-system-at-a-glance) · [Workflows](#workflows) · [Quick start](#quick-start) ·
[How they work](#how-the-workflows-work) · [Architecture](#architecture) · [Model policy](#model-policy) ·
[Safety](#verification-and-safety) · [Validation](#validation) · [Limitations](#limitations) ·
[Docs](#documentation-and-development)

---

## The system at a glance

Seven workflow families cover the path from a GitHub issue to a verified merge. Each one is
independently startable; none of them requires the others to have run.

```mermaid
%%{init: {"theme":"base","themeVariables":{"fontFamily":"ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif","fontSize":"12px","lineColor":"#71717A","edgeLabelBackground":"#FFFFFF","primaryTextColor":"#18181B"},"flowchart":{"nodeSpacing":26,"rankSpacing":26,"curve":"basis"}}}%%
flowchart TB
  issue([GitHub issue]) --> assess[issue-assess]
  assess -->|"needs decomposition"| decompose[issue-decompose]
  decompose -->|"native sub-issues"| backlog["Backlog"]
  backlog -.->|"scheduled later"| implement
  assess -->|"ready"| implement[issue-implement]
  assess -->|"blocked, needs info,<br/>needs a person"| hold([Wait for a person])
  implement --> ready(["Review-ready PR<br/>never merged"])
  ready --> review["Independent review<br/>manual today"]
  review --> delivery[pr-delivery]
  delivery --> merged(["Merged"])
  merged --> verified(["Integrity verified<br/>on the merged commit"])
  merged --> unverified(["Merged, verification<br/>incomplete"])
  triage[issue-triage]:::planned -.->|"planned"| assess
  prreview[pr-review]:::planned -.->|"planned"| delivery
  classDef step fill:#F4F4F5,stroke:#52525B,color:#18181B,stroke-width:1.5px
  classDef data fill:#EFF6FF,stroke:#2563EB,color:#0C2D6B,stroke-width:1.5px
  classDef wait fill:#FFFBEB,stroke:#B45309,color:#451A03,stroke-width:1.5px
  classDef ok fill:#F0FDF4,stroke:#15803D,color:#052E16,stroke-width:1.5px
  classDef planned fill:#FAFAFA,stroke:#A1A1AA,color:#52525B,stroke-width:1.5px,stroke-dasharray:4 3
  class issue,assess,decompose,implement,delivery step
  class backlog data
  class hold,review,unverified wait
  class ready,merged,verified ok
```

Solid nodes are implemented today. The two dashed nodes are planned and do not exist in this
repository. `pr-delivery` is the composition used for delivery; `pr-prepare` and `pr-merge` remain
individually startable, and `codebase-analysis` is an independent read-only investigation that sits
outside this path entirely.

Reading the diagram:

- **Nothing merges implicitly.** `issue-implement` stops at a review-ready pull request, and separate
  independent review is still a human step. Only `pr-merge` — directly or through `pr-delivery` —
  merges, and starting either one is the merge authorization.
- **Decomposition feeds a backlog, not a scheduler.** `issue-decompose` creates validated native
  sub-issues and stops. It never implements them.
- **Blocked is a real outcome.** Excluded labels, missing decisions, open dependencies and another
  run's lease all return a typed result instead of guessing.

## Workflows

| Workflow | What it does | Models | Writes | Runtime evidence |
| --- | --- | --- | --- | --- |
| [`codebase-analysis`](workflows/codebase-analysis.ts) | Read-only investigation. One model collects evidence, a stronger one verifies it, code assembles the report. | primary → strong | Nothing | Complete two-model run |
| [`issue-assess`](workflows/issue-assess-v9.ts) | Read-only readiness assessment over six independent dimensions, with criterion-level completion evidence. | primary, strong on escalation | Nothing | Live read-only runs |
| [`issue-decompose`](workflows/issue-decompose.ts) | Turns an oversized issue into validated native sub-issues with blocked-by edges. | primary, strong advisory | GitHub issues | Preview runs only |
| [`issue-implement`](workflows/issue-implement.ts) | Implements one assessed issue as remote TDD and leaves a review-ready PR. Never merges. | primary, strong on escalation | Branch, worktree, draft PR | Full end-to-end runs |
| [`pr-prepare`](workflows/pr-delivery.ts) | Brings an existing PR to a verified, merge-ready state. Never merges. | primary, strong on stagnation | Branch, worktree | Decision logic only |
| [`pr-merge`](workflows/pr-delivery.ts) | Deterministically merges a ready PR with an exact expected SHA, then verifies the merged commit. | None | GitHub, worktree | Blocked-path probes |
| [`pr-delivery`](workflows/pr-delivery.ts) | Thin composition: `pr-prepare`, then `pr-merge` when preparation is ready. | Inherited | Via children | Blocked-path probes |

All seven accept the target project as payload. Repository, issue and PR come from the input; model
profiles come from one configuration file outside the repository.

Contracts, in one line each:

| Workflow | Input | Output |
| --- | --- | --- |
| `codebase-analysis` | project, question | typed report: findings, assessment, model attempts |
| `issue-assess` | project, repository, issue | outcome, six dimensions, completion evidence, staleness keys |
| `issue-decompose` | parent issue, optional fresh assessment | native sub-issues and edges, classified as actionable, blocked, needs-info or human-only |
| `issue-implement` | assessed issue | review-ready PR, per-group RED/GREEN evidence, requirement coverage |
| `pr-prepare` | PR, verification policy | `ready` at an exact head, or blockers with CI evidence |
| `pr-merge` | PR, expected head, policy | merged, with delivery classified as validated, CI failed or unverified |
| `pr-delivery` | PR, policy | the combined preparation and delivery result |

> **Merging is authorized by invocation.** Starting `pr-merge` or `pr-delivery` means "merge this pull
> request". There is no separate merge flag and no prepare-only mode in `pr-delivery`. Use `pr-prepare`
> when you only want a readiness verdict.

## Quick start

### Requirements

- **T3 Code** with **Settings → Labs → Workflows** enabled, and the `t3` CLI it ships with.
- **Node 22** for the local test suite.
- A **registered T3 project** for the target repository, plus the provider instance your models use
  (the examples assume `opencode`).
- **`gh`**, authenticated, for anything that touches issues or pull requests. CircleCI log retrieval
  and retries additionally read `CIRCLE_TOKEN` or `~/.circleci/api-token`.

### 1. Link the workflow directory

T3 watches `~/.t3/workflows` (or a path set by `T3CODE_WORKFLOWS`). Make that path a **directory symlink** to
this repository's `workflows/`, so the repository is the only source of truth. A per-file symlink is
not enough: T3 watches the directory, not the link targets.

Run this from the repository root. It never removes an existing directory.

```sh
target="$PWD/workflows"
link="$HOME/.t3/workflows"

if [ -L "$link" ]; then
  printf 'Existing symlink -> %s\n' "$(readlink "$link")"
  # If it points somewhere else, remove only the link, then recreate it below.
  [ "$(readlink "$link")" = "$target" ] || { rm "$link" && ln -s "$target" "$link"; }
elif [ -e "$link" ]; then
  # A real directory: preserve it under a new name instead of overwriting it.
  mv "$link" "$link.pre-repo"
  ln -s "$target" "$link"
else
  mkdir -p "$(dirname "$link")"
  ln -s "$target" "$link"
fi
```

The four cases are handled distinctly: a missing path is created, a symlink that points elsewhere
is replaced without touching its target, a symlink that already points here is left alone, and a real
directory is renamed to `workflows.pre-repo` before the link is created. Nothing is deleted.

Restart T3 Code once so its watcher binds to the new target, then confirm discovery:

```sh
t3 workflow list
```

The seven workflow names should appear. After that, adding a workflow file is discovered without a
restart; see [reload behaviour](#reload-behaviour) for the exception that matters when editing an
already loaded definition.

### 2. Configure models

Model policy lives outside the repository, in `~/.config/t3-workflows/models.json`. Start from
[`docs/models.example.json`](docs/models.example.json) and replace the placeholders with ids printed by
`opencode models`:

```sh
mkdir -p ~/.config/t3-workflows
cp docs/models.example.json ~/.config/t3-workflows/models.json
opencode models
```

A missing file, profile, workflow or role fails the journaled `models` step with the path and the
available options. Nothing silently falls back to another provider. Format and precedence are in
[Model policy](#model-policy).

### 3. Run something read-only first

`codebase-analysis` needs no GitHub access and changes nothing:

```sh
t3 workflow start codebase-analysis \
  --input '{"project":"/absolute/path/to/registered/project","question":"How does authentication work?"}' \
  --key "codebase-analysis/auth"
```

Watch it, then inspect the typed result:

```sh
t3 workflow list
t3 workflow show <run-id>
t3 workflow show <run-id> --json
```

`--key` is idempotent: the same key returns the same run, including after a version bump. Use a new
key for a new question or a new delivery attempt.

### 4. Move to GitHub-backed workflows

`issue-assess` is still read-only but reads an issue and the repository over `gh`:

```sh
t3 workflow start issue-assess \
  --input '{"project":"/absolute/path/to/registered/project","repository":"owner/repo","issue":42}' \
  --key "issue-assess/owner-repo-42"
```

Then, in order of increasing permission: `issue-decompose` (writes issues, supports
`"publication":{"mode":"preview"}`), `issue-implement` (writes a branch and a draft PR),
`pr-prepare` (pushes corrections), and finally `pr-merge` / `pr-delivery` (merge).

## How the workflows work

Each section below is the same shape: purpose, control flow, the decisions that carry real weight, and
the boundary the workflow refuses to cross. Detailed contracts live in `docs/`.

### Diagram conventions

Diagrams are Mermaid source in this file. Color is a secondary cue; every step is also readable from
its shape and label.

| Element | Meaning |
| --- | --- |
| Violet card | A language-model turn, with the profile and session mode in the label |
| Blue parallelogram | Typed data or evidence passed to the next step |
| Graphite card | Deterministic workflow code: I/O, commits, API calls; a whole workflow in the system diagram |
| Diamond | A deterministic decision, never a model judgment |
| Amber card | A wait, a retry, an escalation, or a result that stops for a person |
| Green terminal | A verified, successful outcome |
| Red terminal | A blocker, a failure or an explicit stop |
| Dashed border | Optional or planned; not on every run |

### codebase-analysis

A deliberately small workflow that demonstrates the whole idea: one model explores, another verifies,
and code assembles the answer. It is the cheapest way to confirm that model resolution and agent steps
work on your installation.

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

- The second model receives the first model's findings **as JSON**, not as prose to trust. Its brief
  says to treat them as hypotheses and re-read the code.
- Both turns run in `plan` interaction mode with an explicit read-only brief. That is an interaction
  contract, not a sandbox.
- Nothing is written to the target repository and no project checks run.

```sh
t3 workflow start codebase-analysis \
  --input '{"project":"/absolute/path/to/repo","question":"How does authentication work?"}' \
  --key "codebase-analysis/auth"
```

Definition: [`workflows/codebase-analysis.ts`](workflows/codebase-analysis.ts).

### issue-assess

Read-only assessment of whether an issue is sufficiently defined, still relevant, appropriately sized
and safe to hand to an inexpensive model. The result separates six dimensions — relevance,
requirements, granularity, dependencies, decomposition and execution eligibility — from one compatible
top-level outcome.

```mermaid
%%{init: {"theme":"base","themeVariables":{"fontFamily":"ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif","fontSize":"12px","lineColor":"#71717A","edgeLabelBackground":"#FFFFFF","primaryTextColor":"#18181B"},"flowchart":{"nodeSpacing":26,"rankSpacing":26,"curve":"basis"}}}%%
flowchart TB
  s([Issue]) --> ctx["read issue, labels, PRs,<br/>base SHA · bounded docs"]
  ctx --> ext["extract criteria<br/>route labels"]
  ext --> route{"deterministic routing"}
  route -->|"excluded, unlabelled,<br/>in progress, blocked"| det([Typed outcome<br/>no model call])
  route -->|"ready label"| as["assessment<br/>primary · plan mode"]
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

- Deterministic routing wins over model judgment for Wayfinder and wontfix labels, needs-triage,
  needs-info, ready-for-human, open PRs, live runs and explicit open dependencies. A missing label is
  not evidence of readiness.
- The strong profile runs **only** when the first assessment reports low confidence, contradictory
  requirements, unclear relevance or oversized granularity. Most issues never invoke it.
- **Readiness and completion are independent.** A genuinely missing feature with clear criteria is
  `ready` while its completion evidence is honestly `unverified`. The same distinction protects the other
  direction: a merged PR, green CI or implementer-written documentation proves what was delivered, not
  that the original requirement was met or that a narrower claim was authorized.
- Optional questions belong in `unresolvedQuestions` and never block. Ambiguities, missing decisions
  and contradictions do block, even when the summary claims the requirements are sufficient.
- The result records `baseSha`, `issueUpdatedAt` and `issueRevision`. Downstream workflows must compare
  them; staleness is reported, not enforced here.

Full contract: [`docs/issue-assess.md`](docs/issue-assess.md).

### issue-decompose

Turns an oversized issue into vertical slices published as native GitHub sub-issues. The model proposes;
deterministic steps validate, publish and verify. It never implements a slice, never edits the target
repository, and never closes the parent.

```mermaid
%%{init: {"theme":"base","themeVariables":{"fontFamily":"ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif","fontSize":"12px","lineColor":"#71717A","edgeLabelBackground":"#FFFFFF","primaryTextColor":"#18181B"},"flowchart":{"nodeSpacing":26,"rankSpacing":26,"curve":"basis"}}}%%
flowchart TB
  s([Oversized issue]) --> ctx["read parent, children,<br/>blockers, docs, capabilities"]
  ctx --> assess["assessment<br/>reused if fresh, else child"]
  assess --> guard{"decomposable?"}
  guard -->|no| stop([Typed stop])
  guard -->|ok| draft["draft vertical slices<br/>primary · plan mode"]
  draft --> val{"deterministic<br/>validation"}
  val -->|errors| fix["bounded revision<br/>same thread"]
  fix --> val
  val -->|ok| audit["semantic audit<br/>same agent, same thread"]
  audit -->|"missing<br/>obligation"| fix
  audit -->|"all<br/>covered"| review["advisory review<br/>strong · when triggered"]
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

- **Publish mode takes an exclusive parent lease** before the assessment and before any model call in
  that mode, re-reads the parent revision immediately before publication, and releases the lease on
  exit. Preview mode takes no lease and writes nothing.
- **Three different review mechanisms, not one.** Deterministic validation is pure code. The semantic
  audit is the **same agent on the same thread**, checking that every constituent obligation survived
  into a concrete acceptance criterion. The strong-profile review is a separate model, advisory only,
  and triggered by warnings, low plan confidence, six or more slices, non-extracted criteria or a
  failed validation.
- Revisions are bounded at two turns by default, and every revision goes back to the same draft thread
  — a continuation, not a fresh session.
- Publication persists an **intent** before each remote create, then reuses, adopts or creates at most
  one issue per slice. Interrupted publication is recoverable by intent marker, but create is not
  idempotent at the GitHub API level: recovery is a reconciliation, not an exactly-once guarantee.
- Preview runs the whole pipeline minus every GitHub write, which is the recommended first run.

```sh
t3 workflow start issue-decompose \
  --input '{"project":"/absolute/path/to/project","repository":"owner/repo","issue":143,"publication":{"mode":"preview"}}' \
  --key "issue-decompose/owner-repo-143"
```

Full contract: [`docs/issue-decompose.md`](docs/issue-decompose.md).

### issue-implement

The largest workflow, and the one that changes code. It implements one assessed issue as a sequence of
remote TDD cycles in an isolated worktree, then leaves a review-ready pull request. It never merges and
never performs independent review.

**Lifecycle**

```mermaid
%%{init: {"theme":"base","themeVariables":{"fontFamily":"ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif","fontSize":"12px","lineColor":"#71717A","edgeLabelBackground":"#FFFFFF","primaryTextColor":"#18181B"},"flowchart":{"nodeSpacing":26,"rankSpacing":26,"curve":"basis"}}}%%
flowchart TB
  s([Issue + optional assessment]) --> gate{"pre-gate<br/>labels · state · blockers · leases"}
  gate -->|blocked| stop([Typed blocker])
  gate -->|ok| as["assessment gate<br/>reuse fresh, else issue-assess v8"]
  as --> own["issue lease + isolated worktree<br/>at the verified base commit"]
  own --> plan["technical plan<br/>primary · structurally validated"]
  plan --> tdd["adaptive TDD groups<br/>remote RED → GREEN"]
  tdd --> fin["final verification<br/>fresh, read-only"]
  fin --> cov{"every requirement<br/>verified?"}
  cov -->|"gap within budget"| tdd
  cov -->|yes| ready(["Review-ready PR<br/>phase=ready · never merged"])
  cov -->|no| inc(["Draft PR + typed blocker<br/>incomplete or failed"])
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

Ownership fails closed through three mechanisms: the shared **issue lease**, the shared **PR lease**,
and a **phase marker** in the PR body that only deterministic steps write. `pr-prepare` and `pr-merge`
refuse a marked PR whose phase is not `ready`, so clearing the draft flag by hand cannot make an
incomplete implementation deliverable.

A supplied assessment is reused only while its base SHA and issue revision still match; otherwise
`issue-assess` v8 runs as a native child. Planning is then validated deterministically before any code
is written: every behavior must sit in exactly one coherent group and every criterion must be mapped.
A rejected plan gets one revision on the same planning thread; a plan that still fails ends the run
instead of proceeding on an unverifiable scope.

**Inside the adaptive loop**

```mermaid
%%{init: {"theme":"base","themeVariables":{"fontFamily":"ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif","fontSize":"12px","lineColor":"#71717A","edgeLabelBackground":"#FFFFFF","primaryTextColor":"#18181B"},"flowchart":{"nodeSpacing":26,"rankSpacing":26,"curve":"basis"}}}%%
flowchart TB
  sel([Next behavioral group]) --> red["RED: tests only<br/>primary · fresh session"]
  red --> rci["commit, push, observe the exact SHA"]
  rci --> rv{"RED verdict"}
  rv -->|"expected failure"| green["GREEN: implement the behavior<br/>primary · fresh session"]
  rv -->|"already passing"| ap["read-only investigation<br/>record as already implemented"]
  rv -->|"invalid setup, undiscovered"| red
  rv -->|"infrastructure"| infra["retry the provider run<br/>no correction consumed"] --> rci
  ap --> integ
  green --> gci["commit, push, observe the exact SHA"]
  gci --> gv{"remote result"}
  gv -->|passing| integ["test integrity +<br/>semantic review of each test"]
  gv -->|failing| prog{"progress classification"}
  prog -->|"progress, regression"| green
  prog -->|"no progress at threshold"| esc["one diagnosis · strong"] --> green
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

- A failing pipeline is **not** RED evidence. The verdict distinguishes expected failure, unrelated
  failure, undiscovered test, already-passing behavior, infrastructure failure and missing evidence. A
  test that failed before its assertion ran — module resolution, import or syntax error — is an
  **invalid** setup failure and is retried, not accepted.
- An already-passing behavior is recorded as such after a read-only investigation. No RED cycle is
  manufactured.
- Progress is decided in TypeScript from real failures, never by a model. Infrastructure failures,
  pending results and provider unavailability consume no correction budget and do not increment
  stagnation.
- The strong profile is an **exception path, not a stage**: an ordinary implementation completes
  without it. It is consulted for an evidence-backed planning uncertainty, an evidence-backed
  architectural signal, or two meaningful attempts without progress.
- Removing or skipping a test that was observed failing blocks the group unless a concrete written
  reason exists. Final verification also reviews each touched test semantically, because a green test
  with the same name and a deleted assertion is still green.
- The target project's tests, builds, lint and typecheck never run locally. Every observation comes
  from CI on the exact commit.
- The workflow creates a draft PR on the first commit and marks it ready only after verification
  reports every criterion verified. A `ready` outcome therefore means "review this", never "delivered".

```sh
t3 workflow start issue-implement \
  --input '{"project":"/absolute/path/to/project","repository":"owner/repo","issue":42}' \
  --key "issue-implement/owner-repo-42"
```

Full contract: [`docs/issue-implement.md`](docs/issue-implement.md).

### pr-prepare

Brings an existing PR to a verified, merge-ready state. It is the long-running correction loop: observe
CI, correct real failures, and stop at readiness.

```mermaid
%%{init: {"theme":"base","themeVariables":{"fontFamily":"ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif","fontSize":"12px","lineColor":"#71717A","edgeLabelBackground":"#FFFFFF","primaryTextColor":"#18181B"},"flowchart":{"nodeSpacing":26,"rankSpacing":26,"curve":"basis"}}}%%
flowchart TB
  s([PR + policy]) --> init["acquire PR lease<br/>adopt or create worktree"]
  init --> obs["observe checks and statuses<br/>on the exact head"]
  obs --> st{"result"}
  st -->|"pending or<br/>infrastructure"| wait["wait, or retry the provider<br/>no correction consumed"]
  wait --> round
  st -->|failing| cls["classify progress"]
  cls -->|"stagnation<br/>threshold"| dia["diagnosis · strong"]
  dia --> corr
  cls --> corr["fresh correction<br/>primary"]
  corr --> push["inspect the real diff,<br/>commit and push"]
  push --> round(("next round"))
  round --> obs
  st -->|passing| gate{"merge gate<br/>head · reviews · draft<br/>docs · closing refs"}
  gate -->|blockers| blocked([Typed blocked result])
  gate -->|ready| ok(["ready · no merge"])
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

- Each correction is a **fresh session** with a compact, structured attempt history instead of a
  transcript. The workflow owns memory; the model does not accumulate conversation.
- A failed correction session that left worktree changes or moved HEAD blocks the run instead of being
  retried blindly.
- Escalation happens once per stagnation episode at the configured threshold, default two meaningful
  corrections without observable progress.
- Readiness means the merge gate is satisfied **at the exact head** — not that anything was merged,
  and not that closing references were reconciled.

```sh
t3 workflow start pr-prepare \
  --input '{"project":"/absolute/path/to/project","repository":"owner/repo","pullRequest":123,
            "verification":{"require":["test"],"branchProtection":"none","reviewsRequired":false}}' \
  --key "pr-prepare/owner-repo-123"
```

Full contract: [`docs/pr-delivery.md`](docs/pr-delivery.md).

### pr-merge

Deterministic and model-free. It runs no agent, and it deliberately revalidates everything instead of
trusting an earlier `pr-prepare` result.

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

- `--match-head-commit` makes a concurrent push fail the merge instead of merging an unverified head.
- No force push, no `--admin`, no protection bypass. An expired lease is never taken over automatically.
- A successful exit code is not success: the PR state, merge commit and merge time are re-read from
  GitHub.
- The three terminal outcomes are distinct on purpose. Merged is not the same as verified, and the
  result says which one happened.

```sh
t3 workflow start pr-merge \
  --input '{"project":"/absolute/path/to/project","repository":"owner/repo","pullRequest":123,
            "expectedHead":"<verified-head-sha>",
            "verification":{"require":["test"],"branchProtection":"none","reviewsRequired":false}}' \
  --key "pr-merge/owner-repo-123"
```

Full contract: [`docs/pr-delivery.md`](docs/pr-delivery.md).

### pr-delivery

A thin `T3.invoke` composition. It holds no lease of its own.

```mermaid
%%{init: {"theme":"base","themeVariables":{"fontFamily":"ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif","fontSize":"12px","lineColor":"#71717A","edgeLabelBackground":"#FFFFFF","primaryTextColor":"#18181B"},"flowchart":{"nodeSpacing":26,"rankSpacing":26,"curve":"basis"}}}%%
flowchart LR
  s([PR]) --> p["pr-prepare"] --> q{"ready?"}
  q -->|no| b([Return blockers])
  q -->|yes| m["pr-merge<br/>expected head"] --> r([Delivery result])
  classDef step fill:#F4F4F5,stroke:#52525B,color:#18181B,stroke-width:1.5px
  classDef ok fill:#F0FDF4,stroke:#15803D,color:#052E16,stroke-width:1.5px
  classDef bad fill:#FEF2F2,stroke:#B91C1C,color:#450A0A,stroke-width:1.5px
  class s,p,q,m step
  class r ok
  class b bad
```

Preparation runs first and always; merge runs only when preparation returns `ready`, and receives the
prepared head as `expectedHead`. A non-ready preparation ends the run with its blockers. No additional
model layer sits between the two children.

```sh
t3 workflow start pr-delivery \
  --input '{"project":"/absolute/path/to/project","repository":"owner/repo","pullRequest":123,
            "verification":{"require":["test"],"branchProtection":"none","reviewsRequired":false}}' \
  --key "pr-delivery/owner-repo-123"
```

Full contract: [`docs/pr-delivery.md`](docs/pr-delivery.md).

### Progress and stagnation

Both long-running workflows share one progress policy in `workflows/pr-delivery/engine-logic.ts`.
Comparison uses test identities (`file::test name`) when the provider exposes reliable test records, and
falls back to check-level identities otherwise. The outcomes are `resolved`, `progress`,
`no-observable-progress`, `regression`, `inconclusive` and `infrastructure-failure`. Only meaningful
corrections without observable progress increment stagnation; pending results, inconclusive evidence,
infrastructure failures and no-change attempts do not. Two consecutive increments reach the default
threshold and trigger one diagnosis per episode.

The workflows do not share budgets: defaults differ (for example `pr-prepare` allows six corrections and
`issue-implement` eight, with per-group RED attempts and a final-verification count of its own). Use each
workflow's input table in `docs/` rather than assuming they are interchangeable.

## Architecture

The repository adds no engine, scheduler or memory service. It is a set of definitions and helpers on
top of what T3 already provides.

| Layer | Responsibility |
| --- | --- |
| T3 workflow engine | Runs the body, journals every named primitive, replays after a wake or restart, pauses failed runs. |
| Deterministic steps | Git, GitHub reads and mutations, filesystem inspection, validation, report assembly, merge gating, cleanup. No model. |
| Agent steps | Ordinary T3 threads with a self-contained brief and an optional structured return schema. |
| Model policy | Two shared profiles in `~/.config/t3-workflows/models.json`, resolved in one journaled step per run. |
| State | `T3.store` records namespaced by repository, issue or PR. No external database, RAG system or memory service. |

Durability comes from the primitives, not from conventions: named steps return their stored value on
replay, so a resumed run does not repeat a commit, a merge or an agent turn that already completed. That
is also why primitive names must be unique within a run and why loops use distinct names.

### Repository layout

```text
workflows/                 T3 definitions (only top-level .ts files are loaded)
  models/                  shared profile resolution and the bounded fallback runner
  issue-assess/            shared definitions, pure routing, read-only context
  issue-decompose/         semantic coverage, publication and recovery logic
  issue-implement/         body, plan validation, ownership, worktree operations
  pr-delivery/             pure decision logic, CI adapters, git integration
  codebase-analysis.ts     two-model read-only investigation
  issue-assess*.ts         versioned entry points: v1, v2, v7 and v8 compatibility, v9 current
  issue-decompose.ts       v2
  issue-implement.ts       v1, re-exported from its folder
  pr-delivery.ts           three definitions: pr-prepare v1, pr-merge v1, pr-delivery v4
tests/                     Node test files for the deterministic surface
archive/                   retired definitions and history T3 must not load
docs/                      contracts per workflow, API notes, model template, validation evidence
AGENTS.md                  rules for changing this repository
```

Subfolders are helpers, not definitions. A file added under `workflows/` is discovered; an imported
helper that already ran is not re-read without a new module path or a server restart.

### Reload behaviour

Discovery and replacement behave differently, and the distinction matters while developing:

- A **new** definition file under the watched directory is discovered without a restart.
- An **in-place edit** to an already loaded body is not reliably picked up. Adding or removing any file
  forces a rescan, which is a practical workaround, but do not assume the edit is live.
- Editing an **imported helper** requires a new module path (this repository versions helpers) or a
  server restart, because Node's module cache serves the old module.
- Restart T3 once after creating or changing the `~/.t3/workflows` symlink so its watcher binds to the
  new target.

The version-specific evidence is recorded in [`docs/t3-workflow-api.md`](docs/t3-workflow-api.md).
Version bumps are the reliable way to change a body that has unfinished runs; never remove a version
with a live run.

## Model policy

Workflows name only two profiles. Which provider or model backs them is configuration, never workflow
logic.

| Profile | Used for |
| --- | --- |
| `primary` | Routine assessment, decomposition, planning, test writing, implementation, correction, verification. |
| `strong` | Independent review, architectural reasoning, stagnation diagnosis and bounded escalation. |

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

`instanceId` names the T3 runtime instance. `model` is an OpenCode `provider/model` slug. Resolution
happens inside a journaled `models` step, so a running or paused run keeps the models it resolved even
if the file changes later. The real file is never committed; [`docs/models.example.json`](docs/models.example.json)
is the template.

### Precedence

Highest first:

1. **explicit invocation override** — `payload.models.<role>` for this run only.
2. **workflow-specific configuration** — `workflows.<workflow>.<role>` in the config file.
3. **the role's shared profile** — `profiles.primary` or `profiles.strong`.

Unknown workflows and unknown roles are rejected, not ignored.

### Fallbacks and escalation

These are different mechanisms and should not be conflated:

- **Availability fallback** is infrastructure. Ordered candidates behind a profile or override are tried
  only for rate limits, exhausted quotas, model-access or authorization errors, unreachable providers,
  and turns that died before completing. It is never triggered by incorrect code, a failing test, a
  timeout or output that did not match its schema. The list is finite, so an identical fallback is one
  bounded retry.
- **A mutating session** is retried on a new model only when it left the worktree unchanged. If it left
  changes or moved HEAD, the run blocks with `fallback-blocked` so a person can reconcile first.
- **Escalation** is engineering judgment. The strong profile is called only for a concrete,
  evidence-backed uncertainty, an evidence-backed architectural signal, or repeated attempts without
  progress — and only at workflow-specific points with their own budgets.

### Roles

| Workflow | Roles |
| --- | --- |
| `codebase-analysis` | `explore` → primary, `analyze` → strong |
| `issue-assess` | `assessment` → primary, `stronger` → strong |
| `issue-decompose` | `decomposition` → primary, `assessment` → primary, `stronger` → strong |
| `issue-implement` | `planning`, `tests`, `implementation`, `verification` → primary; `diagnosis` → strong |
| `pr-prepare` | `correction` → primary, `diagnosis` → strong |

## Verification and safety

The invariants worth knowing before running anything mutating:

- **One owner per resource.** Version-independent `T3.store` leases serialise runs per issue and per PR.
  An expired lease is never taken over automatically; it returns an explicit manual-recovery blocker.
- **Exact-head evidence.** CI must be observed on the commit being evaluated. Missing, pending, skipped,
  neutral, cancelled, stale or unreadable evidence never counts as a pass.
- **No silent overwrite.** A worktree must belong to the expected repository, be clean and be at the
  expected commit. Caller-supplied worktrees are preserved unless cleanup is explicitly authorized.
- **No forced merge.** No `--admin`, no force push, no protection bypass, and the merge is pinned to the
  expected SHA.
- **No false success.** A merge is confirmed by re-reading the PR, and the merged commit is verified by
  CI before the run claims validation.
- **Fail-closed ownership handoff.** The `issue-implement` phase marker is written only by deterministic
  steps, so an incomplete implementation cannot become deliverable through the GitHub UI.

### CI observation

Provider-neutral observation is implemented for GitHub check runs and commit statuses, and
GitHub Actions plus CircleCI have log and retry adapters. Other providers are read-only: a failure is
reported with the evidence available, never assumed transient and never assumed passing.

| Provider | Observed from | Failure logs | Infrastructure retry |
| --- | --- | --- | --- |
| GitHub Actions | Check runs | `gh run view --log-failed` | `gh run rerun --failed` |
| CircleCI | Commit status or check run | CircleCI CLI failure report | workflow rerun from failed |
| Other statuses | Commit status | Description only | Unsupported, reported |

Only the GitHub Actions path has been exercised in live runs. CircleCI support is covered by
deterministic tests and a recorded earlier implementation, not by a current live run.

## Validation

Deterministic tests cover the decision surface; live runs cover what tests cannot. Both are evidence,
and the table says which is which.

| Area | Deterministic tests | Live runtime evidence | Not yet exercised live |
| --- | --- | --- | --- |
| Test suite | 239 passing ([command](#tests)) | — | — |
| Model policy | 23 | Profile resolution, payload override, availability fallback | — |
| `codebase-analysis` | Resolution only | Complete primary → strong run | — |
| `issue-assess` | 49 | Read-only routing and readiness runs | — |
| `issue-decompose` | 34 | Three preview runs, one accepted | Publication, native links, interrupted publish |
| `issue-implement` | 101 | Two end-to-end campaigns, one corrected build | Third-party CI providers |
| `pr-prepare` / `pr-merge` | 32 | Blocked-path probes and an earlier finalization implementation | Successful merge through the current `pr-merge` |
| `pr-delivery` | Shared | Composition returning blockers | End-to-end delivery |

What that means in practice:

- `issue-implement` has the strongest evidence: a corrected-build campaign on a disposable repository
  reached `ready` with five behavioral groups, three real RED → GREEN cycles, two legitimately
  already-passing behaviors, every recorded commit an ancestor of the delivered head, and CI observed on
  each exact SHA.
- An **earlier** `ready` run from the same campaign is not presented as success. Its branch had lost the
  earlier TDD commits after a resume defect, which is why recorded commits are now proven ancestors
  before a group is trusted.
- `pr-delivery` has exercised composition and the blocked path, not a live successful merge. The
  refactored `pr-merge` reuses a finalization path that was validated in an earlier implementation.
- Live evidence comes from private fixtures, so it is described rather than linked as publicly
  reproducible proof.

Run ids, commit SHAs, defect history and per-workflow evidence are recorded in
[`docs/validation.md`](docs/validation.md).

## Limitations

- **GitHub only** for issues and pull requests, through `gh`. CI observation is provider-neutral, but
  only GitHub Actions has live coverage.
- **Fork pull requests are rejected.** The workflows push to `origin`, which is correct only for
  same-repository branches.
- **Language models are probabilistic.** Deterministic steps make the procedure reliable; they cannot
  make a model's judgment correct. Every semantic conclusion is either verified by code or recorded as
  a judgment.
- **RED evidence depends on provider detail.** Without test identities, the workflow falls back to
  normalised failure signatures and reports the limitation instead of inventing certainty.
- **Skill loading is agent-reported.** T3 exposes no provider skill event, so availability is verified
  on disk while loading is recorded as reported. Skill text is inlined into briefs so the method reaches
  the model regardless.
- **Branch protection may be unreadable.** When GitHub cannot expose protection or review policy,
  callers must state it, otherwise merge eligibility stays blocked.
- **Runs advance only while the T3 server that started them is alive.** A paused run waits for an
  operator; a cancelled run cannot resume.
- **No strategic orchestration.** Choosing which issue or PR to work on, and running several at once, is
  outside this repository.
- **No `pr-review`, no `issue-triage`, no deployment.** Implementation stops at a review-ready PR, and
  delivery stops after merge verification and cleanup.

## Documentation and development

- [`docs/issue-assess.md`](docs/issue-assess.md) — dimensions, completion evidence, outcomes, limitations.
- [`docs/issue-decompose.md`](docs/issue-decompose.md) — decomposition contract, validation, semantic audit, publication and recovery.
- [`docs/issue-implement.md`](docs/issue-implement.md) — inputs, TDD procedure, escalation, durable state, handoff.
- [`docs/pr-delivery.md`](docs/pr-delivery.md) — inputs, memory, decision policy, merge gates, provider adapters.
- [`docs/validation.md`](docs/validation.md) — runs, commits, defects and what remains unverified.
- [`docs/t3-workflow-api.md`](docs/t3-workflow-api.md) — API notes verified against the installed build.
- [`docs/models.example.json`](docs/models.example.json) — model configuration template.
- [`AGENTS.md`](AGENTS.md) — repository rules for contributors and agents.
- [`archive/README.md`](archive/README.md) — retired definitions kept out of the loader's path.

### Tests

```sh
node --test --experimental-strip-types tests/*.test.ts
```

The suite uses temporary disposable Git repositories for diff, fingerprint, worktree-identity and
commit recovery checks. It never runs a target project's test suite. This repository has no remote CI.

### Changing a workflow

1. Read [`AGENTS.md`](AGENTS.md), then [`docs/t3-workflow-api.md`](docs/t3-workflow-api.md).
2. Keep the procedure in TypeScript and model policy in the shared profiles. Do not add an orchestration
   layer, event bus or scheduler.
3. Use T3 primitives and only erasable TypeScript. Never import from `effect`; `T3`, `Effect`, `Schema`,
   `Option`, `Duration` and `Schedule` are globals.
4. Put I/O, clock reads, randomness and store or API access inside `step` or `onEnd`.
5. Keep primitive names unique within a run; loops need distinct names.
6. Bump `version` when changing a body that has unfinished runs, and keep the old version until they end.
7. Add deterministic tests for the decision surface, then run a real workflow against a safe target and
   record what was actually validated.

Add a workflow only for a concrete need. Do not pre-build the speculative workflows named in the
limitations.

## Acknowledgments

- [T3 Code](https://t3.codes) and its native durable workflow engine.
- Matt Pocock's engineering skills, inlined into agent briefs: [`diagnosing-bugs`](https://github.com/mattpocock/skills)
  and `tdd`.
- The r/DeepSeek post
  [*"You guys asked about my DSV4.1 Flash 1017 + Orca setup"*](https://www.reddit.com/r/DeepSeek/comments/1xg0ymi/you_guys_asked_about_my_dsv41_flash_1017_orca/)
  for the approach that inspired this collection.
- The earlier README layout was adapted from
  [othneildrew/Best-README-Template](https://github.com/othneildrew/Best-README-Template) (MIT); this
  version redesigns it around the workflow architecture.
