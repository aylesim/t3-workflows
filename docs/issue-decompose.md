# issue-decompose

`issue-decompose` turns an oversized implementation issue into smaller GitHub sub-issues that an
external orchestrator can schedule. The model proposes the decomposition; deterministic workflow
steps validate it and publish it. The workflow never implements the work, never edits the target
repository, never creates a branch or pull request, and never closes the parent issue.

- Definition: `workflows/issue-decompose.ts`, version 1
- Pure validation/publication logic: `workflows/issue-decompose/decompose-core.ts`
- Read-only context: `workflows/issue-decompose/context.ts`
- GitHub mutations: `workflows/issue-decompose/github.ts`
- Tests: `tests/issue-decompose.test.ts`
- Assessment child: `issue-assess` v8 from `workflows/issue-assess/definition.ts`

## Inputs

```json
{
  "project": "/absolute/path/to/registered/project",
  "repository": "owner/repo",
  "issue": 143,
  "baseBranch": "main",
  "assessment": { "outcome": "needs-decomposition", "baseSha": "…", "issueRevision": "…" },
  "models": {
    "decomposition": {
      "instanceId": "opencode",
      "model": "opencode-go/deepseek-v4.1-flash"
    },
    "stronger": {
      "instanceId": "opencode",
      "model": "openai/gpt-6.2-sol",
      "options": [{ "id": "reasoningEffort", "value": "high" }]
    }
  },
  "labels": {
    "needsInfo": ["needs-info"],
    "readyForAgent": ["ready-for-agent", "ready"],
    "readyForHuman": ["ready-for-human"],
    "wontfix": ["wontfix", "invalid"],
    "wayfinderPrefix": "wayfinder:"
  },
  "docs": {
    "instructions": ["AGENTS.md"],
    "glossary": ["GLOSSARY.md"],
    "adr": ["docs/adr/"],
    "include": ["docs/"]
  },
  "requirements": { "acceptanceHeadings": ["criteri di accettazione"] },
  "decomposition": {
    "minSlices": 2,
    "maxSlices": 8,
    "maxRevisionAttempts": 1,
    "timeoutMinutes": 20,
    "exploreToolCalls": 60
  },
  "publication": {
    "mode": "publish",
    "leaseMinutes": 60,
    "inheritMilestone": true,
    "inheritLabels": ["area:search"]
  },
  "skills": { "toTickets": "/Users/me/.agents/skills/to-tickets/SKILL.md" },
  "agent": { "runtimeMode": "full-access" }
}
```

Required: `project`, `repository`, `issue`. The decomposition model defaults to DeepSeek V4.1 Flash
through OpenCode Go; `models.assessment` defaults to the decomposition model; `models.stronger` is
optional. `publication.mode` is `"publish"` by default; `"preview"` runs the whole decomposition and
validation without any GitHub mutation.

`publication.inheritLabels` replaces the default inheritance. By default, parent labels that are not
routing labels (needs-triage / needs-info / ready-for-agent / ready-for-human / wontfix / Wayfinder)
are copied to the new issues. `inheritMilestone` copies the parent milestone; `publication.milestone`
overrides it by title.

## Stages

1. **Context** — the parent issue, comments, labels, milestone, base SHA, linked issues/decisions,
   selected documentation, native sub-issues, native blockers and the repository label set. This
   reuses the `issue-assess` v7 context gatherer.
2. **Capabilities** — `gh --version`, `gh auth status`, and GraphQL introspection for `addSubIssue`
   and `addBlockedBy`. Publication uses native sub-issues; native blocked-by is used when available
   and the body text remains the fallback.
3. **Lease** — in publish mode, an exclusive store lease keyed
   `issue/<owner/repo>#<issue>/lease` is acquired atomically. Expired leases are not stolen: they
   require manual release, matching the `pr-delivery` precedent. `onEnd` releases only the run's own
   lease.
