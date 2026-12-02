# issue-implement

`issue-implement` turns one assessed, actionable GitHub issue into an implemented
and remotely verified pull request that is ready for independent review. It does
not merge, it does not perform `pr-review`, and it never runs the target
project's checks locally.

- Definition: `workflows/issue-implement/definition.ts`, exported through
  `workflows/issue-implement.ts`
- Ownership contract: `workflows/issue-implement/ownership.ts`
- Deterministic decisions: `workflows/issue-implement/plan-core.ts`
- Workspace and GitHub mutations: `workflows/issue-implement/workspace.ts`
- Read-only context: `workflows/issue-implement/context.ts`
- Tests: `tests/issue-implement.test.ts`

Version 1 is the first implementation. Its state namespace is
`issue-implement/v1/<owner>/<repo>#<issue>/state`; the issue lease
(`issue/<owner>/<repo>#<issue>/lease`) and the PR lease
(`pr-delivery/locks/<owner>/<repo>#<pr>`) are shared with the other issue and PR
workflows and are not versioned, so a future version cannot acquire a conflicting
lock.

## Procedure

```text
Issue + optional assessment
          |
          v
 deterministic pre-gate  (labels, state, blockers, sub-issues, ownership)
          |
          v
 fresh issue-assess v8  (if no fresh assessment was supplied)
          |
          v
 assessment gate + issue lease
          |
          v
 isolated worktree at the verified base commit
          |
          v
 primary planning  ->  structural validation  ->  one bounded revision
          |
          v
 architectural risk  ->  escalation (only when evidence-backed)
          |
          v
 for each TDD group, in order:
      RED   fresh primary session writes tests only
            deterministic diff check (tests only)
            commit + push, draft PR created on first commit
            remote CI on the exact commit
            RED verdict: expected / unexpected / undiscovered / setup-failure /
                         already-passing / infrastructure / missing
      GREEN fresh primary session implements the behavior
            diff, commit + push, remote CI on the exact commit
            integrity check (no removed or skipped red tests)
            failure -> classify progress -> correction -> optional escalation
            success -> group verified
      evolve the remaining groups once, when verified work invalidates them
          |
          v
 final verification (fresh primary session, read-only)
      requirement-by-requirement coverage, negative requirements,
      documentation, weakened behavior, requirement drift
          |
          v
 exact-commit CI reuse, PR body, phase marker `ready`, PR marked ready
```

Every step is a named T3 primitive; a replay returns the stored value and never
re-runs a completed session or duplicates a commit.

## Inputs

```json
{
  "project": "/absolute/path/to/registered/project",
  "repository": "owner/repo",
  "issue": 42,
  "baseBranch": "main",
  "worktree": "/absolute/path/to/existing/worktree",
  "assessment": { "outcome": "ready", "confidence": "high", "baseSha": "…", "issueRevision": "…" },
  "models": {
    "planning": { "instanceId": "opencode", "model": "<provider>/<model>" },
    "tests": { "instanceId": "opencode", "model": "<provider>/<model>" },
    "implementation": { "instanceId": "opencode", "model": "<provider>/<model>" },
    "verification": { "instanceId": "opencode", "model": "<provider>/<model>" },
    "diagnosis": { "instanceId": "opencode", "model": "<provider>/<model>" }
  },
  "labels": { "readyForAgent": ["ready-for-agent", "ready"] },
  "docs": { "adr": ["docs/adr/"], "maxSources": 8 },
  "requirements": { "acceptanceHeadings": ["criteri di accettazione"] },
  "verification": {
    "require": ["test"],
    "providers": ["github-actions", "circleci"],
    "includeMergeRef": true,
    "branchProtection": "none",
    "reviewsRequired": false
  },
  "budgets": {
    "maxGroups": 8,
    "corrections": 8,
    "redAttempts": 3,
    "inconclusive": 4,
    "infrastructureRetries": 2,
    "finalVerifications": 2,
    "maxMinutes": 480,
    "ciPollSeconds": 60,
    "ciTimeoutMinutes": 40
  },
  "escalation": {
    "enabled": true,
    "maxEscalations": 3,
    "architecturalThreshold": 1,
    "progressThreshold": 2
  },
  "tdd": { "refactor": true, "replan": true, "minGroupRationaleChars": 20 },
  "agent": {
    "runtimeMode": "full-access",
    "planningTimeout": "30 minutes",
    "tddTimeout": "40 minutes",
    "verificationTimeout": "30 minutes"
  },
  "pullRequest": { "title": "…", "body": "…" },
  "lock": { "leaseMinutes": 240 }
}
```

