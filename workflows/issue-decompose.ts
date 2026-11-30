// issue-decompose — turn an oversized implementation issue into independently
// verifiable GitHub sub-issues. The workflow never edits the target repository
// or implements the work; the agent only proposes the decomposition, and
// deterministic steps publish it.

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_LABELS,
  assessmentFresh,
  bodyFingerprint,
  buildIssueBody,
  classifySlices,
  decompositionGuard,
  issueLeaseKey,
  labelsForSlice,
  leaseDecision,
  normalizeRepository,
  parseMarker,
  planPublication,
  publicationIntentId,
  publicationRecoveryDecision,
  publicationKey,
  publicationOutcome,
  sliceRecordKey,
  validateDecomposition,
  type ExistingChild,
  type ProposedPlan,
  type ValidationReport,
} from "./issue-decompose/decompose-core-v2.ts";
import { gatherDecomposeContext, readParentState } from "./issue-decompose/context-v2.ts";
import {
  addBlockedBy,
  createIssue,
  findIssueByIntent,
  issueNodeId,
  linkSubIssue,
  readIssueState,
  verifyRelationships,
} from "./issue-decompose/github-v2.ts";
import { assessWorkflowV8 } from "./issue-assess/definition.ts";

const { workflow, step, agent, invoke, title, tags, subject, runs, store } = T3;

// ---------------------------------------------------------------------------
// Models and inputs.
// ---------------------------------------------------------------------------

const Model = Schema.Struct({
  instanceId: Schema.String,
  model: Schema.String,
  options: Schema.optional(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        value: Schema.Union([Schema.String, Schema.Number, Schema.Boolean]),
      }),
    ),
  ),
});

const DEEPSEEK = { instanceId: "opencode", model: "opencode-go/deepseek-v4.1-flash" };
const GPT_SOL_HIGH = {
  instanceId: "opencode",
  model: "openai/gpt-6.2-sol",
  options: [{ id: "reasoningEffort", value: "high" }],
};

const LabelMapping = Schema.Struct({
  needsTriage: Schema.optional(Schema.Array(Schema.String)),
  needsInfo: Schema.optional(Schema.Array(Schema.String)),
  readyForAgent: Schema.optional(Schema.Array(Schema.String)),
  readyForHuman: Schema.optional(Schema.Array(Schema.String)),
  wontfix: Schema.optional(Schema.Array(Schema.String)),
  wayfinderPrefix: Schema.optional(Schema.String),
});

const DocsConventions = Schema.Struct({
  instructions: Schema.optional(Schema.Array(Schema.String)),
  context: Schema.optional(Schema.Array(Schema.String)),
  glossary: Schema.optional(Schema.Array(Schema.String)),
  adr: Schema.optional(Schema.Array(Schema.String)),
  include: Schema.optional(Schema.Array(Schema.String)),
  maxSources: Schema.optional(Schema.Number),
  maxCharsPerSource: Schema.optional(Schema.Number),
});

