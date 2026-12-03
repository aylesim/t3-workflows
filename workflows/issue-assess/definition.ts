// issue-assess — read-only assessment of whether a GitHub issue is ready for
// implementation by an inexpensive coding model. It never writes to GitHub,
// the repository, labels, branches or pull requests.

import {
  DEFAULT_LABELS,
  deriveDimensions,
  effectiveCompletion,
  explorationExhausted,
  outcomeFromDimensions,
  extractRequirements,
  isAssessmentStale,
  routeLabels,
  type Outcome,
} from "./assess-v9.ts";
import { gatherContext } from "./context-v9.ts";
import {
  configuredModelEntries,
  modelEntrySchema,
  modelSchema,
  resolveWorkflowModels,
} from "../models/config.ts";
import { agentWithFallback } from "../models/agent.ts";

const { workflow, step, agent, title, tags, subject, runs } = T3;

const Model = modelSchema();
const ModelEntry = modelEntrySchema();

const LabelMapping = Schema.Struct({
  needsTriage: Schema.optional(Schema.Array(Schema.String)),
  needsInfo: Schema.optional(Schema.Array(Schema.String)),
  readyForAgent: Schema.optional(Schema.Array(Schema.String)),
  readyForHuman: Schema.optional(Schema.Array(Schema.String)),
  wontfix: Schema.optional(Schema.Array(Schema.String)),
  wayfinderPrefix: Schema.optional(Schema.String),
  extra: Schema.optional(Schema.Record(Schema.String, Schema.String)),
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

export const Payload = Schema.Struct({
  project: Schema.String,
  repository: Schema.String,
  issue: Schema.Number,
  baseBranch: Schema.optional(Schema.String),
  models: Schema.optional(
    Schema.Struct({
      assessment: Schema.optional(Model),
      stronger: Schema.optional(Model),
    }),
  ),
  labels: Schema.optional(LabelMapping),
  docs: Schema.optional(DocsConventions),
  maxLinkedIssues: Schema.optional(Schema.Number),
  maxComments: Schema.optional(Schema.Number),
  /** Run ids a composing workflow excludes from its own active-run check. */
  ignoreRuns: Schema.optional(Schema.Array(Schema.String)),
  /** Pull requests owned by the caller's own implementation; not foreign work. */
  ignorePullRequests: Schema.optional(Schema.Array(Schema.Number)),
  requirements: Schema.optional(
    Schema.Struct({ acceptanceHeadings: Schema.optional(Schema.Array(Schema.String)) }),
  ),
  exploration: Schema.optional(
    Schema.Struct({
      timeoutMinutes: Schema.optional(Schema.Number),
      advisoryToolCalls: Schema.optional(Schema.Number),
    }),
  ),
  agent: Schema.optional(
    Schema.Struct({
      timeout: Schema.optional(Schema.String),
      runtimeMode: Schema.optional(
        Schema.Literals(["full-access", "auto", "auto-accept-edits", "approval-required"]),
      ),
    }),
  ),
});

const OutcomeSchema = Schema.Literals([
  "ready",
  "needs-decomposition",
  "already-implemented",
  "partially-implemented",
  "superseded",
  "blocked-dependency",
  "needs-info",
  "needs-triage",
  "requires-human",
  "already-in-progress",
  "not-implementation-issue",
  "assessment-inconclusive",
]);

const LinkedIssueSchema = Schema.Struct({
  number: Schema.Number,
  title: Schema.String,
  state: Schema.String,
  url: Schema.String,
  relation: Schema.Literals(["parent", "spec", "sub-issue", "dependency", "reference"]),
  labels: Schema.Array(Schema.String),
});

const PullRequestSchema = Schema.Struct({
  number: Schema.Number,
  title: Schema.String,
  state: Schema.String,
  url: Schema.String,
  isDraft: Schema.Boolean,
  mergedAt: Schema.NullOr(Schema.String),
});

const DocSchema = Schema.Struct({
  ref: Schema.String,
  kind: Schema.Literals(["instructions", "context", "glossary", "adr", "product", "readme"]),
  authority: Schema.Literals(["accepted", "historical", "unknown"]),
  why: Schema.String,
  excerpt: Schema.String,
});

const RequirementsSchema = Schema.Struct({
  original: Schema.String,
  acceptanceCriteria: Schema.Array(Schema.String),
  explicitDependencies: Schema.Array(Schema.Number),
  explicitParent: Schema.NullOr(Schema.Number),
  explicitSpec: Schema.NullOr(Schema.Number),
  status: Schema.Literals(["complete", "partial", "none"]),
  headingsFound: Schema.Array(Schema.String),
  limitation: Schema.NullOr(Schema.String),
});

const IssueSchema = Schema.Struct({
  number: Schema.Number,
  title: Schema.String,
  body: Schema.String,
  state: Schema.String,
  url: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  author: Schema.NullOr(Schema.String),
  labels: Schema.Array(Schema.String),
  comments: Schema.Array(
    Schema.Struct({ body: Schema.String, author: Schema.NullOr(Schema.String), createdAt: Schema.String }),
  ),
});

const ContextSchema = Schema.Struct({
  ok: Schema.Boolean,
  error: Schema.optional(Schema.String),
  repository: Schema.String,
  issueNumber: Schema.Number,
  issue: Schema.NullOr(IssueSchema),
  baseBranch: Schema.String,
  baseSha: Schema.String,
  issueRevision: Schema.String,
  requirements: RequirementsSchema,
  labels: Schema.Array(Schema.String),
  linkedIssues: Schema.Array(LinkedIssueSchema),
  pullRequests: Schema.Array(PullRequestSchema),
  docs: Schema.Array(DocSchema),
  contextChars: Schema.Number,
  links: Schema.Array(Schema.String),
});

const CompletionSchema = Schema.Struct({
  criteria: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      requirement: Schema.String,
      status: Schema.Literals(["verified", "partially-verified", "unverified", "contradicted"]),
      evidence: Schema.Array(Schema.String),
      authorization: Schema.Literals(["not-needed", "explicit", "missing"]),
      note: Schema.String,
    }),
  ),
  overall: Schema.Literals(["complete", "partial", "unverified", "contradicted"]),
  authorizationEvidence: Schema.Array(Schema.String),
})

