# Lifecycle contracts: `pr-review`, `issue-triage`, `issue-delivery`

This note fixes the shared boundaries for the three workflows that complete the
lifecycle. It is the coordination contract: each definition owns its procedure,
but the payloads, results, store keys and gate semantics below are shared.

The pure contract modules are the authority:

- [`workflows/shared/review-contract.ts`](../workflows/shared/review-contract.ts)
- [`workflows/shared/triage-contract.ts`](../workflows/shared/triage-contract.ts)
- [`workflows/shared/delivery-contract.ts`](../workflows/shared/delivery-contract.ts)

They carry no T3, Effect or filesystem access, so `node --test` proves the gates
that make composition safe. A workflow must not re-implement a rule that lives
in one of them.

## File ownership

| Owner | Files |
| --- | --- |
| coordinator | `workflows/shared/*`, `workflows/models/config.ts`, `workflows/pr-delivery.ts`, `workflows/pr-delivery/definition.ts`, entry-file refactors, `README.md`, `docs/validation.md`, this file |
| `pr-review` | `workflows/pr-review.ts`, `workflows/pr-review/**`, `tests/pr-review.test.ts` |
| `issue-triage` | `workflows/issue-triage.ts`, `workflows/issue-triage/**`, `tests/issue-triage.test.ts` |
| `issue-delivery` | `workflows/issue-delivery.ts`, `workflows/issue-delivery/**`, `tests/issue-delivery.test.ts` |
| coordinator | `docs/pr-review.md`, `docs/issue-triage.md`, `docs/issue-delivery.md` |

A worker does not edit another worker's files, does not edit `README.md`, and
does not touch ContextNetwork.

## Definition imports

T3 registers a definition by executing its file. Importing a **top-level entry
file** from another definition registers it twice and fails to load. Therefore:

- an entry file (`workflows/<name>.ts`) re-exports from `workflows/<name>/definition.ts`;
- the body and the `workflow(...)` call live in the subfolder;
- a composing definition imports the subfolder module, never the entry.

`workflows/shared/children.ts` already imports every child this way:
`assessWorkflowV9`, `issueTriageWorkflow`, `prReviewWorkflow`,
`implementationWorkflow`, `prepareWorkflow`, `mergeWorkflow`, `decomposeWorkflow`.

Each new definition must export its definition object under a stable name:
`prReviewWorkflow`, `issueTriageWorkflow`, `issueDeliveryWorkflow`.

### File-name order is part of the contract

Verified by running the composed lifecycle (`docs/t3-workflow-api.md`):

- T3 executes every top-level `workflows/*.ts` **in file-name order** and refuses
  a `(name, version)` registered by two of them.
- Node caches a module by address, so a definition module imported by several
  entries is executed once — by whichever entry loads first — and every later
  entry receives the cached module.
- A definition module is therefore executed a *second* time when a composer whose
  entry sorts **before** the child's entry imports it: the composer executes it,
  then the child's own entry executes it again.
- `workflows/zz-issue-delivery.ts` exists because of this. It sorts after every
  child this workflow composes, so all children are already cached. The file name
  is not the workflow name.
- `tests/registration.test.ts` enforces the rule for every shared definition
  module. Adding a composer whose entry name sorts before a child breaks it, and
  that test fails before a native run is needed.

## Model roles

Registered in `workflows/models/config.ts`; resolved once per run inside a
journaled `models` step through `resolveWorkflowModels` and started through
`agentWithFallback`.

| Workflow | Roles | Default |
| --- | --- | --- |
| `pr-review` | `review` | `strong` (independent challenge is the job) |
| `issue-triage` | `triage`, `stronger` | `primary`; `strong` only for a triggered escalation |
| `issue-delivery` | none | every model turn belongs to a child |

A missing profile, unknown role or malformed model fails that step; it never
silently falls back. Availability fallbacks apply exactly as before.

## `pr-review`

Read-only with respect to the repository and GitHub. It observes, it never
corrects, merges, labels or closes.

Payload (repository conventions, optional fields resolved deterministically):

```json
{
  "project": "/abs/registered/project",
  "repository": "owner/repo",
  "pullRequest": 41,
  "expectedHead": "<sha, optional>",
  "issues": [7],
  "objective": "What the PR promised",
  "acceptanceCriteria": ["..."],
  "assessment": { "outcome": "ready", "baseSha": "…", "issueRevision": "…" },
  "implementationReport": { "summary": "…", "claims": ["…"] },
  "verification": {
    "require": ["test"],
    "providers": ["github-actions", "circleci"],
    "includeMergeRef": true,
    "branchProtection": "none",
    "reviewsRequired": false
  },
  "docs": { "instructions": ["AGENTS.md"], "adr": ["docs/adr/"], "glossary": ["GLOSSARY.md"] },
  "ciObservation": { "state": "passing", "head": "<sha>", "evidence": "complete", "checks": [] },
  "models": { "review": { "instanceId": "…", "model": "…" } },
  "budgets": { "maxMinutes": 45, "explorationMinutes": 25 },
  "agent": { "runtimeMode": "full-access", "timeout": "25 minutes" }
}
```