4. **Assessment** — a supplied assessment is reused only when its base SHA and issue revision match
   and its referenced ADR/glossary/context files still exist. Otherwise `issue-assess` is invoked as
   a native T3 child workflow with the same context conventions, and its freshness is rechecked.
5. **Guard** — Wayfinder issues, rejected work (`wontfix`), closed issues, already-implemented work,
   issues with another active run, and assessments that do not recommend decomposition stop with
   `not-decomposable`. Open dependencies and partial implementation do not stop decomposition.
6. **Draft** — the decomposition model, in a fresh `plan` session, receives the original body, the
   authoritative criteria, the assessment (as a hypothesis), selected docs, linked decisions,
   existing sub-issues and the installed `to-tickets` methodology. The skill file is read and inlined
   into the brief, so the method does not depend on the provider's skill-loading behaviour.
7. **Validation** — pure checks (below) run before anything is published.
8. **Bounded revision** — deterministic errors (and, when configured, stronger-review objections)
   are sent back to the same draft thread. At most `maxRevisionAttempts` turns (0–2). There is no
   multi-agent consensus gate; the stronger review is advisory.
9. **Preflight** — the parent is re-read; a changed revision, state or sub-issue set stops publication.
10. **Publication** — slices are created in topological order, linked as native sub-issues, and
    connected with native blocked-by edges. Each slice is one journaled step; markers make every
    step idempotent.
11. **Verify** — the parent's sub-issues and every expected blocked-by edge are queried back.

## Decomposition rules

The brief follows the installed `to-tickets` skill: tracer-bullet vertical slices, each demoable or
verifiable on its own and sized for one fresh context window. Horizontal database/API/frontend/test
tickets are rejected when a vertical path is possible. Wide mechanical refactors use
expand → migrate batches → contract. No speculative abstractions or preparatory-only tickets. The
brief forbids implementation steps, file paths and TDD test grouping; those belong to
`issue-implement`.

Every slice carries: objective, scope, exclusions, acceptance criteria, original requirement ids,
constraints, verification evidence, slice dependencies, existing blockers, human authorization,
external blockers, likely affected areas, a shared-interface flag and a specification status
(`ready` / `needs-info` / `human-only`). Unresolved product decisions stay unresolved: they are
listed in `unresolvedRequirements` or make the slice `needs-info`.

## Deterministic validation

- Every original criterion id is covered by at least one slice or explicitly unresolved with a
  reason; unknown ids and a fully unresolved plan are errors.
- Coverage is keyed by the workflow's authoritative ids; the plan's restatement of the criteria is
  never trusted for coverage. When extraction is insufficient, the agent-derived list becomes the
  key and the result marks the basis `agent`.
- Slice ids are lowercase slugs; titles are unique, ≤120 characters, and required fields are non-empty.
- A slice with no direct criterion is accepted only as an enabling prefactor that a covered slice
  depends on (transitively); a standalone slice is an error.
- Dependencies reference known slice ids, never themselves and never the parent; duplicates are errors.
- The dependency graph is acyclic; the order is deterministic.
- Existing blockers must be known linked/sub-issue numbers.
- Reused issues must be open sub-issues of this parent; closed work is never reused.
- An open sub-issue with the same normalized title must be reused instead of duplicated.
- Two slices that are not ordered by a dependency path cannot both change the same shared area when
  both declare `changesSharedInterface`.
- Publication refuses to proceed when native sub-issues are unavailable.

Warnings (duplicate criterion coverage, enabling prefactors, low confidence) are recorded but do not
block publication. Semantic quality — verticality, architectural coherence, slice size — remains
the agent's responsibility and, when configured, the stronger reviewer's.

## GitHub publication

- Creates one issue per slice with a deterministic body marker
  `<!-- t3-issue-decompose: parent=<n> slice=<id> -->`.
- Links each issue with `addSubIssue` (native parent relationship) and adds `addBlockedBy` edges
  for intra-batch dependencies and existing issues.
