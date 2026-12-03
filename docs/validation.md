# Validation evidence

This page records what was actually executed, what it demonstrated, and what remains unverified. It is
deliberately more detailed than the README's summary table.

Two kinds of evidence appear here:

- **Deterministic tests** cover the pure decision surface. They prove that given these facts, the
  workflow decides this way. They do not prove that the workflow ran.
- **Runtime evidence** is a real T3 run against a real repository. It proves that primitives,
  schemas, model resolution and GitHub calls fit together. It does not prove every branch.

Live runs used private disposable fixtures. Run ids and commit SHAs are recorded so the evidence can be
audited by someone with access; they are not offered as publicly reproducible proof.

- Installed build: `t3 v0.1.14-nightly.20261128.5385`
- Node: `v22.21.1`
- Last full deterministic suite run: 2026-12-02

## Deterministic test suite

```sh
node --test --experimental-strip-types tests/*.test.ts
```

499 tests, 0 failures.

| File | Tests | Covers |
| --- | ---: | --- |
| `tests/models.test.ts` | 23 | profile resolution and precedence, missing and malformed configuration, fallback ordering, availability classification, bounded identical retries, mutating-session reconciliation, and a static check that every agent-driven definition resolves through the journaled `models` step |
| `tests/issue-assess.test.ts` | 14 | version 1 routing and staleness |
| `tests/issue-assess.v7.test.ts` | 35 | versions 7–9 routing, extraction, readiness rules, completion evidence, dimensions |
| `tests/issue-assess.evidence-only.test.ts` | 8 | v10 evidence-only assessment, circular routing, exclusion labels, no readiness from missing evidence |
| `tests/issue-decompose.test.ts` | 34 | semantic coverage, verbatim preservation, compound/negative/security/privacy/evidence obligations, dependency cycles, stale assessments, duplicate prevention, publication replay, intent recovery |
| `tests/issue-implement.test.ts` | 101 | eligibility, pre-gate, assessment freshness, native blockers, ownership, plan validation and revision safety, architectural signals, escalation budgets, every RED verdict, test-only diffing, progress and stagnation, removed and skipped tests, exact-commit CI reuse, the PR phase marker, commit and recovery boundaries |
| `tests/pr-delivery.test.ts` | 21 | provider-neutral CI authority, merge-gate failures, attempt diffs, partial test resolution, lock ownership, cleanup, commit and push recovery |
| `tests/pr-delivery.ci.test.ts` | 11 | observation normalisation and provider boundaries |
| `tests/pr-review.test.ts` | 44 | context, findings, verdicts, exact-head binding, persistence, discovery |
| `tests/issue-triage.test.ts` | 76 | gate, evidence, assessment mapping, publication safety, residual obligations, duplicate prevention |
| `tests/issue-delivery.test.ts` | 50 | composition, reuse, stale evidence, correction, exact-head approval, recovery |
| `tests/review-contract.test.ts` | 24 | outcome derivation, snapshot validity, approval records, keys |
| `tests/triage-contract.test.ts` | 17 | deterministic routing, circular routing, publication authorization, freshness |
| `tests/delivery-contract.test.ts` | 22 | modes, reuse, child terminals, correction, merge gate, recovery |
| `tests/review-correction.test.ts` | 6 | review findings as correction input, green-CI correction, bounded progress |
| `tests/registration.test.ts` | 7 | definition shape, no double registration, entry load order, pinned children |

This repository has no remote CI.

## Per-workflow runtime evidence

| Workflow | Evidence | Result |
| --- | --- | --- |
| `codebase-analysis` | one complete run | `primary` exploration, `strong` verification, deterministic report, schema-valid result |
| `issue-triage` | native preview and publish runs on a disposable fixture | circular routing resolved; authorized publish applied the ready label |
| `issue-assess` | read-only runs on public and private repositories | routing outcomes, two full assessments, one corrected-readiness run |
| `issue-decompose` | three read-only previews + one native preview after the entry refactor | two rejections, one accepted plan; nothing published |
| `issue-implement` | two end-to-end campaigns on a disposable repository + one native child run inside `issue-delivery` | one invalid `ready` caused by a defect, one corrected-build `ready`; the composed child produced a real draft PR |
| `pr-review` | native review of a green-CI pull request | `changes-required` with two evidence-backed blocking findings |
| `pr-prepare` / `pr-merge` | native `ready` run, review-driven correction, and a stale-head merge refusal | correction moved the head before any CI observation; `pr-merge` refused a superseded `expectedHead` |
| `pr-delivery` | child invocation | `pr-prepare` ran as a child and returned its blockers |
| `issue-delivery` | native composition runs | triage → assess → implement child chain executed; parent run no longer blocks its own children |
| model policy | three live probes | resolution, payload override, availability fallback, identical-fallback stop |

