# issue-delivery

`issue-delivery` runs the whole lifecycle of **one issue** by composing the
workflows that already own each stage. It implements nothing, assesses nothing,
reviews nothing and merges nothing itself: every model turn belongs to a child.

- Entry: `workflows/zz-issue-delivery.ts` (re-export only; the file name sorts
  last on purpose — see [Composition and load order](#composition-and-load-order))
- Body: `workflows/issue-delivery/definition.ts` — `issueDeliveryWorkflow`, version 1
- Pure decisions: `workflows/issue-delivery/core.ts`
- Shared contracts: `shared/delivery-contract.ts`, `shared/review-contract.ts`,
  `shared/triage-contract.ts`
- Child definitions: `workflows/shared/children.ts`
- Tests: `tests/issue-delivery.test.ts`, `tests/delivery-contract.test.ts`

It takes no lease of its own. The children own their leases, and an outer lease
would deadlock them.

## Inputs

```json
{
  "project": "/abs/registered/project",
  "repository": "owner/repo",
  "issue": 42,
  "baseBranch": "main",
  "worktree": "/abs/existing/worktree, optional",
  "assessment": { "…": "an optional fresh issue-assess result" },
  "triage": { "mode": "auto", "createResidualIssue": false },
  "publication": { "authorize": false },
  "merge": { "authorize": false, "mode": "review-only", "method": "squash", "deleteRemoteBranch": false },
  "verification": { "require": ["test"], "providers": ["github-actions"], "branchProtection": "none", "reviewsRequired": false },
  "labels": { "readyForAgent": ["ready-for-agent"] },
  "docs": { "adr": ["docs/adr/"] },
  "budgets": { "corrections": 2, "maxMinutes": 480, "reviewMinutes": 45, "implementationMinutes": 480, "ciPollSeconds": 60, "ciTimeoutMinutes": 40 },
  "agent": { "runtimeMode": "full-access" }
}
```

Required: `project`, `repository`, `issue`.

### Two delivery modes

| Mode | Payload | Result |
| --- | --- | --- |
| **Review-only** (default) | `merge` absent, or `authorize: false` | `reviewed`: an independently reviewed, CI-verified PR, **not merged**. |
| **Authorized** | `merge: { "authorize": true, "mode": "authorized" }` | Full lifecycle including the merge, with integrated verification. |

`mergeAuthorized` accepts only that explicit shape. A `ready-for-agent` label
never authorizes a merge, and neither does a previous approval.

## Lifecycle

```text
triage (when required)
  → assess (reuse a fresh supplied or stored assessment)
  → decompose (only when the assessment says so and publication is authorized)
  → implement (issue-implement, supplied assessment)
  → review (pr-review, fresh independent session)
  → correct (pr-prepare with the review findings) → review again → bounded
  → prepare (pr-prepare; may move the head)
  → approve (revalidate the review for the exact prepared head)
  → merge (pr-merge, expectedHead = approved head) — only when authorized
  → verify (integrated verification from pr-merge)
  → delivery result
```

Every child is a native `T3.invoke` with the definition object, never a name.
Keys are scoped to the parent run, so replay reuses the child while a new parent
run starts its own.

### Triage and assessment

- Triage runs when a fresh published triage record and a fresh assessment are not
  both already available. `triage.mode` is `auto | skip | publish`.
- The lifecycle maps triage actions onto stages:
  `implement` → proceed, `partially-delivered` → proceed with its residual,
  `assess` → assess, `decompose` → decompose, and
  `needs-info | requires-human | blocked | duplicate | obsolete |
  not-implementation | already-delivered | inconclusive` → a typed terminal
  outcome with no implementation.
- Assessment is reused only through `reusableAssessment`: its `baseSha` **and**
  issue revision must still match, and the outcome must be actionable. A stale
  assessment is re-derived, not trusted.
- An inconclusive or low-confidence assessment never reaches implementation.

### Decomposition

`issue-decompose` runs only when triage or the assessment says the issue must be
split **and** `publication.authorize` is true. Otherwise the result reports the
decomposition need in preview. The validated slices are returned for a future
orchestrator; descendants are never implemented recursively inside one delivery
run.

### Implementation

`issue-implement` receives the fresh assessment and keeps every mechanism it
owns: eligibility, ownership, isolated worktree, adaptive TDD, remote RED/GREEN
evidence, characterization, evidence ancestry, final verification and the PR
phase marker. `implementationAccepted` is the gate; a failed, incomplete or
blocked implementation never advances.

An existing implementation PR is reconciled, not duplicated: the recorded PR
number, the workflow's own marker and the durable child state decide.

### Review, correction and re-review

After a PR exists, `pr-review` runs in a fresh independent session. If it returns
blocking findings, `correctionDecision` decides whether to correct. A correction
is a `pr-prepare` invocation whose `review` payload carries the concrete
findings, the reviewed head, the requirements fingerprint and the unresolved
obligations.

That correction path exists precisely because **CI is often already green** when
a review rejects a head; waiting for a CI failure would be a dead end. See
[`review-correction.md`](review-correction.md).

After a correction the lifecycle:

1. inspects the actual changes the child reported,
2. obtains the new head,
3. verifies required CI evidence,
4. runs a **new** `pr-review`, because the previous approval is now stale.

Corrections are bounded (`budgets.corrections`) and must show progress: the same
unchanged blocking findings stop the loop instead of repeating. An unresolved
blocking finding prevents delivery.

### Preparation and exact-head approval

`pr-prepare` may move the head, so an approval obtained before it is not valid
after it. The lifecycle reads the persisted review record and revalidates it with
`recordApproval` for the **prepared** head: repository, PR, base, issue
references, issue revision and requirements digest all participate. If it is not
an approval for that head, the lifecycle reviews again or returns blocked.

Immediately before invoking `pr-merge`, the gate is evaluated again and the
approved head is passed as `expectedHead`. `mergeGate` requires: authorized,
approved head equals the current candidate, no unresolved findings, passing CI on
that candidate, an acceptable implementation phase and no human-decision or
budget blocker. A `pr-merge` result of `head-changed` is a rejected stale
approval, not a merge.

### Human decisions

A human decision returns a structured `needs-human` or `blocked` result. The run
does not hold an LLM session waiting for an answer and never invents one.

## Recovery and ownership

- `DeliveryState` is persisted at `issue-delivery/v1/<owner>/<repo>#<n>/state`
  after every stage transition: stage, mode, base SHA, issue revision, child run
  ids, PR number, reviewed head, review outcome and correction count.
- `reconcileStage` decides whether a recorded stage is still valid. A changed base
  or issue revision, or an unrecorded PR, restarts from triage instead of
  duplicating work.
- `resumeStage` resumes at the merge boundary only when the approval still
  matches the current head and CI still passes; otherwise at review or prepare.
- No lease is acquired here. `issue-implement` owns the issue lease,
  `pr-prepare`/`pr-merge` own the PR lease, and `issue-triage`/`issue-decompose`
  own the issue lease for their mutations.
- No polling loop exists here; the children own their durable waits.
- A merged PR with failed or unverified integrated verification is **not**
  reported as delivered.

## Result

```json
{
  "repository": "owner/repo", "issue": 42, "issueUrl": "…", "title": "…",
  "outcome": "delivered | reviewed | needs-decomposition | blocked | needs-human | already-delivered | budget-exhausted",
  "mode": "review-only | merge",
  "stage": "…", "summary": "…", "rationale": "…",
  "triage": { "run": "…", "action": "…", "mode": "…" },
  "assessment": { "source": "…", "outcome": "…", "fresh": true, "baseSha": "…", "issueRevision": "…", "run": "…" },
  "decomposition": { "run": "…", "outcome": "…", "actionable": [91], "blocked": [] },
  "implementation": { "run": "…", "outcome": "…", "pullRequest": 41, "url": "…", "head": "…", "readyForReview": true },
  "review": { "run": "…", "outcome": "…", "approvedHead": "…", "findings": [], "requirements": [] },
  "corrections": [{ "attempt": 1, "prepareRun": "…", "reviewRun": "…", "outcome": "…", "head": "…" }],
  "ci": { "state": "passing", "head": "…", "evidence": "complete" },
  "merge": { "run": "…", "status": "merged", "mergeCommit": "…", "validated": true },
  "verification": { "integrated": true, "state": "passing", "note": "…" },
  "childRuns": [{ "stage": "…", "workflow": "…", "run": "…", "outcome": "completed" }],
  "blockers": ["…"], "nextAction": "…",
  "snapshot": { "baseSha": "…", "issueRevision": "…" },
  "models": [], "limitations": []
}
```

Every field is typed; a future orchestrator can act on `outcome`, `stage`,
`childRuns`, `blockers` and `nextAction` without reading prose.

## Composition and load order

T3 executes every top-level `workflows/*.ts` in **file-name order** and refuses a
`(name, version)` registered twice. A definition module imported by several
entries is executed once and cached — by whichever entry loads first.

Consequently the `issue-delivery` entry must sort **after** every child's entry it
imports, or the child's own entry executes its definition module a second time
and the loader refuses it. That is why the entry file is
`workflows/zz-issue-delivery.ts`, and why `tests/registration.test.ts` enforces
the rule for every shared definition module. The file name is not the workflow
name: run it as `issue-delivery`.

## Launching the complete single-issue lifecycle

```sh
# Review-only: implement, review, correct if needed, prepare and verify.
# Nothing is merged.
t3 workflow start issue-delivery \
  --input '{"project":"/abs/registered/project","repository":"owner/repo","issue":42,
            "verification":{"require":["test"],"branchProtection":"none","reviewsRequired":false}}' \
  --key "issue-delivery/owner-repo-42-review-20261203"

# Authorized delivery: the full lifecycle, including the merge.
t3 workflow start issue-delivery \
  --input '{"project":"/abs/registered/project","repository":"owner/repo","issue":42,
            "merge":{"authorize":true,"mode":"authorized"},
            "verification":{"require":["test"],"branchProtection":"none","reviewsRequired":false}}' \
  --key "issue-delivery/owner-repo-42-merge-20261203"

t3 workflow show <run> --json
```

## Limitations

- One issue per run. A parent with slices is decomposed, never recursively
  delivered.
- GitHub only, through `gh`.
- The lifecycle starts no agent of its own; model attempts are recorded by each
  child run, listed in `childRuns`.
- Native end-to-end validation uses a disposable repository; the exact paths
  exercised are recorded in [`validation.md`](validation.md).
- Concurrency across issues is intentionally out of scope; a future orchestrator
  owns it.

## Tests

```sh
node --test --experimental-strip-types tests/issue-delivery.test.ts tests/delivery-contract.test.ts
```
