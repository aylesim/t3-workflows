# issue-assess

`issue-assess` is a read-only T3 workflow that decides whether a GitHub issue is ready for
implementation by an inexpensive coding model. It never creates a worktree, never edits the
repository, and never writes to GitHub issues, labels, branches or pull requests.

- Definition: `workflows/issue-assess-v9.ts`, version 9 (versions 7 and 8 are retained; version 7
  keeps its original readiness rule for stored journals, version 8 is the corrected body invoked by
  `issue-implement`; versions 1 and 2 are also retained)
- Shared body and schemas, with registration for versions 7 and 8:
  `workflows/issue-assess/definition.ts`
- Version 9 re-export at a fresh module path: `workflows/issue-assess/definition-v9.ts`
- Pure routing, extraction, dimensions and outcome logic: `workflows/issue-assess/assess-v9.ts`
  (`assess-v7.ts` re-exports it for the existing version-1/7 tests and imports)
- Read-only context gathering: `workflows/issue-assess/context-v9.ts`
  (`context-v7.ts` re-exports it for the existing imports)
- Tests: `tests/issue-assess.v7.test.ts` (version 1 logic keeps `tests/issue-assess.test.ts`)

## Inputs

```json
{
  "project": "/absolute/path/to/registered/project",
  "repository": "owner/repo",
  "issue": 42,
  "baseBranch": "main",
  "labels": {
    "needsTriage": ["needs-triage"],
    "needsInfo": ["needs-info"],
    "readyForAgent": ["ready-for-agent", "ready"],
    "readyForHuman": ["ready-for-human"],
    "wontfix": ["wontfix", "invalid"],
    "wayfinderPrefix": "wayfinder:"
  },
  "docs": {
    "instructions": ["AGENTS.md"],
    "context": ["CONTEXT.md"],
    "glossary": ["GLOSSARY.md"],
    "adr": ["docs/adr/"],
    "include": ["docs/"],
    "maxSources": 8,
    "maxCharsPerSource": 6000
  },
  "requirements": {
    "acceptanceHeadings": ["definition of done", "criteri di accettazione"]
  },
  "exploration": {
    "timeoutMinutes": 20,
    "advisoryToolCalls": 60
  },
  "maxLinkedIssues": 6,
  "maxComments": 20,
  "agent": { "runtimeMode": "full-access" }
}
```

Required: `project`, `repository`, `issue`. Everything else is optional.

## Models

`assessment` resolves the shared `primary` profile and `stronger` resolves the shared `strong`
profile from `~/.config/t3-workflows/models.json`. A per-run `models.assessment` or
`models.stronger` object overrides the corresponding role for that run; a `workflows.issue-assess`
entry in the config file overrides it for every run. Precedence is invocation override, workflow
configuration, then shared profile. There is no implicit provider fallback: a missing profile,
unknown workflow or role in the config file, or malformed model fails the journaled `models` step
before any agent runs.