const SuppliedAssessment = Schema.Struct({
  outcome: Schema.optional(Schema.String),
  confidence: Schema.optional(Schema.String),
  baseSha: Schema.optional(Schema.String),
  issueRevision: Schema.optional(Schema.String),
  issueUpdatedAt: Schema.optional(Schema.String),
  rationale: Schema.optional(Schema.String),
  requirements: Schema.optional(
    Schema.Struct({
      original: Schema.optional(Schema.String),
      acceptanceCriteria: Schema.optional(Schema.Array(Schema.String)),
      interpretedAcceptanceCriteria: Schema.optional(Schema.Array(Schema.String)),
      extractionStatus: Schema.optional(Schema.String),
      contradictions: Schema.optional(Schema.Array(Schema.String)),
      missingDecisions: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
  dimensions: Schema.optional(
    Schema.Struct({
      relevance: Schema.optional(Schema.Struct({ status: Schema.optional(Schema.String), rationale: Schema.optional(Schema.String) })),
      requirements: Schema.optional(Schema.Struct({ status: Schema.optional(Schema.String), rationale: Schema.optional(Schema.String) })),
      granularity: Schema.optional(
        Schema.Struct({
          status: Schema.optional(Schema.String),
          rationale: Schema.optional(Schema.String),
          singleUnitJustification: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
      decomposition: Schema.optional(
        Schema.Struct({ recommended: Schema.optional(Schema.Boolean), rationale: Schema.optional(Schema.String) }),
      ),
    }),
  ),
  assessment: Schema.optional(
    Schema.Struct({
      requirements: Schema.optional(Schema.Struct({ acceptanceCriteria: Schema.optional(Schema.Array(Schema.String)) })),
      granularity: Schema.optional(
        Schema.Struct({
          boundaries: Schema.optional(Schema.Array(Schema.String)),
          slices: Schema.optional(Schema.Array(Schema.Unknown)),
        }),
      ),
    }),
  ),
  observed: Schema.optional(
    Schema.Struct({
      sources: Schema.optional(
        Schema.Array(
          Schema.Struct({
            ref: Schema.optional(Schema.String),
            kind: Schema.optional(Schema.String),
            authority: Schema.optional(Schema.String),
          }),
        ),
      ),
    }),
  ),
});

const Payload = Schema.Struct({
  project: Schema.String,
  repository: Schema.String,
  issue: Schema.Number,
  baseBranch: Schema.optional(Schema.String),
  assessment: Schema.optional(SuppliedAssessment),
  models: Schema.optional(
    Schema.Struct({
      decomposition: Schema.optional(Model),
      assessment: Schema.optional(Model),
      stronger: Schema.optional(Model),
    }),
  ),
  labels: Schema.optional(LabelMapping),
  docs: Schema.optional(DocsConventions),
  requirements: Schema.optional(Schema.Struct({ acceptanceHeadings: Schema.optional(Schema.Array(Schema.String)) })),
  decomposition: Schema.optional(
    Schema.Struct({
      minSlices: Schema.optional(Schema.Number),
      maxSlices: Schema.optional(Schema.Number),
      maxRevisionAttempts: Schema.optional(Schema.Number),
      timeoutMinutes: Schema.optional(Schema.Number),
      exploreToolCalls: Schema.optional(Schema.Number),
    }),
  ),
  publication: Schema.optional(
    Schema.Struct({
      mode: Schema.optional(Schema.Literals(["publish", "preview"])),
      leaseMinutes: Schema.optional(Schema.Number),
      inheritMilestone: Schema.optional(Schema.Boolean),
      inheritLabels: Schema.optional(Schema.Array(Schema.String)),
      milestone: Schema.optional(Schema.String),
    }),
  ),
  skills: Schema.optional(Schema.Struct({ toTickets: Schema.optional(Schema.String) })),
  maxLinkedIssues: Schema.optional(Schema.Number),
  maxComments: Schema.optional(Schema.Number),
  agent: Schema.optional(
    Schema.Struct({
      runtimeMode: Schema.optional(Schema.Literals(["full-access", "auto", "auto-accept-edits", "approval-required"])),
    }),
  ),
});

// ---------------------------------------------------------------------------
// Context and plan schemas.
// ---------------------------------------------------------------------------

const IssueSchema = Schema.Struct({
  number: Schema.Number,
  title: Schema.String,
  body: Schema.String,
  state: Schema.String,
  url: Schema.String,
  updatedAt: Schema.String,
  createdAt: Schema.String,
  author: Schema.NullOr(Schema.String),
  labels: Schema.Array(Schema.String),
  comments: Schema.Array(
    Schema.Struct({ body: Schema.String, author: Schema.NullOr(Schema.String), createdAt: Schema.String }),
  ),
});

const ChildSchema = Schema.Struct({
  number: Schema.Number,
  title: Schema.String,
  state: Schema.String,
  url: Schema.String,
  labels: Schema.Array(Schema.String),
  marker: Schema.NullOr(Schema.String),
});

const ParentSchema = Schema.Struct({
  nodeId: Schema.String,
  number: Schema.Number,
  title: Schema.String,
  url: Schema.String,
  state: Schema.String,
  updatedAt: Schema.String,
  labels: Schema.Array(Schema.String),
  milestone: Schema.NullOr(Schema.Struct({ number: Schema.Number, title: Schema.String, state: Schema.String })),
  parent: Schema.NullOr(Schema.Number),
  children: Schema.Array(ChildSchema),
  childrenTruncated: Schema.Boolean,
  blockedBy: Schema.Array(Schema.Struct({ number: Schema.Number, title: Schema.String, state: Schema.String })),
  blocking: Schema.Array(Schema.Struct({ number: Schema.Number, title: Schema.String, state: Schema.String })),
});

const ContextSchema = Schema.Struct({
  ok: Schema.Boolean,
  error: Schema.optional(Schema.String),
  base: Schema.Struct({
    ok: Schema.Boolean,
    error: Schema.optional(Schema.String),
    issue: Schema.NullOr(IssueSchema),
    baseBranch: Schema.String,
    baseSha: Schema.String,
    issueRevision: Schema.String,
    requirements: Schema.Struct({
      original: Schema.String,
      acceptanceCriteria: Schema.Array(Schema.String),
      explicitDependencies: Schema.Array(Schema.Number),
      explicitParent: Schema.NullOr(Schema.Number),
      explicitSpec: Schema.NullOr(Schema.Number),
      status: Schema.Literals(["complete", "partial", "none"]),
      headingsFound: Schema.Array(Schema.String),
      limitation: Schema.NullOr(Schema.String),
    }),
    labels: Schema.Array(Schema.String),
    linkedIssues: Schema.Array(
      Schema.Struct({
        number: Schema.Number,
        title: Schema.String,
        state: Schema.String,
        url: Schema.String,
        relation: Schema.String,
        labels: Schema.Array(Schema.String),
      }),
    ),
    pullRequests: Schema.Array(
      Schema.Struct({
        number: Schema.Number,
        title: Schema.String,
        state: Schema.String,
        url: Schema.String,
        isDraft: Schema.Boolean,
        mergedAt: Schema.NullOr(Schema.String),
      }),
    ),
    docs: Schema.Array(
      Schema.Struct({
        ref: Schema.String,
        kind: Schema.String,
        authority: Schema.String,
        why: Schema.String,
        excerpt: Schema.String,
      }),
    ),
    links: Schema.Array(Schema.String),
  }),
  parent: Schema.NullOr(ParentSchema),
  capabilities: Schema.Struct({
    ghAvailable: Schema.Boolean,
    ghVersion: Schema.String,
    authenticated: Schema.Boolean,
    subIssues: Schema.Boolean,
    blockedBy: Schema.Boolean,
    nativeRelationships: Schema.Boolean,
    details: Schema.String,
  }),
  repoLabels: Schema.Array(Schema.String),
  decisionPaths: Schema.Array(Schema.String),
  knownIssues: Schema.Array(Schema.Number),
  openChildren: Schema.Array(ChildSchema),
  closedChildren: Schema.Array(ChildSchema),
});

const CriterionSchema = Schema.Struct({ id: Schema.String, text: Schema.String });

const SliceSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  objective: Schema.String,
  scope: Schema.Array(Schema.String),
  exclusions: Schema.Array(Schema.String),
  acceptanceCriteria: Schema.Array(Schema.String),
  requirementsCovered: Schema.Array(Schema.String),
  constraints: Schema.Array(Schema.String),
  verification: Schema.Array(Schema.String),
  dependencies: Schema.Array(Schema.String),
  existingBlockers: Schema.Array(Schema.Number),
  humanAuthorization: Schema.Array(Schema.String),
  externalBlockers: Schema.Array(Schema.String),
  affectedAreas: Schema.Array(Schema.String),
  changesSharedInterface: Schema.optional(Schema.Boolean),
  specStatus: Schema.Literals(["ready", "needs-info", "human-only"]),
  needsInfoReason: Schema.optional(Schema.String),
  reuseIssue: Schema.optional(Schema.NullOr(Schema.Number)),
});

const CoverageSchema = Schema.Struct({
  criterionId: Schema.String,
  obligationId: Schema.String,
  obligation: Schema.String,
  kind: Schema.Literals(["positive", "negative", "security", "privacy", "evidence"]),
  status: Schema.Literals(["assigned", "already-verified", "unresolved"]),
  sliceId: Schema.NullOr(Schema.String),
  acceptanceCriterion: Schema.String,
  evidence: Schema.Array(Schema.String),
});

const PlanSchema = Schema.Struct({
  summary: Schema.String,
  criteria: Schema.Array(CriterionSchema),
  coverage: Schema.Array(CoverageSchema),
  slices: Schema.Array(SliceSchema),
  unresolvedRequirements: Schema.Array(
    Schema.Struct({ criterionId: Schema.String, reason: Schema.String }),
  ),
  confidence: Schema.Literals(["low", "medium", "high"]),
  notes: Schema.String,
});

const ReviewSchema = Schema.Struct({
  approved: Schema.Boolean,
  problems: Schema.Array(Schema.String),
  coverageGaps: Schema.Array(Schema.String),
  oversizedSlices: Schema.Array(Schema.String),
  confidence: Schema.Literals(["low", "medium", "high"]),
});

const AuditSchema = Schema.Struct({
  ok: Schema.Boolean,
  narrowed: Schema.Array(
    Schema.Struct({ criterionId: Schema.String, obligation: Schema.String, problem: Schema.String }),
  ),
  missingObligations: Schema.Array(
    Schema.Struct({ criterionId: Schema.String, obligation: Schema.String }),
  ),
  missingVerification: Schema.Array(
    Schema.Struct({ criterionId: Schema.String, problem: Schema.String }),
  ),
  notes: Schema.String,
});

const ValidationSchema = Schema.Struct({
  ok: Schema.Boolean,
  errors: Schema.Array(Schema.String),
  warnings: Schema.Array(Schema.String),
  uncovered: Schema.Array(Schema.String),
  unknownCoverage: Schema.Array(Schema.String),
  order: Schema.Array(Schema.String),
  coverage: Schema.Array(
    Schema.Struct({
      criterionId: Schema.String,
      slices: Schema.Array(Schema.String),
      unresolvedReason: Schema.NullOr(Schema.String),
    }),
  ),
});

const SliceOutcomeSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  specStatus: Schema.Literals(["ready", "needs-info", "human-only"]),
  labels: Schema.Array(Schema.String),
  number: Schema.NullOr(Schema.Number),
  url: Schema.String,
  created: Schema.Boolean,
  reused: Schema.Boolean,
  objective: Schema.String,
  scope: Schema.Array(Schema.String),
  exclusions: Schema.Array(Schema.String),
  acceptanceCriteria: Schema.Array(Schema.String),
  constraints: Schema.Array(Schema.String),
  verification: Schema.Array(Schema.String),
  affectedAreas: Schema.Array(Schema.String),
  requirementsCovered: Schema.Array(Schema.String),
  dependencies: Schema.Array(Schema.String),
  blockedBy: Schema.Array(Schema.Number),
  externalBlockers: Schema.Array(Schema.String),
  humanAuthorization: Schema.Array(Schema.String),
  errors: Schema.Array(Schema.String),
});

const LeaseRecord = Schema.Struct({
  runId: Schema.String,
  owner: Schema.String,
  acquiredAt: Schema.String,
  heartbeatAt: Schema.String,
  leaseUntil: Schema.String,
});

const SliceRecord = Schema.Struct({
  phase: Schema.Literals(["intent", "created", "unresolved"]),
  intentId: Schema.String,
  title: Schema.String,
  bodySha: Schema.String,
  number: Schema.NullOr(Schema.Number),
  url: Schema.String,
  nodeId: Schema.NullOr(Schema.String),
  runId: Schema.String,
  updatedAt: Schema.String,
  baseSha: Schema.String,
});

const PublicationSliceSchema = Schema.Struct({
  ok: Schema.Boolean,
  id: Schema.String,
  nodeId: Schema.NullOr(Schema.String),
  number: Schema.NullOr(Schema.Number),
  url: Schema.String,
  created: Schema.Boolean,
  reused: Schema.Boolean,
  recovered: Schema.Boolean,
  linked: Schema.Boolean,
  blockedBy: Schema.Array(Schema.Number),
  skippedLabels: Schema.Array(Schema.String),
  errors: Schema.Array(Schema.String),
});

const ResultSchema = Schema.Struct({
  repository: Schema.String,
  issueNumber: Schema.Number,
  issueUrl: Schema.String,
  parentTitle: Schema.String,
  baseBranch: Schema.String,
  baseSha: Schema.String,
  issueRevision: Schema.String,
  assessedAt: Schema.String,
  outcome: Schema.Literals([
    "decomposed",
    "preview",
    "partially-published",
    "already-decomposed",
    "not-decomposable",
    "blocked",
    "inconclusive",
  ]),
  rationale: Schema.String,
  assessment: Schema.Struct({
    source: Schema.Literals(["supplied", "invoked", "none"]),
    fresh: Schema.Boolean,
    staleReasons: Schema.Array(Schema.String),
    outcome: Schema.String,
    confidence: Schema.String,
  }),
  requirements: Schema.Struct({
    basis: Schema.Literals(["extracted", "assessed", "agent"]),
    criteria: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        text: Schema.String,
        coveredBy: Schema.Array(Schema.String),
        unresolvedReason: Schema.NullOr(Schema.String),
      }),
    ),
    unresolved: Schema.Array(Schema.Struct({ criterionId: Schema.String, reason: Schema.String })),
    coverage: Schema.Array(CoverageSchema),
  }),
  plan: Schema.NullOr(
    Schema.Struct({
      summary: Schema.String,
      confidence: Schema.Literals(["low", "medium", "high"]),
      order: Schema.Array(Schema.String),
      dependencyGraph: Schema.Array(Schema.Struct({ from: Schema.String, to: Schema.String })),
      slices: Schema.Array(SliceOutcomeSchema),
    }),
  ),
  validation: ValidationSchema,
  semanticAudit: Schema.NullOr(
    Schema.Struct({
      ok: Schema.Boolean,
      attempts: Schema.Number,
      narrowed: Schema.Array(
        Schema.Struct({ criterionId: Schema.String, obligation: Schema.String, problem: Schema.String }),
      ),
      missingObligations: Schema.Array(
        Schema.Struct({ criterionId: Schema.String, obligation: Schema.String }),
      ),
      missingVerification: Schema.Array(
        Schema.Struct({ criterionId: Schema.String, problem: Schema.String }),
      ),
      notes: Schema.String,
    }),
  ),
  publication: Schema.Struct({
    mode: Schema.Literals(["publish", "preview"]),
    complete: Schema.Boolean,
    created: Schema.Array(Schema.Number),
    reused: Schema.Array(Schema.Number),
    failed: Schema.Array(Schema.String),
    parentLinked: Schema.Array(Schema.Number),
    verified: Schema.Boolean,
    skippedLabels: Schema.Array(Schema.String),
    missingChildren: Schema.Array(Schema.Number),
    missingBlocks: Schema.Array(Schema.Struct({ child: Schema.Number, blocker: Schema.Number })),
    recovered: Schema.Array(Schema.Struct({ sliceId: Schema.String, number: Schema.Number, url: Schema.String })),
    pending: Schema.Array(Schema.Struct({ sliceId: Schema.String, intentId: Schema.String, reason: Schema.String })),
  }),
  actionable: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String, number: Schema.NullOr(Schema.Number), url: Schema.String })),
  blocked: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String, reasons: Schema.Array(Schema.String) })),
  needsInfo: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String, reason: Schema.String })),
  humanOnly: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String, reason: Schema.String })),
  conflicts: Schema.Array(Schema.String),
  unresolvedRequirements: Schema.Array(Schema.Struct({ criterionId: Schema.String, reason: Schema.String })),
  skill: Schema.Struct({
    requested: Schema.String,
    path: Schema.String,
    available: Schema.Boolean,
    loadedByAgent: Schema.Boolean,
    mode: Schema.String,
  }),
  models: Schema.Array(
    Schema.Struct({
      role: Schema.String,
      instanceId: Schema.String,
      model: Schema.String,
      used: Schema.Boolean,
      available: Schema.Boolean,
    }),
  ),
  limitations: Schema.Array(Schema.String),
  nextAction: Schema.String,
  sourceLinks: Schema.Array(Schema.String),
});

