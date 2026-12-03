# pr-review

`pr-review` answers one question for an existing pull request: **does this change
actually satisfy what was asked, and does it preserve the guarantees the
repository already makes?** Green CI is evidence it is asked to weigh, never the
answer it is allowed to give.

- Entry: `workflows/pr-review.ts` (re-export only)
- Body: `workflows/pr-review/definition.ts` — `prReviewWorkflow`, version 1
- Pure decisions: `workflows/pr-review/core.ts`
- Shared contract: `workflows/shared/review-contract.ts`
- Tests: `tests/pr-review.test.ts`, `tests/review-contract.test.ts`

It is read-only for the repository and for GitHub: it never corrects code, never
merges, never labels or closes anything, and never changes a requirement.

## Inputs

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
  "ciObservation": { "state": "passing", "head": "<sha>", "evidence": "complete", "checks": [] },
  "verification": { "require": ["test"], "providers": ["github-actions"], "branchProtection": "none", "reviewsRequired": false },
  "docs": { "instructions": ["AGENTS.md"], "adr": ["docs/adr/"], "glossary": ["GLOSSARY.md"] },
  "models": { "review": { "instanceId": "…", "model": "…" } },
  "budgets": { "maxMinutes": 45, "explorationMinutes": 25 },
  "agent": { "runtimeMode": "full-access", "timeout": "25 minutes" }
}
```

Required: `project`, `repository`, `pullRequest`.

| Field | Meaning |
| --- | --- |
| `expectedHead` | Refuse to review a different head. Guards against reviewing a superseded commit. |
| `issues` | Issue references whose original acceptance criteria the review must answer. Closing references are merged in. |
| `objective`, `acceptanceCriteria` | The caller's statement of what the PR promised. They are requirements, not hints. |
| `assessment` | Context only. The implementer's or assessor's conclusion is never treated as verification. |
| `implementationReport` | The implementer's claims. Supporting evidence, never authoritative. |
| `ciObservation` | Reused only when its `head` is the reviewed head. Otherwise CI is observed for that head. |
| `models.review` | Per-run override. Defaults to the shared `strong` profile. |
| `budgets.explorationMinutes` | Bound on the review session. |

Resolved deterministically when omitted: base SHA and branch from the PR, head
from GitHub, issue references from closing references plus `issues`, the
requirements fingerprint from objective + criteria + references.

## Procedure

1. **Snapshot.** Read the PR (head, base, draft, body, merge state) and the CI
   evidence for that exact head. A supplied observation for another commit is
   ignored.
2. **Checkout.** Detached worktree at the reviewed head, registered as a project
   so the reviewer reads the reviewed commit, not a moving branch.
3. **Diff and sources.** The real diff against the base, the associated issues'
   original acceptance criteria, repository instructions, ADRs and glossary.
4. **One independent session.** `plan` interaction mode, a read-only brief, the
   `strong` profile by default. It receives evidence, not a transcript, and never
   the implementer's conversation.
5. **Decide in TypeScript.** The session returns findings and one verdict per
   original requirement; `deriveReviewOutcome` decides approved / changes-required
   / inconclusive / blocked.
6. **Revalidate and persist.** The head, base and issue revision are re-read. A
   head that moved during the review is `blocked` and produces no approval. The
   record is stored under the reviewed head.

## Findings

Each finding has a stable id (`F1`, `F2`, …), a severity, a category, the
requirement or invariant it threatens, a file and line, concrete evidence, the
defect and an actionable correction.

| Severity | Meaning |
| --- | --- |
| `blocking` | A merge-blocking defect with evidence. |
| `non-blocking` | Worth recording; does not block delivery. |
| `inconclusive` | A concern the review could not support. It cannot approve and it cannot block. |

Categories: `requirements`, `behaviour`, `architecture`, `regression`,
`security`, `tests`, `test-weakening`, `scope`, `documentation`,
`compatibility`. Unauthorized test weakening is its own category because a green
test with a deleted assertion still looks green.

The review is told, explicitly, not to block on style preferences, hypothetical
problems without evidence, or unrelated improvements.

## Outcomes

| `outcome` | Meaning |
| --- | --- |
| `approved` | Every original requirement verified, no blocking finding, complete review, CI evidence present. |
| `changes-required` | At least one blocking finding or a contradicted requirement. |
| `inconclusive` | A requirement is unverified, the review is incomplete, CI evidence is missing, or a concern is unsupported. Never an approval. |
| `blocked` | The snapshot could not be tied to an exact commit, or the head moved during the review. |

A review that did not run — an unavailable model, a failed re-read — is
`inconclusive` or `blocked`. It is never an approval.

## Exact-head validity

Every result carries a snapshot: `repository`, `pullRequest`, `head`, `base`,
`baseBranch`, `issueRefs`, `issueRevision`, `requirementsFingerprint`,
`reviewedAt`. Persisted under:

```text
pr-review/v1/<owner>/<repo>#<n>/reviews/<head>   the ReviewRecord
pr-review/v1/<owner>/<repo>#<n>/latest           { head, outcome, reviewedAt }
```

`reviewValidity` compares a record against a current snapshot:

- a changed **head** is irrevocable: the record stays as history and can never be
  reused;
- a changed **base**, **issue revision**, **requirements digest** or **issue set**
  is reconcilable only by a new review;
- `recordApproval` is the only thing a downstream workflow may use to authorize a
  merge, and it rejects anything but a complete approval for its own snapshot.

## Model policy

Role `review`, `strong` by default (`workflows/models/config.ts`). Availability
failures try the configured fallbacks through `agentWithFallback`; output and
timeout failures do not. Every attempt is recorded.

## Invocation

```sh
t3 workflow start pr-review \
  --input '{"project":"/abs/project","repository":"owner/repo","pullRequest":41,
            "issues":[7],"verification":{"require":["test"],"branchProtection":"none","reviewsRequired":false}}' \
  --key "pr-review/owner-repo-41-20261203"
```

## Limitations

- GitHub is the only host, through `gh`.
- Skill loading is agent-reported; availability is verified on disk.
- The reviewer reads a checkout at the reviewed head and the diff, not the
  provider's transcript of how the change was produced.
- A review is a judgment about evidence. It can miss a defect; it cannot turn an
  absent review into an approval.

## Tests

```sh
node --test --experimental-strip-types tests/pr-review.test.ts tests/review-contract.test.ts
```
