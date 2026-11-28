# pr-delivery

`pr-delivery` is a family of three independently executable T3 workflows defined in
`workflows/pr-delivery.ts`:

- **`pr-prepare`** (version 1) brings an existing PR to a verified, merge-ready state. It never
  merges and releases the PR lease on termination.
- **`pr-merge`** (version 1) deterministically merges a ready PR, verifies the integrated commit,
  reconciles issues and cleans up. It invokes no language model. Starting it is the merge
  authorization.
- **`pr-delivery`** (version 4) is a thin `T3.invoke` composition: `pr-prepare`, then `pr-merge` when
  preparation is ready. It acquires no lease of its own.

- Decision logic: `workflows/pr-delivery/engine-logic.ts`
- Provider adapters: `workflows/pr-delivery/engine-ci.ts`
- Git/process integration: `workflows/pr-delivery/engine-git.ts`
- Tests: `tests/pr-delivery.test.ts`, `tests/pr-delivery.ci.test.ts`

Version 1 was retired after its last run ended blocked with no active, paused or awaiting-recovery
run. Its store state and final run record are preserved in
`archive/pr-delivery-v1-history.json`. Versions 2 and 3 were retired after their journals completed;
the current family is `pr-prepare` v1, `pr-merge` v1 and `pr-delivery` v4.

Configured CI checks are authoritative. Observations are normalized from GitHub check runs and
commit statuses; GitHub Actions and CircleCI provide log/retry adapters, and other providers are
read-only. The workflow never runs the target project's test suite locally and never treats
missing, pending, skipped, neutral or stale evidence as success.

## Inputs

```json
{
  "project": "/absolute/path/to/registered/project",
  "worktree": "/absolute/path/to/isolated/worktree",
  "repository": "owner/repo",
  "pullRequest": 123,
  "models": {
    "correction": {
      "instanceId": "opencode",
      "model": "opencode-go/deepseek-v4.1-flash"
    },
    "diagnosis": {
      "instanceId": "codex",
      "model": "gpt-6.1-sol",
      "options": [{ "id": "reasoningEffort", "value": "high" }]
    }
  },
  "objective": "What this PR must achieve",
  "acceptanceCriteria": ["The caller's acceptance decision"],
  "issues": [{ "url": "https://github.com/owner/repo/issues/42", "completes": true }],
  "verification": {
    "require": ["ci/circleci: check", "test"],
    "providers": ["circleci", "github-actions"],
    "includeMergeRef": true,
    "branchProtection": "none",
    "reviewsRequired": false
  },
  "stagnationThreshold": 2,
  "budgets": {
    "corrections": 6,
    "infrastructureRetries": 2,
    "inconclusive": 4,
    "maxMinutes": 240,
    "ciPollSeconds": 60,
    "ciTimeoutMinutes": 35,
    "postMergeTimeoutMinutes": 35
  },
  "lock": { "leaseMinutes": 180 },
  "cleanup": { "removeWorktree": true, "removeAdopted": false, "deleteRemoteBranch": false },
  "comment": { "onIssues": false },
  "agent": {
    "runtimeMode": "auto",
    "timeout": "45 minutes",
    "diagnoseRegressions": false,
    "cooldownMinutes": 30
  },
  "tdd": { "enabled": false }
}
```

Required: `project`, `repository`, `pullRequest`, `models.correction`.

| Field | Meaning |
| --- | --- |
| `project` | Registered T3 project or main repository folder. The workflow resolves the main worktree from it. |
| `worktree` | Optional existing isolated worktree to adopt. It must be clean, on the PR head branch (or detached at the exact head), and at the PR head. Without it, a detached worktree is created at `<main-worktree>-pr-<number>`; an existing path is never overwritten. |
| `models.correction` | Fresh-session coding model. Required; there is no default model id in the workflow. |
| `models.diagnosis` | Optional specialist model. When absent or unavailable, the workflow continues with DeepSeek. |
| `verification.require` | Explicit check identities that must execute and pass, regardless of provider, for example `["ci/circleci: check", "test"]`. When omitted, every observed check is authoritative. Any observed failure blocks, even if GitHub does not mark it required. |
| `verification.providers` | Optional filter: `github-actions`, `circleci`, `github-status`, `other`. |
| `verification.includeMergeRef` | Accept GitHub Actions checks on the synthetic PR merge commit when its second parent is the PR head and its base is current. Default `true`. |
| `verification.branchProtection` | `"enforced"` or `"none"`. Supply `"none"` on repositories whose protection API is unavailable (for example free private repos). When omitted and the API fails, protection is `unknown` and merge eligibility is blocked. |
| `verification.reviewsRequired` | Explicit review policy when GitHub cannot expose it. |
| `cleanup.removeWorktree` | Remove a workflow-created worktree after a confirmed merge. Default `true`. |
| `cleanup.removeAdopted` | Also remove a caller-supplied worktree. Default `false`; caller-owned resources are preserved. |
| `cleanup.deleteRemoteBranch` | Pass `--delete-branch` to the authorized merge. Default `false`. |
| `lock.leaseMinutes` | Ownership lease renewed before mutations. An expired lease is **not** taken over automatically. |
| `agent.cooldownMinutes` | Persisted diagnosis cooldown after an unavailable specialist. Default `30`. |
| `issues[].completes` | The caller's decision that this PR completes the issue. The workflow never infers semantic completion from green CI. |
| `stagnationThreshold` | Consecutive meaningful corrections with no observable progress before escalation. Default `2`. |
| `comment.onIssues` | Post one delivery summary per issue. Default `false`. |