// ---------------------------------------------------------------------------
// Helpers.
// ---------------------------------------------------------------------------

function io<A>(fn: (signal: AbortSignal) => Promise<A>) {
  return Effect.tryPromise({ try: fn, catch: (error: unknown) => String(error) });
}

function numberInRange(value: number | undefined, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(max, Math.max(min, value))
    : fallback;
}

function mappingFrom(payload: any) {
  return {
    needsTriage: payload.labels?.needsTriage ?? DEFAULT_LABELS.needsTriage,
    needsInfo: payload.labels?.needsInfo ?? DEFAULT_LABELS.needsInfo,
    readyForAgent: payload.labels?.readyForAgent ?? DEFAULT_LABELS.readyForAgent,
    readyForHuman: payload.labels?.readyForHuman ?? DEFAULT_LABELS.readyForHuman,
    wontfix: payload.labels?.wontfix ?? DEFAULT_LABELS.wontfix,
    wayfinderPrefix: payload.labels?.wayfinderPrefix ?? DEFAULT_LABELS.wayfinderPrefix,
  };
}

function inheritedLabels(parentLabels: string[], mapping: any, override?: string[]): string[] {
  if (override) return [...override];
  const blocked = new Set<string>([
    ...mapping.needsTriage,
    ...mapping.needsInfo,
    ...mapping.readyForAgent,
    ...mapping.readyForHuman,
    ...mapping.wontfix,
  ]);
  return parentLabels.filter(
    (label) => !blocked.has(label.toLowerCase()) && !label.toLowerCase().startsWith(mapping.wayfinderPrefix.toLowerCase()),
  );
}

function criteriaFrom(context: any, assessment: any): { criteria: Array<{ id: string; text: string }>; basis: "extracted" | "assessed" | "agent" } {
  if (context.base.requirements.status === "complete" && context.base.requirements.acceptanceCriteria.length > 0) {
    return {
      criteria: context.base.requirements.acceptanceCriteria.map((text: string, index: number) => ({
        id: `C${index + 1}`,
        text,
      })),
      basis: "extracted",
    };
  }
  const interpreted: string[] =
    assessment?.requirements?.interpretedAcceptanceCriteria ??
    assessment?.requirements?.acceptanceCriteria ??
    [];
  if (interpreted.length > 0) {
    return {
      criteria: interpreted.map((text, index) => ({ id: `C${index + 1}`, text })),
      basis: "assessed",
    };
  }
  return { criteria: [], basis: "agent" };
}

function assessmentBriefData(assessment: any): string {
  if (!assessment) return "(no assessment)";
  return JSON.stringify(
    {
      outcome: assessment.outcome,
      confidence: assessment.confidence,
      rationale: assessment.rationale,
      requirements: assessment.requirements,
      dimensions: assessment.dimensions,
      completion: assessment.completion,
      assessment: {
        requirements: assessment.assessment?.requirements,
        granularity: assessment.assessment?.granularity,
        completion: assessment.assessment?.completion,
        unresolvedQuestions: assessment.assessment?.unresolvedQuestions,
      },
      limitations: assessment.limitations,
      unresolvedQuestions: assessment.unresolvedQuestions,
    },
    null,
    2,
  ).slice(0, 14_000);
}

function draftBrief(input: {
  repository: string;
  issue: any;
  criteria: Array<{ id: string; text: string }>;
  basis: string;
  assessment: any;
  docs: any[];
  linked: any[];
  children: ChildSchemaType[];
  skill: string;
  maxSlices: number;
  parent: any;
}): string {
  return [
    "You are the DECOMPOSITION step of a read-only issue-decomposition workflow.",
    "Do not modify the repository, GitHub, labels, branches or pull requests. Do not run tests, builds, lint or typecheck.",
    "Your job is to split one oversized issue into small vertical slices that another fresh agent can implement, test and review independently.",
    "",
    "## Installed to-tickets methodology (follow it)",
    input.skill,
    "",
    "## Repository",
    input.repository,
    `## Parent issue #${input.issue.number} — ${input.issue.title}`,
    `State: ${input.issue.state}; Labels: ${input.issue.labels.join(", ") || "(none)"}`,
    "",
    "## Original issue body",
    input.issue.body.slice(0, 9_000),
    "",
    "## Original requirements (authoritative ids)",
    input.criteria.length > 0
      ? input.criteria.map((criterion) => `- ${criterion.id}: ${criterion.text}`).join("\n")
      : "(no deterministic criteria; derive them from the body and return them in criteria)",
    `Criteria basis: ${input.basis}. ${
      input.basis === "agent"
        ? "No authoritative extraction exists: derive the criteria from the body and return them as C1..Cn; they become the coverage key."
        : "The list above is authoritative and immutable. Echo it for readability if you like, but coverage MUST use exactly these ids."
    }`,
    "",
    "## Assessment (a hypothesis, not a requirement)",
    assessmentBriefData(input.assessment),
    "",
    "## Relevant issue comments",
    (input.issue.comments ?? [])
      .slice(-8)
      .map((comment: any) => `### ${comment.author ?? "unknown"}\n${String(comment.body ?? "").slice(0, 1_500)}`)
      .join("\n\n") || "(none)",
    "",
    "## Selected documentation and decisions",
    input.docs
      .map((doc) => `### ${doc.ref} (${doc.kind}, ${doc.authority})\n${doc.excerpt}`)
      .join("\n\n")
      .slice(0, 26_000) || "(none)",
    "",
    "## Linked issues and existing PRs",
    input.linked.map((item) => `#${item.number} [${item.relation}, ${item.state}] ${item.title} — ${item.url}`).join("\n") || "(none)",
    "",
    "## Existing sub-issues (do not duplicate them)",
    input.children.length > 0
      ? input.children
          .map((child) => `#${child.number} [${child.state}] ${child.title}${child.marker ? ` (marker: ${child.marker})` : ""}`)
          .join("\n")
      : "(none)",
    "",
    "## Decomposition rules",
    "- Prefer a narrow but complete vertical slice through every layer a user observes. A completed slice must be demonstrable or independently verifiable.",
    "- Each slice must fit one fresh inexpensive coding session and be reviewable without loading the whole issue.",
    "- Do not create horizontal database / API / frontend / test tickets when a coherent vertical slice is possible.",
    "- For a genuinely wide mechanical refactor (one change whose blast radius spans the codebase), use expand -> migrate batches -> contract, and say so; each batch must keep the checks green.",
    "- No speculative abstractions and no preparatory tickets whose only purpose is to prepare for later tickets.",
    "- Do not prescribe implementation steps, file paths or TDD test grouping; describe the delivered behaviour, boundaries and verification evidence.",
    "- Preserve accepted ADRs, glossary language and the existing architecture. Put concrete constraints in constraints.",
    "- Unresolved product decisions stay unresolved: list them in unresolvedRequirements or mark the slice needs-info; never invent a requirement.",
    "- Every slice should name the original criterion it contributes to. A pure prefactor may leave requirementsCovered empty only when a covered slice depends on it; a standalone slice with no criterion is rejected.",
    "- requirementsCovered must contain only ids from the authoritative list above (C1..Cn). Never invent sub-criterion ids such as gate-professional-page; if you want finer labels, describe them in the objective, not in coverage.",
    "- Dependencies may reference other slice ids or existing issue numbers. A slice blocked only inside this batch is still ready-for-agent; external or human blockers must be explicit.",
    "- If an open sub-issue already covers a slice, set reuseIssue to its number instead of creating a duplicate.",
    `- Produce between 2 and ${input.maxSlices} slices.`,
    "",
    "## Semantic coverage audit (required)",
    "Coverage is not a list of criterion ids. Return one row per constituent obligation, so a reader can see every part of every requirement inside a concrete acceptance criterion.",
    "- obligationId: stable id such as C1.1, C1.2.",
    "- obligation: copy a contiguous **verbatim** substring of the original criterion text (at least 12 characters). Never translate, summarise or paraphrase it.",
    "- kind: positive | negative | security | privacy | evidence.",
    "- status: assigned | already-verified | unresolved.",
    "- assigned: sliceId plus acceptanceCriterion copied exactly from that slice's acceptanceCriteria. The criterion must state the verifiable behaviour; 'Covers C1' is a placeholder and is rejected.",
    "- already-verified: use only when existing repository evidence already proves the obligation; give concrete evidence (path or command) and no sliceId. Do not create a ticket for verified work.",
    "- unresolved: no sliceId, and the same criterion must appear in unresolvedRequirements with a reason.",
    "- Negative obligations (no / never / without / niente / non / senza), security or authorization constraints, privacy invariants and proof/measurement duties each need their own row of the matching kind.",
    "- Compound criteria (separated by ';', 'and' or a standalone 'e') need at least two rows. Example for C1 above: the rubric threshold, its negatives, the external professional source, and persistent evidence are four obligations, not one.",
    "",
    "## Required output",
    "Return the plan: summary, criteria, coverage rows, slices with all scope/acceptance/verification/dependency/authorization/blocker/affected-area fields, unresolvedRequirements, confidence and notes.",
    "Every slice needs: id (lowercase slug), title (<=120 chars), objective, scope, exclusions, acceptanceCriteria, requirementsCovered (criterion ids), constraints, verification, dependencies, existingBlockers, humanAuthorization, externalBlockers, affectedAreas, changesSharedInterface, specStatus (ready|needs-info|human-only), needsInfoReason, reuseIssue.",
    "Every authoritative criterion needs at least one coverage row; every slice acceptance criterion must be the target of at least one assigned obligation.",
  ].join("\n");
}

type ChildSchemaType = Schema.Schema.Type<typeof ChildSchema>;

