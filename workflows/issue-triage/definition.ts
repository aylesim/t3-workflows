// issue-triage — decide what kind of attention one GitHub issue needs.
//
// Preview by default. In preview mode the whole procedure runs and every
// proposed change is returned, but nothing is written to GitHub. Publication
// requires payload.publication.authorize === true and applies only validated,
// authorized changes.
//
// Triage routes work; it never implements, never invents requirements and never
// acts as a product manager. The deterministic gate is `triageDecision` from
// `workflows/shared/triage-contract.ts`; an unclassified issue routes to
// `issue-assess` as a child, and an inconclusive assessment never becomes
// `implement`. One read-only primary-profile session supplies the evidence that
// only reading can produce; the strong profile is used only when the contract's
// evidence justifies a challenge.

import {
  buildTriageFacts,
  collectDependencies,
  collectEvidence,
  combineTriageAction,
  escalationDecision,
  humanDecisionsFrom,
  actionFromEvidence,
  labelMappingFrom,
  nextActionFor,
  normalizeTriageEvidence,
  numberInRange,
  planTriagePublication,
  residualFromAssessment,
  residualRecoveryDecision,
  residualRecordKey,
  resolveDeliveryState,
  resolveRequirementsState,
  reconcileStrong,
  strongAction,
  settleAction,
  assessmentReadiness,
  assessInvokeKey,
  blockersFrom,
  matchResidualCandidates,
  triageRecordFrom,
  validateResidual,
  type TriageEvidence,
} from "./core.ts";
import { gatherDecomposeContext, readParentState } from "../issue-decompose/context-v2.ts";
import {
  issueLeaseKey,
  leaseDecision,
  bodyFingerprint,
  normalizeRepository,
} from "../issue-decompose/decompose-core-v2.ts";
import {
  addBlockedBy,
  createIssue,
  ghRun as gh,
  issueNodeId,
  linkSubIssue,
  parseJson,
  readIssueState,
  verifyRelationships,
} from "../issue-decompose/github-v2.ts";
import { assessWorkflowV10 } from "../issue-assess/definition.ts";
import {
  modelEntrySchema,
  modelSchema,
  resolveWorkflowModels,
} from "../models/config.ts";
import { agentWithFallback } from "../models/agent.ts";
import {
  DELIVERY_STATES,
  REQUIREMENTS_STATES,
  TRIAGE_ACTIONS,
  actionFromAssessment,
  triageDecision,
  triageKey,
  type TriageResidual,
} from "../shared/triage-contract.ts";

const { workflow, step, agent, invoke, title, tags, subject, runs, store } = T3;

const Model = modelSchema();
const ModelEntry = modelEntrySchema();

// ---------------------------------------------------------------------------
// Payload.
// ---------------------------------------------------------------------------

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