const AssessmentOutput = Schema.Struct({
  relevance: Schema.Struct({
    status: Schema.Literals(["necessary", "already-implemented", "partially-implemented", "superseded", "unclear"]),
    evidence: Schema.Array(Schema.String),
    rationale: Schema.String,
  }),
  requirements: Schema.Struct({
    sufficient: Schema.Boolean,
    acceptanceCriteria: Schema.Array(Schema.String),
    ambiguities: Schema.Array(Schema.String),
    contradictions: Schema.Array(Schema.String),
    missingDecisions: Schema.Array(Schema.String),
  }),
  dependencies: Schema.Struct({
    confirmed: Schema.Array(Schema.Struct({ issue: Schema.Number, reason: Schema.String })),
    potentialConflicts: Schema.Array(Schema.String),
    affectedAreas: Schema.Array(Schema.String),
  }),
  granularity: Schema.Struct({
    size: Schema.Literals(["small", "medium", "large", "oversized"]),
    rationale: Schema.String,
    behaviors: Schema.Array(Schema.String),
    decompositionRecommended: Schema.Boolean,
    boundaries: Schema.Array(Schema.String),
    singleUnitJustification: Schema.String,
    slices: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        title: Schema.String,
        requirementsCovered: Schema.Array(Schema.String),
        dependencies: Schema.Array(Schema.String),
        externalBlockers: Schema.Array(Schema.String),
        humanAuthorization: Schema.Array(Schema.String),
        independentlyImplementable: Schema.Boolean,
      }),
    ),
  }),
  completion: CompletionSchema,
  exploration: Schema.Struct({ toolCallsReported: Schema.Number, stoppedReason: Schema.String }),
  verification: Schema.Struct({
    feasible: Schema.Literals(["yes", "no", "unknown"]),
    remoteCi: Schema.String,
    constraints: Schema.Array(Schema.String),
  }),
  evidence: Schema.Struct({
    implementation: Schema.Array(Schema.String),
    tests: Schema.Array(Schema.String),
    docs: Schema.Array(Schema.String),
  }),
  sources: Schema.Array(Schema.Struct({ ref: Schema.String, why: Schema.String })),
  unresolvedQuestions: Schema.Array(Schema.String),
  confidence: Schema.Literals(["low", "medium", "high"]),
  recommendedOutcome: OutcomeSchema,
  nextAction: Schema.String,
});

const RoutingSchema = Schema.Struct({
  kind: Schema.Literals([
    "wayfinder",
    "wontfix",
    "needs-triage",
    "needs-info",
    "ready-for-human",
    "ready-for-agent",
    "unlabelled",
  ]),
  outcome: OutcomeSchema,
  reason: Schema.String,
  excluded: Schema.Boolean,
});

const DimensionsSchema = Schema.Struct({
  relevance: Schema.Struct({
    status: Schema.Literals(["necessary", "partially-implemented", "implemented", "superseded", "uncertain"]),
    rationale: Schema.String,
  }),
  requirements: Schema.Struct({
    status: Schema.Literals(["sufficient", "ambiguous", "contradictory", "requires-human-decision"]),
    rationale: Schema.String,
  }),
  granularity: Schema.Struct({
    status: Schema.Literals(["appropriate", "large", "oversized"]),
    rationale: Schema.String,
    singleUnitJustification: Schema.NullOr(Schema.String),
  }),
  dependencies: Schema.Struct({
    status: Schema.Literals(["satisfied", "partially-blocked", "blocked"]),
    blockedBy: Schema.Array(Schema.Number),
    rationale: Schema.String,
  }),
  decomposition: Schema.Struct({
    recommended: Schema.Boolean,
    rationale: Schema.String,
    slices: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        title: Schema.String,
        requirementsCovered: Schema.Array(Schema.String),
        dependencies: Schema.Array(Schema.String),
        externalBlockers: Schema.Array(Schema.String),
        humanAuthorization: Schema.Array(Schema.String),
        independentlyImplementable: Schema.Boolean,
      }),
    ),
  }),
  execution: Schema.Struct({
    eligibility: Schema.Literals(["actionable", "blocked", "requires-external-intervention"]),
    blockers: Schema.Array(Schema.String),
    rationale: Schema.String,
  }),
});