function revisionBrief(problems: string[], warnings: string[], extra: string[] = []): string {
  return [
    "The proposed decomposition failed validation. Fix the plan; do not defend it.",
    "",
    "## Errors",
    ...(problems.length > 0 ? problems.map((problem) => `- ${problem}`) : ["- (none)"]),
    "",
    "## Warnings",
    ...(warnings.length > 0 ? warnings.map((warning) => `- ${warning}`) : ["- (none)"]),
    ...(extra.length > 0 ? ["", "## Independent review objections", ...extra.map((item) => `- ${item}`)] : []),
    "",
    "Return the complete corrected plan in the same schema. Keep every valid slice; change only what is needed.",
    "Do not drop an original criterion to make validation pass: cover it or mark it unresolved with a real reason.",
    "If an audit objection is a genuine open product decision, or the obligation is impossible under the cited schema, policy or authorization, mark that obligation unresolved and add the decision to unresolvedRequirements and the slice's humanAuthorization or externalBlockers. Never invent a database policy, a service role, a credential or a human approval to make the audit pass.",
  ].join("\n");
}

function reviewBrief(input: {
  repository: string;
  issue: any;
  criteria: Array<{ id: string; text: string }>;
  plan: ProposedPlan;
  assessment: any;
  children: ChildSchemaType[];
}): string {
  return [
    "You are an independent reviewer of an issue decomposition. You do not write anything.",
    "Judge semantic requirement coverage, architectural coherence, verticality and slice size. Deterministic validation already passed.",
    "",
    `Repository: ${input.repository}`,
    `Parent issue: #${input.issue.number} — ${input.issue.title}`,
    "",
    "## Original requirements",
    input.criteria.map((criterion) => `- ${criterion.id}: ${criterion.text}`).join("\n"),
    "",
    "## Assessment",
    assessmentBriefData(input.assessment).slice(0, 10_000),
    "",
    "## Existing sub-issues",
    input.children.map((child) => `#${child.number} [${child.state}] ${child.title}`).join("\n") || "(none)",
    "",
    "## Proposed plan",
    JSON.stringify(input.plan, null, 2).slice(0, 18_000),
    "",
    "Flag only material problems: a missing or weakened requirement, a horizontal slice, a slice too large for one fresh session, a hidden dependency, or a duplicate of existing work.",
    "Return approved, problems, coverageGaps, oversizedSlices and confidence.",
  ].join("\n");
}

function auditBrief(input: {
  issue: any;
  criteria: Array<{ id: string; text: string }>;
  plan: ProposedPlan;
}): string {
  return [
    "You are auditing your own decomposition for semantic requirement coverage. Change nothing yet.",
    "A deterministic check already confirmed that the ids and links are structurally valid. Your job is to decide whether the generated acceptance criteria really deliver every obligation.",
    "",
    `Parent issue: #${input.issue.number} — ${input.issue.title}`,
    "",
    "## Original requirements (verbatim, authoritative)",
    input.criteria.map((criterion) => `- ${criterion.id}: ${criterion.text}`).join("\n"),
    "",
    "## Coverage audit",
    JSON.stringify(input.plan.coverage, null, 2).slice(0, 16_000) || "(none)",
    "",
    "## Slices and their acceptance criteria",
    input.plan.slices
      .map((slice) =>
        [
          `### ${slice.id}: ${slice.title}`,
          "Acceptance criteria:",
          ...slice.acceptanceCriteria.map((criterion) => `- ${criterion}`),
          "Verification:",
          ...slice.verification.map((item) => `- ${item}`),
          "Dependencies: " + (slice.dependencies.join(", ") || "none"),
          "External blockers: " + (slice.externalBlockers.join("; ") || "none"),
        ].join("\n"),
      )
      .join("\n\n")
      .slice(0, 22_000),
    "",
    "Flag a problem when:",
    "- a requirement or one of its compound parts is only referenced by id and not genuinely restated as a verifiable acceptance criterion;",
    "- a negative obligation (no invented results, no writes before an act), a security/authorization constraint, or a privacy invariant is missing or softened;",
    "- required proof, measurement, signing or persistence evidence disappeared;",
    "- a blocked obligation is presented as deliverable instead of unresolved;",
    "- an obligation is narrowed or replaced with a weaker claim;",
    "- already-verified work is being re-ticketed, or assigned work is claimed as already verified.",
    "",
    "Return ok=true only when every obligation is genuinely represented, explicitly unresolved, or backed by existing evidence.",
    "Return narrowed, missingObligations and missingVerification with concrete references; notes may explain a judgment call.",
  ].join("\n");
}

function parentChangedReasons(context: any, fresh: any): string[] {
  const reasons: string[] = [];
  if (!fresh.ok || !fresh.parent) return ["parent issue could not be re-read"];
  if (fresh.parent.state !== context.parent.state) reasons.push(`state changed: ${context.parent.state} -> ${fresh.parent.state}`);
  if (fresh.parent.updatedAt !== context.parent.updatedAt) reasons.push("issue revision changed");
  const before = [...context.parent.children.map((child: any) => child.number)].sort((a, b) => a - b).join(",");
  const after = [...fresh.parent.children.map((child: any) => child.number)].sort((a, b) => a - b).join(",");
  if (before !== after) reasons.push("sub-issue set changed");
  return reasons;
}

// ---------------------------------------------------------------------------
// Result assembly.
// ---------------------------------------------------------------------------

function sliceOutcomes(
  plan: ProposedPlan | null,
  published: Record<string, any>,
  mapping: any,
  children: ExistingChild[],
): Schema.Schema.Type<typeof SliceOutcomeSchema>[] {
  if (!plan) return [];
  return plan.slices.map((slice) => {
    const result = published[slice.id];
    const existing = children.find((child) => {
      const marker = child.marker ? parseMarker(child.marker) : null;
      return marker?.sliceId === slice.id;
    });
    return {
      id: slice.id,
      title: slice.title,
      specStatus: slice.specStatus,
      labels: labelsForSlice(slice, mapping),
      number: result?.number ?? slice.reuseIssue ?? existing?.number ?? null,
      url: result?.url ?? existing?.url ?? "",
      created: Boolean(result?.created),
      reused: Boolean(result?.reused || slice.reuseIssue),
      objective: slice.objective,
      scope: slice.scope,
      exclusions: slice.exclusions,
      acceptanceCriteria: slice.acceptanceCriteria,
      constraints: slice.constraints,
      verification: slice.verification,
      affectedAreas: slice.affectedAreas,
      requirementsCovered: slice.requirementsCovered,
      dependencies: slice.dependencies,
      blockedBy: [
        ...slice.existingBlockers,
        ...slice.dependencies.map((dependency) => published[dependency]?.number).filter((number: number | undefined): number is number => Boolean(number)),
      ],
      externalBlockers: slice.externalBlockers,
      humanAuthorization: slice.humanAuthorization,
      errors: result?.errors ?? [],
    };
  });
}

function makeFailure(payload: any, message: string, assessedAt: string, context?: any): any {
  return {
    repository: payload.repository,
    issueNumber: payload.issue,
    issueUrl: context?.base?.issue?.url ?? `https://github.com/${payload.repository}/issues/${payload.issue}`,
    parentTitle: context?.parent?.title ?? "",
    baseBranch: context?.base?.baseBranch ?? payload.baseBranch ?? "main",
    baseSha: context?.base?.baseSha ?? "",
    issueRevision: context?.base?.issueRevision ?? "",
    assessedAt,
    outcome: "inconclusive",
    rationale: message,
    assessment: { source: "none", fresh: false, staleReasons: [message], outcome: "none", confidence: "low" },
    requirements: { basis: "agent", criteria: [], unresolved: [], coverage: [] },
    plan: null,
    validation: { ok: false, errors: [message], warnings: [], uncovered: [], unknownCoverage: [], order: [], coverage: [] },
    semanticAudit: null,
    publication: {
      mode: payload.publication?.mode ?? "publish",
      complete: false,
      created: [],
      reused: [],
      failed: [message],
      parentLinked: [],
      verified: false,
      skippedLabels: [],
      missingChildren: [],
      missingBlocks: [],
      recovered: [],
      pending: [],
    },
    actionable: [],
    blocked: [],
    needsInfo: [],
    humanOnly: [],
    conflicts: [],
    unresolvedRequirements: [],
    skill: { requested: "to-tickets", path: "", available: false, loadedByAgent: false, mode: "none" },
    models: [],
    limitations: [message],
    nextAction: "Fix the input or repository access and run the decomposition again.",
    sourceLinks: [],
  };
}

// ---------------------------------------------------------------------------
// Workflow.
// ---------------------------------------------------------------------------

