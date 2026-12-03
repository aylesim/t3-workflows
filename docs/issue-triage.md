# issue-triage

`issue-triage` turns an insufficiently classified backlog into clearly routed,
actionable work. It decides **what kind of attention one issue needs**; it does
not invent requirements, does not act as a product manager and does not
implement.

- Entry: `workflows/issue-triage.ts` (re-export only)
- Body: `workflows/issue-triage/definition.ts` — `issueTriageWorkflow`, version 1
- Pure decisions: `workflows/issue-triage/core.ts`
- Shared contract: `workflows/shared/triage-contract.ts`
- Assessment child: `issue-assess` version 10
- Tests: `tests/issue-triage.test.ts`, `tests/triage-contract.test.ts`

## Inputs

```json
{
  "project": "/abs/registered/project",
  "repository": "owner/repo",
  "issue": 42,
  "baseBranch": "main",
  "mode": "preview",
  "publication": { "authorize": false, "leaseMinutes": 60, "createResidualIssue": false, "inheritLabels": ["area:search"] },
  "labels": { "needsTriage": ["needs-triage"], "readyForAgent": ["ready-for-agent"] },
  "docs": { "adr": ["docs/adr/"], "glossary": ["GLOSSARY.md"] },
  "requirements": { "acceptanceHeadings": ["acceptance criteria"] },
  "assessment": { "…": "an optional issue-assess result" },
  "budgets": { "maxMinutes": 30 },
  "agent": { "runtimeMode": "full-access", "timeout": "20 minutes" },
  "ignoreRuns": ["<parent run id>"]
}
```

Required: `project`, `repository`, `issue`. Default `mode` is `preview`.

`ignoreRuns` lets a composing workflow exclude its own run from the active-run
check. A lifecycle waiting on this child is not in-flight implementation work;
without the exclusion the child would block on its own parent.

## Modes and mutation

| Mode | Effect |
| --- | --- |
| `preview` (default) | Full procedure, full result, `proposedChanges` only. **No GitHub mutation at all.** |
| `publish` | Runs only with `publication.authorize: true`, applies only validated changes, acquires the shared issue lease first. |

A `preview` record is stored too, but `triageAuthorization` refuses it: only a
fresh **published** `implement` record authorizes implementation. A preview is a
proposal.

## Circular routing

The defect this workflow exists to remove: `issue-assess` answered `needs-triage`
for an unlabelled issue *before reading any evidence*, so a triage workflow could
never obtain the requirements evidence it exists to produce.

The fix is not a forged ready label. `issue-assess` version 10 is an
**evidence-only** assessment: a missing routing label is not treated as an
assessment input, so it reads the issue and its evidence. It applies no label and
authorizes nothing. Triage then still needs the assessment's own `ready` outcome
plus its deterministic gate before it may route to `implement`.

Versions 7–9 keep their original body, so a stored journal replays unchanged.

## Responsibilities

Triage identifies:

- genuine implementation work;
- missing requirements;
- unresolved product decisions;
- duplicate or obsolete issues;
- already-delivered behaviour;
- partially implemented requirements with a precise residual;
- remaining verification obligations;
- explicit dependencies;
- oversized work needing decomposition;
- human-only work;
- issues ready for assessment.

It reuses `routeLabels` and `extractRequirements` from `issue-assess` and the
context gatherer from `issue-decompose`. It does not build a second assessment
engine.

## Deterministic gate

`triageDecision` runs before any model call:

| Condition | Action |
| --- | --- |
| wayfinder / wontfix label | `not-implementation` / `obsolete` |
| closed issue | `already-delivered` (completion still needs verification) |
| ready-for-human | `requires-human` |
| needs-info | `needs-info` |
| open native blocked-by | `blocked` |
| active run or open PR | `blocked` (or `partially-delivered` when a residual is known) |
| open sub-issues | `blocked` (a parent is not a leaf) |
| everything else, including `ready-for-agent` | `assess` |