- Applies the configured labels: `ready` slices get the ready-for-agent labels, `needs-info`
  slices get the needs-info label, human-only slices get the ready-for-human label. A slice blocked
  only by another slice in the batch is still ready-for-agent; the native edge and the body record
  the dependency. `immediatelyActionable` in the result excludes anything with an unresolved
  blocker.
- Copies relevant parent labels and the parent milestone by default.
- Leaves the parent open and does not comment on or close it; native sub-issues are the
  decomposition signal.

### Idempotency and recovery

- The exclusive parent lease prevents two publish runs at once.
- Immediately after creation, each slice's number and URL are written to
  `issue-decompose/<owner/repo>#<issue>/slices/<slice-id>`. On replay this store record is the
  authoritative identity, so a crash between create and link does not create a duplicate. A marker
  search is the secondary identity for an issue created by an earlier run whose store record is
  missing; on private repositories GitHub's search API can return 404 to the token, so the store is
  deliberately primary. A completed publication replayed on a new key creates nothing.
- One journaled step per slice; a failed step pauses the run and resumes from the same step.
  Marker lookup makes the re-run safe. An interrupted run that is resumed reuses what exists.
- The publication record is stored at
  `issue-decompose/<owner/repo>#<issue>/publication`.
- Hard GitHub failures pause the run (retryable). Semantic stops (a closed reuse target, a missing
  dependency) stop the batch and return `partially-published` with the failure. Unfinished
  publication is never retried in the background.

## Result

Key fields:

- parent identity, base SHA, issue revision, assessed-at timestamp;
- `outcome`: `decomposed`, `preview`, `partially-published`, `already-decomposed`,
  `not-decomposable`, `blocked`, `inconclusive`;
- assessment source/freshness and any staleness reasons;
- requirement basis, per-criterion coverage and unresolved requirements;
- the full plan: summary, confidence, order, dependency graph and every slice with its scope,
  acceptance criteria, verification, blockers, authorization, affected areas and published identity;
- validation errors/warnings;
- publication: mode, completeness, created/reused/failed numbers, verified links and missing edges;
- `actionable`, `blocked`, `needsInfo`, `humanOnly` classifications, conflicts, skill behaviour,
  model usage, limitations and next action.

## Guardrails

- Native T3 primitives only; no additional orchestration framework or external database.
- Read-only repository access; no local target tests, builds, linting or typechecking.
- No target code changes, branches, pull requests, parent closure, or automatic implementation.
- No Wayfinder automation.
- GitHub mutations happen only in deterministic steps, never in the agent.
- The workflow is additive: `issue-assess` v7 remains defined for old journals, and v8 is the same
  body with analysis runs excluded from its `already-in-progress` check.
- Marker search on a private repository depends on the token's search access; the per-slice store
  record is the primary recovery identity and does not.

## Validation

Deterministic tests cover requirement coverage and rewording, dependency validation and cycles,
stale assessments, existing sub-issues and duplicate prevention, partially blocked decomposition,
label routing, enabling prefactors, publication planning/replay and typed outcomes. Run:

```sh
node --test --experimental-strip-types tests/issue-decompose.test.ts
```

Live read-only preview against `aylesim/ContextNetwork` issue #143 at base
`b5df2e7405bc14651e3c5577db6c4471783d15dc`:

- `bd40d111a18574dd88efe2d98b998c3a` — no supplied assessment; `issue-assess` v8 was invoked as a
  child run (`3e3b889301fa20bfcd9df6043d8f2306`), returned `needs-decomposition` at high confidence,
  and five slices validated. 6m08s.
- `65c189f16f768989db2f93ae19ddd4eb` — a fresh supplied assessment was reused (assessment model not
  used) and two slices validated. 4m37s.
- `edfee7dfb712167aac381338a1d0e3d4` — supplied assessment, four slices, full slice detail
  returned. 4m10s.