export const ResultSchema = Schema.Struct({
  repository: Schema.String,
  issueNumber: Schema.Number,
  issueUrl: Schema.String,
  title: Schema.String,
  issueState: Schema.String,
  labels: Schema.Array(Schema.String),
  assessedAt: Schema.String,
  baseBranch: Schema.String,
  baseSha: Schema.String,
  issueUpdatedAt: Schema.String,
  issueRevision: Schema.String,
  routing: RoutingSchema,
  outcome: OutcomeSchema,
  rationale: Schema.String,
  confidence: Schema.Literals(["low", "medium", "high"]),
  requirements: Schema.Struct({
    original: Schema.String,
    acceptanceCriteria: Schema.Array(Schema.String),
    interpretedAcceptanceCriteria: Schema.Array(Schema.String),
    extractionStatus: Schema.Literals(["complete", "partial", "none"]),
    extractionLimitation: Schema.NullOr(Schema.String),
    ambiguities: Schema.Array(Schema.String),
    contradictions: Schema.Array(Schema.String),
    missingDecisions: Schema.Array(Schema.String),
  }),
  observed: Schema.Struct({
    linkedIssues: Schema.Array(LinkedIssueSchema),
    pullRequests: Schema.Array(PullRequestSchema),
    activeRuns: Schema.Array(
      Schema.Struct({ id: Schema.String, workflow: Schema.String, status: Schema.String, title: Schema.String }),
    ),
    sources: Schema.Array(DocSchema),
    confirmedDependencies: Schema.Array(LinkedIssueSchema),
    potentialConflicts: Schema.Array(Schema.String),
  }),
  assessment: Schema.NullOr(AssessmentOutput),
  completion: Schema.NullOr(CompletionSchema),
  dimensions: DimensionsSchema,
  exploration: Schema.Struct({
    timeoutMinutes: Schema.Number,
    advisoryToolCalls: Schema.Number,
    elapsedMs: Schema.Number,
    toolCallsReported: Schema.NullOr(Schema.Number),
    exhausted: Schema.Boolean,
  }),
  complexity: Schema.Struct({
    size: Schema.Literals(["small", "medium", "large", "oversized", "unknown"]),
    rationale: Schema.String,
    behaviors: Schema.Array(Schema.String),
  }),
  decomposition: Schema.Struct({ recommended: Schema.Boolean, boundaries: Schema.Array(Schema.String) }),
  verification: Schema.Struct({
    feasible: Schema.Literals(["yes", "no", "unknown"]),
    remoteCi: Schema.String,
    constraints: Schema.Array(Schema.String),
  }),
  nextAction: Schema.String,
  strongerReview: Schema.NullOr(
    Schema.Struct({
      used: Schema.Boolean,
      available: Schema.Boolean,
      outcome: Schema.NullOr(Schema.String),
      notes: Schema.String,
    }),
  ),
  models: Schema.Array(ModelEntry),
  limitations: Schema.Array(Schema.String),
  unresolvedQuestions: Schema.Array(Schema.String),
  staleness: Schema.Struct({
    assessedBaseSha: Schema.String,
    assessedIssueUpdatedAt: Schema.String,
    note: Schema.String,
  }),
  sourceLinks: Schema.Array(Schema.String),
});

function io<A>(fn: (signal: AbortSignal) => Promise<A>) {
  return Effect.tryPromise({ try: fn, catch: (error: unknown) => String(error) });
}

function modelLabel(model: { instanceId: string; model: string }): string {
  return `${model.instanceId}/${model.model}`;
}

function numberInRange(value: number | undefined, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(max, Math.max(min, value))
    : fallback;
}

function timeoutMinutes(value: string | undefined, fallback: number): number {
  const match = value?.match(/(\d+)/);
  return match ? numberInRange(Number(match[1]), fallback, 1, 60) : fallback;
}