## Prerequisites

- T3 Code with **Settings → Labs → Workflows** enabled.
- `gh` authenticated for the repository.
- GitHub Actions access through the authenticated `gh` CLI. CircleCI logs and retries need
  `CIRCLE_TOKEN` in the server environment or `~/.circleci/api-token`; without it, CircleCI
  evidence is partial and retry is reported as unsupported.
- The worktree registered as a T3 project. The workflow attempts registration asynchronously after
  creating a worktree; an already registered path works even when the CLI call is unconfirmed.
- CI configuration files are recorded as evidence: `.circleci/config.yml` and
  `.github/workflows/*.yml`. A local config alone is never success; each required check must be
  observed on the exact commit.

## Procedure

1. **Acquire the PR lock.** An atomic `T3.store` lease namespaced by normalized repository and PR.
   A live lease blocks a second run. An **expired** lease owned by another run is also not taken
   over: the run returns `lock-expired-manual-release`, so a person can inspect the worktree before
   clearing it. `onEnd` releases only the run's own lock.
2. **Resolve the PR and issues.** `gh` reads the current head, base, draft state, body, merge state
   and closing references. Missing data blocks; it is never guessed. Fork PRs are rejected.
3. **Prepare the worktree.** Verify that the path belongs to the expected repository (same git
   common dir), is clean, and is at the exact PR head. A path passed by the caller is adopted only
   after that verification; a missing default path is created as a detached worktree. An existing
   default path is never overwritten.
4. **Resolve skills.** Find `diagnosing-bugs` and `tdd` as `SKILL.md` files in project-local and
   user-level folders. Availability is verified on disk; agent loading claims are recorded as
   reported because T3 exposes no skill event.
5. **Load memory.** Read the versioned state record and attempt records. The PR lock is a separate
   version-independent key (`pr-delivery/locks/<repo>#<n>`) so a future workflow version cannot
   acquire a conflicting lock.
6. **Inspect CI for the exact head.** Read GitHub check runs and commit statuses, plus the synthetic
   PR merge ref when enabled. Require exact-commit metadata; stale results are marked unknown. An
   explicit `require` policy names the authoritative checks. Neutral, skipped, cancelled, pending,
   unknown and absent results are not execution success.
7. **Wait or diagnose.** Pending/unknown/none waits with durable `sleep` until the CI deadline.
   Infrastructure failures rerun the provider workflow through its adapter a bounded number of times
   without an LLM; an unsupported retry or failed retry blocks instead of falling through to code.
8. **Correct.** A fresh agent session receives the objective, compact memory, current CI evidence
   and resolved skill paths. The workflow inspects the **attempt diff** (tracked, untracked and
   deleted files, full-content SHA-256 fingerprint, no index mutation), records a pending attempt,
   commits and pushes, then waits for CI on the new head.
9. **Classify.** Compare test identities when reliable logs exist, otherwise check-level evidence.
   Partial test resolution is progress; unexecuted tests are not resolved; a lint failure that
   prevents tests cannot resolve prior test failures.
10. **Escalate once per stagnation episode.** If `models.diagnosis` is configured, a fresh read-only
    session runs `diagnosing-bugs`; its recommendation goes to the next DeepSeek session. If it is
    unavailable, the failure is persisted with a configurable cooldown and DeepSeek continues with a
    reconsideration brief.
11. **Verify merge eligibility.** Exact head, authoritative CI execution, required checks,
    protection/review policy, draft state, conflicts, mergeability, merge state, approvals for the
    current commit, accepted documentation obligations and closing references.