Required: `project`, `repository`, `pullRequest`. Omitted head, base, draft
state, issue references and CI are read from GitHub for the exact head.

Result: the `ReviewRecord` fields plus transport fields, so
`reviewApprovalFromResult` and `recordApproval` accept it directly:

```json
{
  "repository": "owner/repo",
  "pullRequest": 41,
  "url": "https://github.com/owner/repo/pull/41",
  "outcome": "approved | changes-required | inconclusive | blocked",
  "approved": true,
  "completed": true,
  "snapshot": {
    "repository": "owner/repo", "pullRequest": 41,
    "head": "<sha>", "base": "<sha>", "baseBranch": "main",
    "issueRefs": [7], "issueRevision": "7@2026-11-30T10:00:00Z",
    "requirementsFingerprint": "<digest>", "reviewedAt": "<iso>"
  },
  "findings": [
    {
      "id": "F1", "severity": "blocking | non-blocking | inconclusive",
      "category": "requirements | behaviour | architecture | regression | security | tests | test-weakening | scope | documentation | compatibility",
      "requirement": "verbatim invariant threatened",
      "file": "src/x.js", "line": 42,
      "evidence": ["concrete observation"],
      "defect": "what is wrong", "correction": "what to do instead"
    }
  ],
  "verifiedRequirements": [{ "id": "C1", "requirement": "…", "status": "verified", "evidence": ["…"], "note": "" }],
  "unresolvedObligations": ["…"],
  "ciPassing": true,
  "ci": { "state": "passing", "head": "<sha>", "evidence": "complete", "checks": [] },
  "sources": ["AGENTS.md", "docs/adr/0007.md"],
  "models": [],
  "limitations": [],
  "summary": "…",
  "nextAction": "…"
}
```

Persistence (T3 store, one record per head, plus an index):

- `reviewKey(repository, pullRequest, head)` — the durable `ReviewRecord`
- `reviewLatestKey(repository, pullRequest)` — `{ head, outcome, reviewedAt }`

The outcome is decided by `deriveReviewOutcome`, never by the model. The model
returns findings and per-requirement verdicts; the workflow decides whether that
is an approval. A fresh independent session does the review; the implementer's
report and the assessment are context, never requirements.

## `issue-triage`

Preview by default; publication requires an explicit decision. It routes, it does
not implement and does not invent requirements.

Payload:

```json
{
  "project": "/abs/registered/project",
  "repository": "owner/repo",
  "issue": 42,
  "baseBranch": "main",
  "mode": "preview | publish",
  "publication": {
    "authorize": false,
    "leaseMinutes": 60,
    "createResidualIssue": false,
    "inheritLabels": ["area:search"]
  },
  "labels": { "needsTriage": ["needs-triage"], "readyForAgent": ["ready-for-agent"] },
  "docs": { "adr": ["docs/adr/"], "glossary": ["GLOSSARY.md"] },
  "requirements": { "acceptanceHeadings": ["acceptance criteria"] },
  "assessment": { "outcome": "…", "baseSha": "…", "issueRevision": "…" },
  "budgets": { "maxMinutes": 30 },
  "agent": { "runtimeMode": "full-access", "timeout": "20 minutes" }
}
```

Required: `project`, `repository`, `issue`. Default mode is `preview`.

The deterministic gate is `triageDecision` in the shared contract. Triage may
invoke `issue-assess` v9 as a child — it does not build a second assessment
engine. Mapping the assessment onto an action is `actionFromAssessment`. An
inconclusive assessment is `inconclusive`, never `implement`. A `ready` label
routes to `assess`, never straight to implementation.

Result fields (typed, consumed by `issue-delivery`):

```json
{
  "repository": "owner/repo", "issue": 42,
  "issueUrl": "https://github.com/owner/repo/issues/42",
  "action": "implement | assess | decompose | needs-info | requires-human | already-delivered | partially-delivered | duplicate | obsolete | not-implementation | blocked | inconclusive",
  "mode": "preview | publish",
  "routing": { "kind": "…", "outcome": "…", "reason": "…", "excluded": false },
  "requirements": "sufficient | missing | needs-decision | contradictory | unknown",
  "delivery": "none | partial | unverified | delivered | superseded",
  "dependencies": [{ "number": 12, "state": "OPEN", "relation": "blocked-by" }],
  "evidence": [{ "ref": "PR #33", "kind": "pull-request | test | documentation | commit | assessment", "detail": "…" }],
  "residual": {
    "title": "…", "requirement": "…", "acceptanceCriteria": ["…"],
    "evidence": ["…"], "deliveredBy": [33]
  },
  "assessment": { "source": "supplied | invoked | none", "outcome": "…", "fresh": true, "baseSha": "…", "issueRevision": "…" },
  "proposedChanges": [{ "kind": "label | sub-issue | blocked-by | comment", "detail": "…", "rationale": "…" }],
  "appliedChanges": [{ "kind": "label | sub-issue | blocked-by", "detail": "…", "number": 91, "url": "…" }],
  "humanDecisions": ["…"],
  "blockers": ["…"],
  "snapshot": { "baseSha": "…", "issueRevision": "…", "assessedAt": "<iso>" },
  "fresh": true,
  "models": [], "limitations": [], "nextAction": "…"
}
```