A `ready-for-agent` label is routing information, never authorization.

## Existing and partially implemented work

A merged PR does not establish that an issue's original requirements are
complete. Triage distinguishes:

- fully implemented and verified;
- partially implemented;
- existing behaviour lacking sufficient verification;
- remaining implementation obligations;
- a claim narrowed without recorded authorization.

When a clear residual obligation exists it returns a `TriageResidual` with the
title, the requirement, the acceptance criteria, the evidence and the PRs that
delivered the rest.

With `publication.createResidualIssue: true` and a real residual, publication
creates **one** narrowly scoped native sub-issue of the original parent. It does
not duplicate delivered work and does not rewrite the original body, criteria or
hierarchy.

## Hierarchy invariants

- parent/sub-issue describes decomposition;
- native blocked-by describes execution order;
- an open parent is not an implementation blocker;
- a parent with open children is not independently dispatchable as a leaf;
- no standalone ticket is created to bypass native hierarchy.

## Publication safety

- An exclusive issue lease (`issue/<repo>#<n>/lease`, shared with
  `issue-decompose` and `issue-implement`); an expired lease is never taken over.
  `onEnd` releases only the run's own lease.
- Labels are applied only from the repository's label set; unknown labels are
  reported as skipped, not invented.
- A residual sub-issue embeds a deterministic marker
  `<!-- t3-issue-triage: parent=<n> residual=<slug> intent=<hash> -->`. The intent
  is persisted before any create, an existing marker is looked up first, and
  ambiguity stops the run instead of creating a duplicate.
- A triage run never closes an issue because a related PR merged.

## Result

```json
{
  "action": "implement | assess | decompose | needs-info | requires-human | already-delivered | partially-delivered | duplicate | obsolete | not-implementation | blocked | inconclusive",
  "mode": "preview | publish",
  "routing": { "kind": "…", "outcome": "…", "reason": "…", "excluded": false },
  "requirements": "sufficient | missing | needs-decision | contradictory | unknown",
  "delivery": "none | partial | unverified | delivered | superseded",
  "dependencies": [{ "number": 12, "state": "OPEN", "relation": "blocked-by" }],
  "evidence": [{ "ref": "PR #33", "kind": "pull-request | test | documentation | commit | assessment", "detail": "…" }],
  "residual": { "title": "…", "requirement": "…", "acceptanceCriteria": ["…"], "evidence": ["…"], "deliveredBy": [33] },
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

Persisted at `issue-triage/v1/<owner>/<repo>#<n>/state` in both modes. This is
what `issue-delivery` reads to decide whether triage may be skipped.

## Model policy

Roles `triage` (primary) and `stronger` (strong). Ordinary triage never requires
the strong profile; escalation happens only for contradictions or low confidence
on a consequential routing change, and a disagreement between the two sessions
is `inconclusive`, never a guess.

## Boundaries

Triage is not a roadmap generator, a product decision maker, a replacement for
Wayfinder, a requirements-management framework, or an implementation workflow.

## Invocation

```sh
# preview: propose, change nothing
t3 workflow start issue-triage \
  --input '{"project":"/abs/project","repository":"owner/repo","issue":42}' \
  --key "issue-triage/owner-repo-42-preview"

# publish: apply validated changes, including a residual sub-issue when authorized
t3 workflow start issue-triage \
  --input '{"project":"/abs/project","repository":"owner/repo","issue":42,
            "mode":"publish","publication":{"authorize":true,"createResidualIssue":true}}' \
  --key "issue-triage/owner-repo-42-publish"
```

## Limitations

- GitHub only.
- Semantic judgment belongs to one session; the deterministic gate decides
  routing, not product truth.
- Residual creation covers one residual per run.
- Live publication is validated on a disposable repository; recovery mirrors
  `issue-decompose` and is covered deterministically.

## Tests

```sh
node --test --experimental-strip-types tests/issue-triage.test.ts tests/triage-contract.test.ts
```