12. **Merge in `pr-merge`, not `pr-prepare`.** `pr-merge` revalidates the complete gate immediately
    before merging and passes `--match-head-commit <sha>` to `gh pr merge`. No force, no protection
    bypass, no `--admin`. Success requires a merged PR, a merge commit and a merge time confirmed by
    GitHub. Invoking `pr-merge` is the authorization.
13. **Finalize.** Wait for the configured CI checks on the **merge commit**, reconcile issues, optionally comment,
    and remove only a clean, workflow-owned, integrated worktree. Remote deletion happens only as
    part of the authorized merge (`--delete-branch`), never by an unconditional follow-up command.

## Provider adapters

The decision layer sees one model: `{ name, bucket, provider, executionCommit, viaMerge, stale }`.
Provider-specific code is confined to `workflows/pr-delivery/engine-ci.ts`.

| Provider | Observation | Logs | Retry | Notes |
| --- | --- | --- | --- | --- |
| GitHub Actions | check runs (head or synthetic merge ref) | `gh run view --log-failed` | `gh run rerun --failed` | merge-ref checks require the head as second parent and the current base |
| CircleCI | commit status or check run | `circleci run get --failure-report` / job output | `circleci workflow rerun --from-failed` | preserved from v2 |
| Other statuses | commit status | description only | unsupported | reported as a limitation, never assumed successful |

Every configured required check must be observed for the exact head and pass. A failed check blocks
even when GitHub does not mark it required. A provider without log or retry support returns an
explicit limitation instead of success.

## Persistent memory


Keys:

```text
pr-delivery/v2/<owner>/<repo>#<number>/state
pr-delivery/v2/<owner>/<repo>#<number>/attempts/<attempt-id>
pr-delivery/locks/<owner>/<repo>#<number>
```

Version 3 deliberately reuses the v2 memory namespace so existing attempt history remains
readable; new observation fields are optional when decoding. The state record holds consecutive stagnation, the episode-diagnosed flag, the last verified
observation, the remembered worktree, persisted availability failures and the GPT cooldown. The PR
lock is a separate, version-independent key so a future workflow version cannot acquire a
conflicting lock. Version 1's final state and run result are preserved in
`archive/pr-delivery-v1-history.json`, not in the live namespace. Attempt records hold:

- attempt and run ids, round, kind (`correction`, `tdd-red`, `no-change`);
- agent, provider, model and thread id;
- requested/resolved skill and loading classification (`verified`, `reported`, `unavailable`);
- head before/after, pushed flag, changed files and diff fingerprint;
- failure fingerprints before and after, plus the verified observations;
- hypothesis, changes, expected effect, documentation claims, notes;
- specialist diagnosis and classification.

Writes use `entry.update`, `store.transaction` and deterministic attempt ids derived from the run
id and round. Replaying a step overwrites the same record, so retries do not duplicate attempts.
A pushed attempt is marked before waiting for CI; a later run completes it when the observed head
matches. History is loaded on every run and revalidated against the current head.

Skill loading is recorded as **reported** even when an agent says it verified the tool call: the T3
workflow API exposes no provider skill event. Availability of `SKILL.md` on disk is verified
independently.

## Decision policy

Progress is decided in TypeScript (`workflows/pr-delivery/engine-logic.ts`), not by a model. When both
observations have reliable, complete test logs, the comparison uses stable test identities
(`file::test name`); otherwise it falls back to check-level identities:

- **resolved** — the authoritative CI checks executed and passed.
- **progress** — previously observed failures disappear (at test level when comparable, otherwise
  at check level), with no new comparable failures.
- **no observable progress** — the same failure identities persist after a meaningful correction.
- **regression** — a check that passed before now has a new failure.
- **inconclusive** — pending, missing, skipped, stale, disjoint or otherwise incomparable evidence.
  Unavailable or truncated logs never invent test-level certainty.
- **infrastructure failure** — the failure evidence is execution, not code.

Skipped or unexecuted checks do not resolve a failure. A different failure set is not automatically
a regression. Two consecutive meaningful `no observable progress` outcomes reach the default
stagnation threshold. Progress resets the counter; inconclusive, infrastructure and model
availability failures do not increment it. A no-change attempt is recorded separately and does not
stagnate.

## Merge eligibility

The workflow blocks unless all of these hold:

- the validated CI observation is for the current PR head;
- every expected CI check executed and passed, even if GitHub does not mark it required;
- every required check passed and none is pending, skipped, neutral, cancelled, stale or unknown;
- the CI API and exact-commit metadata were readable;
- protection and review requirements are known (or explicitly disabled by caller policy);
- the PR is open, not a draft, and has no merge conflicts; mergeability is `MERGEABLE` and merge
  state is `CLEAN`;
