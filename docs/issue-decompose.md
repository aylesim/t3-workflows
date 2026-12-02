# issue-decompose

`issue-decompose` turns an oversized implementation issue into smaller GitHub sub-issues that an
external orchestrator can schedule. The model proposes the decomposition; deterministic workflow
steps validate it and publish it. The workflow never implements the work, never edits the target
repository, never creates a branch or pull request, and never closes the parent issue.

- Definition: `workflows/issue-decompose.ts`, version 2
- Pure validation/publication logic: `workflows/issue-decompose/decompose-core-v2.ts`
- Read-only context: `workflows/issue-decompose/context-v2.ts`
- GitHub mutations: `workflows/issue-decompose/github-v2.ts`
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

Required: `project`, `repository`, `issue`. `decomposition` and `assessment` resolve the shared
`primary` profile; `stronger` resolves the shared `strong` profile from
`~/.config/t3-workflows/models.json`. A per-run `models` entry overrides the corresponding role for
that run; a `workflows.issue-decompose` entry overrides it for every run. Precedence is invocation
override, workflow configuration, then shared profile. There is no implicit provider fallback: a
missing profile, unknown workflow or role in the config file, or malformed model fails the journaled
`models` step.

Each profile or override may declare ordered `fallbacks`. They are tried only for provider
availability failures (rate limit, quota, model access, unreachable provider, or a turn that died
before completing), never for an invalid plan, failed validation, a timeout or output that did not
match the schema. The list is finite; an identical fallback is one bounded retry. The result's
`models` array records every attempt, its failure reason and the model that actually ran. See the
[model policy](../README.md#model-policy) section. `publication.mode` is `"publish"`
by default; `"preview"` runs the whole decomposition and validation without any GitHub mutation.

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
8. **Semantic audit** — the same agent, on the same thread, audits whether every constituent
   obligation is genuinely represented in a concrete acceptance criterion. The audit is a structured
   self-check, not a second reviewer. Findings go through the bounded revision and one re-audit; a
   plan that still narrows or loses a requirement is not published.
9. **Bounded revision** — deterministic errors, audit findings (and, when configured,
   stronger-review objections) are sent back to the same draft thread. At most
   `maxRevisionAttempts` turns (0–2). There is no multi-agent consensus gate; the stronger review is
   advisory.
10. **Preflight** — the parent is re-read; a changed revision, state or sub-issue set stops publication.
11. **Publication** — slices are created in topological order, linked as native sub-issues, and
    connected with native blocked-by edges. Each slice is one journaled step with a persisted
    intent; see recovery below.
12. **Verify** — the parent's sub-issues and every expected blocked-by edge are queried back.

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

## Deterministic and semantic validation

Structural checks:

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

Semantic coverage audit:

- The plan returns one `coverage` row per constituent obligation. `obligation` must be a **verbatim**
  substring (≥12 characters) of the original criterion; translations, summaries and paraphrases are
  rejected.
- Compound criteria (separated by `;`, `and`, or a standalone Italian `e`) require at least two
  obligations.
- Every row has a kind (`positive`, `negative`, `security`, `privacy`, `evidence`) and a status:
  - `assigned`: must name an existing slice and an acceptance criterion copied exactly from that
    slice. Placeholder criteria such as “Covers C1” are rejected. The slice must also list the
    criterion id.
  - `already-verified`: must carry concrete evidence and no slice. This is how work that is already
    implemented and proven is distinguished from work assigned to a future ticket.
  - `unresolved`: no slice, and the criterion must appear in `unresolvedRequirements`.
- Negative, security/authorization, privacy and proof/measurement cues in the original text require
  at least one obligation of the matching kind.
- Every slice criterion listed in `requirementsCovered` needs a mapped obligation, so an id cannot be
  claimed without a concrete acceptance criterion behind it.
- The same-agent audit then checks semantic representation, compound obligations, negatives,
  security, privacy, evidence, blocked obligations and narrowing; it may revise the plan once more
  before publication. An audit that still fails blocks publication with `inconclusive`.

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

The workflow does not claim exactly-once publication. It provides an at-most-once create per stable
intent, and it stops safely when the remote outcome cannot be reconciled.

- **Stable intent.** Before any remote create, the step writes
  `issue-decompose/<owner/repo>#<issue>/slices/<slice-id>` with `phase: "intent"`, a stable
  `intentId` (hash of repository, parent, slice id and normalized title; independent of the run id
  and base SHA), the title and a body fingerprint. The intent is embedded in the issue marker as
  `intent=<id>`.
- **Recovery before creation.** A publish step, in order:
  1. uses a persisted `phase: "created"` identity;
  2. matches a native child by the marker/intent;
  3. enumerates the repository's 100 most recently created open/closed issues through GraphQL
     `repository.issues` and matches the exact intent marker, parent and slice id. This replaces
     GitHub Search, which returned 404 to this token on a private repository;
  4. verifies that a recovered issue is open, is not a child of a different parent, and has the
     intended title;
  5. only then creates.
- **Interruption points.**
  - Crash after intent, before create, nothing remote: the next run finds no matching issue and no
    created identity; because the phase is `intent`, it stops rather than creating again. An
    operator who confirms no issue exists deletes the slice record to allow a fresh attempt.
  - Crash after create, before the record update: the intent exists, enumeration finds the issue by
    its marker, and the step adopts it, writes `phase: "created"`, links it and continues.
  - Create returns an error or times out: the step marks the record `unresolved`, runs one
    reconciliation lookup, adopts an issue if found, and otherwise throws with the intent preserved.
  - Crash after link: the intent/created record and the native child both identify the issue; reuse.
- **Ambiguity is a stop, not a retry.** If more than one issue matches the intent, or a previous
  attempt exists and no match can be found, the step pauses the run and never creates a second
  issue. The ambiguity is visible in the paused step and the store.
- **Partial state.** The result lists `publication.recovered`, `publication.pending`, created and
  reused numbers and the failure reasons. The store keeps the intent for every attempted slice, so
  an operator can inspect it with `t3 workflow store list issue-decompose/`.
- **Recovery procedure.** Resume the paused run after fixing the cause. If the step reports an
  ambiguous intent, verify the repository for the marker; if no issue exists, delete that slice's
  store entry and resume; if an issue exists, link it manually or let the next run adopt it. Never
  create a replacement issue while the intent is unresolved.
- The exclusive parent lease prevents two publish runs at once. Hard GitHub failures pause the run;
  semantic stops return `partially-published`. A completed publication replayed on a new key creates
  nothing.

## Result

Key fields:

- parent identity, base SHA, issue revision, assessed-at timestamp;
- `outcome`: `decomposed`, `preview`, `partially-published`, `already-decomposed`,
  `not-decomposable`, `blocked`, `inconclusive`;
- assessment source/freshness and any staleness reasons;
- requirement basis, per-criterion semantic coverage (verbatim obligations, kind, status, slice and
  acceptance criterion) and unresolved requirements;
- the full plan: summary, confidence, order, dependency graph and every slice with its scope,
  acceptance criteria, verification, blockers, authorization, affected areas and published identity;
- validation errors/warnings and the semantic audit findings;
- publication: mode, completeness, created/reused/failed numbers, verified links and missing edges,
  recovered identities and pending intents;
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
- Recovery enumerates the 100 most recent issues. If more than 100 issues were created between an
  interrupted attempt and the recovery run, the intent is treated as ambiguous and publication
  stops; it does not fall back to creating a duplicate.
- The create call is not idempotent at the GitHub API level. Safety comes from the persisted intent
  plus repository reconciliation; exactly-once cannot be guaranteed if the store is lost or the
  issue is outside the enumeration window.

## Validation

Deterministic tests cover structural coverage, semantic obligation coverage, verbatim
preservation, compound criteria, negative/security/privacy/evidence obligations, already-verified
versus assigned work, dependency validation and cycles, stale assessments, existing sub-issues,
duplicate prevention, label routing, publication planning/replay, intent recovery decisions and
typed outcomes. Run:

```sh
node --test --experimental-strip-types tests/issue-decompose.test.ts
```

34 focused tests pass. The full suite, including every workflow, is 239 tests; see
[`validation.md`](validation.md).

Live read-only previews against `aylesim/ContextNetwork` issue #143 at base
`b5df2e7405bc14651e3c5577db6c4471783d15dc`:

- `d6df61afbfbbd882a6a620be12ed7843` — v2, supplied assessment. The semantic audit **rejected** the
  plan as `inconclusive`: one acceptance criterion assumed an insert path that the cited RLS grants
  and policies do not allow, and a failing negative had no owning repair. 14m43s. This is the
  intended failure mode: the plan was not published while a requirement was impossible or unowned.
- `8e9cdcbeb878e4309a414dadcf6e4264` — v2, supplied assessment. The audit passed after one bounded
  revision (`attempts: 2`): 9 verbatim obligations mapped to concrete acceptance criteria across 6
  slices. 16m06s. This is the representative semantic preview below.
- `525409048f0714a5a2b1ddf24a0da162` — the final committed bytes, supplied assessment. The audit
  rejected a different generated plan after one revision (one narrowed obligation and one missing
  verification): the product retriever admits only person and organization subjects, while the
  rubric requires project and opportunity subjects, so the retriever obligation was presented as
  deliverable without a verified path. `inconclusive`; nothing was published. 13m45s. This confirms
  the guardrail runs on the shipped code.

The passing preview (`8e9cdcb…`) was produced by the same v2 decomposition and audit logic as the
final commit. The final commit changed only the publication recovery path and result assembly
(intent/state safety and a shared requirements summary); the semantic preview itself is unchanged.

No issue was created, edited, labelled or closed on ContextNetwork. Live publication, native
relationship creation and an interrupted live publication were **not** exercised because no
disposable GitHub repository was available. The recovery logic is covered by deterministic tests;
its live behaviour is intended, not verified.

## Proposed decomposition of #143 (preview `8e9cdcb…`)

Requirements (extracted, Italian):

- **C1** — Retriever e ranking superano la rubrica fissata e i suoi negativi; Discovery esterna con
  fonte professionale e prove persistenti.
- **C2** — Niente risultati inventati o scritture prima di un atto; esito e costo della misura live
  documentati senza spendere durante il triage.

Nine verbatim obligations were mapped. Every row below is quoted from the criterion and points at
the exact acceptance criterion that carries it.

| Id | Criterion | Kind | Slice | Verbatim obligation |
|---|---|---|---|---|
| C1.1 | C1 | positive | s5 | Retriever e ranking superano la rubrica fissata |
| C1.2 | C1 | negative | s5 | e i suoi negativi |
| C1.3 | C1 | positive | s3 | Discovery esterna |
| C1.4 | C1 | positive | s2 | con fonte professionale |
| C1.5 | C1 | evidence | s3 | e prove persistenti |
| C2.1 | C2 | negative | s1 | Niente risultati inventati |
| C2.2 | C2 | security | s3 | o scritture prima di un atto |
| C2.3 | C2 | evidence | s5 | esito e costo della misura live documentati |
| C2.4 | C2 | negative | s4 | senza spendere durante il triage |

Slices:

1. **`s1-external-results-organizations`** (ready) — Search shows external organizations, projects and
   opportunities from official sources and writes nothing. Acceptance includes: every shown title,
   URL and evidence anchor maps to a stored subject or provider result; a failed or empty web answer
   prints the exact contract sentence with no external card; suppression, social, directory,
   marketplace, link-list and contact pages never become cards.
2. **`s2-external-persons-professional-page`** (ready, blocked by s1) — an external person only through
   a professional page about her work. Acceptance includes the own-domain/organization-page rule, the
   no-request/contact/draft/notification card shape, and zero results plus the exact sentence for an
   identity-only phrase.
3. **`s3-external-discovery-at-the-act`** (ready, blocked by s1 and s2) — the Member's act stores one
   external Discovery with the frozen reason, canonical URL, domain and fetch date. Its acceptance
   criteria carry the two obligations the review called out:
   - **persistent evidence (C1.5):** “The stored Discovery and its evidence remain readable and
     resolve on both sides in a fresh session after the act … thirty-day expiry; idempotent re-act.”
   - **no write before an act (C2.2):** “A Search that is not acted on writes nothing: no external
     subject, Discovery, evidence, Context or visit row; only the Member's act creates the row.”
4. **`s4-truthful-live-harness`** (ready, blocked by s1 and s2) — the offline harness drives the real
   pipeline, scores both branches and both negatives, and refuses to record a pass for a miss. It
   spends nothing with placeholder credentials (C2.4).
5. **`s5-authorized-live-run-and-promotion`** (human-only, blocked by s3 and s4; external blocker
   #28) — the operator-run signed rubric and conditional promotion. It carries the pass threshold,
   both negative sentences, the signed outcome, cost evidence (C2.3), and explicit owner/operator
   authorization for spend, the Staan TIA/DPA, the removal channel, the model choice and promotion.
   Fetch remains unauthorized.

Dependency graph: `s1 → s2 → s3` and `s1 → s4`, `s3 → s5`, `s4 → s5`. Immediately actionable:
`s1-external-results-organizations`. Human-only: `s5-authorized-live-run-and-promotion`. There is
no needs-info slice; the remaining decisions are recorded as human authorization and external
blockers on s5.

The earlier `d6df61…` run is retained as evidence that the audit catches a plan that would have
claimed an impossible write path or left a failing negative unowned.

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