### `pr-review`, `issue-triage`, `issue-delivery`

Three workflows were added together. They are defined in
`workflows/pr-review/`, `workflows/issue-triage/` and `workflows/issue-delivery/`,
with entries `workflows/pr-review.ts`, `workflows/issue-triage.ts` and
`workflows/zz-issue-delivery.ts`.

Runtime evidence on 2026-12-02/03 used an isolated T3 server (`--base-dir` under
`/tmp`) pointed at a disposable GitHub repository (`aylesim/t3-lifecycle-probe`,
seeded with a tiny pure-helper library, GitHub Actions running `node --test`) and
a pre-existing disposable pull request (`aylesim/issue-implement-probe#10`).
The user's desktop server, its state and ContextNetwork were not touched.

**All 15 definitions registered** on the isolated server, including
`issue-assess@10` and `issue-delivery@1`.

`pr-review` on PR #10 at head `3f2ee801bc`, whose CI was green:

- outcome `changes-required`, `approved: false`, `completed: true`;
- two blocking findings with concrete evidence: `F1` (architecture) identified a
  host-timezone-dependent parse in `src/permalink.js`, `F2` (requirements) showed
  that `new Date(Symbol())` and `new Date(10n)` throw a native `TypeError` before
  the exact-message guard, contradicting criterion C2;
- one non-blocking finding about a test that could pass for the wrong reason;
- a persisted `ReviewRecord` at
  `pr-review/v1/aylesim/issue-implement-probe#10/reviews/3f2ee801bc…` plus a
  `latest` index, read back from the store.

This is the behaviour the workflow exists for: green CI, real defects.

Review-driven correction, the highest-risk path:

- run `fdda24e1937e31bb662af89a0d09dc1f` invoked `pr-prepare` with the review
  findings and reviewed head;
- the correction session ran **before the first CI observation**
  (`owner-review-correction` → `review-correct` → `review-correct-diff` →
  `review-correct-push`), pushed `c6e8c1635c`, then observed CI on the new head;
- result `ready` at `c6e8c1635c`, `corrections: 1`, CI passing;
- the actual change validates the finding: it whitelists supported date input
  types before constructing `Date` and adds a `Symbol`/`BigInt` regression test.

During this, one real defect in the extension surfaced: the persisted attempt
record required a non-null CI observation, so a review-driven correction paused
the run. `before` is now nullable, and `tests/review-correction.test.ts` guards it.

Exact-head rejection:

- `pr-merge` with `expectedHead: 3f2ee801bc` against a PR now at `c6e8c1635c`
  returned `blocked` with `["head-changed"]`, and the PR stayed open.

`issue-triage` on unclassified fixture issue #1:

- the first preview run returned `inconclusive`, exposing genuine circular
  routing: `issue-assess` v9 answered `needs-triage` before reading evidence
  because no routing label existed;
- `issue-assess` v10 (evidence-only) was added; versions 7–9 keep their bodies;
- the second preview returned `implement` with requirements `sufficient`,
  delivery `none`, and cited evidence (absent module, no tests, clean base);
- the publish run applied `ready-for-agent` as an authorized, evidence-backed
  routing change; the label exists on the issue and no other mutation occurred.

`issue-delivery` on fixture issue #2:

- the first composition revealed that a child counted the composing run as
  in-flight work and blocked on its own parent;
- `ignoreRuns` is now accepted by `issue-triage` and `issue-implement` (the
  pattern `issue-assess` already had) and propagated through the child chain;
- the next run executed `triage → assess → implement` natively;
- `issue-implement` completed `ready` and produced pull request #5 at
  `43a58d0acb`, `readyForReview: true`, with **two TDD groups both
  `expected-failure` RED then `passing` GREEN on remote CI**, 13 CI executions,
  a hostile-object negative requirement and final verification that found every
  criterion covered;
- the composed run then moved to its `review` stage and invoked `pr-review`
  against that PR — the full chain triage → assess → implement → review ran as
  child workflows, with evidence passed between them.

A resumed composition then ran the rest of the tail natively:

- run `54a56badc9afa137f4a978df838a019c` reached `reviewed` in review-only mode:
  triage reused its record, assessment came from the store, `pr-review` approved
  head `43a58d0acb` (3/3 requirements verified, 2 non-blocking findings), and the
  default mode refused to merge;