function assessmentBrief(input: {
  repository: string;
  issue: any;
  context: any;
  acceptance: string[];
  docs: any[];
  linked: any[];
  pullRequests: any[];
  advisoryToolCalls: number;
}): string {
  return [
    "You are the ASSESSMENT step of a read-only issue-assessment workflow.",
    "Do not modify the repository, GitHub issues, labels, branches or pull requests. Do not run the project's test suite or any build/lint/typecheck command.",
    "Read and search the repository as needed. Use the provided context as evidence, not as a substitute for the original sources.",
    "",
    `Repository: ${input.repository}`,
    `Issue: #${input.issue.number} — ${input.issue.title}`,
    `State: ${input.issue.state}`,
    `Labels: ${input.issue.labels.join(", ") || "(none)"}`,
    `Assessed base: ${input.context.baseBranch}@${input.context.baseSha}`,
    "",
    "## Original issue body (requirements)",
    input.issue.body.slice(0, 8_000),
    "",
    "## Deterministically extracted acceptance candidates",
    input.acceptance.length ? input.acceptance.map((line) => `- ${line}`).join("\n") : "(none extracted)",
    "",
    "## Relevant issue comments",
    (input.issue.comments ?? []).slice(-8).map((comment: any) => `### ${comment.author ?? "unknown"}\n${String(comment.body ?? "").slice(0, 2000)}`).join("\n\n") || "(none)",
    "",
    "## Selected documentation sources",
    input.docs.map((doc) => `### ${doc.ref} (${doc.kind}, ${doc.authority})\n${doc.excerpt}`).join("\n\n").slice(0, 24_000) || "(none)",
    "",
    "## Linked issues",
    input.linked.map((item) => `#${item.number} [${item.relation}, ${item.state}] ${item.title} — ${item.url}`).join("\n") || "(none)",
    "",
    "## Existing pull requests",
    input.pullRequests.map((pr) => `#${pr.number} [${pr.state}${pr.mergedAt ? ", merged" : ""}] ${pr.title} — ${pr.url}`).join("\n") || "(none)",
    "",
    "## Required assessment",
    "Assess relevance, requirements, dependencies, granularity and verification feasibility. Use concrete repository evidence and cite paths or source references.",
    "Set requirements.sufficient to true only when implementation can proceed without a human product decision. Every entry you put in requirements.ambiguities or requirements.missingDecisions is treated as blocking and prevents readiness, so list only genuine blockers there. Put optional, non-blocking or out-of-scope-for-now questions in unresolvedQuestions instead; that field never blocks readiness. A blocking ambiguity or missing decision and sufficient: true are contradictory: if a human must decide before implementation, set sufficient to false and record it in missingDecisions.",
    "Do not declare the issue implemented merely because related code or tests exist. Do not invent product requirements or override accepted decisions. Distinguish observed facts from judgments.",
    "A ready recommendation must mean one fresh inexpensive coding session can implement, test and review a coherent vertical slice.",
    "If decomposition is recommended, give structured slices with sequencing but do not create sub-issues.",
    `Exploration budget: target at most ${input.advisoryToolCalls} tool calls and stop when the evidence is sufficient. Work is read-only; do not repeat an inspection already captured. If the budget is reached, preserve the unresolved uncertainty in your result.`,
    "For every original acceptance criterion, report verified / partially-verified / unverified / contradicted with concrete evidence. A merged PR, green CI result or an implementer-authored documentation change is not proof of complete implementation. An alternative verification mechanism is not authorization to reduce the promised behaviour; if behaviour changed materially, require explicit authorization evidence.",
    "For a large or oversized issue that you recommend as one unit, provide a concrete singleUnitJustification. Otherwise recommend slices with requirementsCovered, dependencies, externalBlockers, humanAuthorization and independentlyImplementable.",
    "Fill completion.criteria once per original acceptance criterion. Use verified / partially-verified / unverified / contradicted and include concrete evidence. Fill completion.authorizationEvidence only when a material behaviour change was explicitly authorized; implementer-written docs are not authorization.",
    "Fill exploration.toolCallsReported (an honest estimate) and exploration.stoppedReason; use 'budget-exhausted' if you stop because of the exploration budget.",
    "Return the structured result. Leave ambiguity explicit rather than manufacturing certainty.",
  ].join("\n");
}

function strongerBrief(input: {
  repository: string;
  issue: any;
  acceptance: string[];
  docs: any[];
  linked: any[];
  pullRequests: any[];
  initial: any;
}): string {
  return [
    "You are the independent STRONGER review of a read-only issue assessment.",
    "Do not modify the repository or GitHub, and do not run project checks.",
    "The initial assessment below is a hypothesis, not a conclusion. Check it against the original requirements and sources, and challenge it where warranted.",
    "",
    `Repository: ${input.repository}`,
    `Issue: #${input.issue.number} — ${input.issue.title}`,
    "",
    "## Original requirements",
    input.issue.body.slice(0, 8_000),
    "",
    "## Acceptance candidates",
    input.acceptance.map((line) => `- ${line}`).join("\n") || "(none)",
    "",
    "## Relevant issue comments",
    (input.issue.comments ?? []).slice(-8).map((comment: any) => `### ${comment.author ?? "unknown"}\n${String(comment.body ?? "").slice(0, 2000)}`).join("\n\n") || "(none)",
    "",
    "## Sources",
    input.docs.map((doc) => `### ${doc.ref} (${doc.kind}, ${doc.authority})\n${doc.excerpt}`).join("\n\n").slice(0, 20_000) || "(none)",
    "",
    "## Linked issues",
    input.linked.map((item) => `#${item.number} [${item.relation}, ${item.state}] ${item.title}`).join("\n") || "(none)",
    "",
    "## Existing pull requests",
    input.pullRequests.map((pr) => `#${pr.number} ${pr.state} ${pr.title}`).join("\n") || "(none)",
    "",
    "## Initial assessment (challenge it)",
    JSON.stringify(input.initial, null, 2).slice(0, 16_000),
    "",
    "Return the same structured assessment schema. State disagreements and unresolved uncertainty explicitly.",
  ].join("\n");
}