const Payload = Schema.Struct({
  project: Schema.String,
  repository: Schema.String,
  issue: Schema.Number,
  baseBranch: Schema.optional(Schema.String),
  mode: Schema.optional(Schema.Literals(["preview", "publish"])),
  publication: Schema.optional(
    Schema.Struct({
      authorize: Schema.optional(Schema.Boolean),
      leaseMinutes: Schema.optional(Schema.Number),
      createResidualIssue: Schema.optional(Schema.Boolean),
      inheritLabels: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
  labels: Schema.optional(LabelMapping),
  docs: Schema.optional(DocsConventions),
  requirements: Schema.optional(
    Schema.Struct({ acceptanceHeadings: Schema.optional(Schema.Array(Schema.String)) }),
  ),
  assessment: Schema.optional(Schema.Unknown),
  models: Schema.optional(
    Schema.Struct({
      triage: Schema.optional(Model),
      stronger: Schema.optional(Model),
    }),
  ),
  budgets: Schema.optional(Schema.Struct({ maxMinutes: Schema.optional(Schema.Number) })),
  agent: Schema.optional(
    Schema.Struct({
      runtimeMode: Schema.optional(
        Schema.Literals(["full-access", "auto", "auto-accept-edits", "approval-required"]),
      ),
      timeout: Schema.optional(Schema.String),
    }),
  ),
  maxLinkedIssues: Schema.optional(Schema.Number),
  maxComments: Schema.optional(Schema.Number),
  /**
   * Run ids a composing workflow excludes from its own active-run check. A
   * parent lifecycle (issue-delivery) is not in-flight implementation work, so
   * without this the composing run blocks its own triage child.
   */
  ignoreRuns: Schema.optional(Schema.Array(Schema.String)),
  /**
   * Pull requests that belong to this issue's own implementation. A composing
   * lifecycle resumes that PR; counting it as foreign in-flight work would make
   * the lifecycle block on its own delivery.
   */
  ignorePullRequests: Schema.optional(Schema.Array(Schema.Number)),
});

// ---------------------------------------------------------------------------
// Context and evidence schemas.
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
  milestone: Schema.NullOr(
    Schema.Struct({ number: Schema.Number, title: Schema.String, state: Schema.String }),
  ),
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

const ResidualSchema = Schema.Struct({
  title: Schema.String,
  requirement: Schema.String,
  acceptanceCriteria: Schema.Array(Schema.String),
  evidence: Schema.Array(Schema.String),
  deliveredBy: Schema.Array(Schema.Number),
});

const TriageRecordSchema = Schema.Struct({
  action: Schema.Literals([...TRIAGE_ACTIONS]),
  requirements: Schema.Literals([...REQUIREMENTS_STATES]),
  delivery: Schema.Literals([...DELIVERY_STATES]),
  baseSha: Schema.String,
  issueRevision: Schema.String,
  assessedAt: Schema.String,
  mode: Schema.Literals(["preview", "publish"]),
  residual: Schema.NullOr(ResidualSchema),
});

const SessionSchema = Schema.Struct({
  classification: Schema.Literals([
    "implementation",
    "missing-requirements",
    "human-decision",
    "duplicate",
    "obsolete",
    "delivered",
    "partial",
    "unverified-behaviour",
    "dependency",
    "oversized",
    "human-only",
    "inconclusive",
  ]),
  rationale: Schema.String,
  confidence: Schema.Literals(["low", "medium", "high"]),
  requirements: Schema.Literals([...REQUIREMENTS_STATES]),
  delivery: Schema.Literals([...DELIVERY_STATES]),
  acceptanceCriteria: Schema.Array(Schema.String),
  missingInformation: Schema.Array(Schema.String),
  humanDecisions: Schema.Array(Schema.String),
  contradictions: Schema.Array(Schema.String),
  dependencies: Schema.Array(Schema.Struct({ number: Schema.Number, reason: Schema.String })),
  residual: Schema.NullOr(ResidualSchema),
  evidence: Schema.Array(
    Schema.Struct({
      ref: Schema.String,
      kind: Schema.Literals(["pull-request", "test", "documentation", "commit", "assessment"]),
      detail: Schema.String,
    }),
  ),
});

const GateSchema = Schema.Struct({
  action: Schema.Literals([...TRIAGE_ACTIONS]),
  implements: Schema.Boolean,
  requiresAssessment: Schema.Boolean,
  requiresDecomposition: Schema.Boolean,
  requiresHuman: Schema.Boolean,
  blockers: Schema.Array(Schema.String),
  reasons: Schema.Array(Schema.String),
});

const AssessmentViewSchema = Schema.Struct({
  source: Schema.Literals(["supplied", "invoked", "none"]),
  outcome: Schema.String,
  fresh: Schema.Boolean,
  baseSha: Schema.String,
  issueRevision: Schema.String,
});

const ChangeSchema = Schema.Struct({
  kind: Schema.Literals(["label", "sub-issue", "blocked-by", "comment"]),
  detail: Schema.String,
  rationale: Schema.String,
});

const AppliedSchema = Schema.Struct({
  kind: Schema.Literals(["label", "sub-issue", "blocked-by"]),
  detail: Schema.String,
  number: Schema.optional(Schema.Number),
  url: Schema.optional(Schema.String),
});

const DependencySchema = Schema.Struct({
  number: Schema.Number,
  state: Schema.String,
  relation: Schema.Literals(["blocked-by"]),
});

const EvidenceSchema = Schema.Struct({
  ref: Schema.String,
  kind: Schema.Literals(["pull-request", "test", "documentation", "commit", "assessment"]),
  detail: Schema.String,
});

const ResultSchema = Schema.Struct({
  repository: Schema.String,
  issue: Schema.Number,
  issueUrl: Schema.String,
  action: Schema.Literals([...TRIAGE_ACTIONS]),
  mode: Schema.Literals(["preview", "publish"]),
  routing: Schema.Struct({
    kind: Schema.String,
    outcome: Schema.String,
    reason: Schema.String,
    excluded: Schema.Boolean,
  }),
  requirements: Schema.Literals([...REQUIREMENTS_STATES]),
  delivery: Schema.Literals([...DELIVERY_STATES]),
  dependencies: Schema.Array(DependencySchema),
  evidence: Schema.Array(EvidenceSchema),
  residual: Schema.NullOr(ResidualSchema),
  assessment: AssessmentViewSchema,
  proposedChanges: Schema.Array(ChangeSchema),
  appliedChanges: Schema.Array(AppliedSchema),
  humanDecisions: Schema.Array(Schema.String),
  blockers: Schema.Array(Schema.String),
  snapshot: Schema.Struct({
    baseSha: Schema.String,
    issueRevision: Schema.String,
    assessedAt: Schema.String,
  }),
  fresh: Schema.Boolean,
  models: Schema.Array(ModelEntry),
  limitations: Schema.Array(Schema.String),
  nextAction: Schema.String,
});

const LeaseRecord = Schema.Struct({
  runId: Schema.String,
  owner: Schema.String,
  acquiredAt: Schema.String,
  heartbeatAt: Schema.String,
  leaseUntil: Schema.String,
});

const ResidualRecord = Schema.Struct({
  phase: Schema.Literals(["intent", "created", "unresolved"]),
  intentId: Schema.String,
  slug: Schema.String,
  title: Schema.String,
  bodySha: Schema.String,
  number: Schema.NullOr(Schema.Number),
  url: Schema.String,
  nodeId: Schema.NullOr(Schema.String),
  parentNumber: Schema.Number,
  runId: Schema.String,
  updatedAt: Schema.String,
});

interface ResidualCandidateRow {
  number: number;
  url: string;
  nodeId: string;
  title: string;
  state: string;
  body: string;
  parentNumber: number | null;
}

// ---------------------------------------------------------------------------
// Helpers.
// ---------------------------------------------------------------------------

function io<A>(fn: (signal: AbortSignal) => Promise<A>) {
  return Effect.tryPromise({ try: fn, catch: (error: unknown) => String(error) });
}

function minutes(value: unknown, fallback: number, min: number, max: number): number {
  const match = String(value ?? "").match(/(\d+)/);
  return numberInRange(match ? Number(match[1]) : fallback, fallback, min, max);
}

/** Recent repository issues, so a marker lookup never depends on search indexing. */
async function readResidualCandidates(repository: string, maxPages = 2): Promise<{
  ok: boolean;
  candidates: ResidualCandidateRow[];
  error?: string;
}> {
  const [owner, name] = repository.split("/");
  if (!owner || !name) return { ok: false, candidates: [], error: "invalid repository" };
  const candidates: ResidualCandidateRow[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < maxPages; page += 1) {
    const order = cursor
      ? `issues(states:[OPEN,CLOSED], first:100, after:"${cursor}", orderBy:{field:CREATED_AT, direction:DESC})`
      : "issues(states:[OPEN,CLOSED], first:100, orderBy:{field:CREATED_AT, direction:DESC})";
    const query = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${order}{pageInfo{hasNextPage endCursor} nodes{id number title url state body parent{number}}}}}`;
    const result = await gh([
      "api",
      "graphql",
      "-f",
      `query=${query}`,
      "-f",
      `owner=${owner}`,
      "-f",
      `name=${name}`,
    ]);
    if (!result.ok) return { ok: false, candidates, error: result.stderr || result.stdout };
    const data = parseJson<any>(result.stdout)?.data?.repository?.issues;
    if (!data) return { ok: false, candidates, error: "repository issues were not readable" };
    for (const node of data.nodes ?? []) {
      candidates.push({
        number: Number(node.number),
        url: String(node.url ?? ""),
        nodeId: String(node.id ?? ""),
        title: String(node.title ?? ""),
        state: String(node.state ?? "UNKNOWN"),
        body: String(node.body ?? ""),
        parentNumber: node.parent?.number ? Number(node.parent.number) : null,
      });
    }
    if (!data.pageInfo?.hasNextPage || !data.pageInfo?.endCursor) break;
    cursor = data.pageInfo.endCursor;
  }
  return { ok: true, candidates };
}

async function addLabels(repository: string, issue: number, labels: string[]): Promise<{ ok: boolean; applied: string[]; error?: string }> {
  const applied: string[] = [];
  for (const label of labels) {
    const result = await gh(["issue", "edit", String(issue), "--repo", repository, "--add-label", label]);
    if (!result.ok) return { ok: false, applied, error: result.stderr || result.stdout };
    applied.push(label);
  }
  return { ok: true, applied };
}

function mappingFrom(payload: any) {
  return labelMappingFrom(payload.labels ?? {});
}

function assessmentView(
  source: "supplied" | "invoked" | "none",
  assessment: any,
  fresh: boolean,
): { source: "supplied" | "invoked" | "none"; outcome: string; fresh: boolean; baseSha: string; issueRevision: string } {
  return {
    source,
    outcome: String(assessment?.outcome ?? "none"),
    fresh,
    baseSha: String(assessment?.baseSha ?? ""),
    issueRevision: String(assessment?.issueRevision ?? assessment?.issueUpdatedAt ?? ""),
  };
}

/** The result schema's shape for a proposal; internal planning fields stay internal. */
function changeViews(changes: Array<{ kind: string; detail: string; rationale: string }>) {
  return changes.map((change) => ({
    kind: change.kind as "label" | "sub-issue" | "blocked-by" | "comment",
    detail: change.detail,
    rationale: change.rationale,
  }));
}

function dependencyViews(
  dependencies: Array<{ number: number; state: string; relation: "blocked-by" }>,
) {
  return dependencies.map((entry) => ({
    number: entry.number,
    state: entry.state,
    relation: entry.relation,
  }));
}

function parentChangedReasons(context: any, fresh: any): string[] {
  if (!fresh.ok || !fresh.parent) return ["parent issue could not be re-read"];
  const reasons: string[] = [];
  if (fresh.parent.state !== context.parent.state) reasons.push(`state changed: ${context.parent.state} -> ${fresh.parent.state}`);
  if (fresh.parent.updatedAt !== context.parent.updatedAt) reasons.push("issue revision changed");
  const before = [...context.parent.children.map((child: any) => child.number)].sort((a, b) => a - b).join(",");
  const after = [...fresh.parent.children.map((child: any) => child.number)].sort((a, b) => a - b).join(",");
  if (before !== after) reasons.push("sub-issue set changed");
  return reasons;
}

function triageBrief(input: {
  repository: string;
  issue: any;
  context: any;
  assessment: any;
  record: any;
  gate: any;
  criteria: string[];
  dependencies: any[];
  childrenOpen: number[];
}): string {
  return [
    "You are the TRIAGE step of a read-only issue-triage workflow.",
    "Do not modify the repository, GitHub issues, labels, comments, branches or pull requests. Do not run tests, builds, lint or typecheck.",
    "Your job is to decide which kind of attention this issue needs. You do not implement, you do not plan an implementation, and you do not invent acceptance criteria.",
    "",
    "## Repository and issue",
    `Repository: ${input.repository}`,
    `Issue: #${input.issue.number} — ${input.issue.title}`,
    `State: ${input.issue.state}; Labels: ${input.issue.labels.join(", ") || "(none)"}`,
    `URL: ${input.issue.url}`,
    `Base: ${input.context.baseBranch}@${input.context.baseSha}`,
    "",
    "## Original issue body (authoritative; never rewrite it)",
    input.issue.body.slice(0, 9_000),
    "",
    "## Original acceptance criteria (verbatim; the only valid source for a residual)",
    input.criteria.length > 0 ? input.criteria.map((criterion, index) => `- C${index + 1}: ${criterion}`).join("\n") : "(none extracted; do not invent any)",
    "",
    "## Relevant comments",
    (input.issue.comments ?? [])
      .slice(-8)
      .map((comment: any) => `### ${comment.author ?? "unknown"}\n${String(comment.body ?? "").slice(0, 1_500)}`)
      .join("\n\n") || "(none)",
    "",
    "## Selected documentation and decisions",
    (input.context.docs ?? [])
      .map((doc: any) => `### ${doc.ref} (${doc.kind}, ${doc.authority})\n${doc.excerpt}`)
      .join("\n\n")
      .slice(0, 24_000) || "(none)",
    "",
    "## Existing pull requests (read-only)",
    input.context.pullRequests
      .map((pr: any) => `#${pr.number} [${pr.state}${pr.mergedAt ? ", merged" : ""}] ${pr.title} — ${pr.url}`)
      .join("\n") || "(none)",
    "",
    "## Linked issues",
    input.context.linkedIssues
      .map((item: any) => `#${item.number} [${item.relation}, ${item.state}] ${item.title} — ${item.url}`)
      .join("\n") || "(none)",
    "",
    "## Native dependencies and open sub-issues",
    `Open blocked-by: ${input.dependencies.filter((entry: any) => entry.state === "OPEN").map((entry: any) => `#${entry.number}`).join(", ") || "(none)"}`,
    `Open sub-issues: ${input.childrenOpen.map((number: number) => `#${number}`).join(", ") || "(none)"}`,
    "",
    "## Deterministic gate (already decided before you were started)",
    JSON.stringify({ action: input.gate.action, blockers: input.gate.blockers, reasons: input.gate.reasons }, null, 2),
    "",
    "## Existing assessment (a hypothesis, not a requirement)",
    input.assessment ? JSON.stringify({
      outcome: input.assessment.outcome,
      confidence: input.assessment.confidence,
      rationale: input.assessment.rationale,
      requirements: input.assessment.requirements,
      dimensions: input.assessment.dimensions,
      completion: input.assessment.completion,
      observed: input.assessment.observed,
      limitations: input.assessment.limitations,
    }, null, 2).slice(0, 14_000) : "(no assessment)",
    "",
    "## Previous triage record",
    input.record ? JSON.stringify(input.record, null, 2).slice(0, 2_000) : "(none)",
    "",
    "## What to decide",
    "Classify the issue as exactly one of:",
    "- implementation: genuine implementation work that still needs doing;",
    "- missing-requirements: nothing can be implemented until the reporter supplies information;",
    "- human-decision: a product/authorization decision only a human can make;",
    "- duplicate: another issue already covers this work;",
    "- obsolete: the work no longer applies;",
    "- delivered: the original requirements are fully implemented and the evidence verifies them;",
    "- partial: some original requirements are delivered and at least one remains outstanding;",
    "- unverified-behaviour: behaviour appears to exist but no evidence proves the original requirements;",
    "- dependency: distinct work that is blocked by an explicit open dependency;",
    "- oversized: genuine work too large for one fresh session and needing decomposition;",
    "- human-only: the work needs a human (manual, credentials, external act);",
    "- inconclusive: the evidence does not support a reliable route. This is a valid, useful answer.",
    "",
    "## Rules you must follow",
    "- Never invent acceptance criteria, product decisions or scope. Quote only what the issue or its sources state.",
    "- A merged pull request proves what it delivered, not that every original requirement is complete.",
    "- A closed prerequisite or an unrelated green CI run is not evidence for this issue.",
    "- implementation is never a claim you can upgrade into authorization by yourself; the workflow decides.",
    "- Set requirements to sufficient only when the issue states enough to implement and no decision is missing; otherwise missing, needs-decision, contradictory or unknown.",
    "- Set delivery to none, partial, unverified, delivered or superseded. Use unverified when behaviour may exist but the original requirements are unproven.",
    "- dependencies: only issues that genuinely order this work. A decomposition parent/sub-issue relationship is hierarchy, not an execution dependency.",
    "- residual: only when delivery is partial. title and requirement MUST quote a contiguous verbatim substring (at least 12 characters) of an original acceptance criterion above; acceptanceCriteria must also quote original criteria. deliveredBy lists the merged PR numbers that delivered the rest. Never restate, widen or reword the requirement.",
    "- evidence entries cite concrete refs (PR #, test path, commit SHA, doc path, issue-assess) and what they show.",
    "- confidence is about your evidence, not about how much you like the issue. Use low when the repository could not be read.",
    "- Return the strongest honest answer; inconclusive is better than a guess.",
  ].join("\n");
}

function strongerBrief(input: {
  repository: string;
  issue: any;
  criteria: string[];
  reasons: string[];
  evidence: TriageEvidence;
  assessment: any;
}): string {
  return [
    "You are an independent STRONG triage reviewer. You do not write anything.",
    "The first triage session below is a hypothesis, not a conclusion. Check it against the original issue and its evidence.",
    "",
    `Repository: ${input.repository}`,
    `Issue: #${input.issue.number} — ${input.issue.title}`,
    `URL: ${input.issue.url}`,
    "",
    "## Original issue body",
    input.issue.body.slice(0, 8_000),
    "",
    "## Original acceptance criteria (verbatim)",
    input.criteria.length > 0 ? input.criteria.map((criterion, index) => `- C${index + 1}: ${criterion}`).join("\n") : "(none)",
    "",
    "## Why this review was triggered",
    ...input.reasons.map((reason) => `- ${reason}`),
    "",
    "## First triage session",
    JSON.stringify(input.evidence, null, 2).slice(0, 12_000),
    "",
    "## Existing assessment",
    input.assessment ? JSON.stringify({ outcome: input.assessment.outcome, confidence: input.assessment.confidence, rationale: input.assessment.rationale, requirements: input.assessment.requirements, dimensions: input.assessment.dimensions, completion: input.assessment.completion }, null, 2).slice(0, 10_000) : "(none)",
    "",
    "Independently decide the route with the same schema. Do not invent requirements; do not widen a residual beyond the verbatim original criterion.",
    "If the evidence is genuinely insufficient, return inconclusive rather than agreeing for agreement's sake.",
  ].join("\n");
}

function makeFailure(
  payload: any,
  message: string,
  assessedAt: string,
  context: any,
  extras: { blockers?: string[]; models?: any[] } = {},
): any {
  const action: any = "inconclusive";
  return {
    repository: payload.repository,
    issue: payload.issue,
    issueUrl: context?.base?.issue?.url ?? `https://github.com/${payload.repository}/issues/${payload.issue}`,
    action,
    // A run that aborts before completing its publication is never a publish:
    // the result mode is what a reader treats as authorization, so an aborted
    // run always reports preview.
    mode: "preview",
    routing: {
      kind: "unlabelled",
      outcome: "assessment-inconclusive",
      reason: message,
      excluded: false,
    },
    requirements: "unknown",
    delivery: "none",
    dependencies: [],
    evidence: [],
    residual: null,
    assessment: { source: "none", outcome: "none", fresh: false, baseSha: "", issueRevision: "" },
    proposedChanges: [],
    appliedChanges: [],
    humanDecisions: [],
    blockers: extras.blockers ?? [message],
    snapshot: {
      baseSha: context?.base?.baseSha ?? "",
      issueRevision: context?.base?.issueRevision ?? "",
      assessedAt,
    },
    fresh: false,
    models: extras.models ?? [],
    limitations: [message],
    nextAction: "Fix the input or repository access and run triage again.",
  };
}

// ---------------------------------------------------------------------------
// Workflow.
// ---------------------------------------------------------------------------

export const issueTriageWorkflow = workflow(
  "issue-triage",
  {
    version: 1,
    payload: Payload,
    returns: ResultSchema,
    onEnd: (payload: any, end: { id: string }) =>
      Effect.gen(function* () {
        // Release only this run's own publication lease. A lease left by an
        // earlier run belongs to that run and needs manual inspection.
        const lease = store.entry(issueLeaseKey(payload.repository, payload.issue), LeaseRecord);
        yield* lease.update((current) => {
          const value = Option.getOrUndefined(current);
          if (!value || value.runId !== end.id) return value;
          return undefined;
        });
      }),
  },
  Effect.fn(function* (payload, run) {
    yield* title(`Triage issue #${payload.issue}: ${payload.repository}`);
    yield* tags(["issue-triage"]);
    yield* subject(`https://github.com/${payload.repository}/issues/${payload.issue}`);

    const resolved = yield* step("models", {
      returns: Schema.Struct({ triage: Model, stronger: Model }),
    }, Effect.try({
      try: () => resolveWorkflowModels({ workflow: "issue-triage", overrides: payload.models }),
      catch: (error) => String(error),
    }));

    const clock = yield* step(
      "clock",
      { returns: Schema.Struct({ assessedAt: Schema.String }) },
      Effect.sync(() => ({ assessedAt: new Date().toISOString() })),
    );

    const mode = payload.mode === "publish" ? "publish" : "preview";
    // Publication needs both the requested mode and an explicit authorization.
    // The effective mode is used for failure results and for the stored record,
    // so an unauthorized request never reads back as a publish.
    const effectiveMode: "preview" | "publish" =
      mode === "publish" && payload.publication?.authorize === true ? "publish" : "preview";
    const leaseMinutes = numberInRange(payload.publication?.leaseMinutes, 60, 15, 1440);
    const timeoutMinutes = numberInRange(
      payload.budgets?.maxMinutes,
      minutes(payload.agent?.timeout, 20, 1, 120),
      1,
      120,
    );
    const runtimeMode = payload.agent?.runtimeMode ?? "full-access";
    const mapping = mappingFrom(payload);

    const models: any[] = [];
    const limitations: string[] = [];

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
    const issue = context.base.issue;
    const criteria = context.base.requirements.acceptanceCriteria;
    const mergedPullRequests = context.base.pullRequests
      .filter((pr) => pr.state === "MERGED" && pr.mergedAt)
      .map((pr) => ({ number: pr.number, title: pr.title, mergedAt: pr.mergedAt }));
    const ignoredPullRequests = new Set(payload.ignorePullRequests ?? []);
    const openPullRequests = context.base.pullRequests
      .filter((pr) => pr.state === "OPEN" && !ignoredPullRequests.has(pr.number))
      .map((pr) => pr.number);

    const dependencyResult = collectDependencies({
      issue: payload.issue,
      blockedBy: context.parent.blockedBy.map((entry) => ({ number: entry.number, state: entry.state })),
      explicit: context.base.requirements.explicitDependencies,
      linked: context.base.linkedIssues.map((entry) => ({ number: entry.number, state: entry.state })),
      evidence: null,
      knownIssues: context.knownIssues,
    });

    const stored = yield* step(
      "triage-record-read",
      { returns: Schema.NullOr(TriageRecordSchema) },
      Effect.gen(function* () {
        const entry = store.entry(triageKey(payload.repository, payload.issue), TriageRecordSchema);
        return Option.getOrUndefined(yield* entry.get) ?? null;
      }),
    );

    const activeRuns = yield* step(
      "active-runs",
      {
        returns: Schema.Array(
          Schema.Struct({ id: Schema.String, workflow: Schema.String, status: Schema.String }),
        ),
      },
      Effect.gen(function* () {
        const rows = yield* runs({ subject: issue.url });
        const ignored = new Set(payload.ignoreRuns ?? []);
        return rows
          .filter(
            (candidate: any) =>
              candidate.id !== run.id &&
              !ignored.has(candidate.id) &&
              ["running", "waiting", "paused"].includes(candidate.status) &&
              !["issue-assess", "issue-decompose", "issue-triage"].includes(candidate.workflow),
          )
          .map((candidate: any) => ({
            id: candidate.id,
            workflow: candidate.workflow,
            status: candidate.status,
          }));
      }),
    );

    const records = buildTriageFacts({
      labels: context.base.labels,
      state: String(issue.state),
      activeRuns,
      openPullRequests,
      blockedBy: context.parent.blockedBy.map((entry) => ({ number: entry.number, state: entry.state })),
      openChildren: context.openChildren.map((child) => child.number),
      parentNumber: context.parent.parent,
      parentState: null,
      record: stored,
      current: {
        baseSha: context.base.baseSha,
        issueRevision: context.base.issueRevision,
        state: String(issue.state).toUpperCase(),
      },
    });
    limitations.push(...records.ignoredRecord);

    const decision = triageDecision(records.facts, mapping);

    const gate = yield* step(
      "gate",
      { returns: GateSchema },
      Effect.sync(() => ({
        action: decision.action,
        implements: decision.implements,
        requiresAssessment: decision.requiresAssessment,
        requiresDecomposition: decision.requiresDecomposition,
        requiresHuman: decision.requiresHuman,
        blockers: decision.blockers,
        reasons: decision.reasons,
      })),
    );

    // ------------------------------------------------------------ assessment
    let assessment: any = null;
    let assessmentSource: "supplied" | "invoked" | "none" = "none";
    let assessmentFreshNow = false;
    let assessmentAction: any = null;

    if (gate.action === "assess") {
      const readinessOf = (candidate: any) =>
        assessmentReadiness(candidate, {
          baseSha: context.base.baseSha,
          issueRevision: context.base.issueRevision,
          decisionPaths: context.decisionPaths,
        });
      if (payload.assessment && readinessOf(payload.assessment).reuse) {
        assessment = payload.assessment;
        assessmentSource = "supplied";
        assessmentFreshNow = true;
      } else if (payload.assessment) {
        limitations.push(
          `The supplied assessment was not reusable (${readinessOf(payload.assessment).reasons.join("; ")}); it was reassessed.`,
        );
      }
      if (!assessment) {
        // Version 10 is the evidence-only assessment: it reads this issue's
        // evidence even without a routing label, so unclassified backlog work
        // is actually assessed instead of bouncing back as `needs-triage`
        // before any evidence is gathered. It applies no label and decides no
        // route here; `combineTriageAction` still requires its own `ready`.
        const ended = yield* invoke(
          "assess",
          assessWorkflowV10,
          {
            project: payload.project,
            repository: payload.repository,
            issue: payload.issue,
            baseBranch: payload.baseBranch,
            labels: payload.labels,
            docs: payload.docs,
            requirements: payload.requirements,
            maxLinkedIssues: payload.maxLinkedIssues,
            maxComments: payload.maxComments,
            // Exclude both this triage run and any composing parent the caller
            // already named: a lifecycle waiting on this child is not in-flight
            // implementation work, and assessment must not block on it either.
            ignoreRuns: [run.id, ...(payload.ignoreRuns ?? [])],
            ignorePullRequests: payload.ignorePullRequests ?? [],
            exploration: { timeoutMinutes },
            agent: { runtimeMode, timeout: `${timeoutMinutes} minutes` },
          },
          { key: assessInvokeKey(payload.repository, payload.issue, run.id) },
        );
        if (ended.outcome !== "completed") {
          return {
            ...makeFailure(
              payload,
              `issue-assess ${ended.outcome}: ${ended.reason}`,
              clock.assessedAt,
              context,
              { models },
            ),
            assessment: { source: "invoked", outcome: "none", fresh: false, baseSha: "", issueRevision: "" },
          };
        }
        assessment = ended.value;
        assessmentSource = "invoked";
        if (Array.isArray(ended.value?.models)) models.push(...ended.value.models);
        const after = readinessOf(assessment);
        assessmentFreshNow = after.reuse;
        if (!after.reuse) {
          limitations.push(
            `The invoked assessment is not reusable for this revision: ${after.reasons.join("; ")}. It cannot authorize implementation.`,
          );
        }
      }
      // An assessment that no longer matches the base or issue revision is
      // evidence from another revision: it may inform routing but never grants
      // implementation authorization.
      if (assessment) {
        assessmentAction = assessmentFreshNow ? actionFromAssessment(assessment).action : "inconclusive";
      }
    }

    // --------------------------------------------------------- triage session
    let evidence: TriageEvidence | null = null;
    let evidenceAction: any = null;

    if (gate.action === "assess") {
      const session = yield* agentWithFallback({
        agent,
        name: "triage",
        role: "triage",
        model: resolved.triage,
        options: {
          project: payload.project,
          interactionMode: "plan",
          runtimeMode,
          timeout: `${timeoutMinutes} minutes`,
          title: `Triage issue #${payload.issue}`,
          returns: SessionSchema,
          brief: triageBrief({
            repository: payload.repository,
            issue,
            context: context.base,
            assessment,
            record: stored,
            gate,
            criteria,
            dependencies: dependencyResult.dependencies,
            childrenOpen: context.openChildren.map((child) => child.number),
          }),
        },
      });
      models.push(...session.attempts);
      if (session.outcome === "failed") {
        limitations.push(
          `The triage session did not complete after ${session.attempts.length} attempt(s): ${session.reason}. Routing uses the assessment only.`,
        );
      } else {
        evidence = normalizeTriageEvidence(session.value);
        evidenceAction = actionFromEvidence(evidence);
      }
    }

    let combined = combineTriageAction({ gate, assessmentAction, evidenceAction });
    let action = combined.action;
    let actionReasons = combined.reasons;

    // Strong profile only when the evidence justifies a challenge.
    if (evidence) {
      const escalation = escalationDecision({ evidence, action, assessmentAction });
      if (escalation.escalate) {
        limitations.push(`Strong triage review recorded: ${escalation.reasons.join("; ")}.`);
        const reviewed = yield* agentWithFallback({
          agent,
          name: "stronger",
          role: "stronger",
          model: resolved.stronger,
          options: {
            project: payload.project,
            interactionMode: "plan",
            runtimeMode,
            timeout: `${timeoutMinutes} minutes`,
            title: `Strong triage review #${payload.issue}`,
            returns: SessionSchema,
            brief: strongerBrief({
              repository: payload.repository,
              issue,
              criteria,
              reasons: escalation.reasons,
              evidence,
              assessment,
            }),
          },
        });
        models.push(...reviewed.attempts);
        if (reviewed.outcome === "failed") {
          limitations.push(
            `The strong triage review was unavailable after ${reviewed.attempts.length} attempt(s): ${reviewed.reason}.`,
          );
        } else {
          const second = normalizeTriageEvidence(reviewed.value);
          const secondAction = strongAction(action, second);
          const reconciled = reconcileStrong({ first: action, second: secondAction });
          if (reconciled.agreed) {
            evidence = second;
            evidenceAction = secondAction;
            action = reconciled.action;
            actionReasons = [...actionReasons, ...reconciled.reasons];
          } else {
            limitations.push(reconciled.reasons.join("; "));
            action = reconciled.action;
            actionReasons = [...actionReasons, ...reconciled.reasons];
            evidenceAction = "inconclusive";
          }
        }
      }
    }

    // The session may name explicit dependencies; they are merged with the
    // native and text-declared ones, and anything no issue proves is dropped.
    const sessionDependencies = evidence
      ? collectDependencies({
          issue: payload.issue,
          blockedBy: context.parent.blockedBy.map((entry) => ({ number: entry.number, state: entry.state })),
          explicit: context.base.requirements.explicitDependencies,
          linked: context.base.linkedIssues.map((entry) => ({ number: entry.number, state: entry.state })),
          evidence: evidence.dependencies,
          knownIssues: context.knownIssues,
        })
      : dependencyResult;
    for (const number of sessionDependencies.unknown) {
      limitations.push(`Dependency #${number} could not be resolved to an issue state.`);
    }

    // Implementation authorization is evidence, never a label.
    const implementationAuthorized =
      (gate.implements && gate.action === "implement") || assessmentAction === "implement";

    // ------------------------------------------------------- evidence and state
    const requirements = resolveRequirementsState({
      action,
      evidence,
      assessment,
      extraction: context.base.requirements.status,
      originalCriteria: criteria,
    });
    const delivery = resolveDeliveryState({
      action,
      evidence,
      assessment,
      mergedPullRequests: mergedPullRequests.map((pr) => pr.number),
    });

    // A route that would authorize implementation is re-checked against the
    // evidence that was actually collected, so an incomplete or contradictory
    // picture can never leave `implement` standing.
    const settled = settleAction({
      action,
      requirements: requirements.state,
      delivery: delivery.state,
      confidence: evidence?.confidence ?? (assessment?.confidence === "low" ? "low" : "medium"),
    });
    if (settled.action !== action) {
      limitations.push(...settled.reasons.map((reason) => `Route adjusted: ${reason}.`));
      action = settled.action;
      actionReasons = [...actionReasons, ...settled.reasons];
    }
    const authorizedNow = implementationAuthorized && action === "implement";

    let residual: TriageResidual | null = null;
    if (action === "partially-delivered") {
      const candidate = evidence?.residual ?? stored?.residual ?? null;
      if (candidate) {
        const validation = validateResidual(candidate, {
          originalCriteria: criteria,
          mergedPullRequests: mergedPullRequests.map((pr) => pr.number),
        });
        if (validation.ok) {
          residual = candidate;
        } else {
          limitations.push(...validation.errors.map((error) => `Residual rejected: ${error}.`));
        }
      } else if (assessmentAction === "partially-delivered") {
        const derived = residualFromAssessment(assessment, {
          originalCriteria: criteria,
          deliveredBy: mergedPullRequests.map((pr) => pr.number),
          issueNumber: payload.issue,
        });
        if (derived) residual = derived;
      }
      if (!residual) {
        limitations.push(
          "The issue is partially delivered, but no traceable residual obligation was established; no sub-issue will be created.",
        );
      }
    }


    const evidenceItems = collectEvidence({
      assessment,
      pullRequests: context.base.pullRequests.map((pr) => ({
        number: pr.number,
        title: pr.title,
        state: pr.state,
        mergedAt: pr.mergedAt,
      })),
      evidence,
    });
    const humanDecisions = humanDecisionsFrom({ evidence, assessment, action });
    const blockers = blockersFrom({
      gate,
      assessment,
      evidence,
      action,
      dependencies: sessionDependencies.dependencies,
      hasResidual: residual !== null,
    });

    const rationale = [
      ...actionReasons,
      ...requirements.reasons,
      ...delivery.reasons,
      ...(evidence ? [evidence.rationale] : []),
    ]
      .filter(Boolean)
      .join("; ");

    const plan = planTriagePublication({
      repository: payload.repository,
      issue: payload.issue,
      issueTitle: issue.title,
      issueUrl: issue.url,
      issueLabels: context.base.labels,
      mode,
      authorized: payload.publication?.authorize === true,
      action,
      requirements: requirements.state,
      delivery: delivery.state,
      confidence: evidence?.confidence ?? (assessment?.confidence === "low" ? "low" : "medium"),
      implementationAuthorized: authorizedNow,
      residual,
      createResidualIssue: payload.publication?.createResidualIssue === true,
      dependencies: sessionDependencies.dependencies,
      existingBlockedBy: context.parent.blockedBy.map((entry) => entry.number),
      repositoryLabels: context.repoLabels.length > 0 ? context.repoLabels : [],
      originalCriteria: criteria,
      mergedPullRequests,
      inheritLabels: payload.publication?.inheritLabels,
      nativeSubIssues: context.capabilities.subIssues,
      rationale,
      mapping,
    });
    limitations.push(...plan.errors.map((error) => `Publication plan rejected: ${error}.`));
    blockers.push(...plan.blockers);

    // The decision is persisted in BOTH modes before any mutation. It records a
    // preview until publication is actually verified: triageAuthorization reads
    // record.mode, so a run whose changes are not in place must not authorize
    // implementation. An unauthorized `publish` request is a preview too.
    if (mode === "publish" && effectiveMode !== "publish") {
      limitations.push(
        "Publication was requested but not authorized; this run recorded a preview and changed nothing.",
      );
    }
    const record = triageRecordFrom({
      action,
      requirements: requirements.state,
      delivery: delivery.state,
      baseSha: context.base.baseSha,
      issueRevision: context.base.issueRevision,
      assessedAt: clock.assessedAt,
      mode: "preview",
      residual,
    });
    yield* step(
      "record",
      { returns: TriageRecordSchema },
      Effect.gen(function* () {
        const entry = store.entry(triageKey(payload.repository, payload.issue), TriageRecordSchema);
        yield* entry.set(record);
        return record;
      }),
    );

    // ---------------------------------------------------------- publication
    const applied: Array<{ kind: "label" | "sub-issue" | "blocked-by"; detail: string; number?: number; url?: string }> = [];
    const publish = plan.publish;
    let verified = true;

    if (publish) {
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
            const leaseOutcome = existing ? leaseDecision(existing, run.id, now).decision : "acquired";
            if (leaseOutcome === "held" || leaseOutcome === "expired-manual") return existing;
            return {
              runId: run.id,
              owner: `issue-triage/${normalizeRepository(payload.repository)}#${payload.issue}`,
              acquiredAt: existing?.runId === run.id ? existing.acquiredAt : at,
              heartbeatAt: at,
              leaseUntil: new Date(now + leaseMinutes * 60_000).toISOString(),
            };
          });
          const value = Option.getOrUndefined(result);
          const acquired = value?.runId === run.id;
          const expired = Boolean(
            value &&
              value.runId !== run.id &&
              leaseDecision(value as any, run.id, now).decision === "expired-manual",
          );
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
          ...makeFailure(payload, lease.reason, clock.assessedAt, context, {
            models,
            blockers: [`lease-held-by:${lease.holder}`],
          }),
          action,
          routing: {
            kind: decision.routing.kind,
            outcome: decision.routing.outcome,
            reason: lease.reason,
            excluded: decision.routing.excluded,
          },
          requirements: requirements.state,
          delivery: delivery.state,
          dependencies: sessionDependencies.dependencies,
          evidence: evidenceItems,
          residual,
          assessment: assessmentView(assessmentSource, assessment, assessmentFreshNow),
          proposedChanges: changeViews(plan.proposed),
          snapshot: {
            baseSha: context.base.baseSha,
            issueRevision: context.base.issueRevision,
            assessedAt: clock.assessedAt,
          },
          fresh: true,
          humanDecisions,
          nextAction: lease.expired
            ? "Release the stale lease with `t3 workflow store delete` and run triage again."
            : "Wait for the owning run to finish, or inspect it with `t3 workflow show`.",
        };
      }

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
          ...makeFailure(
            payload,
            `The issue changed during triage: ${preflight.reasons.join("; ")}`,
            clock.assessedAt,
            context,
            { models },
          ),
          action,
          requirements: requirements.state,
          delivery: delivery.state,
          dependencies: sessionDependencies.dependencies,
          evidence: evidenceItems,
          residual,
          assessment: assessmentView(assessmentSource, assessment, assessmentFreshNow),
          proposedChanges: changeViews(plan.proposed),
          humanDecisions,
          snapshot: {
            baseSha: context.base.baseSha,
            issueRevision: context.base.issueRevision,
            assessedAt: clock.assessedAt,
          },
          fresh: false,
          nextAction: "Re-run triage against the current issue revision.",
        };
      }

      const labelChanges = plan.applicable.filter((change) => change.kind === "label");
      if (labelChanges.length > 0) {
        const labels = labelChanges.map((change) => String(change.label));
        const appliedLabels = yield* step(
          "apply-labels",
          {
            returns: Schema.Struct({
              ok: Schema.Boolean,
              applied: Schema.Array(Schema.String),
              error: Schema.optional(Schema.String),
            }),
          },
          io(() => addLabels(payload.repository, payload.issue, labels)),
        );
        for (const label of appliedLabels.applied) {
          applied.push({ kind: "label", detail: label });
        }
        if (!appliedLabels.ok) {
          limitations.push(`Applying labels failed: ${appliedLabels.error ?? "unknown error"}.`);
        }
      }

      const residualChange = plan.applicable.find((change) => change.kind === "sub-issue");
      const repositoryLabels = context.repoLabels.length > 0 ? context.repoLabels : [];
      if (residualChange && residual) {
        const slug = String(residualChange.slug);
        const intentId = String(residualChange.intentId);
        const title = String(residualChange.title);
        const body = String(residualChange.body);

        // Persist the intent BEFORE creating: it is the only durable signal that
        // an attempt may exist after a crash between create and record.
        yield* step(
          "residual-intent",
          { returns: Schema.Void },
          Effect.gen(function* () {
            const entry = store.entry(residualRecordKey(payload.repository, payload.issue, slug), ResidualRecord);
            yield* entry.set({
              phase: "intent",
              intentId,
              slug,
              title,
              bodySha: bodyFingerprint(body),
              number: null,
              url: "",
              nodeId: null,
              parentNumber: payload.issue,
              runId: run.id,
              updatedAt: new Date().toISOString(),
            });
          }),
        );

        const residualOutcome = yield* step(
          "residual-publish",
          {
            returns: Schema.Struct({
              ok: Schema.Boolean,
              number: Schema.NullOr(Schema.Number),
              url: Schema.String,
              created: Schema.Boolean,
              reused: Schema.Boolean,
              recovered: Schema.Boolean,
              linked: Schema.Boolean,
              errors: Schema.Array(Schema.String),
            }),
          },
          Effect.gen(function* () {
            const recordEntry = store.entry(
              residualRecordKey(payload.repository, payload.issue, slug),
              ResidualRecord,
            );
            const persisted = Option.getOrUndefined(yield* recordEntry.get);
            const errors: string[] = [];
            let number: number | null = null;
            let url = "";
            let nodeId: string | null = null;
            let created = false;
            let reused = false;
            let recovered = false;
            const now = () => new Date().toISOString();

            if (persisted && persisted.intentId !== intentId) {
              throw new Error(
                `stored residual record belongs to intent ${persisted.intentId}, not ${intentId}`,
              );
            }
            if (persisted?.phase === "created" && persisted.number) {
              number = persisted.number;
              url = persisted.url;
              nodeId = persisted.nodeId;
              reused = true;
            }

            // Repository lookup before any create. Two matches are ambiguous and
            // stop publication instead of producing a duplicate.
            const lookup = yield* io(() => readResidualCandidates(payload.repository, 2));
            if (!lookup.ok) throw new Error(`residual lookup failed: ${lookup.error ?? "unknown error"}`);
            const matched = matchResidualCandidates(lookup.candidates, {
              parent: payload.issue,
              slug,
              intentId,
              title,
            });
            if (matched.ambiguous) throw new Error(matched.error ?? "ambiguous residual match");
            if (matched.found && !number) {
              number = matched.found.number;
              url = matched.found.url;
              nodeId = matched.found.nodeId;
              reused = true;
              recovered = matched.found.number !== persisted?.number;
            }

            if (number) {
              const state = yield* io(() => readIssueState(payload.repository, number as number));
              if (state === null) {
                throw new Error(`could not verify the state of residual #${number}; refusing to continue`);
              }
              if (state.toUpperCase() !== "OPEN") {
                throw new Error(`residual #${number} is ${state}; refusing to reuse closed work`);
              }
              if (!nodeId) nodeId = yield* io(() => issueNodeId(payload.repository, number as number));
              if (!nodeId) throw new Error(`residual #${number} node id unavailable`);
            } else {
              const recovery = residualRecoveryDecision({
                phase: persisted?.phase ?? null,
                remoteFound: Boolean(matched.found),
                nativeChildFound: false,
                ambiguous: false,
              });
              if (recovery === "stop") {
                throw new Error(
                  `a previous attempt for residual ${slug} may have created an issue (intent ${intentId}), but no matching issue was found; refusing to create a duplicate`,
                );
              }
              const computedLabels = plan.residualLabels;
              const createdIssue = yield* io(() =>
                createIssue({
                  repository: payload.repository,
                  title,
                  body,
                  labels: computedLabels,
                  availableLabels: repositoryLabels,
                  milestone: null,
                }),
              );
              if (!createdIssue.ok || !createdIssue.number || !createdIssue.nodeId) {
                yield* recordEntry.update((current) => {
                  const value = Option.getOrUndefined(current);
                  return value ? { ...value, phase: "unresolved" as const, updatedAt: now() } : value;
                });
                const reconciled = yield* io(() => readResidualCandidates(payload.repository, 2));
                const again = reconciled.ok
                  ? matchResidualCandidates(reconciled.candidates, {
                      parent: payload.issue,
                      slug,
                      intentId,
                      title,
                    })
                  : null;
                if (again?.found) {
                  number = again.found.number;
                  url = again.found.url;
                  nodeId = again.found.nodeId;
                  reused = true;
                  recovered = true;
                } else {
                  throw new Error(
                    `creation outcome for residual ${slug} is ambiguous; intent ${intentId} is persisted and no matching issue was found. Refusing to retry.`,
                  );
                }
              } else {
                number = createdIssue.number;
                url = createdIssue.url;
                nodeId = createdIssue.nodeId;
                created = true;
              }
            }

            if (!nodeId) throw new Error(`residual #${number} node id unavailable`);
            if (!created) {
              yield* recordEntry.set({
                phase: "created",
                intentId,
                slug,
                title,
                bodySha: "recovered",
                number,
                url,
                nodeId,
                parentNumber: payload.issue,
                runId: run.id,
                updatedAt: now(),
              });
            } else {
              yield* recordEntry.set({
                phase: "created",
                intentId,
                slug,
                title,
                bodySha: bodyFingerprint(body),
                number,
                url,
                nodeId,
                parentNumber: payload.issue,
                runId: run.id,
                updatedAt: now(),
              });
            }

            // Preserve the hierarchy: the residual is a native sub-issue of the
            // ORIGINAL parent, never a standalone ticket.
            const alreadyChild = preflight.parent.children.some((child) => child.number === number);
            const linked = yield* io(() =>
              linkSubIssue({
                repository: payload.repository,
                parentNodeId: preflight.parent.nodeId,
                childNodeId: nodeId as string,
                alreadyChild,
              }),
            );
            if (!linked.ok) {
              errors.push(`linking residual #${number} to the parent failed: ${linked.error ?? "unknown error"}`);
            }

            return {
              ok: errors.length === 0,
              number,
              url,
              created,
              reused,
              recovered,
              linked: linked.ok,
              errors,
            };
          }),
        );

        if (residualOutcome.number) {
          applied.push({
            kind: "sub-issue",
            detail: `#${residualOutcome.number} ${residual.title}`,
            number: residualOutcome.number,
            url: residualOutcome.url,
          });
        }
        if (!residualOutcome.ok) {
          verified = false;
          limitations.push(`Residual publication failed: ${residualOutcome.errors.join("; ")}`);
        }
      }

      const blockChanges = plan.applicable.filter((change) => change.kind === "blocked-by");
      if (blockChanges.length > 0) {
        const blocks = yield* step(
          "apply-blocked-by",
          {
            returns: Schema.Struct({
              ok: Schema.Boolean,
              applied: Schema.Array(Schema.Number),
              errors: Schema.Array(Schema.String),
            }),
          },
          Effect.gen(function* () {
            const appliedNumbers: number[] = [];
            const errors: string[] = [];
            const issueNode = yield* io(() => issueNodeId(payload.repository, payload.issue));
            if (!issueNode) return { ok: false, applied: [], errors: ["the issue node id is unavailable"] };
            for (const change of blockChanges) {
              const blocker = Number(change.issue);
              const blockerNode = yield* io(() => issueNodeId(payload.repository, blocker));
              if (!blockerNode) {
                errors.push(`blocker #${blocker} node id unavailable`);
                continue;
              }
              const result = yield* io(() =>
                addBlockedBy({ issueNodeId: issueNode, blockingNodeId: blockerNode }),
              );
              if (result.ok) appliedNumbers.push(blocker);
              else errors.push(`blocked-by #${blocker} failed: ${result.error ?? "unknown error"}`);
            }
            return { ok: errors.length === 0, applied: appliedNumbers, errors };
          }),
        );
        for (const number of blocks.applied) {
          applied.push({ kind: "blocked-by", detail: `#${payload.issue} blocked-by #${number}`, number });
        }
        if (!blocks.ok) {
          verified = false;
          limitations.push(...blocks.errors);
        }
      }

      const expectedChildren = applied
        .filter((change) => change.kind === "sub-issue" && typeof change.number === "number")
        .map((change) => change.number as number);
      if (expectedChildren.length > 0) {
        const verification = yield* step(
          "verify",
          {
            returns: Schema.Struct({
              ok: Schema.Boolean,
              missingChildren: Schema.Array(Schema.Number),
              error: Schema.optional(Schema.String),
            }),
          },
          io(async () => {
            const result = await verifyRelationships({
              repository: payload.repository,
              issue: payload.issue,
              expectedChildren,
              expectedBlocks: [],
            });
            return {
              ok: result.ok,
              missingChildren: result.missingChildren,
              error: result.error,
            };
          }),
        );
        if (!verification.ok) {
          verified = false;
          limitations.push(
            verification.error ??
              `Native hierarchy verification found missing children: ${verification.missingChildren.join(", ")}.`,
          );
        }
      }
    }

    const publishing = publish && verified;

    // Only a publish whose changes are verified may promote the record from
    // preview to publish, which is the only state triageAuthorization accepts.
    const published = publishing ? yield* step(
      "record-published",
      { returns: TriageRecordSchema },
      Effect.gen(function* () {
        const entry = store.entry(triageKey(payload.repository, payload.issue), TriageRecordSchema);
        const promoted = { ...record, mode: "publish" as const };
        yield* entry.set(promoted);
        return promoted;
      }),
    ) : null;
    if (effectiveMode === "publish" && !publishing) {
      limitations.push("Publication did not complete and was not verified; the record stays a preview.");
    }

    return {
      repository: payload.repository,
      issue: payload.issue,
      issueUrl: issue.url,
      action,
      mode: published?.mode ?? "preview",
      routing: {
        kind: decision.routing.kind,
        outcome: decision.routing.outcome,
        reason: [decision.routing.reason, ...actionReasons].filter(Boolean).join("; "),
        excluded: decision.routing.excluded,
      },
      requirements: requirements.state,
      delivery: delivery.state,
      dependencies: dependencyViews(sessionDependencies.dependencies),
      evidence: evidenceItems,
      residual,
      assessment: assessmentView(assessmentSource, assessment, assessmentFreshNow),
      proposedChanges: changeViews(plan.proposed),
      appliedChanges: applied,
      humanDecisions,
      blockers,
      snapshot: {
        baseSha: context.base.baseSha,
        issueRevision: context.base.issueRevision,
        assessedAt: clock.assessedAt,
      },
      fresh: true,
      models,
      limitations: [
        ...limitations,
        ...(context.parent.childrenTruncated
          ? ["The issue has more than 100 sub-issues; only the first 100 were inspected."]
          : []),
        ...(plan.skippedLabels.length > 0
          ? [`Labels that do not exist in the repository were skipped: ${plan.skippedLabels.join(", ")}.`]
          : []),
        ...(publishing ? [] : publish ? ["Publication was not verified; appliedChanges lists only what succeeded."] : []),
      ],
      nextAction: nextActionFor(action, published?.mode ?? "preview", Boolean(residual)),
    };
  }),
);

export default issueTriageWorkflow;