Required: `project`, `repository`, `issue`.

| Field | Meaning |
| --- | --- |
| `project` | Registered T3 project or the main repository folder. The main worktree is resolved from it. |
| `baseBranch` | Base branch. Discovered from `origin/HEAD` when omitted. |
| `worktree` | Optional existing worktree to adopt. It must belong to the same repository, be clean, and be at the verified base or a head this workflow recorded. An unrelated or dirty path is never overwritten. |
| `assessment` | A previous `issue-assess` result. It is used only when its `baseSha` and `issueRevision` still match the repository; otherwise it is re-invoked. |
| `models.<role>` | Per-run override. Defaults: `planning`, `tests`, `implementation` and `verification` → `primary`; `diagnosis` → `strong`. |
| `labels` | Label mapping. `readyForAgent` is only a routing label; it is never proof of readiness. |
| `docs` | Documentation selection conventions (instructions, glossary, ADR, include). |
| `verification.require` | Explicit check identities that must execute and pass, regardless of provider. |
| `verification.providers` | Optional provider filter. |
| `verification.includeMergeRef` | Accept GitHub Actions checks on the synthetic PR merge commit. Default `true`. |
| `budgets.maxGroups` | Upper bound for the initial plan. |
| `budgets.corrections` | Total meaningful correction attempts across the run. |
| `budgets.redAttempts` | RED attempts per group before the run returns an incomplete result. |
| `budgets.inconclusive` | Tolerated missing-CI observations before returning `verification-unavailable`. |
| `budgets.finalVerifications` | Final verification rounds, including remediation. |
| `budgets.maxMinutes` | Whole-run wall-clock budget. |
| `escalation.enabled` | `false` disables the strong profile entirely. |
| `escalation.progressThreshold` | Meaningful attempts without progress before stagnation escalation. Default `2`. |
| `escalation.maxEscalations` | Total escalation budget. |
| `escalation.architecturalThreshold` | Evidence-backed architectural signals required before escalation. |
| `tdd.refactor` | Allow justified refactoring inside the GREEN change. |
| `tdd.replan` | Allow the remaining groups to be revised after verified work. |
| `agent.runtimeMode` | `full-access` by default. In this T3 build, shell calls in workflow threads do not execute under `auto`. |
| `lock.leaseMinutes` | Issue and PR lease duration. An expired lease is never taken over automatically. |

## Outcomes

| `outcome` | Meaning |
| --- | --- |
| `ready` | Every planned behavior reached remotely verified evidence and final verification confirmed every requirement. `readyForReview` is true only when the PR was actually marked ready. |
| `already-implemented` | The assessment reports the requirements already satisfied; nothing was implemented. |
| `needs-decomposition` | The issue has open sub-issues, is oversized, or the assessment recommends slices. |
| `blocked-dependency` | A native blocked-by relationship is open. |
| `requires-human` | Wayfinder, wontfix, needs-info, needs-triage, ready-for-human, or an unresolved product decision. |
| `assessment-inconclusive` | The assessment could not run, became stale, or its dimensions disagree. |
| `implementation-incomplete` | A group never reached verified GREEN, the plan was invalid, or mandatory work remained after final verification. |
| `verification-failed` | Final verification reported a contradicted requirement or weakened previous behavior. |
| `verification-unavailable` | Remote CI evidence, a required model, or token/PR access was unavailable. |
| `budget-exhausted` | The configured budgets ran out. |
| `already-in-progress` | Another run owns the issue or PR, an unowned PR references the issue, or the lease was lost. |