export type ReadinessRules = "legacy" | "current";

export const bodyFor = (ignoreAnalysisRuns: boolean, readinessRules: ReadinessRules, labelIndependent = false) =>
  Effect.fn(function* (payload, run) {
    yield* title(`Assess issue #${payload.issue}: ${payload.repository}`);
    yield* tags(["issue-assess"]);
    yield* subject(`https://github.com/${payload.repository}/issues/${payload.issue}`);

    const resolved = yield* step("models", {
      returns: Schema.Struct({ assessment: Model, stronger: Model }),
    }, Effect.try({
      try: () => resolveWorkflowModels({
        workflow: "issue-assess",
        overrides: payload.models,
      }),
      catch: (error) => String(error),
    }));

    const clock = yield* step("clock", { returns: Schema.Struct({ assessedAt: Schema.String }) }, Effect.sync(() => ({
      assessedAt: new Date().toISOString(),
    })));

    const context = yield* step("context", { returns: ContextSchema }, io(() =>
      gatherContext({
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
    ));
    if (!context.ok || !context.issue) {
      return makeFailure(payload, context.error ?? "Issue context could not be read.", clock.assessedAt);
    }

    const explorationMinutes = numberInRange(
      payload.exploration?.timeoutMinutes,
      timeoutMinutes(payload.agent?.timeout, 20),
      1,
      60,
    );
    const advisoryToolCalls = numberInRange(payload.exploration?.advisoryToolCalls, 60, 1, 200);
    const activeRuns = yield* step("active-runs", {
      returns: Schema.Array(
        Schema.Struct({ id: Schema.String, workflow: Schema.String, status: Schema.String, title: Schema.String }),
      ),
    }, Effect.gen(function* () {
      const rows = yield* runs({ subject: context.issue.url });
      const ignored = new Set(payload.ignoreRuns ?? []);
      return rows
        .filter(
          (candidate: any) =>
            candidate.id !== run.id &&
            !ignored.has(candidate.id) &&
            ["running", "waiting", "paused"].includes(candidate.status) &&
            !(ignoreAnalysisRuns && ["issue-assess", "issue-decompose"].includes(candidate.workflow)),
        )
        .map((candidate: any) => ({
          id: candidate.id,
          workflow: candidate.workflow,
          status: candidate.status,
          title: candidate.title ?? "",
        }));
    }));

    const mapping = {
      ...DEFAULT_LABELS,
      ...(payload.labels?.needsTriage ? { needsTriage: payload.labels.needsTriage } : {}),
      ...(payload.labels?.needsInfo ? { needsInfo: payload.labels.needsInfo } : {}),
      ...(payload.labels?.readyForAgent ? { readyForAgent: payload.labels.readyForAgent } : {}),
      ...(payload.labels?.readyForHuman ? { readyForHuman: payload.labels.readyForHuman } : {}),
      ...(payload.labels?.wontfix ? { wontfix: payload.labels.wontfix } : {}),
      ...(payload.labels?.wayfinderPrefix ? { wayfinderPrefix: payload.labels.wayfinderPrefix } : {}),
    };
    const labelRouting = routeLabels(context.labels, mapping);
    const ignoredPullRequests = new Set(payload.ignorePullRequests ?? []);
    const openPr = context.pullRequests.find(
      (pr) => pr.state === "OPEN" && !ignoredPullRequests.has(pr.number),
    );
    const openDependency = context.linkedIssues.find(
      (issue) => issue.relation === "dependency" && issue.state === "OPEN",
    );
    const assessedAt = clock.assessedAt;

    const deterministic = (() => {
      if (labelRouting.routing.excluded) return labelRouting.routing;
      if (activeRuns.length > 0) return { kind: labelRouting.routing.kind, outcome: "already-in-progress" as const, reason: "Another T3 run is active for this issue", excluded: false };
      if (openPr) return { kind: labelRouting.routing.kind, outcome: "already-in-progress" as const, reason: `Open pull request #${openPr.number} references this issue`, excluded: false };
      if (openDependency) return { kind: labelRouting.routing.kind, outcome: "blocked-dependency" as const, reason: `Open dependency #${openDependency.number}`, excluded: false };
      if (labelIndependent) {
        // Evidence-only mode: a missing routing label is not an assessment
        // input, so only an explicit human statement stops the assessment. The
        // caller owns the eligibility gate; this workflow claims no route.
        if (["needs-info", "ready-for-human", "wontfix"].includes(labelRouting.routing.kind)) {
          return labelRouting.routing;
        }
        return null;
      }
      if (["needs-triage", "needs-info", "ready-for-human", "wontfix"].includes(labelRouting.routing.kind)) {
        return labelRouting.routing;
      }
      if (labelRouting.routing.kind === "unlabelled") {
        return { kind: "unlabelled" as const, outcome: "needs-triage" as const, reason: "No implementation-ready label; missing labels are not readiness", excluded: false };
      }
      return null;
    })();

    const models: any[] = [];
    const limitations: string[] = [];
    let assessment: any = null;
    let dimensions: any = null;
    let strongerReview: any = null;
    let outcome: Outcome = deterministic?.outcome ?? "assessment-inconclusive";
    let rationale = deterministic?.reason ?? "Assessment did not run";

    let assessmentElapsedMs = 0;
    let assessmentExhausted = false;
    let explorationWasExhausted = false;
    if (!deterministic) {
      const assessStart = yield* step("assess-clock", { returns: Schema.Struct({ nowMs: Schema.Number }) }, Effect.sync(() => ({ nowMs: Date.now() })));
      const scored = yield* agentWithFallback({
        agent,
        name: "assess",
        role: "assessment",
        model: resolved.assessment,
        options: {
          project: payload.project,
          interactionMode: "plan",
          runtimeMode: payload.agent?.runtimeMode ?? "full-access",
          timeout: `${explorationMinutes} minutes`,
          title: `Assess issue #${payload.issue}`,
          returns: AssessmentOutput,
          brief: assessmentBrief({
            repository: payload.repository,
            issue: context.issue,
            context,
            acceptance: context.requirements.acceptanceCriteria,
            docs: context.docs,
            linked: context.linkedIssues,
            pullRequests: context.pullRequests,
            advisoryToolCalls,
          }),
        },
      });
      models.push(...scored.attempts);
      const assessEnd = yield* step("assess-end-clock", { returns: Schema.Struct({ nowMs: Schema.Number }) }, Effect.sync(() => ({ nowMs: Date.now() })));
      assessmentElapsedMs = Math.max(0, assessEnd.nowMs - assessStart.nowMs);
      if (scored.outcome === "failed") {
        assessmentExhausted = /not done after|timed out|timeout/i.test(scored.reason);
        limitations.push(
          `Assessment model unavailable after ${scored.attempts.length} attempt(s): ${scored.reason}`,
        );
        outcome = "assessment-inconclusive";
        rationale = "The assessment model could not run; no readiness conclusion is claimed.";
      } else {
        assessment = scored.value;
        explorationWasExhausted = explorationExhausted({
          toolCallsReported: assessment.exploration.toolCallsReported,
          advisoryToolCalls,
          elapsedMs: assessmentElapsedMs,
          timeoutMinutes: explorationMinutes,
          stoppedReason: assessment.exploration.stoppedReason,
        });
        const originalCriteriaCount =
          context.requirements.status === "complete" ? context.requirements.acceptanceCriteria.length : 0;
        const completionOverall = effectiveCompletion(assessment, originalCriteriaCount, {
          legacy: readinessRules === "legacy",
        });
        dimensions = deriveDimensions({
          routing: labelRouting.routing,
          assessment,
          completionOverall,
          openDependency: Boolean(openDependency),
          openPullRequest: Boolean(openPr),
          activeRun: activeRuns.length > 0,
          requirementsExtraction: context.requirements.status,
          legacyRequirementLists: readinessRules === "legacy",
        });
        const decided = outcomeFromDimensions(dimensions, labelRouting.routing, completionOverall, {
          allowUnverifiedNewFeature: readinessRules === "current",
          explorationExhausted: explorationWasExhausted,
          labelIndependent,
        });
        outcome = decided.outcome;
        rationale = `${decided.rationale}. ${assessment.relevance.rationale}`.trim();
        if (completionOverall !== assessment.completion.overall) {
          limitations.push(
            `Criterion-level evidence lowered the declared completion (${assessment.completion.overall} -> ${completionOverall}).`,
          );
        }
        if (
          readinessRules === "current" &&
          assessment.requirements.sufficient === true &&
          (assessment.requirements.ambiguities.length > 0 || assessment.requirements.missingDecisions.length > 0)
        ) {
          limitations.push(
            "The assessment declared the requirements sufficient while listing a blocking ambiguity or missing decision; the structured evidence is inconsistent, so the requirement dimension is treated conservatively as blocking.",
          );
        }
        if (dimensions.decomposition.recommended && dimensions.decomposition.slices.length === 0) {
          limitations.push(
            "Decomposition was recommended without slice metadata; covered requirements, slice dependencies, external blockers, human authorization and independent implementability are unresolved.",
          );
        }

        const needsStronger =
          (assessment.confidence === "low" ||
            assessment.requirements.contradictions.length > 0 ||
            assessment.relevance.status === "unclear" ||
            assessment.granularity.size === "oversized");
        if (needsStronger) {
          const stronger = yield* agentWithFallback({
            agent,
            name: "stronger",
            role: "stronger",
            model: resolved.stronger,
            options: {
              project: payload.project,
              interactionMode: "plan",
              runtimeMode: payload.agent?.runtimeMode ?? "full-access",
              timeout: `${explorationMinutes} minutes`,
              title: `Stronger review issue #${payload.issue}`,
              returns: AssessmentOutput,
              brief: strongerBrief({
                repository: payload.repository,
                issue: context.issue,
                acceptance: context.requirements.acceptanceCriteria,
                docs: context.docs,
                linked: context.linkedIssues,
                pullRequests: context.pullRequests,
                initial: assessment,
              }),
            },
          });
          models.push(...stronger.attempts);
          if (stronger.outcome === "failed") {
            limitations.push(
              `Stronger model unavailable after ${stronger.attempts.length} attempt(s): ${stronger.reason}`,
            );
            strongerReview = { used: true, available: false, outcome: null, notes: stronger.reason };
          } else {
            strongerReview = {
              used: true,
              available: true,
              outcome: stronger.value.recommendedOutcome,
              notes: stronger.value.relevance.rationale,
            };
            if (stronger.value.recommendedOutcome !== assessment.recommendedOutcome) {
              outcome = "assessment-inconclusive";
              rationale = `Initial and stronger assessments disagree (${assessment.recommendedOutcome} vs ${stronger.value.recommendedOutcome}); human review is needed.`;
            } else {
              rationale = `${rationale} Stronger review agrees: ${stronger.value.relevance.rationale}`;
            }
          }
        }
      }
    }

    if (models.length === 0) {
      models.push(...configuredModelEntries("assessment", resolved.assessment));
      models.push(...configuredModelEntries("stronger", resolved.stronger));
    }

    if (!dimensions) {
      dimensions = deriveDimensions({
        routing: labelRouting.routing,
        assessment: null,
        completionOverall: "unverified",
        openDependency: Boolean(openDependency),
        openPullRequest: Boolean(openPr),
        activeRun: activeRuns.length > 0,
        requirementsExtraction: context.requirements.status,
        legacyRequirementLists: readinessRules === "legacy",
      });
      if (readinessRules === "legacy") {
        const decided = outcomeFromDimensions(dimensions, labelRouting.routing, "unverified");
        outcome = decided.outcome;
        rationale = decided.rationale;
      }
      // With the current rules, an absent assessment never derives readiness:
      // the deterministic outcome or assessment-inconclusive already set above
      // remains authoritative.
    }

    const complexity = assessment
      ? { size: assessment.granularity.size, rationale: assessment.granularity.rationale, behaviors: assessment.granularity.behaviors }
      : { size: "unknown" as const, rationale: deterministic ? "Deterministic routing stopped before agent assessment" : "No agent assessment", behaviors: [] };
    const decomposition = assessment
      ? { recommended: assessment.granularity.decompositionRecommended, boundaries: assessment.granularity.boundaries }
      : { recommended: false, boundaries: [] };
    const verification = assessment
      ? assessment.verification
      : { feasible: "unknown" as const, remoteCi: "not assessed", constraints: deterministic ? [deterministic.reason] : [] };
    const nextAction = assessment?.nextAction ?? (
      outcome === "needs-triage" ? "Triage the issue and add a ready-for-agent label only after requirements are sufficient." :
      outcome === "needs-info" ? "Obtain the missing information from the reporter." :
      outcome === "already-in-progress" ? "Let the existing PR or run finish." :
      outcome === "blocked-dependency" ? "Wait for the explicit dependency to close." :
      outcome === "not-implementation-issue" ? "Exclude from ordinary implementation." :
      outcome === "requires-human" ? "Assign to a human; do not route to an inexpensive coding agent." :
      outcome === "assessment-inconclusive" ? "Resolve the assessment limitation and run the assessment again before deciding." :
      "Resolve the blocker before implementation."
    );

    const explorationMetrics = {
      timeoutMinutes: explorationMinutes,
      advisoryToolCalls,
      elapsedMs: assessmentElapsedMs,
      toolCallsReported: assessment?.exploration?.toolCallsReported ?? null,
      exhausted: assessmentExhausted || explorationWasExhausted,
    };
    if (explorationMetrics.exhausted) {
      limitations.push(
        "Exploration budget reached before evidence was exhausted; unresolved uncertainty is preserved and confidence is capped at medium.",
      );
    }

    return {
      repository: payload.repository,
      issueNumber: context.issue.number,
      issueUrl: context.issue.url,
      title: context.issue.title,
      issueState: context.issue.state,
      labels: context.labels,
      assessedAt,
      baseBranch: context.baseBranch,
      baseSha: context.baseSha,
      issueUpdatedAt: context.issue.updatedAt,
      issueRevision: context.issueRevision,
      routing: labelRouting.routing,
      outcome,
      rationale,
      confidence:
        assessment?.confidence === "high" && explorationMetrics.exhausted
          ? "medium"
          : (assessment?.confidence ?? (deterministic ? "high" : "low")),
      requirements: {
        original: context.requirements.original,
        acceptanceCriteria: context.requirements.acceptanceCriteria,
        interpretedAcceptanceCriteria: assessment?.requirements.acceptanceCriteria ?? [],
        extractionStatus: context.requirements.status,
        extractionLimitation: context.requirements.limitation,
        ambiguities: assessment?.requirements.ambiguities ?? [],
        contradictions: assessment?.requirements.contradictions ?? [],
        missingDecisions: assessment?.requirements.missingDecisions ?? [],
      },
      observed: {
        linkedIssues: context.linkedIssues,
        pullRequests: context.pullRequests,
        activeRuns,
        sources: context.docs.map((doc) => ({
          ref: doc.ref,
          kind: doc.kind,
          authority: doc.authority,
          why: doc.why,
          excerpt: "",
        })),
        confirmedDependencies: context.linkedIssues.filter((issue) => issue.relation === "dependency"),
        potentialConflicts: assessment?.dependencies.potentialConflicts ?? [],
      },
      assessment,
      completion: assessment?.completion ?? null,
      dimensions,
      exploration: explorationMetrics,
      complexity,
      decomposition,
      verification,
      nextAction,
      strongerReview,
      models,
      limitations,
      unresolvedQuestions: assessment?.unresolvedQuestions ?? [],
      staleness: {
        assessedBaseSha: context.baseSha,
        assessedIssueUpdatedAt: context.issue.updatedAt,
        note: "Downstream workflows must compare baseSha and issueRevision/updatedAt before using this assessment.",
      },
      sourceLinks: context.links,
    };
  });


function makeFailure(payload: any, message: string, assessedAt: string): any {
  return {
    repository: payload.repository,
    issueNumber: payload.issue,
    issueUrl: `https://github.com/${payload.repository}/issues/${payload.issue}`,
    title: "",
    issueState: "UNKNOWN",
    labels: [],
    assessedAt,
    baseBranch: payload.baseBranch ?? "main",
    baseSha: "",
    issueUpdatedAt: "",
    issueRevision: "",
    routing: { kind: "unlabelled", outcome: "assessment-inconclusive", reason: message, excluded: false },
    outcome: "assessment-inconclusive",
    rationale: message,
    confidence: "low",
    requirements: {
      original: "",
      acceptanceCriteria: [],
      interpretedAcceptanceCriteria: [],
      extractionStatus: "none",
      extractionLimitation: message,
      ambiguities: [],
      contradictions: [message],
      missingDecisions: [],
    },
    observed: {
      linkedIssues: [],
      pullRequests: [],
      activeRuns: [],
      sources: [],
      confirmedDependencies: [],
      potentialConflicts: [],
    },
    assessment: null,
    completion: null,
    dimensions: {
      relevance: { status: "uncertain", rationale: message },
      requirements: { status: "ambiguous", rationale: message },
      granularity: { status: "appropriate", rationale: message, singleUnitJustification: null },
      dependencies: { status: "satisfied", blockedBy: [], rationale: message },
      decomposition: { recommended: false, rationale: message, slices: [] },
      execution: { eligibility: "requires-external-intervention", blockers: [message], rationale: message },
    },
    exploration: { timeoutMinutes: 0, advisoryToolCalls: 0, elapsedMs: 0, toolCallsReported: null, exhausted: false },
    complexity: { size: "unknown", rationale: message, behaviors: [] },
    decomposition: { recommended: false, boundaries: [] },
    verification: { feasible: "unknown", remoteCi: "not assessed", constraints: [message] },
    nextAction: "Fix the input or repository access and run the assessment again.",
    strongerReview: null,
    models: [],
    limitations: [message],
    unresolvedQuestions: [],
    staleness: { assessedBaseSha: "", assessedIssueUpdatedAt: "", note: "Assessment did not complete." },
    sourceLinks: [],
  };
}

export const assessWorkflowV7 = workflow(
  "issue-assess",
  { version: 7, payload: Payload, returns: ResultSchema },
  bodyFor(false, "legacy"),
);

export const assessWorkflowV8 = workflow(
  "issue-assess",
  { version: 8, payload: Payload, returns: ResultSchema },
  bodyFor(true, "current"),
);

/**
 * Version 10 is the evidence-only assessment used by `issue-triage`.
 *
 * It reads the issue and its evidence even when the issue carries no routing
 * label, because a missing label is not an assessment input. It applies no
 * label and grants no implementation authorization; the caller keeps its own
 * eligibility gate. Versions 7–9 keep their original routing behaviour, so a
 * stored journal replays exactly as before.
 */
export const assessWorkflowV10 = workflow(
  "issue-assess",
  { version: 10, payload: Payload, returns: ResultSchema },
  bodyFor(true, "current", true),
);

export const assessWorkflows = [assessWorkflowV7, assessWorkflowV8];
export default assessWorkflows;
