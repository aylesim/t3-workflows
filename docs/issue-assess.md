# issue-assess

`issue-assess` is a read-only T3 workflow that decides whether a GitHub issue is ready for
implementation by an inexpensive coding model. It never creates a worktree, never edits the
repository, and never writes to GitHub issues, labels, branches or pull requests.

- Definition: `workflows/issue-assess-v2.ts`, version 2 (version 1 is retained for journal compatibility)
- Pure routing/requirements/staleness logic: `workflows/issue-assess/assess-core.ts`
- Read-only context gathering: `workflows/issue-assess/context.ts`
- Tests: `tests/issue-assess.test.ts`

## Inputs

```json
{
  "project": "/absolute/path/to/registered/project",
  "repository": "owner/repo",
  "issue": 42,
  "baseBranch": "main",
  "models": {
    "assessment": {
      "instanceId": "opencode",
      "model": "opencode-go/deepseek-v4.1-flash"
    },
    "stronger": {
      "instanceId": "codex",
      "model": "gpt-6.2-sol",
      "options": [{ "id": "reasoningEffort", "value": "high" }]
    }
  },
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
  "maxLinkedIssues": 6,
  "agent": { "timeout": "25 minutes", "runtimeMode": "full-access" }
}
```

Required: `project`, `repository`, `issue`, `models.assessment`. `models.stronger`, label mappings
and documentation conventions are optional.

## Stages

1. **Read issue and repository** — issue body, title, state, labels, comments, author, timestamps;
   default branch and exact base commit.
2. **Gather bounded context** — linked issues, parent/spec/dependency references, existing PRs,
   repository instructions, glossary/context documents, ADRs and relevant docs selected by
   repository conventions. Sources are capped in count and characters.
3. **Route labels deterministically** — Wayfinder and wontfix exclusion, needs-triage, needs-info,
   ready-for-human; missing labels route to needs-triage, never to ready.
4. **Assess with DeepSeek** — only for ready/ready-for-agent issues, in a fresh `plan` session.
   The agent receives the original requirements, selected sources and observed facts.
5. **Optional stronger review** — only when the first assessment has low confidence, unresolved
   contradictions, unclear relevance or oversized granularity. A disagreement makes the result
   inconclusive.
6. **Return typed result** — outcome, rationale, requirements, observed facts, sources, dependencies,
   complexity, decomposition, verification feasibility and stale-assessment fields.

## Outcomes

`ready`, `needs-decomposition`, `already-implemented`, `partially-implemented`, `superseded`,
`blocked-dependency`, `needs-info`, `needs-triage`, `requires-human`, `already-in-progress`,
`not-implementation-issue`, `assessment-inconclusive`.

Deterministic routing wins over agent judgment for Wayfinder/wontfix, needs-triage, needs-info,
ready-for-human, open PRs, active runs and explicit open dependencies. Missing labels are not proof
of readiness.

## Result

The result contains repository/issue identity, assessed base SHA, issue revision and timestamp,
outcome/rationale/confidence, original and interpreted acceptance criteria, observed linked issues
and PRs, documentation sources with authority, confirmed dependencies, potential conflicts,
complexity, decomposition boundaries, verification feasibility, next action, model usage, stronger
review status, limitations and unresolved questions.

Downstream workflows must compare `baseSha`, `issueUpdatedAt` and `issueRevision` before trusting an
assessment. `assess-core.ts` exports `isAssessmentStale` for that check.

## Read-only guarantees

All GitHub operations are GET/read calls (`gh issue view`, `gh repo view`, `gh pr list`, `gh api`
tree/contents/ref). There are no `step` writes, no worktree, no branch or label mutation, and the
agent brief forbids writes and local project checks. Live validation compares the target issue's
`updatedAt` before and after.

## Limitations

- GitHub is the only issue host.
- Linked-issue discovery is body-text and sub-issue based, not a full graph traversal.
- Documentation selection is deterministic and bounded; it cannot replace a complete repository
  review.
- Agent judgment is not guaranteed; the result separates observed facts from assessment.
- `runtimeMode: "full-access"` is required in the installed T3/OpenCode build: with `auto`, shell
  tool calls were created but never started, and the turn timed out. Plan mode and the explicit
  read-only brief still forbid project changes; use caller policy if stronger isolation is needed.
- High-confidence assessments may contain documented, resolved contradictions. Those do not force
  `assessment-inconclusive`; low/medium-confidence contradictions do.
- Stronger review is optional; when unavailable, unresolved uncertainty remains explicit.
- Staleness is reported, not enforced: a downstream workflow must reject stale assessments.
- No `issue-decompose`, `issue-implement`, `issue-triage` or delivery workflow is implemented here.