`nextWorkflow` names the recommended follow-up: `issue-decompose`, `issue-assess`
or `pr-prepare`.

## Eligibility

The workflow rejects, before any model call and with a typed blocker:

- issues that are not open;
- Wayfinder, wontfix, needs-triage, needs-info and ready-for-human labels;
- issues with an open native blocked-by relationship (a ready label is never a
  dependency check);
- parents with open sub-issues;
- issues with an active implementation run or an unowned open pull request;
- issues another run currently leases.

A slice of an open parent is **not** rejected. A GitHub parent records how the
work was decomposed; native blocked-by edges order execution. A leaf whose parent
is open is implemented as the slice, and the target issue remains the
authoritative implementation scope: parent and sibling requirements are context
and never expand it. The decomposed parent itself is still excluded by the open
sub-issue rule, so the workflow never implements a parent in place of its
children.

After the assessment exists it additionally rejects

- `assessment-inconclusive`, `needs-info`, `requires-human`;
- an already-implemented or decomposed recommendation;
- oversized granularity;
- contradictory requirements.

An issue whose own implementation already has a marked pull request is resumed
instead of being rejected, so an interrupted run continues its own work.

## Ownership

Three mechanisms fail closed together.

1. **The issue lease** — `issue/<repo>#<issue>/lease`, shared with
   `issue-decompose`. It serializes every implementation of the issue.
2. **The PR lease** — `pr-delivery/locks/<repo>#<pr>`, shared with
   `pr-prepare`, `pr-merge` and `pr-delivery`. It is acquired as soon as the draft
   PR exists.
3. **The phase marker** — `<!-- t3-issue-implement:repo=… issue=… run=… phase=… -->`
   in the PR body, maintained by deterministic steps only. `pr-prepare` and
   `pr-merge` refuse a marked PR whose phase is not `ready`, even when the draft
   flag was cleared by hand. An unmarked PR keeps the previous behavior.

Both leases are released on the terminal handoff, and again from `onEnd` for
every ending. An expired lease owned by another run is reported as
`lease-expired-manual-release`; it is never taken over, because a paused or
cancelled run can still overlap with work that is finishing.

An incomplete implementation therefore cannot be delivered merely because its
lease expired: the marker stays `incomplete`, and the PR workflows block on it.

## TDD procedure

Every agent turn is a fresh session. The workflow owns the durable state and
gives each session compact, relevant evidence instead of a transcript.

