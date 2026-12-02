# Correction from an independent review

This note documents the one backward-compatible extension `pr-prepare` received so
an independent review can be a correction input. Starting `pr-merge` or
`pr-delivery` still authorizes the merge; nothing about that changed.

## The problem

`pr-prepare` corrects a pull request when its remote CI fails. An independent
`pr-review` can reject a pull request whose CI is already green: the defect is in
the requirement, the architecture or a test that proves nothing, and no CI
failure will ever appear.

Waiting for a failure that cannot occur would waste a full CI cycle per attempt,
and the reviewer's findings are the actual evidence.

## The extension

An optional `review` payload field on `pr-prepare` (and forwarded by
`pr-delivery` when present):

```json
{
  "review": {
    "reviewedHead": "<sha the review examined>",
    "outcome": "changes-required",
    "requirementsFingerprint": "<digest>",
    "blocking": [
      {
        "id": "F1",
        "category": "tests",
        "requirement": "Removing a string value rejects it instead of invoking a method on it.",
        "file": "src/values.js",
        "line": 42,
        "defect": "The new test asserts a helper the implementation never calls.",
        "correction": "Route the public function through the guard and assert the observed rejection.",
        "evidence": ["src/values.js:42 does not exist at the reviewed head"]
      }
    ],
    "unresolved": ["C3 is still unverified"]
  }
}
```

Behaviour:

1. The review-only correction runs **before** the first CI observation, and only
   when `review.blocking` is non-empty and `review.reviewedHead` equals the
   current PR head. A review for another commit is ignored; it is stale.
2. The correction session receives the objective, the PR body, the review
   findings (id, category, verbatim requirement, file and line, defect, required
   correction, evidence) and the verified attempt history. It does not receive a
   transcript.
3. CI is reported as `unknown` for that round: the review is the input. Passing
   CI is not a rebuttal to a finding.
4. If the session changes nothing, the run blocks with
   `review-findings-unaddressed` and one `review-finding:<id>:<category>` blocker
   per finding. It never reports `ready` for the reviewed head.
5. If the session changes the worktree, the change is committed, pushed and the
   loop re-observes CI on the new head. The result is never `ready` for the old
   head, so the previous approval cannot be reused by a composing caller.
6. A failed session with worktree changes blocks instead of retrying blindly,
   exactly like the existing correction path.

A caller that omits `review` gets the previous behaviour. `pr-merge` is unchanged
and still enforces its own exact-head guard.

## How `issue-delivery` uses it

`issue-delivery` invokes `pr-review`, then passes the blocking findings to
`pr-prepare` through this field, then requires a **new** `pr-review` for the new
head. The merge gate revalidates the persisted review record for the exact
prepared head immediately before `pr-merge`.