- run `caa01b2a6d94d2e92ad0bdbc32375f08` with
  `merge: {authorize: true, mode: "authorized"}` reused the implementation PR,
  reviewed it again, prepared it, revalidated the approval at the prepared head,
  invoked `pr-merge` with that head, and **merged PR #5 at
  `8dab185cb76789091234f647c3fb367244fe17ce`** (2026-12-03T14:40:48Z). CI on the
  merge commit reported success.

That closes the composed path
`triage → assess → implement → review → prepare → approve → merge → verify` with
real child workflows, real CI and a real merge.

The composed run then completed with **`outcome: "delivered"`**, `mode: "merge"`,
`stage: "verify"`, `mergeCommit 8dab185cb7`, `verification.integrated: true` and
`state: passing`, and `childRuns` recording one completed child per stage
(`issue-triage`, `issue-assess`, `pr-review`, `pr-prepare`, `pr-merge`). That is
the full lifecycle demonstrated natively on one issue.

Two further latent defects surfaced only at that boundary and are fixed:
`gh pr edit --body-file -` received no stdin (`execAsync` declared `input` and
never wrote it), and the post-merge issue reconciliation called an undefined
`jsonOf`.

**Not exercised live:** the correction loop inside `issue-delivery` itself (the
same `pr-prepare` mechanism was validated directly, above); triage residual
sub-issue creation; a composed post-merge run whose integrated verification
fails; a composed run that decomposes instead of implementing.

### Verification of the file-order constraint

T3 evaluates definition files in name order and refuses a `(name, version)` that
two entries register. Verified by the loader's own error on the composed tree
(`pr-review@1 is defined twice, in issue-delivery.ts and pr-review.ts.`) and by
the clean registration after the composer entry was renamed to sort last.
`tests/registration.test.ts` encodes the rule.

### Model policy

`tests/models.test.ts` covers profile defaults, invocation and workflow-specific precedence, missing
profiles and files, malformed models, fallback ordering, availability classification, bounded identical
retries, mutating-session reconciliation, and a static check that every agent-driven definition resolves
through the journaled `models` step with no hardcoded provider id.

Live probes:

- The real `primary` profile resolved and completed on instance `opencode`.
- A payload override selected a different model for one run.
- Fallback probe `f4d5a85b855ecd6a3daaf29fe2e49c46` failed over from an invalid primary model to the
  configured fallback and completed.
- Identical-fallback probe `59a12b6545370a8080717640ac6fc626` made exactly two attempts and stopped.

No active, paused or awaiting-recovery workflow existed when the shared bodies changed, so no live run's
models were altered.

### issue-assess

49 deterministic tests: 14 for version 1, 35 for versions 7–9.

Read-only runs on `aylesim/ContextNetwork` and probe repositories:

- #166 (Wayfinder) routed to `not-implementation-issue`.
- #355 routed to `requires-human`.
- #141 routed to `needs-info`.
- #151 routed to `needs-triage`.
- #343 returned `assessment-inconclusive` at high confidence in 182 s with 17 reported tool calls: the
  merged proof narrowed a promised claim without recorded authorization, even though all three criteria
  were verified.
- #143 returned `needs-decomposition` at medium confidence in 233 s with 24 tool calls: `oversized`
  granularity, partial completion, contradictory requirements, and four slices carrying dependencies,
  external blockers and authorization needs.

An earlier assessment of #343 produced `already-implemented`; that result motivated the criterion-level
completion and authorization policy in version 7.

Readiness correction, validated on a private probe fixture at `7d56f71`:

- Run `1ae0f19176e261366141db1a3e6da72a` executed `issue-assess@9` in 59 s with nine reported tool
  calls. It extracted all eight criteria, recorded every criterion `unverified`, kept requirements
  `sufficient`, kept the only open question in `unresolvedQuestions`, and returned `ready` with high
  confidence. The result also satisfied `issue-implement`'s eligibility gate without fabricated
  completion evidence.

Two earlier runs on the same fixture exposed defects now covered by tests:

- `da7e21b8b3be49df1a14926609ae287b` returned `already-in-progress` because GitHub's fuzzy `#11` search
  matched an unrelated open PR. PRs now count only when their title or body names the exact issue or
  GitHub records a closing reference.
- `adf1a45ed8fa8f0e4d5929e2e9c4dbb1` returned `needs-info` because the agent listed optional scope
  questions as blocking. Optional questions now go to `unresolvedQuestions`, and a non-empty blocking
  list is treated as authoritative rather than erased by a `sufficient: true` summary.

### issue-decompose

34 deterministic tests, including semantic obligation coverage, verbatim preservation, compound and
negative obligations, already-verified versus assigned work, intent markers, recovery decisions,
publication replay, cycles, stale assessments, duplicate prevention and label routing.