- required approvals are `APPROVED` for the current head, not an earlier commit;
- documentation obligations reported by the correction agent were reviewed and accepted;
- closing references exist for issues the caller marked `completes` (added before evaluation when
  automatic merging is authorized).

`pr-prepare` returns `status: "ready"` with the verified head and policy. `pr-merge` returns a
structured blocked result if any requirement is unmet; it never trusts an earlier readiness result
without revalidation. `pr-delivery` returns the preparation blockers without invoking `pr-merge`
when preparation is not ready.

## Post-merge

A merged PR is not reported as fully validated unless the configured CI checks pass on the **merge commit**.
The result distinguishes `merged-validated`, `merged-ci-failed`, `merged-unverified`, `ready`,
`blocked` and `budget-exhausted`. The workflow does not revert, push to `main`, deploy, migrate or
publish anything. Issue reconciliation preserves partially completed issues; issue comments are
idempotent and are skipped when existing comments cannot be inspected. Cleanup removes only a
clean, workflow-owned worktree whose head is the delivered commit and whose remote branch has not
advanced. Caller-owned worktrees are preserved unless `cleanup.removeAdopted` is explicitly true.
Remote branch deletion happens only through the authorized merge (`--delete-branch`).

## Limitations

- GitHub is the only host currently implemented (`gh`). Check observations come from GitHub check
  runs and commit statuses; GitHub Actions and CircleCI have log/retry adapters, other providers do
  not.
- Pull requests from forks are blocked: the workflow pushes the head branch to `origin`, which is
  correct only for same-repository branches.
- Branch-protection APIs return 403 on free private repositories. Callers must then supply
  `verification.branchProtection: "none"` and `verification.reviewsRequired`; without that policy
  merge eligibility is blocked with `branch-protection-unknown` / `review-requirements-unknown`.
- Skill loading is agent-reported; provider events are not exposed to the workflow. Availability is
  verified on disk.
- A TDD red state is recognized by the classification logic (`red-observed`), and the correction
  brief can request a test-only change, but the current implementation does not yet automate the separate red commit and
  red-to-green sessions. Existing failing CI tests are the verified red evidence. This remains a
  correctness limitation for new regression coverage, not a safety blocker.
- `t3 project add` calls the same server that runs the step. It must be asynchronous; a synchronous
  CLI call deadlocks the server loop and is recorded only as a registration warning.
- The workflow can only observe provider availability through `agent.try`; it cannot read quota
  reset times. Diagnosis unavailability uses the persisted, configurable `agent.cooldownMinutes`
  (default 30).
- A paused or cancelled run returns its `within` places; this workflow uses a store lease instead,
  and releases it in `onEnd`. An expired lease requires manual recovery and is never taken over.
- Runs only advance while the server that started them is alive.

## Invocation

```sh
# prepare only
t3 workflow start pr-prepare \
  --input '{"project":"/abs/project","worktree":"/abs/worktree","repository":"owner/repo","pullRequest":123,"models":{"correction":{"instanceId":"opencode","model":"opencode-go/deepseek-v4.1-flash"}}}' \
  --key "pr-prepare/owner-repo-123-20261128"

# merge independently, using the verified head from preparation
t3 workflow start pr-merge \
  --input '{"project":"/abs/project","repository":"owner/repo","pullRequest":123,"expectedHead":"<sha>"}' \
  --key "pr-merge/owner-repo-123-20261128"

# full delivery
t3 workflow start pr-delivery \
  --input '{"project":"/abs/project","worktree":"/abs/worktree","repository":"owner/repo","pullRequest":123,"models":{"correction":{"instanceId":"opencode","model":"opencode-go/deepseek-v4.1-flash"}}}' \
  --key "pr-delivery/owner-repo-123-20261128"
```

```sh
t3 workflow show <run>
t3 workflow show <run> --json
```

From another agent, the native `t3_workflow` MCP tool takes the same `start`, `list`, `read`,
`resume`, `cancel` and `store` operations. Use a new `--key` for each new run; the same key returns
the same run.

## Tests

```sh
node --test --experimental-strip-types tests/pr-delivery.test.ts tests/pr-delivery.ci.test.ts
```

The test file covers the deterministic decision surface: successful CI, progressive resolution,
equivalent failures and stagnation, incomparable evidence, regressions, no-change attempts,
infrastructure failures, TDD red states, merge eligibility, exact-head checks, documentation,
closing references and bounded history output. A live validation requires a real run reaching
`completed` with a result that matches the schema.