export default workflow(
  "issue-decompose",
  {
    version: 2,
    payload: Payload,
    returns: ResultSchema,
    onEnd: (payload: any, end: { id: string }) =>
      Effect.gen(function* () {
        const lease = store.entry(issueLeaseKey(payload.repository, payload.issue), LeaseRecord);
        yield* lease.update((current) => {
          const value = Option.getOrUndefined(current);
          if (!value || value.runId !== end.id) return value;
          return undefined;
        });
      }),
  },
  Effect.fn(function* (payload, run) {
    yield* title(`Decompose issue #${payload.issue}: ${payload.repository}`);
    yield* tags(["issue-decompose"]);
    yield* subject(`https://github.com/${payload.repository}/issues/${payload.issue}`);

    const clock = yield* step(
      "clock",
      { returns: Schema.Struct({ assessedAt: Schema.String }) },
      Effect.sync(() => ({ assessedAt: new Date().toISOString() })),
    );

    const context = yield* step(
      "context",
      { returns: ContextSchema },
      io(() =>
        gatherDecomposeContext({
          project: payload.project,
          repository: payload.repository,
          issue: payload.issue,
          baseBranch: payload.baseBranch,
          labels: payload.labels,
          docs: payload.docs,
          maxLinkedIssues: payload.maxLinkedIssues,
          maxComments: payload.maxComments,
          acceptanceHeadings: payload.requirements?.acceptanceHeadings,
        }),
      ),
    );
    if (!context.ok || !context.base.issue || !context.parent) {
      return makeFailure(payload, context.error ?? "Issue context could not be read.", clock.assessedAt, context);
    }

    const mapping = mappingFrom(payload);
    const mode = payload.publication?.mode ?? "publish";
    const leaseMinutes = numberInRange(payload.publication?.leaseMinutes, 60, 15, 1440);
    const minSlices = numberInRange(payload.decomposition?.minSlices, 2, 2, 12);
    const maxSlices = numberInRange(payload.decomposition?.maxSlices, 8, minSlices, 12);
    const maxRevisionAttempts = numberInRange(payload.decomposition?.maxRevisionAttempts, 2, 0, 2);
    const timeoutMinutes = numberInRange(payload.decomposition?.timeoutMinutes, 20, 1, 40);
    const exploreToolCalls = numberInRange(payload.decomposition?.exploreToolCalls, 60, 1, 200);
    const decompositionModel = payload.models?.decomposition ?? DEEPSEEK;
    const assessmentModel = payload.models?.assessment ?? decompositionModel;
    const strongerModel = payload.models?.stronger;
    const runtimeMode = payload.agent?.runtimeMode ?? "full-access";

    const models = [
      { role: "decomposition", instanceId: decompositionModel.instanceId, model: decompositionModel.model, used: false, available: true },
      { role: "assessment", instanceId: assessmentModel.instanceId, model: assessmentModel.model, used: false, available: true },
      ...(strongerModel
        ? [{ role: "stronger", instanceId: strongerModel.instanceId, model: strongerModel.model, used: false, available: true }]
        : []),
    ];
    const limitations: string[] = [];
    const conflicts: string[] = [];

    // The lease serializes publication per parent across runs and versions.
    if (mode === "publish") {
      const lease = yield* step(
        "lease",
        {
          returns: Schema.Struct({
            acquired: Schema.Boolean,
            holder: Schema.String,
            expired: Schema.Boolean,
            reason: Schema.String,
          }),
        },
        Effect.gen(function* () {
          const entry = store.entry(issueLeaseKey(payload.repository, payload.issue), LeaseRecord);
          const now = Date.now();
          const at = new Date(now).toISOString();
          const result = yield* entry.update((current) => {
            const existing = Option.getOrUndefined(current);
            const decision = existing ? leaseDecision(existing, run.id, now).decision : "acquired";
            if (decision === "held" || decision === "expired-manual") return existing;
            return {
              runId: run.id,
              owner: `issue-decompose/${normalizeRepository(payload.repository)}#${payload.issue}`,
              acquiredAt: existing?.runId === run.id ? existing.acquiredAt : at,
              heartbeatAt: at,
              leaseUntil: new Date(now + leaseMinutes * 60_000).toISOString(),
            };
          });
          const value = Option.getOrUndefined(result);
          const acquired = value?.runId === run.id;
          const expired = Boolean(value && value.runId !== run.id && leaseDecision(value as any, run.id, now).decision === "expired-manual");
          return {
            acquired,
            holder: value?.runId ?? "unknown",
            expired,
            reason: acquired
              ? "acquired"
              : expired
                ? "the previous run's lease expired; manual release is required"
                : "another run holds a live lease for this issue",
          };
        }),
      );
      if (!lease.acquired) {
        return {
          ...makeFailure(payload, lease.reason, clock.assessedAt),
          outcome: "blocked",
          conflicts: [`lease-held-by:${lease.holder}`],
          nextAction: lease.expired
            ? "Release the stale lease with `t3 workflow store delete` and run again."
            : "Wait for the owning run to finish, or inspect it with `t3 workflow show`.",
        };
      }
    }

    const activeRuns = yield* step(
      "active-runs",
      {
        returns: Schema.Array(
          Schema.Struct({ id: Schema.String, workflow: Schema.String, status: Schema.String, title: Schema.String }),
        ),
      },
      Effect.gen(function* () {
        const rows = yield* runs({ subject: context.base.issue!.url });
        return rows
          .filter(
            (candidate: any) =>
              candidate.id !== run.id &&
              ["running", "waiting", "paused"].includes(candidate.status) &&
              candidate.workflow !== "issue-assess",
          )
          .map((candidate: any) => ({
            id: candidate.id,
            workflow: candidate.workflow,
            status: candidate.status,
            title: candidate.title ?? "",
          }));
      }),
    );
    for (const active of activeRuns) {
      conflicts.push(`${active.workflow}:${active.id}:${active.status}`);
    }

    const skillPath =
      payload.skills?.toTickets ??
      join(homedir(), ".agents", "skills", "to-tickets", "SKILL.md");
    const skill = yield* step(
      "skill",
      {
        returns: Schema.Struct({
          requested: Schema.String,
          path: Schema.String,
          available: Schema.Boolean,
          text: Schema.String,
          mode: Schema.String,
        }),
      },
      io(async () => {
        try {
          const text = await readFile(skillPath, "utf8");
          return {
            requested: "to-tickets",
            path: skillPath,
            available: true,
            text: text.slice(0, 9_000),
            mode: "inlined-in-brief",
          };
        } catch {
          return {
            requested: "to-tickets",
            path: skillPath,
            available: false,
            text: "(the to-tickets skill file could not be read; follow vertical-slice rules from the brief)",
            mode: "unavailable",
          };
        }
      }),
    );
    if (!skill.available) {
      limitations.push(`The to-tickets skill was not readable at ${skill.path}; the agent received the in-brief methodology instead.`);
    }

    // ---------------------------------------------------------------- assess
    let assessment: any = null;
    let assessmentSource: "supplied" | "invoked" | "none" = "none";
    let staleReasons: string[] = [];
    const freshness = (candidate: any) =>
      assessmentFresh(candidate, {
        baseSha: context.base.baseSha,
        issueRevision: context.base.issueRevision,
        decisionPaths: context.decisionPaths,
      });

    if (payload.assessment) {
      const check = freshness(payload.assessment);
      if (check.fresh) {
        assessment = payload.assessment;
        assessmentSource = "supplied";
      } else {
        staleReasons = check.reasons;
        limitations.push(`Supplied assessment was stale: ${check.reasons.join("; ")}. It was reassessed.`);
      }
    }
    if (!assessment) {
      // Scoped to this parent run: replay reuses it, a later run gets its own child.
      const key = `issue-decompose/${normalizeRepository(payload.repository)}#${payload.issue}/assess/${run.id}`;
      const ended = yield* invoke(
        "assess",
        assessWorkflowV8,
        {
          project: payload.project,
          repository: payload.repository,
          issue: payload.issue,
          baseBranch: payload.baseBranch,
          models: { assessment: assessmentModel, ...(strongerModel ? { stronger: strongerModel } : {}) },
          labels: payload.labels,
          docs: payload.docs,
          requirements: payload.requirements,
          maxLinkedIssues: payload.maxLinkedIssues,
          maxComments: payload.maxComments,
          exploration: { timeoutMinutes, advisoryToolCalls: exploreToolCalls },
          agent: { runtimeMode },
        },
        { key },
      );
      if (ended.outcome !== "completed") {
        return {
          ...makeFailure(payload, `issue-assess ${ended.outcome}: ${ended.reason}`, clock.assessedAt, context),
          assessment: { source: "invoked", fresh: false, staleReasons: [ended.reason], outcome: "none", confidence: "low" },
        };
      }
      assessment = ended.value;
      assessmentSource = "invoked";
      models[1] = { ...models[1], used: true };
      const after = freshness(assessment);
      if (!after.fresh) {
        staleReasons = after.reasons;
        return {
          ...makeFailure(payload, `The assessment is stale after invocation: ${after.reasons.join("; ")}`, clock.assessedAt, context),
          assessment: {
            source: "invoked",
            fresh: false,
            staleReasons: after.reasons,
            outcome: String(assessment?.outcome ?? "unknown"),
            confidence: String(assessment?.confidence ?? "low"),
          },
        };
      }
    }

    const guard = decompositionGuard({
      supplied: assessment,
      labels: context.base.labels,
      state: context.base.issue.state,
      decompositionRecommended:
        assessment?.dimensions?.decomposition?.recommended === true ||
        assessment?.assessment?.granularity?.decompositionRecommended === true,
      mapping,
    });
    if (!guard.allowed || assessment?.dimensions?.relevance?.status === "superseded") {
      return {
        ...makeFailure(payload, guard.reason, clock.assessedAt, context),
        outcome: "not-decomposable",
        assessment: {
          source: assessmentSource,
          fresh: true,
          staleReasons,
          outcome: String(assessment?.outcome ?? "unknown"),
          confidence: String(assessment?.confidence ?? "low"),
        },
        nextAction: "Do not decompose this issue. Implement it directly, close it, or resolve its status first.",
      };
    }

    const criteriaSelection = criteriaFrom(context, assessment);

    // ------------------------------------------------------------------ plan
    const draft = yield* agent.try("draft", {
      project: payload.project,
      model: decompositionModel,
      interactionMode: "plan",
      runtimeMode,
      timeout: `${timeoutMinutes} minutes`,
      title: `Decompose issue #${payload.issue}`,
      returns: PlanSchema,
      brief: draftBrief({
        repository: payload.repository,
        issue: context.base.issue,
        criteria: criteriaSelection.criteria,
        basis: criteriaSelection.basis,
        assessment,
        docs: context.base.docs,
        linked: [...context.base.linkedIssues, ...context.base.pullRequests],
        children: context.parent.children,
        skill: skill.text,
        maxSlices,
        parent: context.parent,
      }),
    });
    if (draft.outcome === "failed") {
      models[0] = { ...models[0], available: false };
      return {
        ...makeFailure(payload, `The decomposition model failed: ${draft.reason}`, clock.assessedAt, context),
        assessment: {
          source: assessmentSource,
          fresh: true,
          staleReasons,
          outcome: String(assessment?.outcome ?? "unknown"),
          confidence: String(assessment?.confidence ?? "low"),
        },
        skill: { requested: skill.requested, path: skill.path, available: skill.available, loadedByAgent: false, mode: skill.mode },
        models,
      };
    }
    models[0] = { ...models[0], used: true };
    let plan: ProposedPlan = draft.value as any;

    let criteria =
      criteriaSelection.basis === "agent" && plan.criteria.length > 0 ? plan.criteria : criteriaSelection.criteria;

    const validate = (input: ProposedPlan) => {
      if (criteriaSelection.basis === "agent" && input.criteria.length > 0) criteria = input.criteria;
      return validateDecomposition(input, {
        parent: payload.issue,
        criteria,
        criteriaBasis: criteriaSelection.basis,
        existingChildren: context.parent!.children,
        knownIssues: context.knownIssues,
        maxSlices,
        minSlices,
      });
    };

    const requirementsSummary = () => ({
      basis: criteriaSelection.basis,
      criteria: criteria.map((criterion) => ({
        id: criterion.id,
        text: criterion.text,
        coveredBy:
          validation.coverage.find((entry) => entry.criterionId === criterion.id)?.slices ?? [],
        unresolvedReason:
          validation.coverage.find((entry) => entry.criterionId === criterion.id)?.unresolvedReason ??
          null,
      })),
      unresolved: plan.unresolvedRequirements,
      coverage: plan.coverage,
    });

    let validation: ValidationReport = yield* step(
      "validate",
      { returns: ValidationSchema },
      Effect.sync(() => validate(plan)),
    );

    let revisionAttempts = 0;
    while (!validation.ok && revisionAttempts < maxRevisionAttempts) {
      revisionAttempts += 1;
      const revised = yield* agent.try(`revise-${revisionAttempts}`, {
        thread: draft.thread,
        timeout: `${timeoutMinutes} minutes`,
        returns: PlanSchema,
        brief: revisionBrief(validation.errors.slice(0, 20), validation.warnings.slice(0, 10)),
      });
      if (revised.outcome === "failed") {
        limitations.push(`Revision ${revisionAttempts} failed: ${revised.reason}`);
        break;
      }
      plan = revised.value as any;
      validation = yield* step(
        `validate-revision-${revisionAttempts}`,
        { returns: ValidationSchema },
        Effect.sync(() => validate(plan)),
      );
    }

    // Optional independent review. It is advisory: only deterministic failures block.
    let review: any = null;
    const reviewTriggered =
      Boolean(strongerModel) &&
      (validation.warnings.length > 0 ||
        plan.confidence === "low" ||
        plan.slices.length >= 6 ||
        criteriaSelection.basis !== "extracted" ||
        !validation.ok);
    if (strongerModel && reviewTriggered) {
      const reviewed = yield* agent.try("stronger-review", {
        project: payload.project,
        model: strongerModel,
        interactionMode: "plan",
        runtimeMode,
        timeout: `${timeoutMinutes} minutes`,
        title: `Review decomposition issue #${payload.issue}`,
        returns: ReviewSchema,
        brief: reviewBrief({
          repository: payload.repository,
          issue: context.base.issue,
          criteria,
          plan,
          assessment,
          children: context.parent.children,
        }),
      });
      if (reviewed.outcome === "failed") {
        models[2] = { ...models[2], available: false };
        limitations.push(`Stronger review unavailable: ${reviewed.reason}`);
      } else {
        models[2] = { ...models[2], used: true };
        review = reviewed.value;
        if (!review.approved && revisionAttempts < maxRevisionAttempts) {
          revisionAttempts += 1;
          const revised = yield* agent.try(`revise-review-${revisionAttempts}`, {
            thread: draft.thread,
            timeout: `${timeoutMinutes} minutes`,
            returns: PlanSchema,
            brief: revisionBrief(validation.errors.slice(0, 20), validation.warnings.slice(0, 10), [
              ...review.problems,
              ...review.coverageGaps,
              ...review.oversizedSlices,
            ]),
          });
          if (revised.outcome === "failed") {
            limitations.push(`Review-driven revision failed: ${revised.reason}`);
          } else {
            plan = revised.value as any;
            validation = yield* step(
              "validate-review",
              { returns: ValidationSchema },
              Effect.sync(() => validate(plan)),
            );
          }
        } else if (!review.approved) {
          limitations.push(`Stronger review was not satisfied: ${[...review.problems, ...review.coverageGaps].join("; ")}`);
        }
      }
    }

    // Same-agent semantic audit: the deterministic validator proves structure;
    // this turn proves every constituent obligation survived into a concrete
    // acceptance criterion (or is explicitly unresolved/already verified).
    let semanticAudit: any = null;
    let auditAttempts = 0;
    if (validation.ok) {
      while (auditAttempts < 2) {
        auditAttempts += 1;
        const audited = yield* agent.try(`semantic-audit-${auditAttempts}`, {
          thread: draft.thread,
          timeout: `${timeoutMinutes} minutes`,
          returns: AuditSchema,
          brief: auditBrief({ issue: context.base.issue, criteria, plan }),
        });
        if (audited.outcome === "failed") {
          limitations.push(
            `Semantic coverage audit unavailable: ${audited.reason}. Only deterministic coverage was verified.`,
          );
          break;
        }
        semanticAudit = audited.value;
        if (semanticAudit.ok) break;
        const findings = [
          ...semanticAudit.narrowed.map(
            (item: any) => `${item.criterionId}: ${item.obligation} — ${item.problem}`,
          ),
          ...semanticAudit.missingObligations.map(
            (item: any) => `${item.criterionId}: missing obligation ${item.obligation}`,
          ),
          ...semanticAudit.missingVerification.map(
            (item: any) => `${item.criterionId}: verification problem ${item.problem}`,
          ),
        ];
        if (revisionAttempts >= maxRevisionAttempts) break;
        revisionAttempts += 1;
        const revised = yield* agent.try(`revise-audit-${revisionAttempts}`, {
          thread: draft.thread,
          timeout: `${timeoutMinutes} minutes`,
          returns: PlanSchema,
          brief: revisionBrief([], [], findings),
        });
        if (revised.outcome === "failed") {
          limitations.push(`Audit-driven revision failed: ${revised.reason}`);
          break;
        }
        plan = revised.value as any;
        validation = yield* step(
          `validate-audit-${revisionAttempts}`,
          { returns: ValidationSchema },
          Effect.sync(() => validate(plan)),
        );
        if (!validation.ok) break;
      }
    }

    const rejected = (message: string) => ({
      ...makeFailure(payload, message, clock.assessedAt, context),
      assessment: {
        source: assessmentSource,
        fresh: true,
        staleReasons,
        outcome: String(assessment?.outcome ?? "unknown"),
        confidence: String(assessment?.confidence ?? "low"),
      },
      requirements: requirementsSummary(),
      validation,
      plan: {
        summary: plan.summary,
        confidence: plan.confidence,
        order: validation.order,
        dependencyGraph: plan.slices.flatMap((slice) =>
          slice.dependencies.map((dependency) => ({ from: slice.id, to: dependency })),
        ),
        slices: sliceOutcomes(plan, {}, mapping, context.parent.children),
      },
      semanticAudit: semanticAudit ? { ...semanticAudit, attempts: auditAttempts } : null,
      skill: {
        requested: skill.requested,
        path: skill.path,
        available: skill.available,
        loadedByAgent: false,
        mode: skill.mode,
      },
      models,
      limitations,
      nextAction: message,
    });

    if (!validation.ok) {
      return rejected(
        `The proposed decomposition did not pass validation: ${validation.errors.slice(0, 5).join("; ")}`,
      );
    }
    if (semanticAudit && !semanticAudit.ok) {
      return rejected(
        "The semantic coverage audit rejected the plan: a requirement is missing, narrowed or unverified.",
      );
    }

    // ------------------------------------------------------------ preflight
    const preflight = yield* step(
      "preflight",
      {
        returns: Schema.Struct({
          ok: Schema.Boolean,
          reasons: Schema.Array(Schema.String),
          parent: ParentSchema,
        }),
      },
      io(async () => {
        const fresh = await readParentState(payload.repository, payload.issue);
        const reasons = parentChangedReasons({ parent: context.parent }, fresh);
        return {
          ok: reasons.length === 0 && fresh.parent?.state === "OPEN",
          reasons,
          parent: fresh.parent ?? context.parent,
        };
      }),
    );
    if (!preflight.ok) {
      return {
        ...makeFailure(payload, `The parent issue changed during decomposition: ${preflight.reasons.join("; ")}`, clock.assessedAt, context),
        outcome: "blocked",
        conflicts,
        nextAction: "Re-run the decomposition against the current issue revision.",
      };
    }

    const publicationPlan = yield* step(
      "publication-plan",
      {
        returns: Schema.Struct({
          creates: Schema.Number,
          reuses: Schema.Number,
          errors: Schema.Array(Schema.String),
        }),
      },
      Effect.sync(() => {
        const planned = planPublication({
          parent: payload.issue,
          plan,
          order: validation.order,
          existingChildren: preflight.parent.children,
          capabilities: context.capabilities,
          mapping,
        });
        return { creates: planned.creates, reuses: planned.reuses, errors: planned.errors };
      }),
    );

    const publishable = context.capabilities.nativeRelationships && publicationPlan.errors.length === 0;
    if (mode === "publish" && !publishable) {
      return {
        ...makeFailure(
          payload,
          `Native sub-issue publication is unavailable: ${[...publicationPlan.errors, context.capabilities.details].join("; ")}`,
          clock.assessedAt,
        ),
        outcome: "blocked",
        assessment: {
          source: assessmentSource,
          fresh: true,
          staleReasons,
          outcome: String(assessment?.outcome ?? "unknown"),
          confidence: String(assessment?.confidence ?? "low"),
        },
        requirements: requirementsSummary(),
        validation,
        plan: {
          summary: plan.summary,
          confidence: plan.confidence,
          order: validation.order,
          dependencyGraph: plan.slices.flatMap((slice) => slice.dependencies.map((dependency) => ({ from: slice.id, to: dependency }))),
          slices: sliceOutcomes(plan, {}, mapping, preflight.parent.children),
        },
        limitations: [...limitations, context.capabilities.details],
        skill: { requested: skill.requested, path: skill.path, available: skill.available, loadedByAgent: false, mode: skill.mode },
        nextAction: "Upgrade `gh` or grant access to native sub-issues, then run again in publish mode.",
      };
    }

    const inherited = inheritedLabels(context.parent.labels, mapping, payload.publication?.inheritLabels);
    const milestoneTitle =
      payload.publication?.milestone ??
      (payload.publication?.inheritMilestone === false ? null : context.parent.milestone?.title ?? null);

    // ----------------------------------------------------------- publication
    const published: Record<string, any> = {};
    const failed: string[] = [];
    const recovered: Array<{ sliceId: string; number: number; url: string }> = [];
    const skippedLabels = new Set<string>();
    let publicationStopped = false;

    if (mode === "publish") {
      const heartbeat = yield* step(
        "heartbeat",
        { returns: Schema.Struct({ owned: Schema.Boolean, holder: Schema.String }) },
        Effect.gen(function* () {
          const entry = store.entry(issueLeaseKey(payload.repository, payload.issue), LeaseRecord);
          const now = Date.now();
          const result = yield* entry.update((current) => {
            const value = Option.getOrUndefined(current);
            if (!value || value.runId !== run.id) return value;
            return { ...value, heartbeatAt: new Date(now).toISOString(), leaseUntil: new Date(now + leaseMinutes * 60_000).toISOString() };
          });
          const value = Option.getOrUndefined(result);
          return { owned: value?.runId === run.id, holder: value?.runId ?? "unknown" };
        }),
      );
      if (!heartbeat.owned) {
        return {
          ...makeFailure(payload, `The parent lease was lost to ${heartbeat.holder}`, clock.assessedAt, context),
          outcome: "blocked",
          conflicts,
          nextAction: "Inspect the owning run; do not publish from this run.",
        };
      }

      // Resolve existing blockers once for the whole batch instead of per slice.
      const existingBlockerNumbers = [...new Set(plan.slices.flatMap((slice) => slice.existingBlockers))];
      const existingBlockerNodes: Record<string, string> =
        existingBlockerNumbers.length > 0
          ? yield* step(
              "resolve-blockers",
              { returns: Schema.Record(Schema.String, Schema.String) },
              Effect.gen(function* () {
                const nodes: Record<string, string> = {};
                for (const blocker of existingBlockerNumbers) {
                  const node = yield* io(() => issueNodeId(payload.repository, blocker));
                  if (!node) throw new Error(`existing blocker #${blocker} node id unavailable`);
                  nodes[String(blocker)] = node;
                }
                return nodes;
              }),
            )
          : {};

      for (const sliceId of validation.order) {
        if (publicationStopped) break;
        const slice = plan.slices.find((candidate) => candidate.id === sliceId);
        if (!slice) continue;
        const dependencyNumbers: Record<string, number> = {};
        const dependencyNodeIds: Record<string, string> = {};
        for (const dependency of slice.dependencies) {
          const value = published[dependency];
          if (value?.number) dependencyNumbers[dependency] = value.number;
          if (value?.nodeId) dependencyNodeIds[dependency] = value.nodeId;
        }
        const result = yield* step(
          `publish-${slice.id}`,
          { returns: PublicationSliceSchema },
          Effect.gen(function* () {
            const intentId = publicationIntentId(payload.repository, payload.issue, slice.id, slice.title);
            const errors: string[] = [];
            let number: number | null = slice.reuseIssue ?? null;
            let url = "";
            let nodeId: string | null = null;
            let created = false;
            let reused = Boolean(slice.reuseIssue);
            let recoveredFromIntent = false;
            let linked = false;
            const blockedBy: number[] = [];
            const labels = [...new Set([...labelsForSlice(slice, mapping), ...inherited])];
            const record = store.entry(sliceRecordKey(payload.repository, payload.issue, slice.id), SliceRecord);
            const persisted = Option.getOrUndefined(yield* record.get);
            const now = () => new Date().toISOString();
            const failure = (message: string) => ({
              ok: false,
              id: slice.id,
              nodeId,
              number,
              url,
              created,
              reused,
              recovered: recoveredFromIntent,
              linked: false,
              blockedBy,
              skippedLabels: [] as string[],
              errors: [message],
            });

            if (persisted && persisted.intentId !== intentId) {
              return failure(
                `stored publication record belongs to intent ${persisted.intentId}, not ${intentId}`,
              );
            }
            if (persisted?.phase === "created" && persisted.number) {
              number = persisted.number;
              url = persisted.url;
              nodeId = persisted.nodeId;
              reused = true;
            }

            // Native children are the cheapest stable identity when the store
            // was lost between create and record.
            if (!number) {
              const child = preflight.parent.children.find((candidate) => {
                const marker = candidate.marker ? parseMarker(candidate.marker) : null;
                return (
                  marker?.sliceId === slice.id &&
                  marker.parent === payload.issue &&
                  (marker.intentId === null || marker.intentId === intentId)
                );
              });
              if (child) {
                number = child.number;
                url = child.url;
                reused = true;
                recoveredFromIntent = true;
              }
            }

            // Always reconcile the stable intent before creating. Repository
            // enumeration replaced the search API, which returned 404 here.
            if (!number) {
              const found = yield* io(() =>
                findIssueByIntent({
                  repository: payload.repository,
                  parent: payload.issue,
                  sliceId: slice.id,
                  intentId,
                  title: slice.title,
                  maxPages: 1,
                }),
              );
              if (!found.ok) {
                throw new Error(`recovery lookup failed for ${slice.id}: ${found.error ?? "unknown error"}`);
              }
              if (found.ambiguous) {
                throw new Error(`ambiguous recovery for ${slice.id}: ${found.error ?? "multiple matches"}`);
              }
              if (found.found) {
                number = found.found.number;
                url = found.found.url;
                nodeId = found.found.nodeId;
                reused = true;
                recoveredFromIntent = true;
                yield* record.set({
                  phase: "created",
                  intentId,
                  title: slice.title,
                  bodySha: "recovered",
                  number,
                  url,
                  nodeId,
                  runId: run.id,
                  updatedAt: now(),
                  baseSha: context.base.baseSha,
                });
              }
            }

            if (number) {
              const state = yield* io(() => readIssueState(payload.repository, number as number));
              if (state === null) {
                throw new Error(`could not verify the state of the recovered issue #${number}; refusing to continue`);
              }
              if (state.toUpperCase() !== "OPEN") {
                return failure(`existing child #${number} is ${state}; refusing to reuse closed work`);
              }
              if (!nodeId) nodeId = yield* io(() => issueNodeId(payload.repository, number as number));
            } else {
              const recovery = publicationRecoveryDecision({
                phase: persisted?.phase ?? null,
                remoteFound: false,
                nativeChildFound: false,
                ambiguous: false,
              });
              if (recovery === "stop") {
                throw new Error(
                  `a previous attempt for ${slice.id} may have created an issue (intent ${intentId}), but no matching issue was found; refusing to create a duplicate`,
                );
              }
              const body = buildIssueBody({
                parent: payload.issue,
                parentTitle: preflight.parent.title,
                parentUrl: preflight.parent.url,
                slice,
                criteria,
                coverage: plan.coverage,
                intentId,
                dependencies: slice.dependencies.map((dependency) => ({
                  id: dependency,
                  number: dependencyNumbers[dependency] ?? null,
                })),
                existingBlockers: slice.existingBlockers,
              });
              const bodySha = bodyFingerprint(body);
              // Persist the intent before the remote call. The phase is the
              // only thing that tells a resumed run an attempt may exist.
              yield* record.set({
                phase: "intent",
                intentId,
                title: slice.title,
                bodySha,
                number: null,
                url: "",
                nodeId: null,
                runId: run.id,
                updatedAt: now(),
                baseSha: context.base.baseSha,
              });
              const createdIssue = yield* io(() =>
                createIssue({
                  repository: payload.repository,
                  title: slice.title,
                  body,
                  labels,
                  availableLabels: context.repoLabels,
                  milestone: milestoneTitle,
                }),
              );
              for (const label of createdIssue.skippedLabels) skippedLabels.add(label);
              if (!createdIssue.ok || !createdIssue.number || !createdIssue.nodeId) {
                yield* record.update((current) => {
                  const value = Option.getOrUndefined(current);
                  return value ? { ...value, phase: "unresolved" as const, updatedAt: now() } : value;
                });
                const reconciled = yield* io(() =>
                  findIssueByIntent({
                    repository: payload.repository,
                    parent: payload.issue,
                    sliceId: slice.id,
                    intentId,
                    title: slice.title,
                    maxPages: 1,
                  }),
                );
                if (reconciled.ok && !reconciled.ambiguous && reconciled.found) {
                  number = reconciled.found.number;
                  url = reconciled.found.url;
                  nodeId = reconciled.found.nodeId;
                  reused = true;
                  recoveredFromIntent = true;
                  yield* record.set({
                    phase: "created",
                    intentId,
                    title: slice.title,
                    bodySha,
                    number,
                    url,
                    nodeId,
                    runId: run.id,
                    updatedAt: now(),
                    baseSha: context.base.baseSha,
                  });
                } else {
                  throw new Error(
                    `creation outcome for ${slice.id} is ambiguous; intent ${intentId} is persisted and no matching issue was found. Refusing to retry.`,
                  );
                }
              } else {
                number = createdIssue.number;
                url = createdIssue.url;
                nodeId = createdIssue.nodeId;
                created = true;
                yield* record.set({
                  phase: "created",
                  intentId,
                  title: slice.title,
                  bodySha,
                  number,
                  url,
                  nodeId,
                  runId: run.id,
                  updatedAt: now(),
                  baseSha: context.base.baseSha,
                });
              }
            }

            if (!nodeId) throw new Error(`issue #${number} node id unavailable`);

            // A recovered native child or an adopted intent is promoted to a
            // durable created identity before linking.
            if (!created && number) {
              yield* record.set({
                phase: "created",
                intentId,
                title: slice.title,
                bodySha: "recovered",
                number,
                url,
                nodeId,
                runId: run.id,
                updatedAt: now(),
                baseSha: context.base.baseSha,
              });
            }

            const alreadyChild = preflight.parent.children.some((child) => child.number === number);
            const link = yield* io(() =>
              linkSubIssue({
                repository: payload.repository,
                parentNodeId: preflight.parent.nodeId,
                childNodeId: nodeId as string,
                alreadyChild,
              }),
            );
            linked = link.ok;
            if (!link.ok) throw new Error(`linking #${number} to the parent failed: ${link.error ?? "unknown error"}`);

            for (const dependency of slice.dependencies) {
              const blockerNumber = dependencyNumbers[dependency];
              const blockerNode = dependencyNodeIds[dependency];
              if (!blockerNumber || !blockerNode) {
                errors.push(`dependency ${dependency} was not published before ${slice.id}`);
                continue;
              }
              const blocked = yield* io(() =>
                addBlockedBy({ issueNodeId: nodeId as string, blockingNodeId: blockerNode }),
              );
              if (!blocked.ok) throw new Error(`blocked-by #${blockerNumber} failed: ${blocked.error ?? "unknown error"}`);
              blockedBy.push(blockerNumber);
            }
            for (const blockerNumber of slice.existingBlockers) {
              const blockerNode = existingBlockerNodes[String(blockerNumber)];
              if (!blockerNode) throw new Error(`existing blocker #${blockerNumber} node id unavailable`);
              const blocked = yield* io(() =>
                addBlockedBy({ issueNodeId: nodeId as string, blockingNodeId: blockerNode }),
              );
              if (!blocked.ok) throw new Error(`blocked-by #${blockerNumber} failed: ${blocked.error ?? "unknown error"}`);
              blockedBy.push(blockerNumber);
            }

            return {
              ok: errors.length === 0,
              id: slice.id,
              nodeId,
              number,
              url,
              created,
              reused,
              recovered: recoveredFromIntent,
              linked,
              blockedBy,
              skippedLabels: [],
              errors,
            };
          }),
        );
        published[slice.id] = result;
        for (const label of result.skippedLabels) skippedLabels.add(label);
        if (result.recovered && result.number) {
          recovered.push({ sliceId: result.id, number: result.number, url: result.url });
        }
        if (!result.ok) {
          failed.push(`${slice.id}: ${result.errors.join("; ")}`);
          publicationStopped = true;
        }
      }
    }

    const pending =
      mode === "publish"
        ? validation.order
            .filter((id) => !published[id]?.number)
            .map((id) => ({
              sliceId: id,
              intentId: publicationIntentId(
                payload.repository,
                payload.issue,
                id,
                plan.slices.find((slice) => slice.id === id)?.title ?? "",
              ),
              reason:
                failed.find((entry) => entry.startsWith(`${id}:`)) ??
                "not attempted because publication stopped",
            }))
        : [];

    const expectedChildren = Object.values(published)
      .map((value: any) => value.number)
      .filter((number): number is number => typeof number === "number");
    const expectedBlocks = plan.slices.flatMap((slice) => {
      const childNumber = published[slice.id]?.number;
      if (!childNumber) return [];
      const deps = [...slice.dependencies.map((dependency) => published[dependency]?.number), ...slice.existingBlockers]
        .filter((number): number is number => typeof number === "number");
      return deps.map((blocker) => ({ child: childNumber, blocker }));
    });

    const verification =
      mode === "publish" && expectedChildren.length > 0
        ? yield* step(
            "verify",
            {
              returns: Schema.Struct({
                ok: Schema.Boolean,
                children: Schema.Array(Schema.Number),
                missingChildren: Schema.Array(Schema.Number),
                missingBlocks: Schema.Array(Schema.Struct({ child: Schema.Number, blocker: Schema.Number })),
                error: Schema.optional(Schema.String),
              }),
            },
            io(async () => {
              const verified = await verifyRelationships({
                repository: payload.repository,
                issue: payload.issue,
                expectedChildren,
                expectedBlocks,
              });
              return {
                ok: verified.ok,
                children: verified.children,
                missingChildren: verified.missingChildren,
                missingBlocks: verified.missingBlocks,
                error: verified.error,
              };
            }),
          )
        : { ok: mode === "preview", children: [], missingChildren: [], missingBlocks: [] as Array<{ child: number; blocker: number }>, error: undefined };

    const complete = mode === "publish" && failed.length === 0 && verification.ok && expectedChildren.length > 0;
    const createdNumbers = Object.values(published)
      .filter((value: any) => value.created)
      .map((value: any) => value.number as number);
    const reusedNumbers = Object.values(published)
      .filter((value: any) => value.reused)
      .map((value: any) => value.number as number);
    const plannedOutcome = publicationOutcome({
      mode,
      hasPlan: plan.slices.length > 0,
      validationOk: validation.ok,
      complete,
      created: createdNumbers.length,
      reused: reusedNumbers.length,
    });
    const outcome = mode === "publish" && failed.length > 0 ? "partially-published" : plannedOutcome;

    const classified = classifySlices(plan);
    const withNumber = (id: string) => {
      const value = published[id];
      const slice = plan.slices.find((candidate) => candidate.id === id);
      return {
        number: value?.number ?? slice?.reuseIssue ?? null,
        url: value?.url ?? "",
      };
    };

    if (mode === "publish") {
      yield* step(
        "record",
        { returns: Schema.Void },
        Effect.gen(function* () {
          const entry = store.entry(publicationKey(payload.repository, payload.issue), Schema.Struct({
            runId: Schema.String,
            baseSha: Schema.String,
            issueRevision: Schema.String,
            slices: Schema.Array(
              Schema.Struct({ id: Schema.String, number: Schema.Number, url: Schema.String, created: Schema.Boolean }),
            ),
            complete: Schema.Boolean,
            updatedAt: Schema.String,
          }));
          yield* entry.set({
            runId: run.id,
            baseSha: context.base.baseSha,
            issueRevision: context.base.issueRevision,
            slices: Object.values(published)
              .filter((value: any) => typeof value.number === "number")
              .map((value: any) => ({ id: value.id, number: value.number, url: value.url, created: value.created })),
            complete,
            updatedAt: new Date().toISOString(),
          });
        }),
      );
    }

    const dependencyGraph = plan.slices.flatMap((slice) =>
      slice.dependencies.map((dependency) => ({ from: slice.id, to: dependency })),
    );

    return {
      repository: payload.repository,
      issueNumber: payload.issue,
      issueUrl: context.base.issue.url,
      parentTitle: context.parent.title,
      baseBranch: context.base.baseBranch,
      baseSha: context.base.baseSha,
      issueRevision: context.base.issueRevision,
      assessedAt: clock.assessedAt,
      outcome,
      rationale:
        mode === "preview"
          ? `Preview only: ${plan.slices.length} slices validated (${validation.errors.length} errors, ${validation.warnings.length} warnings); nothing was published.`
          : outcome === "decomposed"
            ? `Published ${createdNumbers.length} new sub-issue(s) and reused ${reusedNumbers.length}; all native relationships verified.`
            : outcome === "already-decomposed"
              ? `All ${reusedNumbers.length} slice(s) already exist as open sub-issues; nothing new was created.`
              : outcome === "partially-published"
                ? `Publication is incomplete: ${createdNumbers.length} created, ${reusedNumbers.length} reused, ${failed.length} failure(s).`
                : `Decomposition did not publish: ${failed[0] ?? "no slices were published"}.`,
      assessment: {
        source: assessmentSource,
        fresh: true,
        staleReasons,
        outcome: String(assessment?.outcome ?? "unknown"),
        confidence: String(assessment?.confidence ?? "low"),
      },
      requirements: requirementsSummary(),
      plan: {
        summary: plan.summary,
        confidence: plan.confidence,
        order: validation.order,
        dependencyGraph,
        slices: sliceOutcomes(plan, published, mapping, preflight.parent.children),
      },
      validation,
      semanticAudit: semanticAudit ? { ...semanticAudit, attempts: auditAttempts } : null,
      publication: {
        mode,
        complete,
        created: createdNumbers,
        reused: reusedNumbers,
        failed,
        parentLinked: expectedChildren.filter((number) => !verification.missingChildren.includes(number)),
        verified: mode === "publish" ? verification.ok : false,
        skippedLabels: [...skippedLabels],
        missingChildren: verification.missingChildren,
        missingBlocks: verification.missingBlocks,
        recovered,
        pending,
      },
      actionable: classified.actionable.map((slice) => ({ id: slice.id, title: slice.title, ...withNumber(slice.id) })),
      blocked: classified.blocked,
      needsInfo: classified.needsInfo,
      humanOnly: classified.humanOnly,
      conflicts,
      unresolvedRequirements: plan.unresolvedRequirements,
      skill: {
        requested: skill.requested,
        path: skill.path,
        available: skill.available,
        loadedByAgent: false,
        mode: skill.mode,
      },
      models,
      limitations: [
        ...limitations,
        ...(context.parent.childrenTruncated ? ["The parent has more than 100 sub-issues; only the first 100 were inspected."] : []),
        ...(publicationPlan.errors.length > 0 ? [`Publication plan: ${publicationPlan.errors.join("; ")}`] : []),
        ...(context.capabilities.blockedBy ? [] : ["Native blocked-by relationships are unavailable; only body text records blockers."]),
        ...(skippedLabels.size > 0 ? [`Labels that do not exist in the repository were skipped: ${[...skippedLabels].join(", ")}.`] : []),
        ...(review && !review.approved ? [`Independent review objections recorded: ${[...review.problems, ...review.coverageGaps].join("; ")}`] : []),
      ],
      nextAction:
        mode === "preview"
          ? "Run again with publication.mode=publish to create the validated sub-issues."
          : outcome === "decomposed"
            ? "The orchestrator can start the immediately actionable slices; blocked slices unlock as their native blockers close."
            : outcome === "already-decomposed"
              ? "No new issues are needed; reconcile the existing sub-issues with the parent and proceed."
              : outcome === "partially-published"
                ? "Re-run the same key to resume from stable markers; inspect the failed slice and the parent state first."
                : "Resolve the reported blocker before publishing.",
      sourceLinks: [
        context.base.issue.url,
        ...context.base.linkedIssues.map((issue) => issue.url),
        ...context.parent.children.map((child) => child.url),
        ...Object.values(published)
          .map((value: any) => value.url)
          .filter(Boolean),
      ],
    };
  }),
);