Live read-only previews on `aylesim/ContextNetwork` #143 at base `b5df2e74`. No issue was created,
edited, labelled or closed.

| Run | Result |
| --- | --- |
| `d6df61afbfbbd882a6a620be12ed7843` | Rejected as `inconclusive` by the semantic audit: an insert path for an external Discovery was not authorized by the cited policies, and a failing negative had no owning repair. |
| `8e9cdcbeb878e4309a414dadcf6e4264` | Passed the audit after one bounded revision (`attempts: 2`): nine verbatim obligations mapped to concrete acceptance criteria across six slices. |
| `525409048f0714a5a2b1ddf24a0da162` | Final committed bytes re-run: rejected as `inconclusive` because the product retriever cannot produce the corpus's project and opportunity subjects as written. |

The first and third rejections are the intended failure mode: the plan was not published while a
requirement was impossible or unowned.

**Not exercised live:** publication, native relationship creation and interrupted-run recovery. No
disposable repository was available. The evidence for those paths is the deterministic tests, read-only
GraphQL introspection of the capability check, and the intent/recovery logic.

### issue-implement

101 deterministic tests cover eligibility, the cheap pre-gate, assessment freshness, decomposed-parent
exclusion, native blockers, ownership reservation, plan validation and bounded revision, architectural
signals, every escalation trigger and budget, all RED verdicts including setup failures, test-only
diffing, progress versus stagnation, removed and skipped tests, semantic test review, stale-evidence
invalidation, final coverage fails-closed behaviour, change authorization, exact-commit CI reuse, the PR
phase marker and merge-gate isolation, commit and recovery Git boundaries, and a source-level guard that
every helper the definition calls is imported.

Live validation used a private disposable repository: a small JavaScript library with GitHub Actions
running `node --test`.

#### Corrected-build campaign (authoritative)

Run `60b72ed7f89aea80899cf21c5dda67fb`, 2026-12-01, on a fresh issue with a clean baseline and five
acceptance criteria over a new module.

- Reached `ready` with PR #10.
- Five behavioral groups: three produced real RED then GREEN cycles (`g1`, `g3`, `g4`). Two were
  legitimately `already-passing` (`g2`, `g5`), each recorded after a read-only investigation rather
  than a manufactured cycle.
- Every recorded RED and GREEN commit is an ancestor of the delivered head `3f2ee801bc`, and CI ran on
  each exact commit. RED failed and GREEN passed.
- 23 CI executions observed.
- All model usage was the `primary` profile: **zero** escalations and **zero** availability failures.
- The remediation commit strengthened the two weakest tests and fixed a real source defect
  (`new Date(null)` returned the epoch instead of throwing). Verification recorded both as
  `strengthened`, with concrete justifications and no weakening.

The same campaign exercised recovery live. Run `72d9d9ed49b9418447a62a89dc0ba73b` started with five
`verified` group records whose worktree and branch had been deleted. `verify-heads` found no reachable
commits and reset all five groups to `pending` with an explicit note, so the run replayed instead of
reporting ready.

Representative group evidence from the earlier run `b2c94a57a3ab22e2f91a60a509fc52ad`:

- `reject-non-string-input`: `red=expected-failure` at `d7328d1ed5`, where three behavioral tests
  executed and failed; `green=passing` at `5b6cf06db7` after a four-line guard.
- `preserve-plain-string-slug`: `red=already-passing` at `ca786a3`. The test passed immediately, so the
  workflow ran a read-only investigation, recorded the behaviour as already implemented, and did not
  manufacture a RED cycle.
- Produced code: a pure `isStringValue` guard using a captured `String.prototype.valueOf` brand check,
  so rejecting a value never invokes a method on it. This implemented a criterion the plan did not
  prescribe. Delivered at `7754273d73`; the PR was marked ready only after final verification reported
  every criterion `verified` and all six negative obligations satisfied.

#### Superseded run (not evidence of success)

Run `8ae307b2a8b5312aec7ac57aca2374c1` reported `ready` in 6 m 22 s with three model calls, three remote
CI executions and zero escalations. Its delivered branch, however, contained only one remediation
commit: a resumed run had reloaded `verified` group records while its worktree was recreated from the
base commit.

That is a recorded defect, not a successful end-to-end validation. Recorded RED and GREEN commits are now
required to be ancestors of the branch head before a group is trusted, and stale groups replay. The
plan quality, RED/GREEN classification, already-passing handling and escalation behaviour from this run
are still corroborated by `b2c94a57a3ab22e2f91a60a509fc52ad` and by the delivered commits.

#### Delivery isolation