Each profile or override may declare ordered `fallbacks`. They are tried only for provider
availability failures (rate limit, quota, model access, unreachable provider, or a turn that died
before completing), never for an incorrect assessment, a failed check, a timeout or output that did
not match the schema. The list is finite; an identical fallback is one bounded retry. The result's
`models` array records every attempt, its failure reason and the model that actually ran. See the
[model policy](../README.md#model-policy) section for the file format.

`requirements.acceptanceHeadings` **adds** headings to a built-in multilingual list (English,
Italian, Spanish, French, German, Portuguese and Dutch variants). Matching is language-independent:
the heading text is compared case-insensitively, trailing parentheticals and colons are ignored, and
the section ends at the next Markdown heading. The extraction result reports `complete`, `partial`
(heading found but nothing recognised) or `none`, plus the headings found and an explicit
limitation. The full original issue body is always preserved verbatim in `requirements.original`.

`exploration.timeoutMinutes` (1–60, default 20 or inherited from `agent.timeout`) is the agent
timeout. `exploration.advisoryToolCalls` (1–200, default 60) is passed to the brief as an advisory
budget. Neither is enforced by a custom monitor: T3 provides the timeout, and the tool-call budget
is guidance. The result records the configured values, elapsed agent time, the agent's reported tool
calls and an `exhausted` flag. When the budget is exhausted, a limitation is added and confidence is
capped at `medium`; unresolved uncertainty is never replaced by a guessed conclusion.

## Stages

1. **Read issue and repository** — issue body, title, state, labels, comments, author, timestamps;
   default branch and exact base commit.
2. **Extract requirements** — configurable acceptance headings, checkbox/bullet/numbered criteria,
   explicit dependencies, parent and spec references. Requirements are never normalised away.
3. **Gather bounded context** — linked issues, parent/spec/dependency references, existing PRs,
   repository instructions, glossary/context documents, ADRs and relevant docs selected by
   repository conventions. Sources are capped in count and characters.
4. **Route labels deterministically** — Wayfinder and wontfix exclusion, needs-triage, needs-info,
   ready-for-human; missing labels route to needs-triage, never to ready.
5. **Assess with the primary profile** — only for ready/ready-for-agent issues, in a fresh `plan`
   session.
   The agent receives the original requirements, extracted candidates, selected sources and observed
   facts, and must return criterion-level completion evidence plus structured decomposition slices.
6. **Strong-profile review** — only when the first assessment has low confidence, unresolved
   contradictions, unclear relevance or oversized granularity. A disagreement on the recommended
   outcome makes the result inconclusive.
7. **Derive typed dimensions and outcome** — pure code separates relevance, requirements,
   granularity, dependencies, decomposition and execution eligibility, then maps them to one
   compatible top-level outcome.

## Assessment dimensions

The result always contains `dimensions`, independently of the top-level `outcome`:

| Dimension | Values |
| --- | --- |
| `relevance` | `necessary`, `partially-implemented`, `implemented`, `superseded`, `uncertain` |
| `requirements` | `sufficient`, `ambiguous`, `contradictory`, `requires-human-decision` |
| `granularity` | `appropriate`, `large`, `oversized` + `singleUnitJustification` |
| `dependencies` | `satisfied`, `partially-blocked`, `blocked` + `blockedBy` |
| `decomposition` | `recommended` + slices |
| `execution` | `actionable`, `blocked`, `requires-external-intervention` + blockers |

Each decomposition slice states `requirementsCovered`, slice `dependencies`, `externalBlockers`,
`humanAuthorization` and `independentlyImplementable`. Boundaries without slice metadata are not
turned into fabricated slices; the gap is reported in the slice rationale and in `limitations`.
A recommended decomposition is never hidden by an open dependency or by partial completion, because
those facts live in their own dimensions.

A large or oversized issue that the agent wants to keep as one unit must supply a concrete
`singleUnitJustification` (what would break if split). Without one, the outcome is
`needs-decomposition`. A single unit is accepted only when splitting would not improve context,
reviewability, verification or unblocking.

## Completion and authorization

`completion.criteria` is the authoritative evidence, one entry per original acceptance criterion:
`verified`, `partially-verified`, `unverified` or `contradicted`, with concrete paths or source
references, plus `authorization` (`not-needed`, `explicit` or `missing`).

The declared `completion.overall` is only trusted downwards:

- any `contradicted` criterion makes completion `contradicted`;
- any criterion with `authorization: missing` makes completion at most `partial`;
- a `partially-verified` or `unverified` criterion lowers a declared `complete`;
- fewer criterion entries than deterministically extracted criteria lowers a declared `complete`.

A merged PR, a green CI run or an implementer-authored documentation change proves what was
delivered, not that the original requirements were satisfied or that a material change was
authorized. An alternative verification mechanism is allowed only when it does not reduce the
promised behaviour; a narrower claim needs explicit authorization evidence from the issue, a
maintainer decision or an accepted ADR. Implementer-written docs and merged PR descriptions are not
authorization.

Completion evidence answers *whether the work already exists*. Requirement sufficiency answers
*what should exist*. They are independent: a brand-new feature with clear acceptance criteria is
eligible for `ready` while its completion is honestly `unverified`, because the absence of an
implementation is the reason to implement it, not a reason to request more information.

The opposite mistakes stay blocked. `unverified` completion does not make an unclear requirement
sufficient, does not prove that existing behaviour is irrelevant, and does not override partial
evidence. A criterion marked `partially-verified` or `verified` lowers an overall claim of
`unverified` to `partial`, so mixed work cannot be treated as greenfield. A completion claim with no
criterion entries is not verified completion. When the assessment claims an existing implementation
without complete criterion-level evidence, when relevance is `unclear`, when a verified completion
contradicts an absent-feature relevance, or when exploration stopped before the evidence was
exhausted, the result is `assessment-inconclusive`, never `ready`.

`requirements.sufficient` is the agent's summary, but it is never trusted over conflicting evidence. A
non-empty `ambiguities` or `missingDecisions` entry is blocking and keeps the result out of `ready`,
even when the summary says `sufficient: true`; that combination is inconsistent structured evidence,
so the requirement dimension is treated conservatively as blocking and a limitation is recorded.
`sufficient: false` with empty lists also blocks. Optional, out-of-scope or "future work" questions
belong in `unresolvedQuestions`, which never blocks readiness. Contradictions, incomplete requirement
extraction and missing authorization remain blockers regardless of the summary.

## Outcomes

`ready`, `needs-decomposition`, `already-implemented`, `partially-implemented`, `superseded`,
`blocked-dependency`, `needs-info`, `needs-triage`, `requires-human`, `already-in-progress`,
`not-implementation-issue`, `assessment-inconclusive`.

Precedence, after deterministic exclusion and triage routing:

1. active run or open PR → `already-in-progress`;
2. contradicted criterion → `assessment-inconclusive`;
3. complete implementation → `already-implemented` unless requirements are contradictory
   (`assessment-inconclusive`) or need a human decision (`needs-info`);
4. decomposition recommended → `needs-decomposition`;
5. otherwise partially implemented → `partially-implemented`;
6. superseded → `superseded`;
7. explicit open dependency → `blocked-dependency`;
8. contradictory requirements → `assessment-inconclusive`; missing decisions or ambiguity →
   `needs-info`;
9. oversized, or large without a justification → `needs-decomposition`;
10. `ready` unless relevance is `uncertain`, a claimed implementation lacks complete
    criterion-level evidence, verified completion contradicts an absent-feature relevance, or
    exploration was exhausted; each of those is `assessment-inconclusive`.

An `unverified` completion is not itself a step in this list. It is the honest state of a feature
that does not exist yet and may still be `ready` when every other condition is satisfied.

A pull request covers the issue only when its title or body names that exact issue number, or GitHub
records it as a closing reference. GitHub's `#<number>` search is fuzzy and can return unrelated
pull requests; an unrelated open PR is not an `already-in-progress` result.

Deterministic routing wins over agent judgment for Wayfinder/wontfix, needs-triage, needs-info,
ready-for-human, open PRs, active runs and explicit open dependencies. Missing labels are not proof
of readiness.

## Result

The result contains repository/issue identity, assessed base SHA, issue revision and timestamp,
outcome/rationale/confidence, the verbatim original body, extracted and interpreted acceptance
criteria, extraction status and limitation, observed linked issues and PRs, documentation sources
with authority, confirmed dependencies, potential conflicts, `dimensions`, `completion`,
`exploration` metrics, complexity, decomposition boundaries, verification feasibility, next action,
model usage, stronger review status, limitations and unresolved questions.

Downstream workflows must compare `baseSha`, `issueUpdatedAt` and `issueRevision` before trusting an
assessment. `assess-v9.ts` exports `isAssessmentStale` for that check.

## Read-only guarantees

All GitHub operations are GET/read calls (`gh issue view`, `gh repo view`, `gh pr list`, `gh api`
tree/contents/ref). There are no `step` writes, no worktree, no branch or label mutation, and the
agent brief forbids writes and local project checks. Live validation compares the target issue's
`updatedAt` before and after.

## Validation

The readiness correction was validated read-only on `aylesim/issue-implement-probe` issue
[#11](https://github.com/aylesim/issue-implement-probe/issues/11) at base
`7d56f7165eadf86cc8409053ce19c5fed2f95da1` on 2026-12-01. The issue asks for a new `truncateText`
helper with eight explicit acceptance criteria; the helper is absent from `src/`. Run
`1ae0f19176e261366141db1a3e6da72a` executed `issue-assess@9` in 59s (54s assessment, nine reported
tool calls) with the primary profile `commandcode/deepseek/deepseek-v4.1-flash`, one attempt, no
strong review and no limitations. It extracted all eight original criteria, recorded eight
criterion-level rows (all `unverified`), confirmed relevance `necessary`, completion `unverified`,
requirements `sufficient`, no open PR or dependency, and returned `ready` with high confidence. The
optional barrel question appeared only in `unresolvedQuestions`, with `ambiguities` and
`missingDecisions` empty. The same result satisfies `issue-implement`'s eligibility gate
(`eligible: true`, no blockers) without fabricated completion evidence.

Two earlier runs against the same fixture exposed defects that the deterministic tests now cover.
Run `da7e21b8b3be49df1a14926609ae287b` returned `already-in-progress` because GitHub's fuzzy `#11`
search returned the unrelated open PR #10; PRs now count only when their title/body names the exact
issue or GitHub records a closing reference. Run `adf1a45ed8fa8f0e4d5929e2e9c4dbb1` returned
`needs-info` because the agent listed optional scope questions in `ambiguities` and
`missingDecisions` while declaring `requirements.sufficient: true`. The brief now sends optional
questions to `unresolvedQuestions`, and a non-empty blocking list is treated as authoritative rather
than erased by the summary.

Validated read-only against `aylesim/ContextNetwork` at base `b5df2e74`, 2026-11-28, DeepSeek via
OpenCode, 20-minute timeout and 80 advisory tool calls:

- **#343 — `assessment-inconclusive`, high confidence, 182s, 17 tool calls.** The capability row
  and the HTTP-harness proof are on main, but the agent recorded that the merged PR changed the
  promised "fresh browser context" claim to a separate-server-process read-back without issue or
  maintainer authorization. Completion is criterion-complete; the contradiction keeps the top-level
  outcome out of `already-implemented`, and the rationale asks for human review.
- **#143 — `needs-decomposition`, medium confidence, 233s, 24 tool calls.** Requirements are
  contradictory, completion is `partial` (one criterion unverified, one partially verified), and
  granularity is `oversized`. The outcome is decomposition, with four slices carrying covered
  requirements, slice dependencies, external blockers (`#28` TIA, missing model/search credentials),
  human authorization and independent implementability.

## Composition

Version 8 keeps version 7's structure but applies the corrected readiness contract: an honestly
unverified completion is compatible with `ready` when the requirements are sufficient and the
feature is absent, the `requirements.sufficient` summary governs the detail lists, and a pull
request covers the issue only when it names it. Version 8 also ignores active runs of
`issue-assess` and `issue-decompose`, so a decomposition can invoke it without a false
`already-in-progress` result from its own parent run. Version 7 keeps the previous readiness rule
(`unverified` completion → `needs-info`), the original treatment of every listed ambiguity or
missing decision as blocking, and the original criterion-level completion normalization through
explicit legacy options, so every stored journal replays its original decision.

Version 9 shares version 8's corrected body and is the canonical current definition. It has its
own entry path so the loader registers a new `(name, version)` without redefining version 8.
Because the body module is shared, a server process that already cached the pre-correction
definition still needs a restart before it sees the corrected body; the live validation used a
fresh server process. `issue-implement` continues to invoke version 8, so both versions use the
same corrected body.

## Limitations

- GitHub is the only issue host.
- Linked-issue discovery is body-text and sub-issue based, not a full graph traversal.
- Documentation selection is deterministic and bounded; it cannot replace a complete repository
  review.
- Agent judgment is not guaranteed; the result separates observed facts from assessment.
- `runtimeMode: "full-access"` is required in the installed T3/OpenCode build: with `auto`, shell
  tool calls were created but never started, and the turn timed out. Plan mode and the explicit
  read-only brief still forbid project changes; use caller policy if stronger isolation is needed.
- Contradictions that the agent reports are surfaced rather than resolved by the workflow. A
  documented but unauthorized narrowing still produces `assessment-inconclusive`; this is
  intentional.
- Stronger review is optional; when unavailable, unresolved uncertainty remains explicit.
- Staleness is reported, not enforced: a downstream workflow must reject stale assessments.
- `issue-triage` is not implemented anywhere in this repository. Decomposition, implementation and
  delivery live in their own workflows; this page only covers assessment.
