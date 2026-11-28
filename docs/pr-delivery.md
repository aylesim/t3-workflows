# pr-delivery

`pr-delivery` takes an **existing** pull request to a verified, mergeable state and, when
authorized, merges it and finalizes the delivery. It is the first production-oriented workflow in
this repository.

- Procedure: `workflows/pr-delivery.ts`
- Pure decision logic: `workflows/pr-delivery/logic.ts`
- Logic tests: `tests/pr-delivery.logic.test.ts`

CircleCI is the authoritative test environment. The workflow never runs the target project's test
suite locally and never treats missing, pending or skipped evidence as success.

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
  "stagnationThreshold": 2,
  "merge": { "authorized": false, "method": "squash" },
  "budgets": {
    "corrections": 6,
    "infrastructureRetries": 2,
    "inconclusive": 4,
    "maxMinutes": 240,
    "ciPollSeconds": 60,
    "ciTimeoutMinutes": 35,
    "postMergeTimeoutMinutes": 35
  },
  "cleanup": { "removeWorktree": true, "deleteRemoteBranch": false },
  "comment": { "onIssues": false },
  "agent": { "runtimeMode": "auto", "timeout": "45 minutes", "diagnoseRegressions": false }
}
```

Required: `project`, `repository`, `pullRequest`, `models.correction`.

| Field | Meaning |
| --- | --- |
| `project` | Registered T3 project or main repository folder. The workflow resolves the main worktree from it. |
| `worktree` | Optional existing isolated worktree to adopt. It must be clean, on the PR head branch (or detached at the exact head), and at the PR head. Without it, a detached worktree is created at `<main-worktree>-pr-<number>`; an existing path is never overwritten. |
| `models.correction` | Fresh-session coding model. Required; there is no default model id in the workflow. |
| `models.diagnosis` | Optional specialist model. When absent or unavailable, the workflow continues with DeepSeek. |
| `issues[].completes` | The caller's decision that this PR completes the issue. The workflow never infers semantic completion from green CI. |
| `merge.authorized` | Automatic merging is **off** unless this is `true`. |
| `stagnationThreshold` | Consecutive meaningful corrections with no observable progress before escalation. Default `2`. |
| `cleanup.removeWorktree` | Remove the worktree after confirmed integration. Default `true`; only a clean, integrated, non-advanced worktree is removed. |
| `cleanup.deleteRemoteBranch` | Delete the remote branch after integration. Default `false`. |
| `comment.onIssues` | Post one delivery summary per issue. Default `false`. |

## Prerequisites

- T3 Code with **Settings → Labs → Workflows** enabled.
- `gh` authenticated for the repository.
- CircleCI access: `CIRCLE_TOKEN` in the server environment or `~/.circleci/api-token`. Without a
  token the workflow can read check names and statuses but records failure evidence as partial.
- The worktree registered as a T3 project. The workflow attempts registration asynchronously after
  creating a worktree; an already registered path works even when the CLI call is unconfirmed.
- `.circleci/config.yml` in the repository. Its job names are recorded as evidence. The workflow
  still requires an actual CircleCI status on the commit; a local config alone is not success.

## Procedure

1. **Acquire the PR lock.** An atomic `T3.store` lease namespaced by repository and PR. A live lease
   blocks a second run. `onEnd` releases it on completion, block, budget exhaustion or cancel. A
   stale lease (default 180 minutes) can be taken over; the takeover is recorded as a new run.
2. **Resolve the PR and issues.** `gh` reads the current head, base, draft state, body, merge state
   and closing references. Missing data blocks; it is never guessed.
3. **Prepare the worktree.** Verify the exact head, branch, clean status and no unresolved
   conflicts. Adopt only a clean worktree at the expected head. Register it if needed.
4. **Resolve skills.** Find `diagnosing-bugs` and `tdd` as `SKILL.md` files in project-local
   `.agents/skills`, `.opencode/skills`, `.claude/skills`, or the user-level skill folders. Record
   availability independently of any agent claim.
5. **Load memory.** Read the state record and all attempt records under the PR's namespace.
6. **Inspect CircleCI for the exact head.** Read commit statuses (CircleCI reports legacy status
   contexts on this repository), check runs, and branch-protection requirements. Determine
   `passing`, `failing`, `pending`, `none` or `unknown`.
7. **Wait or diagnose.** Pending/unknown/none waits with durable `sleep` until the CI deadline.
   Missing evidence never becomes success. Infrastructure failures rerun the CircleCI workflow a
   bounded number of times without an LLM.
8. **Correct.** A fresh agent session receives the PR objective, the compact attempt history, the
   current failure evidence and the resolved skill paths. The agent edits the worktree and returns a
   structured result. The workflow inspects the real diff, records a pending attempt **before**
   pushing, commits and pushes deterministically, then waits for CI on the new head.
9. **Classify.** Compare failure identities and normalized signatures with the previous verified
   attempt. Resolved/progress, no observable progress, regression, inconclusive or infrastructure
   failure. Only meaningful corrections with persistent equivalent failures increment stagnation.
10. **Escalate once per stagnation episode.** If `models.diagnosis` is configured, a fresh read-only
    session runs `diagnosing-bugs`; its recommendation is given to the next DeepSeek session. If it
    is unavailable, the failure is recorded with a cooldown and DeepSeek continues with a
    reconsideration brief. No waiting on GPT.
11. **Verify merge eligibility.** Exact head, required checks, branch protection, draft state,
    conflicts, approvals and stale approvals, documentation changes and closing references.
12. **Merge only when authorized.** Re-read the head immediately before merging and pass
    `--match-head-commit <sha>` to `gh pr merge`. No force, no protection bypass.
13. **Finalize.** Confirm the merge and merge commit, wait for CircleCI on the **merge commit**,
    reconcile issues, optionally comment, clean up the worktree and branch when safe, and record the
    final state.

## Persistent memory

Keys:

```text
pr-delivery/v1/<owner>/<repo>#<number>/state
pr-delivery/v1/<owner>/<repo>#<number>/attempts/<attempt-id>
```

The state record holds the lock, consecutive stagnation, the episode-diagnosed flag, the last
verified observation, the remembered worktree and the GPT cooldown. Attempt records hold:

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

Progress is decided in TypeScript (`workflows/pr-delivery/logic.ts`), not by a model:

- **resolved** — every required check passes.
- **progress** — previously observed failure identities disappear and their checks pass, with no
  new comparable failures.
- **no observable progress** — the same failure identities persist after a meaningful correction.
- **regression** — a check that passed before now has a new failure.
- **inconclusive** — pending, missing, skipped, disjoint or otherwise incomparable evidence.
- **infrastructure failure** — the failure evidence is execution, not code.

Skipped or unexecuted checks do not resolve a failure. A different failure set is not automatically
a regression. Two consecutive meaningful `no observable progress` outcomes reach the default
stagnation threshold. Progress resets the counter; inconclusive, infrastructure and model
availability failures do not increment it. A no-change attempt is recorded separately and does not
stagnate.

## Merge eligibility

The workflow blocks unless all of these hold:

- the validated CI observation is for the current PR head;
- every required check passed and none is pending, skipped or unknown;
- the PR is not a draft and has no merge conflicts;
- the branch is not behind, blocked by protection or missing required approvals;
- required approvals are for the current head, not an earlier commit;
- declared documentation changes are present in the diff;
- closing references exist for issues the caller marked `completes`.

With `merge.authorized: false`, a fully eligible PR returns `status: "ready"`. Otherwise a missing
requirement returns `blocked` with the unmet conditions.

## Post-merge

A merged PR is not reported as fully validated unless CircleCI passes on the **merge commit**.
Post-merge CI failure or an unverified integrated commit is reported explicitly; the workflow does
not revert, push to `main`, deploy, migrate or publish anything. Issue reconciliation preserves
partially completed issues. Cleanup verifies the merge, clean worktree, unchanged remote head and
(when the merge method preserves ancestry) that the head is integrated.

## Limitations

- GitHub is the only host currently implemented (`gh`); CircleCI the only CI provider.
- Pull requests from forks are blocked: the workflow pushes the head branch to `origin`, which is
  correct only for same-repository branches.
- Branch-protection APIs return 403 on free private repositories. In that case every reported check
  is treated as required and the GitHub merge state gates approvals.
- Skill loading is agent-reported; provider events are not exposed to the workflow.
- A TDD red state is supported by the classification logic (`red-observed`) but the workflow does
  not yet automate the separate red-test commit; corrections are validated through CircleCI and the
  correction brief requires regression tests when behaviour changes.
- `t3 project add` calls the same server that runs the step. It must be asynchronous; a synchronous
  CLI call deadlocks the server loop and is recorded only as a registration warning.
- The workflow can only observe provider availability through `agent.try`; it cannot read quota
  reset times. Diagnosis unavailability uses a fixed 30-minute cooldown.
- A paused or cancelled run returns its `within` places; this workflow uses a store lease instead,
  and releases it in `onEnd`.
- Runs only advance while the server that started them is alive.

## Invocation

```sh
t3 workflow start pr-delivery \
  --input '{"project":"/abs/project","worktree":"/abs/worktree","repository":"owner/repo","pullRequest":123,"models":{"correction":{"instanceId":"opencode","model":"opencode-go/deepseek-v4.1-flash"}},"merge":{"authorized":false}}' \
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
node --test --experimental-strip-types tests/pr-delivery.logic.test.ts
```

The test file covers the deterministic decision surface: successful CI, progressive resolution,
equivalent failures and stagnation, incomparable evidence, regressions, no-change attempts,
infrastructure failures, TDD red states, merge eligibility, exact-head checks, documentation,
closing references and bounded history output. A live validation requires a real run reaching
`completed` with a result that matches the schema.