**RED.** The tests session receives the requirement ids, the current group, its
behaviors, the discoveries from verified groups, and the installed `tdd` skill
(inlined when the provider's skill tool cannot be verified). It writes tests
only. The workflow then inspects the real diff: any non-test file is rejected
unless the session declared it as test support, and the run never proceeds to
implementation without valid RED evidence. A failing pipeline alone is not RED
evidence; the verdict distinguishes expected failure, unrelated failure,
undiscovered test, setup failure, already-passing test, infrastructure failure
and missing evidence. A **setup failure** is a test that failed before its
assertion ran — a module resolution, import or syntax error — and it is rejected
rather than accepted, because it proves nothing about the behavior. An
already-passing behavior is recorded as verified, with a read-only investigation
deciding whether the behavior exists or the test is insufficient. No RED cycle
is manufactured.

**GREEN.** The implementation session receives the tests it must satisfy, the
observed RED evidence, and — from the second attempt — the actual CI failures, the
verified attempt history and any specialist diagnosis. The workflow commits and
pushes, observes the exact commit, and classifies the result: passing, failing,
pending, or infrastructure. Removed or skipped tests that were observed failing
block unless the session recorded a concrete justification, and the signal is
kept as evidence either way. When a resumed group has no test-level baseline in
memory, a change to a test file the RED stage recorded counts as a lost baseline:
the group cannot be verified without a written reason. Absence of evidence is
never treated as integrity.

Test identity is necessary but not sufficient. Removing an assertion while
keeping the test name, replacing a specific assertion with a weaker one, changing
an expected value to match incorrect behavior, and mocking away the behavior
under test all leave a green, identifiable test behind. Final verification
therefore returns one semantic review per touched test — whether it would still
fail on the defect, whether it still asserts the requirement, whether it mocks
the behavior it should observe, and whether its expected value came from the
requirement — and the workflow blocks on any unsound answer or on a modified,
replaced or removed test without a written justification. Legitimate corrections
stay possible and are recorded with their evidence.

**REFACTOR.** Refactoring happens inside the GREEN change when justified
(duplication, shallow modules, incoherent ownership, fragile coupling) and is
verified by the same remote run. No separate commit or extra CI execution is
required when no refactoring is necessary.

**ADAPTIVE GROUPS.** After the first verified group, the remaining groups may be
revised once. A revision may not touch a completed group, behavior or criterion,
may not remove criteria coverage, and must keep the total group count within the
plan budget. Rejected revisions are recorded on the group.

Progress is decided in TypeScript, never by a model. When both observations have
comparable test records, comparison uses `file::test name`; otherwise it falls
back to check identities. Infrastructure failures, pending results and provider
unavailability never consume a correction attempt or increment stagnation.

## Escalation

The strong profile is an exception path, not a stage. An ordinary implementation
completes without it — the deterministic tests include that case explicitly.

Escalation happens only when:

- **the planning agent reports a concrete uncertainty** with source references,
  why the decision matters, its evidence and what to resolve. A generic
  low-confidence label is insufficient.
- **evidence-backed architectural change characteristics exist**: a fundamental
  shared interface, an incompatible public contract change, an ownership or
  data-consistency invariant, an authentication/authorization/privacy boundary,
  or a conflict with an accepted decision — and the claim cites a file the
  implementation actually changes. File size, sharing and directory importance
  are not signals.
- **meaningful attempts without progress reach the configured threshold**
  (default two). The first ordinary CI failure never escalates.

Each escalation is bounded by `escalation.maxEscalations`, is never repeated for
the same unresolved question without new evidence, and records the trigger, the
question, the evidence, the model that actually ran, and whether it resolved the
problem. A diagnosis that could not run is recorded with the fallback model that
was tried and does not count as validated reasoning.

## Remote verification

The workflow reuses the provider-neutral CI code in
`workflows/pr-delivery/engine-ci.ts` and `engine-git.ts`: GitHub check runs and
commit statuses, the GitHub Actions and CircleCI adapters, exact-head metadata
and the synthetic merge ref. It supports repositories that run CI on branch
pushes and repositories that require an open pull request, creating the draft PR
on the first commit.

- Missing, pending, skipped, neutral, cancelled and stale evidence is never
  success.
- Infrastructure failures are retried through the provider adapter within
  `budgets.infrastructureRetries`; an unsupported retry is reported, never
  assumed.
- The target project's tests, builds, lint and typecheck never run locally.
- Final verification reuses the latest verified observation only when it is for
  the exact final commit. Any later commit invalidates it.

## Durable state

```text
issue-implement/v1/<owner>/<repo>#<issue>/state
issue/<owner>/<repo>#<issue>/lease
pr-delivery/locks/<owner>/<repo>#<pr>
```

The state record keeps the original criteria with their basis, the assessed base
SHA and issue revision, the branch, worktree, PR identities, the plan, every
group with its RED and GREEN commits, verdicts and notes, corrections, escalation
records, availability failures and the final verification.

A run resumes when the state's `baseSha` and `issueRevision` still match the
repository: the plan, group progress and verification evidence are reloaded and
completed work is not regenerated. **Recorded evidence is revalidated, not
trusted**: every RED and GREEN commit a group claims must be an ancestor of the
branch head, otherwise that group is replayed from scratch. Without that check a
resumed run whose worktree was recreated from the base commit would carry
verified records for code the branch does not contain, and final verification
would pass a branch that was never built. A changed base or issue revision is
treated as a new execution: a new plan is produced and the recorded verification
is not silently reused.

## Final verification and handoff

A fresh read-only session receives the original body, the authoritative
criterion ids, the final diff, the group history, the implementation notes, the
exact-commit CI observation and the previous round's result. It returns one
verdict per criterion, the negative requirements, the documentation obligation,
any weakened previous behavior, any requirement drift and the remaining
mandatory work.

The workflow fails closed. `ready` requires every criterion verified with
concrete evidence, every negative requirement satisfied, required documentation
updated, no weakening, no requirement drift, no incomplete item, and a passing
remote observation for the exact final commit. Missing work within the budget
returns to implementation with the concrete gaps; a mandatory item that remains
unresolved returns `implementation-incomplete` or `verification-failed` and the
PR stays a draft with an `incomplete` marker.

On success the PR body is rewritten with the issue reference, the implemented
behaviors, the verification evidence, the requirement checklist and the
remaining limitations, then the marker becomes `ready` and the PR is marked ready
for review. The issue is not closed and nothing is merged.

## Safety model

- No merge, no force push, no protection bypass, no `--admin`.
- No product decisions, deployments, migrations or external spending.
- Agents edit only their worktree; deterministic steps own commits, pushes, the
  PR and the readiness change.
- A dirty, foreign or unrecognized worktree is never overwritten.
- An agent that moved HEAD blocks the run; it cannot smuggle its own commits.
- State and leases are written through `T3.store`; there is no external database.

## Limitations

- GitHub is the only host implemented, through the `gh` CLI.
- Skill loading is agent-reported. Availability is verified on disk and the
  skill text is inlined into the brief, so the methodology reaches the model even
  when the provider's skill tool is unavailable.
- The RED verdict depends on the provider exposing test identities. Without them
  it falls back to normalized failure signatures and reports the limitation
  instead of inventing certainty.
- Documentation obligations are taken from the agent's report and the
  architecture's own conventions; the workflow verifies what it can
  mechanically (file paths) and requires the rest as an explicit judgment.
- Runs only advance while the T3 server that started them is alive.
- Exactly-once remote mutation is not claimed beyond T3's journaled steps: a
  crash between a push and its journal entry is reconciled by the attempt marker
  in the commit message, and an ambiguous PR creation is reconciled by reading
  the branch back before failing.

## Invocation

```sh
t3 workflow start issue-implement \
  --input '{"project":"/abs/project","repository":"owner/repo","issue":42}' \
  --key "issue-implement/owner-repo-42-20261201"

t3 workflow show <run>
t3 workflow show <run> --json
```

Use a new key for a new run; the same key returns the same run. Scope an
escalation-free run explicitly:

```sh
t3 workflow start issue-implement \
  --input '{"project":"/abs/project","repository":"owner/repo","issue":42,"escalation":{"enabled":false}}' \
  --key "issue-implement/owner-repo-42-no-strong"
```

## Tests

```sh
node --test --experimental-strip-types tests/issue-implement.test.ts
```

The suite covers the deterministic surface: eligibility, the cheap pre-gate,
assessment freshness, decomposed-parent exclusion, open-parent slice eligibility,
native blockers, ownership reservation, plan validation and revision safety,
architectural signals, escalation triggers, thresholds, budgets and duplicate
suppression, every RED
verdict, test-only diffing, progress versus stagnation, removed and skipped
tests, final coverage fails-closed behavior, exact-commit CI reuse, the PR phase
marker and delivery isolation, and the commit/recovery Git boundaries.