- `pr-prepare` returned `ready` for the `phase=ready` PR.
- After rewriting the marker to `phase=incomplete`, both `pr-merge` runs returned `blocked` with
  `implementation-incomplete:incomplete`. The first run saw a draft, and the second saw the draft flag
  cleared by hand. The PR stayed open and unmerged.

#### Fail-closed behaviour observed

- A RED pipeline whose intended test never executed was rejected as RED evidence and retried instead of
  implemented. The fixture's test command could not resolve the file.
- An inconclusive assessment was refused before any model call for implementation.
- A reused worktree left dirty by a cancelled run was refused instead of overwritten.
- An interrupted run's committed-but-unpushed state was recovered by its attempt marker.

#### Defects found only by running it

All are fixed and covered by tests.

1. `Schema.Struct` has no `.extend`; a step's return schema must be declared in full.
2. `commitAndPush` trusted a stale `origin/<branch>` ref after the remote branch had been deleted.
3. GitHub Actions log prefixes hid executed TAP tests from the shared parser, making a genuinely failing
   test look undiscovered.
4. The verdict treated an issue-mandated change as unauthorized weakening; verification now requires an
   explicit authorization verdict per reported change.
5. A resumed run trusted `verified` group records whose commits were not ancestors of the branch head
   (run `8ae307b2a8b5312aec7ac57aca2374c1`).
6. `validateReplan` was called but never imported, which paused the first run to reach replanning.
7. A RED test that failed with `Cannot find module` was accepted as `expected-failure` although its
   assertion never ran. Setup failures are now rejected.
8. Semantic test review did not exist, so an assertion removed while the test name stayed could have
   passed. Final verification now returns one semantic verdict per touched test.

### pr-prepare and pr-merge

32 local tests: 21 for decision logic and Git boundaries, 11 for provider-neutral verification.

Covered deterministically: successful CI, progressive resolution, provider-neutral CI authority, merge
gate failures, attempt diffs, partial test resolution, lock ownership, cleanup authorization, commit and
push recovery, and the rule that a merged PR with failed or unverified post-merge CI is not reported as
fully validated.

Runtime evidence:

- `pr-prepare`, `pr-merge` and `pr-delivery` are all registered.
- `pr-delivery` invoked `pr-prepare` as a child run and returned its blockers.
- `pr-merge` also ran independently and returned blocked results.
- These were blocked-path probes, not a real merge.

The post-merge verification and concurrent finalization path was validated on merged pull requests in
the earlier `pr-delivery` implementation. The refactored, split `pr-merge` reuses that code but has not
been exercised through a live successful merge.

The correction loop, meaning a live failing PR corrected by an agent-produced change, is exercised by
deterministic tests only. Treat it as unvalidated in production until such a run exists.

`pr-prepare` does not run a separate test-only RED commit. Its `tdd` payload key is accepted but no code
path currently branches on it; a test-first cycle belongs to `issue-implement`. This is a known
documentation-to-code mismatch tracked here rather than presented as a feature.

### Retired versions

`pr-delivery` v1 was retired after its last run ended blocked with no active, paused or awaiting-recovery
run. Its final state and run record are preserved in
[`../archive/pr-delivery-v1-history.json`](../archive/pr-delivery-v1-history.json). Versions 2 and 3
were retired after their journals completed. The current family is `pr-prepare` v1, `pr-merge` v1 and
`pr-delivery` v4.

`issue-assess` keeps versions 1, 2, 7, 8 and 9 loadable so stored journals replay their original body.
Version 8 is what `issue-decompose` and `issue-implement` invoke as a child; version 9 is the canonical
entry for direct use.

## Runtime facts established during development

- `Schema.Struct` has no `.extend`.
- An in-place body edit was not picked up by the running server until a restart; adding or removing a
  file triggers a rescan that re-reads edited files.
- Changing an imported helper requires a new module path or a server restart, because Node caches the
  module.
- `runtimeMode: "full-access"` is required in the installed T3/OpenCode build for shell tool calls;
  under `auto`, calls were created but never started and the turn timed out. Plan mode plus an explicit
  read-only brief remains the interaction contract, not a sandbox.
- T3 exposes no provider skill event, so skill loading is recorded as reported while availability is
  verified on disk.

## Unverified paths

- A live successful merge through the current `pr-merge`, including post-merge CI on the integrated
  commit.
- A live agent-produced correction in `pr-prepare`.
- Live publication, native sub-issue creation and interrupted-publish recovery in `issue-decompose`.
- CircleCI log retrieval and infrastructure retry in a current live run.
- Any provider other than GitHub Actions.
- Multi-issue or multi-PR orchestration, which does not exist in this repository.