- `23d6cc95a912d02e6f1f5a8b4b423e73` — supplied assessment, two slices (one ready, one human-only)
  validated. 6m10s.
- `cc93dca78187bf17afca72111998a499` — final bytes with coverage keyed to authoritative ids:
  supplied assessment, five slices, zero validation errors. 4m. Granularity varies between runs.

No issue was created, edited, labelled or closed on ContextNetwork. Live publication, native
relationship creation and interrupted-run recovery were **not** exercised because no disposable
GitHub repository was available; that limitation is reported rather than simulated.

## Proposed decomposition of #143 (preview `edfee7df…`)

Requirements (extracted, Italian): C1 — retriever and ranking beat the fixed rubric and its
negatives, with external Discovery from a professional source and persistent evidence; C2 — no
invented results or writes before an act, with the live measure's outcome and cost documented
without spending during triage. Every slice below covers C1 and C2 because the slices cut vertically
through the capability rather than mapping one criterion to one layer.

1. **`external-candidate-gate`** — *External Search candidates pass a professional-page, suppression
   and canonicalisation gate, proved offline.* Ready, immediately actionable. Scope: a pure stage-3
   gate over normalised results, canonicalisation and dedupe, professional-page admission, stable
   candidate identity, fail-closed discards, 400-character minimised query. Exclusions: no provider
   call, persistence, ranking or Fetch. Verification: offline fixture suite for every accept/reject
   and dedupe case, a no-I/O proof, `npm run check`.
2. **`external-search-turn`** — *Search shows external results with a professional source, honest
   counts, a web-covered budget and no write.* Ready, blocked by `external-candidate-gate`. Scope:
   stage 3 through the real Web Search boundary, one ranking call, external cards with domain/URL/date,
   computed counts, the fail-closed external-failure line, one conservative web-covering reservation,
   zero writes before an act. Verification: turn and pipeline tests against the HTTP double, a write
   spy, budget tests, parity between the offline pipeline and the Assistant turn.
3. **`live-search-measure`** — *Run the authorized live Search measure over the rubric including
   external results, and sign the log.* Human-only; blocked by `external-search-turn`; external
   blockers are the real IONOS/Staan credentials, the model choice (#166) and the Staan legal
   position (#28), with live spend authorized by the owner on 2026-11-26 (Search only, no Fetch).
   Scope: the operator-run rubric with both negatives, per-query scores, external requests and
   professional sources, usage/cost, frozen HEAD/corpus hash and a signed run log. Verification: the
   signed log and its per-query data, offline fail-closed paths, usage reconciled with the price list.
4. **`promote-search`** — *Promote `search` to `reale` with the signed run as its proof and remove the
   `finto` sentence.* Needs-info; blocked by `live-search-measure`; the open information is owner/
   operator acceptance of the signed 8/10 result as the proof, and the manifest's proof path has to
   name the artifact the harness actually writes. Scope: the manifest row, the proof cell, the copy
   sentence and the check in both directions; exclusions: no Search behaviour change, no
   `external-discovery` or release-audit work.

Dependency graph: `external-candidate-gate` → `external-search-turn` → `live-search-measure` →
`promote-search`. Immediately actionable: `external-candidate-gate`. Blocked by another slice:
`external-search-turn`. Human-only: `live-search-measure`. Needs information: `promote-search`.

## Limitations

- One repository per run; GitHub only.
- Semantic decomposition quality is model judgment. Deterministic checks catch structural and
  coverage failures, not every bad architectural choice.
- Stronger review is advisory and only runs when configured and triggered.
- Skill loading is not observable through the `agent` primitive; the workflow inlines the skill text
  and reports `loadedByAgent: false` rather than claiming a load it cannot verify.
- Live publication is not exercised in this repository's test environment; see Validation.
- The lease blocks other decompositions, not other workflows that might edit the same issue.
- Publication revalidates the parent before the batch; a resume after a pause relies on idempotent
  markers and the lease, not a second revision check.