Persistence: `triageKey(repository, issue)` holds `TriageRecord`. It is written in
both modes. `triageAuthorization` is the only thing that lets delivery treat a
triage record as permission to implement; preview records never authorize.

Publication rules:

- only validated, authorized changes;
- labels only from the repository's label set;
- a residual sub-issue only when `publication.createResidualIssue` and a real
  residual obligation exist; it is linked as a native sub-issue of the original
  parent; the original hierarchy and body are preserved;
- duplicate prevention: a marker `<!-- t3-issue-triage: parent=<n> residual=<id> intent=<hash> -->`
  and a repository lookup before any create;
- never close an issue because a PR merged, never rewrite acceptance criteria,
  never apply a ready label to pass an eligibility gate.

## `issue-delivery`

Composes the lifecycle for exactly one issue. It duplicates no implementation,
assessment, review or merge logic, and takes no lease of its own.

Payload:

```json
{
  "project": "/abs/registered/project",
  "repository": "owner/repo",
  "issue": 42,
  "baseBranch": "main",
  "worktree": "/abs/existing/worktree, optional",
  "assessment": { "…": "optional fresh issue-assess result" },
  "triage": { "mode": "auto | skip | publish", "createResidualIssue": false },
  "publication": { "authorize": false },
  "merge": { "authorize": false, "mode": "review-only | authorized", "method": "squash", "deleteRemoteBranch": false },
  "verification": { "require": ["test"], "providers": ["github-actions"], "branchProtection": "none", "reviewsRequired": false },
  "labels": { "readyForAgent": ["ready-for-agent"] },
  "docs": { "adr": ["docs/adr/"] },
  "budgets": {
    "corrections": 2, "maxMinutes": 480, "reviewMinutes": 45,
    "implementationMinutes": 480, "ciPollSeconds": 60, "ciTimeoutMinutes": 40
  },
  "agent": { "runtimeMode": "full-access" }
}
```

Required: `project`, `repository`, `issue`. The default is review-only delivery.
`merge.authorize: true` with `merge.mode: "authorized"` is the only merge
authorization; a ready label never is (`mergeAuthorized`).

Lifecycle:

```
triage (when needed)
  → assess (reuse a fresh supplied or stored assessment)
  → decompose (when the assessment says so, only with publication authorization)
  → implement (issue-implement, supplied assessment)
  → review (pr-review, fresh independent session)
  → correct (pr-prepare with review findings) → review again → bounded
  → prepare (pr-prepare; may move the head)
  → approve (revalidate the review for the exact prepared head)
  → merge (pr-merge, expectedHead = approved head)
  → verify (integrated verification from pr-merge)
  → delivery result
```

Rules:

- a stale assessment is re-derived, not reused; fresh evidence is passed through
  to `issue-implement` (`assessment`);
- an inconclusive assessment never reaches implementation;
- triage `assess` invokes assessment; `decompose` invokes `issue-decompose` only
  with `publication.authorize`; `needs-info`, `requires-human`, `blocked`,
  `duplicate`, `obsolete` end with a typed outcome and no implementation;
- a resumed run reconciles through `reconcileStage`; it never creates a second
  PR or a second implementation for the same issue;
- the review gate is enforced at the merge boundary: re-read the review record
  and revalidate it for the exact prepared head immediately before invoking
  `pr-merge`; pass that head as `expectedHead`. A blocked `pr-merge` from
  `head-changed` is a rejected stale approval, not a merge;
- `pr-prepare` may move the head, so a correction or preparation change always
  invalidates the previous approval and requires a new `pr-review`;
- corrections are bounded and must show progress (`correctionDecision`);
- no polling loop in delivery: durable waits belong to the children;
- a human decision returns a blocked result; no session waits for an answer.

Result fields:

```json
{
  "repository": "owner/repo", "issue": 42, "issueUrl": "…", "title": "…",
  "outcome": "delivered | reviewed | needs-decomposition | blocked | needs-human | already-delivered | budget-exhausted",
  "mode": "review-only | merge",
  "stage": "…", "summary": "…", "rationale": "…",
  "triage": { "run": "…", "action": "…", "mode": "…" },
  "assessment": { "source": "…", "outcome": "…", "fresh": true, "baseSha": "…", "issueRevision": "…", "run": "…" },
  "decomposition": { "run": "…", "outcome": "…", "actionable": [91, 92], "blocked": [] },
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

Persistence: `deliveryKey(repository, issue)` holds `DeliveryState`, including
child run ids, PR number, reviewed head and correction count. It is written after
each stage transition so an interrupted run resumes instead of duplicating.

## Efficiency rules (all three)

- no duplicate assessment when fresh evidence is supplied or stored;
- no duplicate review for an unchanged `(head, base, issueRevision, requirements)`;
- no local target-repository checks and no artificial RED;
- no language-model polling: use the children's durable waits;
- no unconditional review loops, no correction without progress;
- budgets bounded on every loop;
- phase, duration and waiting reason preserved in structured results.
