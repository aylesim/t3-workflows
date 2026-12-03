// issue-implement — turn an assessed GitHub issue into an implemented,
// remotely verified pull request ready for independent review.
//
// Start:
//   t3 workflow start issue-implement \
//     --input '{"project":"/abs/project","repository":"owner/repo","issue":42}' \
//     --key "issue-implement/owner-repo-42-20261201"
//
// This is an executable TDD procedure, not a prompt template. Eligibility,
// ownership, planning validation, the RED/GREEN loop, correction budgets,
// progress measurement, escalation policy and final verification are
// deterministic steps. Models supply judgment — a plan, tests, an
// implementation, a diagnosis, a verification verdict — in a fresh session each
// time, and the workflow decides what that judgment is allowed to cause.
//
// It never merges, never runs the target project's checks locally, never invents
// product decisions and never treats an agent's self-report as observed evidence.

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { attemptDiff, git, prDiff } from "../pr-delivery/engine-git.ts";
import { emptyAuthority, observe, retryCheck } from "../pr-delivery/engine-ci.ts";
import {
  failureId,
  lockDecision,
  prLockKey,
  type Classification,
  type Observation,
} from "../pr-delivery/engine-logic.ts";
import {
  assessRed,
  architecturalSignalsFromPlan,
  branchName,
  canReuseVerification,
  classifyProgress,
  correctionOutcome,
  coverageVerdict,
  criteriaFor,
  DEFAULT_IMPLEMENTATION_LABELS,
  deterministicEligibility,
  escalationDecision,
  implementationEligibility,
  isTestPath,
  missingGroupEvidence,
  numberInRange,
  stateKey,
  testIntegritySignals,
  testOnlyDiff,
  validatePlan,
  validateReplan,
  type AgentSignal,
  type ArchitecturalChange,
  type Behavior,
  type Criterion,
  type EscalationDecision,
  type FinalVerification,
  type TestChangeReview,
  type ImplementationPlan,
  type LabelMapping,
  type PlanValue,
} from "./plan-core.ts";
import {
  attemptMarker,
  implementationDeliveryBlocker,
  markerBelongsToIssue,
  normalizeRepo,
  withPrMarker,
  type ImplementationPhase,
} from "./ownership.ts";
import {
  commitAndPush,
  createDraftPullRequest,
  editPullRequestBody,
  findOwnBranchPullRequest,
  markPullRequestReady,
  prepareWorkspace,
  readCiConfigFiles,
  readPullRequestState,
  registerProject,
  resolveBaseBranch,
} from "./workspace.ts";
import {
  gatherImplementationContext,
  listPullRequestsForIssue,
} from "./context.ts";
import {
  modelEntrySchema,
  modelSchema,
  resolveWorkflowModels,
} from "../models/config.ts";
import { agentWithFallback } from "../models/agent.ts";
import { assessWorkflowV8 } from "../issue-assess/definition.ts";

const { workflow, step, agent, invoke, sleep, title, tags, subject, store, runs } = T3;

// ---------------------------------------------------------------------------
// Schemas.
// ---------------------------------------------------------------------------

const Model = modelSchema();
const ModelEntry = modelEntrySchema();

const LabelMappingSchema = Schema.Struct({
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
  rationale: Schema.optional(Schema.String),
  requirements: Schema.optional(
    Schema.Struct({
      acceptanceCriteria: Schema.optional(Schema.Array(Schema.String)),
      interpretedAcceptanceCriteria: Schema.optional(Schema.Array(Schema.String)),
      extractionStatus: Schema.optional(Schema.String),
      ambiguities: Schema.optional(Schema.Array(Schema.String)),
      contradictions: Schema.optional(Schema.Array(Schema.String)),
      missingDecisions: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
  dimensions: Schema.optional(
    Schema.Struct({
      relevance: Schema.optional(Schema.Struct({ status: Schema.optional(Schema.String) })),
      requirements: Schema.optional(Schema.Struct({ status: Schema.optional(Schema.String) })),
      granularity: Schema.optional(Schema.Struct({ status: Schema.optional(Schema.String) })),
      decomposition: Schema.optional(Schema.Struct({ recommended: Schema.optional(Schema.Boolean) })),
      execution: Schema.optional(
        Schema.Struct({
          eligibility: Schema.optional(Schema.String),
          blockers: Schema.optional(Schema.Array(Schema.String)),
        }),
      ),
    }),
  ),
  assessment: Schema.optional(
    Schema.Struct({
      requirements: Schema.optional(
        Schema.Struct({
          acceptanceCriteria: Schema.optional(Schema.Array(Schema.String)),
          contradictions: Schema.optional(Schema.Array(Schema.String)),
          missingDecisions: Schema.optional(Schema.Array(Schema.String)),
        }),
      ),
      granularity: Schema.optional(Schema.Struct({ size: Schema.optional(Schema.String) })),
      unresolvedQuestions: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
  limitations: Schema.optional(Schema.Array(Schema.String)),
});

const Payload = Schema.Struct({
  project: Schema.String,
  repository: Schema.String,
  issue: Schema.Number,
  baseBranch: Schema.optional(Schema.String),
  worktree: Schema.optional(Schema.String),
  assessment: Schema.optional(SuppliedAssessment),
  models: Schema.optional(
    Schema.Struct({
      planning: Schema.optional(Model),
      tests: Schema.optional(Model),
      implementation: Schema.optional(Model),
      verification: Schema.optional(Model),
      diagnosis: Schema.optional(Model),
    }),
  ),
  labels: Schema.optional(LabelMappingSchema),
  docs: Schema.optional(DocsConventions),
  requirements: Schema.optional(
    Schema.Struct({ acceptanceHeadings: Schema.optional(Schema.Array(Schema.String)) }),
  ),
  verification: Schema.optional(
    Schema.Struct({
      require: Schema.optional(Schema.Array(Schema.String)),
      providers: Schema.optional(
        Schema.Array(Schema.Literals(["github-actions", "circleci", "github-status", "other"])),
      ),
      includeMergeRef: Schema.optional(Schema.Boolean),
      branchProtection: Schema.optional(Schema.Literals(["enforced", "none"])),
      reviewsRequired: Schema.optional(Schema.Boolean),
    }),
  ),
  budgets: Schema.optional(
    Schema.Struct({
      maxGroups: Schema.optional(Schema.Number),
      corrections: Schema.optional(Schema.Number),
      redAttempts: Schema.optional(Schema.Number),
      inconclusive: Schema.optional(Schema.Number),
      infrastructureRetries: Schema.optional(Schema.Number),
      finalVerifications: Schema.optional(Schema.Number),
      maxMinutes: Schema.optional(Schema.Number),
      ciPollSeconds: Schema.optional(Schema.Number),
      ciTimeoutMinutes: Schema.optional(Schema.Number),
    }),
  ),
  escalation: Schema.optional(
    Schema.Struct({
      enabled: Schema.optional(Schema.Boolean),
      maxEscalations: Schema.optional(Schema.Number),
      architecturalThreshold: Schema.optional(Schema.Number),
      progressThreshold: Schema.optional(Schema.Number),
    }),
  ),
  tdd: Schema.optional(
    Schema.Struct({
      minGroupRationaleChars: Schema.optional(Schema.Number),
      refactor: Schema.optional(Schema.Boolean),
      replan: Schema.optional(Schema.Boolean),
    }),
  ),
  agent: Schema.optional(
    Schema.Struct({
      runtimeMode: Schema.optional(
        Schema.Literals(["full-access", "auto", "auto-accept-edits", "approval-required"]),
      ),
      planningTimeout: Schema.optional(Schema.String),
      tddTimeout: Schema.optional(Schema.String),
      verificationTimeout: Schema.optional(Schema.String),
    }),
  ),
  pullRequest: Schema.optional(
    Schema.Struct({
      title: Schema.optional(Schema.String),
      body: Schema.optional(Schema.String),
    }),
  ),
  lock: Schema.optional(Schema.Struct({ leaseMinutes: Schema.optional(Schema.Number) })),
  skills: Schema.optional(
    Schema.Struct({
      tdd: Schema.optional(Schema.String),
      diagnosingBugs: Schema.optional(Schema.String),
    }),
  ),
  maxLinkedIssues: Schema.optional(Schema.Number),
  maxComments: Schema.optional(Schema.Number),
  /**
   * Run ids a composing workflow excludes from its own active-run check. A
   * parent lifecycle is not in-flight implementation work; without this the
   * composing run would block its own implementation child.
   */
  ignoreRuns: Schema.optional(Schema.Array(Schema.String)),
});

const CriterionSchema = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  basis: Schema.Literals(["extracted", "assessed", "agent"]),
});

const BehaviorSchema = Schema.Struct({
  id: Schema.String,
  description: Schema.String,
  criteria: Schema.Array(Schema.String),
  kind: Schema.Literals(["behavioral", "mechanical"]),
  nonBehavioralReason: Schema.String,
});

const GroupSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  kind: Schema.Literals(["tracer", "group"]),
  behaviorIds: Schema.Array(Schema.String),
  expectedRed: Schema.String,
  rationale: Schema.String,
});

const ArchitecturalSchema = Schema.Struct({
  kind: Schema.Literals([
    "shared-interface",
    "public-contract",
    "ownership-invariant",
    "security-privacy",
    "decision-conflict",
  ]),
  present: Schema.Boolean,
  detail: Schema.String,
  evidence: Schema.Array(Schema.String),
});

const AgentSignalSchema = Schema.NullOr(
  Schema.Struct({
    question: Schema.String,
    uncertainty: Schema.String,
    sourceReferences: Schema.Array(Schema.String),
    whyItMatters: Schema.String,
    evidence: Schema.Array(Schema.String),
    whatToResolve: Schema.String,
  }),
);

const PlanSchema = Schema.Struct({
  summary: Schema.String,
  behaviors: Schema.Array(BehaviorSchema),
  groups: Schema.Array(GroupSchema),
  architecturalChanges: Schema.Array(ArchitecturalSchema),
  risks: Schema.Array(Schema.String),
  unresolvedQuestions: Schema.Array(Schema.String),
  agentSignal: AgentSignalSchema,
  confidence: Schema.Literals(["low", "medium", "high"]),
  notes: Schema.String,
});

const PlanValidationSchema = Schema.Struct({
  ok: Schema.Boolean,
  errors: Schema.Array(Schema.String),
  warnings: Schema.Array(Schema.String),
  uncoveredCriteria: Schema.Array(Schema.String),
  assignedBehaviors: Schema.Array(Schema.String),
});

const SkillSchema = Schema.Struct({
  requested: Schema.String,
  path: Schema.String,
  available: Schema.Boolean,
  mode: Schema.String,
  text: Schema.String,
});

const SkillUse = Schema.Struct({
  requested: Schema.String,
  loading: Schema.Literals(["verified", "reported", "unavailable"]),
  evidence: Schema.String,
});

const TestsOutput = Schema.Struct({
  files: Schema.Array(Schema.String),
  supportFiles: Schema.Array(Schema.String),
  behaviors: Schema.Array(Schema.String),
  expectedTest: Schema.String,
  expectedFailure: Schema.String,
  testOnly: Schema.Boolean,
  productionChanges: Schema.Array(Schema.String),
  skills: Schema.Array(SkillUse),
  notes: Schema.Array(Schema.String),
});

const ImplementationOutput = Schema.Struct({
  behaviors: Schema.Array(Schema.String),
  changes: Schema.Array(Schema.String),
  refactor: Schema.String,
  documentation: Schema.Struct({
    required: Schema.Boolean,
    changedFiles: Schema.Array(Schema.String),
    reviewed: Schema.Boolean,
    note: Schema.String,
  }),
  testAdjustments: Schema.Array(
    Schema.Struct({ test: Schema.String, reason: Schema.String, justified: Schema.Boolean }),
  ),
  skills: Schema.Array(SkillUse),
  notes: Schema.Array(Schema.String),
});

const InvestigationOutput = Schema.Struct({
  verdict: Schema.Literals(["already-implemented", "insufficient-tests", "wrong-target"]),
  evidence: Schema.Array(Schema.String),
  recommendation: Schema.String,
  confidence: Schema.Literals(["low", "medium", "high"]),
});

const DiagnosisOutput = Schema.Struct({
  rootCause: Schema.String,
  assessment: Schema.String,
  recommendation: Schema.Array(Schema.String),
  alternatives: Schema.Array(Schema.String),
  confidence: Schema.Literals(["low", "medium", "high"]),
  resolved: Schema.Boolean,
});

/** A persisted change record. Older state stored plain strings, so they stay valid. */
const ReportedChangeSchema = Schema.Struct({
  change: Schema.String,
  authorization: Schema.Literals(["authorized", "unauthorized", "unknown"]),
  reason: Schema.String,
});

const PersistedChangeSchema = Schema.Union([
  ReportedChangeSchema,
  Schema.String,
]);

/**
 * One semantic review of a test change. Mechanically observable checks (a test
 * removed, skipped, renamed, or its file touched) are decided in TypeScript;
 * whether the assertion still proves the requirement is a judgment the
 * verification agent makes and the workflow records.
 */
const TestChangeReviewSchema = Schema.Struct({
  test: Schema.String,
  change: Schema.Literals(["none", "strengthened", "weakened", "replaced", "removed", "added"]),
  /** True only when the test still fails for a real defect in the behavior. */
  stillFailsOnDefect: Schema.Boolean,
  assertionPreserved: Schema.Boolean,
  mocksBehavior: Schema.Boolean,
  expectedValueValid: Schema.Boolean,
  justification: Schema.String,
  evidence: Schema.Array(Schema.String),
});


/**
 * The persisted verification record. Its change lists accept the earlier
 * string form so a run journaled before the authorization field existed still
 * decodes instead of pausing the workflow. `normalizePersistedVerification`
 * promotes the old form before it is used.
 */
const PersistedVerificationSchema = Schema.Struct({
  criteria: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      requirement: Schema.String,
      status: Schema.Literals(["verified", "partially-verified", "unverified", "contradicted"]),
      evidence: Schema.Array(Schema.String),
      note: Schema.String,
    }),
  ),
  negativeRequirements: Schema.Array(
    Schema.Struct({
      requirement: Schema.String,
      satisfied: Schema.Boolean,
      evidence: Schema.Array(Schema.String),
    }),
  ),
  documentation: Schema.Struct({ required: Schema.Boolean, updated: Schema.Boolean, note: Schema.String }),
  weakenedBehaviour: Schema.Array(PersistedChangeSchema),
  requirementChanges: Schema.Array(PersistedChangeSchema),
  /** Optional so state written before semantic review existed still decodes. */
  testChanges: Schema.optional(Schema.Array(TestChangeReviewSchema)),
  incomplete: Schema.Array(Schema.String),
  testsAdded: Schema.Array(Schema.String),
  note: Schema.String,
});

const VerificationSchema = Schema.Struct({
  criteria: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      requirement: Schema.String,
      status: Schema.Literals(["verified", "partially-verified", "unverified", "contradicted"]),
      evidence: Schema.Array(Schema.String),
      note: Schema.String,
    }),
  ),
  negativeRequirements: Schema.Array(
    Schema.Struct({
      requirement: Schema.String,
      satisfied: Schema.Boolean,
      evidence: Schema.Array(Schema.String),
    }),
  ),
  documentation: Schema.Struct({ required: Schema.Boolean, updated: Schema.Boolean, note: Schema.String }),
  weakenedBehaviour: Schema.Array(ReportedChangeSchema),
  requirementChanges: Schema.Array(ReportedChangeSchema),
  testChanges: Schema.Array(TestChangeReviewSchema),
  incomplete: Schema.Array(Schema.String),
  testsAdded: Schema.Array(Schema.String),
  note: Schema.String,
});

const DiffSchema = Schema.Struct({
  head: Schema.String,
  headMoved: Schema.Boolean,
  files: Schema.Array(Schema.String),
  patch: Schema.String,
  truncated: Schema.Boolean,
  fingerprint: Schema.String,
  dirty: Schema.Boolean,
});

const PushSchema = Schema.Struct({
  ok: Schema.Boolean,
  committed: Schema.Boolean,
  pushed: Schema.Boolean,
  head: Schema.String,
  detail: Schema.String,
});

const ObserveSchema = Schema.Struct({
  observation: Schema.Struct({
    head: Schema.String,
    base: Schema.String,
    state: Schema.Literals(["passing", "failing", "pending", "none", "unknown"]),
    checks: Schema.Array(Schema.Unknown),
    failures: Schema.Array(Schema.Unknown),
    tests: Schema.Array(Schema.Unknown),
    testsComplete: Schema.Boolean,
    apiOk: Schema.Boolean,
    authority: Schema.Unknown,
    requirements: Schema.Unknown,
    infrastructure: Schema.Boolean,
    evidence: Schema.Literals(["complete", "partial", "missing"]),
    observedAt: Schema.String,
  }),
  deadlineMs: Schema.Number,
  nowMs: Schema.Number,
});

const ProcessSchema = Schema.Struct({
  ok: Schema.Boolean,
  detail: Schema.String,
  head: Schema.String,
  created: Schema.Boolean,
  adopted: Schema.Boolean,
  reasons: Schema.Array(Schema.String),
  branch: Schema.String,
  baseBranch: Schema.String,
  worktree: Schema.String,
  mainPath: Schema.String,
});

const RegistrationSchema = Schema.Struct({ registered: Schema.Boolean, detail: Schema.String });

const PullRequestSchema = Schema.Struct({
  ok: Schema.Boolean,
  number: Schema.NullOr(Schema.Number),
  url: Schema.NullOr(Schema.String),
  isDraft: Schema.Boolean,
  body: Schema.String,
  detail: Schema.String,
});

const LeaseRecord = Schema.Struct({
  runId: Schema.String,
  owner: Schema.String,
  acquiredAt: Schema.String,
  heartbeatAt: Schema.String,
  leaseUntil: Schema.String,
});

const LeaseResultSchema = Schema.Struct({
  acquired: Schema.Boolean,
  holder: Schema.String,
  expired: Schema.Boolean,
  reason: Schema.String,
  nowMs: Schema.Number,
});

const OsSchema = Schema.Struct({
  owned: Schema.Boolean,
  holder: Schema.String,
  nowMs: Schema.Number,
  expiredBudget: Schema.Boolean,
});

const OkSchema = Schema.Struct({ ok: Schema.Boolean });

const GroupRecord = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  kind: Schema.String,
  behaviorIds: Schema.Array(Schema.String),
  criteria: Schema.Array(Schema.String),
  expectedRed: Schema.String,
  rationale: Schema.String,
  status: Schema.Literals([
    "pending",
    "red",
    "already-passing",
    "green",
    "verified",
    "failed",
  ]),
  redHead: Schema.NullOr(Schema.String),
  redVerdict: Schema.NullOr(Schema.String),
  redEvidence: Schema.NullOr(Schema.String),
  greenHead: Schema.NullOr(Schema.String),
  greenState: Schema.NullOr(Schema.String),
  corrections: Schema.Number,
  testFiles: Schema.Array(Schema.String),
  notes: Schema.Array(Schema.String),
});

const EscalationRecord = Schema.Struct({
  groupId: Schema.NullOr(Schema.String),
  trigger: Schema.String,
  question: Schema.String,
  evidence: Schema.Array(Schema.String),
  instanceId: Schema.String,
  model: Schema.String,
  resolved: Schema.Boolean,
  detail: Schema.String,
});

const AvailabilityFailure = Schema.Struct({
  role: Schema.String,
  model: Schema.String,
  reason: Schema.String,
  at: Schema.String,
});

const StateSchema = Schema.Struct({
  version: Schema.Number,
  repository: Schema.String,
  issue: Schema.Number,
  runId: Schema.String,
  baseBranch: Schema.String,
  baseSha: Schema.String,
  issueRevision: Schema.String,
  branch: Schema.String,
  worktreePath: Schema.String,
  mainPath: Schema.String,
  projectRegistered: Schema.Boolean,
  pullRequestNumber: Schema.NullOr(Schema.Number),
  pullRequestUrl: Schema.NullOr(Schema.String),
  criteria: Schema.Array(CriterionSchema),
  plan: Schema.NullOr(PlanSchema),
  groups: Schema.Array(GroupRecord),
  escalations: Schema.Array(EscalationRecord),
  availabilityFailures: Schema.Array(AvailabilityFailure),
  corrections: Schema.Number,
  redAttempts: Schema.Number,
  finalVerification: Schema.NullOr(PersistedVerificationSchema),
  status: Schema.String,
  updatedAt: Schema.String,
});

const CiSchema = Schema.Struct({
  executions: Schema.Number,
  observations: Schema.Array(
    Schema.Struct({ label: Schema.String, head: Schema.String, state: Schema.String, evidence: Schema.String }),
  ),
  providers: Schema.Array(Schema.String),
  configFiles: Schema.Array(Schema.String),
});

const ResultSchema = Schema.Struct({
  repository: Schema.String,
  issueNumber: Schema.Number,
  issueUrl: Schema.String,
  title: Schema.String,
  outcome: Schema.Literals([
    "ready",
    "already-implemented",
    "needs-decomposition",
    "blocked-dependency",
    "requires-human",
    "assessment-inconclusive",
    "implementation-incomplete",
    "verification-failed",
    "verification-unavailable",
    "budget-exhausted",
    "already-in-progress",
  ]),
  readyForReview: Schema.Boolean,
  summary: Schema.String,
  rationale: Schema.String,
  branch: Schema.NullOr(Schema.String),
  worktree: Schema.NullOr(Schema.String),
  baseBranch: Schema.String,
  baseSha: Schema.String,
  headSha: Schema.NullOr(Schema.String),
  pullRequest: Schema.NullOr(
    Schema.Struct({
      number: Schema.Number,
      url: Schema.String,
      isDraft: Schema.Boolean,
      state: Schema.String,
    }),
  ),
  assessment: Schema.Struct({
    source: Schema.Literals(["supplied", "invoked", "none"]),
    outcome: Schema.NullOr(Schema.String),
    confidence: Schema.NullOr(Schema.String),
    fresh: Schema.Boolean,
    baseSha: Schema.NullOr(Schema.String),
    issueRevision: Schema.NullOr(Schema.String),
    staleReasons: Schema.Array(Schema.String),
  }),
  requirements: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      text: Schema.String,
      basis: Schema.String,
      covered: Schema.Boolean,
      evidence: Schema.Array(Schema.String),
    }),
  ),
  plan: Schema.NullOr(
    Schema.Struct({
      summary: Schema.String,
      confidence: Schema.String,
      behaviors: Schema.Array(Schema.String),
      groups: Schema.Array(Schema.String),
      architecturalChanges: Schema.Array(Schema.String),
      risks: Schema.Array(Schema.String),
      unresolvedQuestions: Schema.Array(Schema.String),
    }),
  ),
  groups: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      kind: Schema.String,
      status: Schema.String,
      behaviors: Schema.Array(Schema.String),
      criteria: Schema.Array(Schema.String),
      redHead: Schema.NullOr(Schema.String),
      redVerdict: Schema.NullOr(Schema.String),
      greenHead: Schema.NullOr(Schema.String),
      greenState: Schema.NullOr(Schema.String),
      corrections: Schema.Number,
      notes: Schema.Array(Schema.String),
    }),
  ),
  verification: Schema.NullOr(
    Schema.Struct({
      complete: Schema.Boolean,
      outcome: Schema.String,
      reusedCi: Schema.Boolean,
      head: Schema.String,
      blockers: Schema.Array(Schema.String),
      criteria: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          status: Schema.String,
          evidence: Schema.Array(Schema.String),
          note: Schema.String,
        }),
      ),
      negativeRequirements: Schema.Array(
        Schema.Struct({
          requirement: Schema.String,
          satisfied: Schema.Boolean,
          evidence: Schema.Array(Schema.String),
        }),
      ),
      documentation: Schema.Struct({ required: Schema.Boolean, updated: Schema.Boolean, note: Schema.String }),
      weakenedBehaviour: Schema.Array(
        Schema.Struct({
          change: Schema.String,
          authorization: Schema.String,
          reason: Schema.String,
        }),
      ),
      requirementChanges: Schema.Array(
        Schema.Struct({
          change: Schema.String,
          authorization: Schema.String,
          reason: Schema.String,
        }),
      ),
      testChanges: Schema.Array(
        Schema.Struct({
          test: Schema.String,
          change: Schema.String,
          stillFailsOnDefect: Schema.Boolean,
          assertionPreserved: Schema.Boolean,
          mocksBehavior: Schema.Boolean,
          expectedValueValid: Schema.Boolean,
          justification: Schema.String,
          evidence: Schema.Array(Schema.String),
        }),
      ),
      incomplete: Schema.Array(Schema.String),
      note: Schema.String,
    }),
  ),
  ci: CiSchema,
  corrections: Schema.Number,
  progress: Schema.Array(
    Schema.Struct({
      group: Schema.String,
      classification: Schema.String,
      before: Schema.Array(Schema.String),
      after: Schema.Array(Schema.String),
    }),
  ),
  escalations: Schema.Array(
    Schema.Struct({
      groupId: Schema.NullOr(Schema.String),
      trigger: Schema.String,
      question: Schema.String,
      evidence: Schema.Array(Schema.String),
      model: Schema.String,
      resolved: Schema.Boolean,
      detail: Schema.String,
    }),
  ),
  models: Schema.Array(ModelEntry),
  availabilityFailures: Schema.Array(
    Schema.Struct({ role: Schema.String, model: Schema.String, reason: Schema.String }),
  ),
  skills: Schema.Array(
    Schema.Struct({
      requested: Schema.String,
      path: Schema.String,
      available: Schema.Boolean,
      loaded: Schema.String,
    }),
  ),
  blockers: Schema.Array(Schema.String),
  nextAction: Schema.String,
  nextWorkflow: Schema.NullOr(Schema.String),
  stateKey: Schema.String,
});

// ---------------------------------------------------------------------------
// Limits and pure helpers.
// ---------------------------------------------------------------------------

function io<A>(fn: (signal: AbortSignal) => Promise<A>) {
  return Effect.tryPromise({ try: fn, catch: (error: unknown) => String(error) });
}

interface Limits {
  maxGroups: number;
  corrections: number;
  redAttempts: number;
  inconclusive: number;
  infrastructureRetries: number;
  finalVerifications: number;
  maxMinutes: number;
  ciPollSeconds: number;
  ciTimeoutMinutes: number;
  leaseMinutes: number;
  escalationEnabled: boolean;
  maxEscalations: number;
  architecturalThreshold: number;
  progressThreshold: number;
  minGroupRationaleChars: number;
  runtimeMode: string;
  planningTimeout: string;
  tddTimeout: string;
  verificationTimeout: string;
  require: string[];
  providers: string[] | undefined;
  includeMergeRef: boolean;
  protectionPolicy: "enforced" | "none" | undefined;
  reviewsPolicy: boolean | undefined;
  refactor: boolean;
  replan: boolean;
}

function limitsOf(payload: any): Limits {
  return {
    maxGroups: numberInRange(payload.budgets?.maxGroups, 8, 1, 20),
    corrections: numberInRange(payload.budgets?.corrections, 8, 0, 30),
    redAttempts: numberInRange(payload.budgets?.redAttempts, 3, 1, 8),
    inconclusive: numberInRange(payload.budgets?.inconclusive, 4, 0, 20),
    infrastructureRetries: numberInRange(payload.budgets?.infrastructureRetries, 2, 0, 10),
    finalVerifications: numberInRange(payload.budgets?.finalVerifications, 2, 1, 4),
    maxMinutes: numberInRange(payload.budgets?.maxMinutes, 480, 15, 2880),
    ciPollSeconds: numberInRange(payload.budgets?.ciPollSeconds, 60, 10, 3600),
    ciTimeoutMinutes: numberInRange(payload.budgets?.ciTimeoutMinutes, 40, 1, 180),
    leaseMinutes: numberInRange(payload.lock?.leaseMinutes, 240, 15, 2880),
    escalationEnabled: payload.escalation?.enabled !== false,
    maxEscalations: numberInRange(payload.escalation?.maxEscalations, 3, 0, 10),
    architecturalThreshold: numberInRange(payload.escalation?.architecturalThreshold, 1, 1, 5),
    progressThreshold: numberInRange(payload.escalation?.progressThreshold, 2, 1, 6),
    minGroupRationaleChars: numberInRange(payload.tdd?.minGroupRationaleChars, 20, 10, 400),
    runtimeMode: payload.agent?.runtimeMode ?? "full-access",
    planningTimeout: payload.agent?.planningTimeout ?? "30 minutes",
    tddTimeout: payload.agent?.tddTimeout ?? "40 minutes",
    verificationTimeout: payload.agent?.verificationTimeout ?? "30 minutes",
    require: Array.isArray(payload.verification?.require) ? payload.verification.require : [],
    providers: Array.isArray(payload.verification?.providers) ? payload.verification.providers : undefined,
    includeMergeRef: payload.verification?.includeMergeRef !== false,
    protectionPolicy: payload.verification?.branchProtection,
    reviewsPolicy: payload.verification?.reviewsRequired,
    refactor: payload.tdd?.refactor !== false,
    replan: payload.tdd?.replan !== false,
  };
}

function mappingOf(payload: any): LabelMapping {
  return {
    needsTriage: payload.labels?.needsTriage ?? DEFAULT_IMPLEMENTATION_LABELS.needsTriage,
    needsInfo: payload.labels?.needsInfo ?? DEFAULT_IMPLEMENTATION_LABELS.needsInfo,
    readyForAgent: payload.labels?.readyForAgent ?? DEFAULT_IMPLEMENTATION_LABELS.readyForAgent,
    readyForHuman: payload.labels?.readyForHuman ?? DEFAULT_IMPLEMENTATION_LABELS.readyForHuman,
    wontfix: payload.labels?.wontfix ?? DEFAULT_IMPLEMENTATION_LABELS.wontfix,
    wayfinderPrefix: payload.labels?.wayfinderPrefix ?? DEFAULT_IMPLEMENTATION_LABELS.wayfinderPrefix,
  };
}

function criteriaFromContext(context: any, assessment: any): { criteria: Criterion[]; limitation: string | null } {
  const extracted: string[] = context.base.requirements?.acceptanceCriteria ?? [];
  const interpreted: string[] =
    assessment?.requirements?.interpretedAcceptanceCriteria ??
    assessment?.assessment?.requirements?.acceptanceCriteria ??
    assessment?.requirements?.acceptanceCriteria ??
    [];
  return criteriaFor({
    extracted,
    interpreted,
    extractionStatus: context.base.requirements?.status ?? "none",
  });
}

function freshnessOf(supplied: any, current: { baseSha: string; issueRevision: string }): {
  fresh: boolean;
  reasons: string[];
} {
  const reasons: string[] = [];
  if (!supplied) return { fresh: false, reasons: ["no assessment supplied"] };
  if (!supplied.baseSha) reasons.push("assessment has no base SHA");
  else if (supplied.baseSha !== current.baseSha) {
    reasons.push(`base SHA changed (${String(supplied.baseSha).slice(0, 12)} -> ${current.baseSha.slice(0, 12)})`);
  }
  if (!supplied.issueRevision) reasons.push("assessment has no issue revision");
  else if (supplied.issueRevision !== current.issueRevision) reasons.push("issue revision changed");
  return { fresh: reasons.length === 0, reasons };
}

function emptyObservation(sha: string, base: string): Observation {
  return {
    head: sha,
    base,
    state: "unknown",
    checks: [],
    failures: [],
    tests: [],
    testsComplete: false,
    apiOk: false,
    authority: emptyAuthority(),
    requirements: { protection: "unknown", reviewsRequired: "unknown" },
    infrastructure: false,
    evidence: "missing",
    observedAt: new Date(0).toISOString(),
  };
}

function failureDigest(observation: Observation): string {
  const tests = (observation.tests ?? [])
    .filter((test: any) => test.status === "fail")
    .slice(0, 15)
    .map((test: any) => `test: ${test.file ?? "?"} :: ${test.name}`);
  const failures = (observation.failures ?? []).slice(0, 8).map((failure: any) =>
    [
      `check: ${failure.check}`,
      `kind: ${failure.kind}`,
      `signature: ${failure.signature}`,
      `message: ${String(failure.message ?? "").slice(0, 400)}`,
      failure.logRef ? `log: ${failure.logRef}` : "",
    ]
      .filter(Boolean)
      .join("\n"),
  );
  return [...tests, ...failures].join("\n---\n");
}

function testList(observation: Observation): string {
  return (observation.tests ?? [])
    .slice(0, 40)
    .map((test: any) => `${test.status}: ${test.file ?? "?"} :: ${test.name}`)
    .join("\n");
}

function requirementsBrief(criteria: Criterion[]): string {
  if (criteria.length === 0) {
    return "(No structured acceptance criteria were extracted; derive them from the original issue text and return them as criteria.)";
  }
  return criteria.map((criterion) => `- ${criterion.id} (${criterion.basis}): ${criterion.text}`).join("\n");
}

function docsBrief(docs: any[]): string {
  return (
    docs
      .map((doc: any) => `### ${doc.ref} (${doc.kind}, ${doc.authority})\n${String(doc.excerpt ?? "").slice(0, 5_000)}`)
      .join("\n\n")
      .slice(0, 26_000) || "(no repository documentation was selected)"
  );
}

function skillLine(skill: { requested: string; path: string; available: boolean }): string {
  return skill.available
    ? `- ${skill.requested}: invoke the provider's skill tool for "${skill.requested}". If the tool is unavailable or unverified, read ${skill.path} and its referenced files; its text is inlined below.`
    : `- ${skill.requested}: not found on this machine. Follow the explicit methodology in this brief.`;
}

function inlineSkill(skill: { requested: string; text: string; available: boolean }): string {
  if (!skill.available) return `(the ${skill.requested} skill file was not readable)`;
  return [`## Installed ${skill.requested} methodology (authoritative; follow it)`, skill.text.slice(0, 8_000)].join(
    "\n",
  );
}

// ---------------------------------------------------------------------------
// Briefs.
// ---------------------------------------------------------------------------

function planningBrief(input: {
  repository: string;
  issue: any;
  parent: any;
  criteria: Criterion[];
  criteriaLimitation: string | null;
  docs: any[];
  assessment: any;
  workspace: string;
  branch: string;
  baseSha: string;
  skills: { tdd: any; diagnosingBugs: any };
  limits: Limits;
  revisionErrors: string[];
  revisionWarnings: string[];
}): string {
  return [
    "You are the PLANNING step of an autonomous issue-implementation workflow. You are a fresh session; you receive compact record state, not an earlier conversation.",
    "Analyse the issue and the repository and produce one structured implementation plan. Do not edit any file.",
    "",
    `Repository: ${input.repository}`,
    `Issue: #${input.issue.number} — ${input.issue.title}`,
    `State: ${input.issue.state}; Labels: ${input.issue.labels.join(", ") || "(none)"}`,
    `Worktree: ${input.workspace}`,
    `Branch: ${input.branch}`,
    `Base commit: ${input.baseSha}`,
    "",
    "## Original issue body (authoritative)",
    String(input.issue.body ?? "").slice(0, 10_000),
    "",
    "## Relevant comments",
    (input.issue.comments ?? [])
      .slice(-8)
      .map((comment: any) => `### ${comment.author ?? "unknown"}\n${String(comment.body ?? "").slice(0, 1_500)}`)
      .join("\n\n") || "(none)",
    "",
    "## Acceptance criteria (authoritative ids)",
    requirementsBrief(input.criteria),
    input.criteriaLimitation ? `\nLimitation: ${input.criteriaLimitation}` : "",
    "",
    "## Relationship state (verified deterministically)",
    input.parent?.parentNumber
      ? `- This issue is a sub-issue of #${input.parent.parentNumber} (${input.parent.parentState ?? "unknown"}).`
      : "- This issue has no parent.",
    `- Open blocked-by: ${
      (input.parent?.blockedBy ?? [])
        .filter((entry: any) => String(entry.state).toUpperCase() === "OPEN")
        .map((entry: any) => `#${entry.number}`)
        .join(", ") || "none"
    }`,
    `- Open sub-issues: ${(input.parent?.openChildren ?? []).map((child: any) => `#${child.number}`).join(", ") || "none"}`,
    "- The parent records how the work was decomposed; it is not a dependency. The target issue is the authoritative implementation scope: parent and sibling requirements are context and never expand it.",
    "",
    "## Repository documentation and decisions",
    docsBrief(input.docs),
    "",
    "## Prior assessment (an interpretation, not the requirements)",
    JSON.stringify(
      {
        outcome: input.assessment?.outcome ?? null,
        confidence: input.assessment?.confidence ?? null,
        rationale: input.assessment?.rationale ?? null,
        granularity: input.assessment?.dimensions?.granularity ?? input.assessment?.assessment?.granularity ?? null,
        ambiguities: input.assessment?.requirements?.ambiguities ?? [],
        contradictions: input.assessment?.requirements?.contradictions ?? [],
        unresolvedQuestions: input.assessment?.assessment?.unresolvedQuestions ?? [],
      },
      null,
      2,
    ).slice(0, 6_000),
    "",
    "## Skills",
    skillLine(input.skills.tdd),
    skillLine(input.skills.diagnosingBugs),
    "",
    inlineSkill(input.skills.tdd),
    "",
    "## Planning rules",
    "- Read the repository (AGENTS.md, GLOSSARY.md, docs/adr, the code and tests) before deciding. Reuse established interfaces and patterns.",
    "- Behaviors are observable, testable statements of what the product does. Map each to the original criterion ids above; never invent criterion ids.",
    "- A mechanical behavior (documentation, configuration, mechanical rename) may exist without a behavioral test, but it needs a concrete nonBehavioralReason and must still be verifiable remotely.",
    "- Group closely related behavioral tests only when they share one seam and one feedback cycle. Use a tracer group for an uncertain architectural path. Record why each group is coherent. Do not group unrelated behavior and do not pre-write every test for a complex feature.",
    "- Every behavior must appear in exactly one group; the loop verifies groups in the order you give.",
    "- Cover every criterion with a behavior. If a criterion genuinely cannot be delivered in this issue, say so in unresolvedQuestions; never drop it silently.",
    "- expectedRed states the test identity and the assertion that must fail before implementation.",
    "- Report architecturalChanges only for consequential change: a fundamental shared interface, an incompatible public contract change, an ownership or data-consistency invariant, an authentication/authorization/privacy boundary, or a conflict with an accepted decision. Each claim needs a file reference in evidence. Ordinary edits inside existing boundaries must set present=false. Never use file size, sharing or directory importance as a signal.",
    "- agentSignal is the escape hatch for a real uncertainty you cannot resolve from the sources: name the uncertainty, cite the sources you read, explain why it matters and state exactly what a stronger model should resolve. A generic low-confidence label is not acceptable; leave it null unless the condition is genuine.",
    "- Do not plan work this issue does not require. No speculative abstractions, no preparatory refactors for later issues.",
    `- Produce between 1 and ${input.limits.maxGroups} groups; keep the plan small enough for one implementation session.`,
    input.revisionErrors.length > 0
      ? ["", "## The previous plan was rejected", ...input.revisionErrors.map((error) => `- ${error}`)].join("\n")
      : "",
    input.revisionWarnings.length > 0
      ? ["", "## Warnings to consider", ...input.revisionWarnings.map((warning) => `- ${warning}`)].join("\n")
      : "",
    "",
    "Return: summary, behaviors, groups, architecturalChanges, risks, unresolvedQuestions, agentSignal, confidence, notes.",
  ]
    .filter(Boolean)
    .join("\n");
}

function testsBrief(input: {
  repository: string;
  issue: any;
  criteria: Criterion[];
  group: GroupRecordValue;
  behaviors: Behavior[];
  workspace: string;
  baseSha: string;
  head: string;
  skill: any;
  discoveryNotes: string[];
  correction: { verdict: string; detail: string; offendingFiles: string[] } | null;
}): string {
  return [
    "You are the RED step of an autonomous TDD implementation workflow. Write behavioral tests that fail for the missing behavior. Do not implement the behavior.",
    "You are a fresh session; the workflow owns memory and gives you only the relevant facts.",
    "",
    `Repository: ${input.repository}`,
    `Issue: #${input.issue.number} — ${input.issue.title}`,
    `Worktree: ${input.workspace}`,
    `Base commit: ${input.baseSha}`,
    `Current commit: ${input.head}`,
    "",
    "## Requirement context (authoritative)",
    requirementsBrief(input.criteria),
    "",
    "## Current TDD group",
    `- ${input.group.id}: ${input.group.title} (${input.group.kind})`,
    `- Coherence rationale: ${input.group.rationale}`,
    `- Expected RED evidence: ${input.group.expectedRed}`,
    "",
    "## Behaviors to cover in this group",
    input.behaviors
      .map(
        (behavior) =>
          `- ${behavior.id} (${behavior.kind}): ${behavior.description}\n  criteria: ${behavior.criteria.join(", ") || "none"}`,
      )
      .join("\n") || "(none)",
    "",
    input.discoveryNotes.length > 0
      ? ["## Discoveries from earlier verified groups", ...input.discoveryNotes.map((note) => `- ${note}`)].join("\n")
      : "",
    "",
    input.correction
      ? [
          "## The previous RED attempt was rejected",
          `Verdict: ${input.correction.verdict}`,
          input.correction.detail,
          input.correction.offendingFiles.length > 0
            ? `These files are not tests and must be reverted: ${input.correction.offendingFiles.join(", ")}`
            : "",
          "Correct the tests. Do not switch to implementing the behavior.",
        ].join("\n")
      : "",
    "",
    "## Skills",
    skillLine(input.skill),
    "",
    inlineSkill(input.skill),
    "",
    "## Rules",
    "- Change test files only. Do not add or modify production behavior and do not fix the defect. Revert any production edit you made.",
    "- Test observable behavior through public interfaces at the seams the repository already uses. Do not test private internals.",
    "- Tests must fail for the right reason: an assertion about the required behavior, not a missing export, a syntax error or a setup failure.",
    "- Prefer the test framework and helpers the repository already uses; do not add a new one.",
    "- Do not run the project's test suite, build, lint or typecheck locally. Remote CI is authoritative.",
    "- Do not commit, push, create branches, open pull requests or start other workflows.",
    "- expectedTest must be the test identity CI will print (file path and test name); expectedFailure the assertion text CI will report.",
    "- testOnly must be true only when your diff is tests and test support only. List any production file you touched in productionChanges.",
    "- A non-test file is allowed only when it is genuinely test support (a fixture or helper); list it in supportFiles with its purpose.",
    "- In skills[], report verified only if the provider's skill tool actually loaded the skill, reported if you read the file yourself, unavailable otherwise.",
    "",
    "Return: files, supportFiles, behaviors, expectedTest, expectedFailure, testOnly, productionChanges, skills, notes.",
  ]
    .filter(Boolean)
    .join("\n");
}

function implementationBrief(input: {
  repository: string;
  issue: any;
  criteria: Criterion[];
  group: GroupRecordValue;
  behaviors: Behavior[];
  workspace: string;
  head: string;
  testFiles: string[];
  redEvidence: string;
  redVerdict: string;
  discoveryNotes: string[];
  skills: { tdd: any; diagnosingBugs: any };
  refactor: boolean;
  failure: { observation: Observation; history: string; diagnosis: any } | null;
}): string {
  return [
    "You are the GREEN step of an autonomous TDD implementation workflow. Make the new tests pass with the smallest coherent implementation.",
    "You are a fresh session; the workflow owns memory and gives you compact, relevant state.",
    "",
    `Repository: ${input.repository}`,
    `Issue: #${input.issue.number} — ${input.issue.title}`,
    `Worktree: ${input.workspace}`,
    `Current commit: ${input.head}`,
    "",
    "## Requirement context (authoritative)",
    requirementsBrief(input.criteria),
    "",
    "## Current TDD group",
    `- ${input.group.id}: ${input.group.title}`,
    `- Behaviors: ${input.behaviors.map((behavior) => `${behavior.id}: ${behavior.description}`).join(" | ")}`,
    "",
    "## Tests already written in this group (they define the expected behavior)",
    input.testFiles.join("\n") || "(the workflow could not enumerate test files; inspect the diff of the previous commit)",
    "",
    "## Observed RED evidence",
    `Verdict: ${input.redVerdict}`,
    input.redEvidence || "(no failure text was retrievable)",
    "",
    input.discoveryNotes.length > 0
      ? ["## Discoveries from earlier verified groups", ...input.discoveryNotes.map((note) => `- ${note}`)].join("\n")
      : "",
    "",
    input.failure
      ? [
          "## The previous implementation did not verify",
          failureDigest(input.failure.observation) || "No failure detail was retrievable.",
          "",
          "### Verified attempt history",
          input.failure.history || "(none)",
          "",
          input.failure.diagnosis
            ? [
                "### Specialist diagnosis (a hypothesis, not an instruction to trust blindly)",
                `Root cause: ${input.failure.diagnosis.rootCause}`,
                `Assessment: ${input.failure.diagnosis.assessment}`,
                ...(input.failure.diagnosis.recommendation ?? []).map((line: string) => `- ${line}`),
              ].join("\n")
            : "",
          "Change the approach based on this evidence. Repeating a disproven change is not progress.",
        ].join("\n")
      : "",
    "",
    "## Skills",
    skillLine(input.skills.tdd),
    skillLine(input.skills.diagnosingBugs),
    "",
    "## Rules",
    "- Implement the behavior the tests describe; do not weaken, skip or delete a test to make CI pass.",
    "- Read AGENTS.md and the repository's own conventions before changing code. Reuse established interfaces; do not add an abstraction the behavior does not need.",
    "- Keep the implementation inside the architecture already present. If the requirement genuinely conflicts with an accepted decision, stop and explain it in notes instead of silently changing the decision.",
    "- Update canonical documentation in the same change when documented behavior changes, and set documentation.reviewed only after reviewing it.",
    "- If a test is genuinely wrong, adjust it and give a concrete reason in testAdjustments with justified=true. A weakened test that hides the requirement is a failure, not a fix.",
    "- Do not run the project's test suite, build, lint or typecheck locally; the configured remote CI is authoritative.",
    "- Do not commit, push, create branches, open pull requests or start other workflows.",
    input.refactor
      ? "- If this change left accidental duplication, a shallow module, incoherent ownership or fragile coupling, clean it up in the same change and describe it in refactor. Do not introduce speculative structure."
      : "- Do not refactor beyond what the behavior requires.",
    "",
    "Return: behaviors, changes, refactor, documentation, testAdjustments, skills, notes.",
  ]
    .filter(Boolean)
    .join("\n");
}

function investigationBrief(input: {
  repository: string;
  issue: any;
  group: GroupRecordValue;
  workspace: string;
  head: string;
  tests: string[];
  observation: Observation;
}): string {
  return [
    "You are a READ-ONLY investigation step. The tests just written for this group already pass, so the workflow must not pretend a RED cycle happened.",
    "Determine whether the required behavior already exists, whether the tests are insufficient, or whether they target the wrong behavior.",
    "Do not modify files. Do not commit or push. Do not run the project's test suite.",
    "",
    `Repository: ${input.repository}`,
    `Issue: #${input.issue.number} — ${input.issue.title}`,
    `Worktree: ${input.workspace} at ${input.head}`,
    "",
    `## Group ${input.group.id}: ${input.group.title}`,
    `Expected RED evidence that never appeared: ${input.group.expectedRed}`,
    "",
    "## Tests added",
    input.tests.join("\n") || "(inspect the last commit)",
    "",
    "## CI observation",
    `State: ${input.observation.state}; evidence: ${input.observation.evidence}`,
    testList(input.observation) || "(no test records)",
    "",
    "## Decision",
    "- already-implemented: the repository already provides the required behavior and the new tests genuinely prove it. Cite the code and test evidence.",
    "- insufficient-tests: the behavior is genuinely missing but the tests would pass without it. Say exactly what assertion is missing.",
    "- wrong-target: the tests assert an internal detail or a different behavior than the requirement. Say what seam to test instead.",
  ].join("\n");
}

function verificationBrief(input: {
  repository: string;
  issue: any;
  criteria: Criterion[];
  criteriaLimitation: string | null;
  docs: any[];
  workspace: string;
  baseSha: string;
  head: string;
  files: string[];
  patch: string;
  groups: GroupRecordValue[];
  observation: Observation;
  changes: string[];
  previous: FinalVerification | null;
  previousBlockers: string[];
}): string {
  return [
    "You are the FINAL VERIFICATION step of an autonomous implementation workflow. You are a fresh, read-only session.",
    "This is an implementation completeness check, not an independent code review. Verify the work against the original requirements.",
    "Do not modify files, commit, push or run the project's checks.",
    "",
    `Repository: ${input.repository}`,
    `Issue: #${input.issue.number} — ${input.issue.title}`,
    `Worktree: ${input.workspace}`,
    `Base commit: ${input.baseSha}`,
    `Final commit: ${input.head}`,
    "",
    "## Original issue body (authoritative)",
    String(input.issue.body ?? "").slice(0, 9_000),
    "",
    "## Acceptance criteria (authoritative ids)",
    requirementsBrief(input.criteria),
    input.criteriaLimitation ? `\nLimitation: ${input.criteriaLimitation}` : "",
    "",
    "## Repository documentation and decisions",
    docsBrief(input.docs),
    "",
    "## Changed files",
    input.files.join("\n") || "(none)",
    "",
    "## Final diff",
    input.patch || "(no diff was retrievable)",
    "",
    "## Verification history",
    input.groups
      .map(
        (group) =>
          `- ${group.id} (${group.status}): red=${group.redVerdict ?? "none"} redHead=${String(group.redHead ?? "-").slice(0, 10)} greenHead=${String(group.greenHead ?? "-").slice(0, 10)} corrections=${group.corrections}`,
      )
      .join("\n") || "(none)",
    "",
    "## Reported implementation changes",
    input.changes.join("\n") || "(none reported)",
    "",
    "## Final remote CI observation (the only execution evidence)",
    `State: ${input.observation.state}; evidence: ${input.observation.evidence}; commit: ${input.observation.head}`,
    testList(input.observation) || "(no test records)",
    "",
    input.previous
      ? [
          "## Previous verification round",
          JSON.stringify(
            {
              criteria: input.previous.criteria,
              incomplete: input.previous.incomplete,
              blockers: input.previousBlockers,
            },
            null,
            2,
          ).slice(0, 8_000),
          "Only report verified work that the current commit actually contains. Do not repeat a claim this round cannot support.",
        ].join("\n")
      : "",
    "",
    "## Required judgment",
    "- One entry per criterion id, using verified / partially-verified / unverified / contradicted. Evidence must be concrete: the file and symbol, the observed CI test, or a documentation reference. Green CI alone does not prove a requirement.",
    "- Negative requirements: list every obligation of the form no / never / without / only, security and authorization constraints, privacy invariants and required proof. State whether the final code satisfies each one and why.",
    "- weakenedBehaviour: report any behaviour the change makes unavailable, with its authorization. Use `authorized` only when the issue itself requires that rejection, or an accepted decision explicitly allows it, and say which. Use `unauthorized` when the change silently reduced an original requirement or an established behaviour nobody asked to change. Use `unknown` when you cannot tell; `unknown` blocks readiness.",
    "- requirementChanges: report any material drift in the issue requirements or authoritative decisions made during implementation, with the same authorization verdict. Scope widening that preserves every stated criterion may be `authorized` when the issue's own wording permits it; a narrowed product promise is `unauthorized`.",
    "- Do not inflate these lists. A change the issue mandates is evidence that the work is correct, not a defect.",
    "- Documentation: state whether the change required canonical documentation and whether it was updated.",
    "- testChanges: for EVERY test the change added or modified, return one entry. Inspect the assertion, not the test name. Set stillFailsOnDefect only if the test would fail when the required behaviour is removed or broken — a test that would still pass with the behaviour broken proves nothing. Set assertionPreserved only if the test still asserts the required behaviour rather than an internal detail or a call count. Set mocksBehavior when the test stubs out the very function, module or data it claims to verify. Set expectedValueValid only when the expected value is derived from the requirement, not copied from what the implementation currently outputs.",
    "- A legitimate correction of a wrong test is allowed: keep all four flags true for the replacement and write the concrete justification. A modified, replaced or removed test without a justification is a defect, not a correction.",
    "- Name the four ways a test can look green while proving nothing: an assertion deleted while the test name stays, a specific assertion replaced by a weaker one, the expected value changed to match incorrect implementation behaviour, and the behaviour itself mocked away.",
    "- List every mandatory item still missing in incomplete. An empty list means the work is complete.",
    "- Do not claim a requirement is met because a test exists, because CI is green or because the implementer said so.",
    "",
    "Return: criteria, negativeRequirements, documentation, weakenedBehaviour, requirementChanges, testChanges, incomplete, testsAdded, note.",
  ]
    .filter(Boolean)
    .join("\n");
}

function diagnosisBrief(input: {
  repository: string;
  issue: any;
  group: GroupRecordValue;
  criteria: Criterion[];
  question: string;
  evidence: string[];
  workspace: string;
  head: string;
  observation: Observation;
  history: string;
  diff: string;
}): string {
  return [
    "You are the independent DIAGNOSIS step of an autonomous implementation workflow. You are a fresh, read-only session.",
    "The primary model could not make progress, or a consequential architectural decision is uncertain. Produce an actionable direction, not a rewrite.",
    "Do not modify files, commit, push or change CI.",
    "",
    `Repository: ${input.repository}`,
    `Issue: #${input.issue.number} — ${input.issue.title}`,
    `Worktree: ${input.workspace} at ${input.head}`,
    "",
    "## Original requirements",
    requirementsBrief(input.criteria),
    "",
    "## Current TDD group",
    `- ${input.group.id}: ${input.group.title}`,
    `- Expected RED evidence: ${input.group.expectedRed}`,
    "",
    "## The question to resolve",
    input.question,
    input.evidence.length > 0
      ? `\nEvidence gathered so far:\n${input.evidence.map((entry) => `- ${entry}`).join("\n")}`
      : "",
    "",
    "## Current CI failure evidence",
    failureDigest(input.observation) || "No structured failure detail was retrievable.",
    "",
    "## Attempt history (workflow-verified)",
    input.history || "(no previous attempts recorded)",
    "",
    "## Current diff",
    input.diff || "(no diff was retrievable)",
    "",
    "Challenge the existing hypotheses, look for a different root cause and give the next primary session a concrete strategy. If the uncertainty cannot be resolved without a product decision, say so explicitly and set resolved=false.",
    "",
    "Return: rootCause, assessment, recommendation, alternatives, confidence, resolved.",
  ].join("\n");
}

type GroupRecordValue = Schema.Schema.Type<typeof GroupRecord>;
type PlanValue = Schema.Schema.Type<typeof PlanSchema>;

// ---------------------------------------------------------------------------
// Result assembly.
// ---------------------------------------------------------------------------

function planSummaryOf(plan: PlanValue, groups: GroupRecordValue[]) {
  return {
    summary: plan.summary,
    confidence: plan.confidence,
    behaviors: plan.behaviors.map((behavior) => `${behavior.id}: ${behavior.description}`),
    groups: groups.map((group) => `${group.id}: ${group.title}`),
    architecturalChanges: (plan.architecturalChanges ?? [])
      .filter((change) => change.present)
      .map((change) => `${change.kind}: ${change.detail}`),
    risks: plan.risks ?? [],
    unresolvedQuestions: plan.unresolvedQuestions ?? [],
  };
}

function groupOf(group: GroupRecordValue) {
  return {
    id: group.id,
    title: group.title,
    kind: group.kind,
    status: group.status,
    behaviors: group.behaviorIds,
    criteria: group.criteria,
    redHead: group.redHead,
    redVerdict: group.redVerdict,
    greenHead: group.greenHead,
    greenState: group.greenState,
    corrections: group.corrections,
    notes: group.notes,
  };
}

function pullRequestOf(pullRequest: { number: number | null; url: string | null; isDraft: boolean } | null) {
  return pullRequest && pullRequest.number
    ? {
        number: Number(pullRequest.number),
        url: String(pullRequest.url ?? ""),
        isDraft: Boolean(pullRequest.isDraft),
        state: "OPEN",
      }
    : null;
}

function requirementsOf(
  criteria: Criterion[],
  groups: GroupRecordValue[],
  verification: FinalVerification | null,
) {
  const verified = new Set(
    (verification?.criteria ?? []).filter((entry) => entry.status === "verified").map((entry) => entry.id),
  );
  const coveredIds = new Set(
    groups.filter((group) => group.status === "verified").flatMap((group) => group.criteria),
  );
  return criteria.map((criterion) => ({
    id: criterion.id,
    text: criterion.text,
    basis: criterion.basis,
    covered: verification ? verified.has(criterion.id) : coveredIds.has(criterion.id),
    evidence: (verification?.criteria ?? [])
      .filter((entry) => entry.id === criterion.id)
      .flatMap((entry) => entry.evidence)
      .slice(0, 5),
  }));
}

/**
 * Promotes a verification record written before the authorization field existed.
 * A bare string cannot say who authorized the change, so it becomes `unknown`,
 * which fails closed rather than silently passing as authorized.
 */
function normalizeVerification(value: any): FinalVerification {
  const normalize = (entry: any) =>
    typeof entry === "string"
      ? { change: entry, authorization: "unknown" as const, reason: "recorded before authorization was tracked" }
      : {
          change: String(entry?.change ?? ""),
          authorization: (["authorized", "unauthorized", "unknown"].includes(entry?.authorization)
            ? entry.authorization
            : "unknown") as "authorized" | "unauthorized" | "unknown",
          reason: String(entry?.reason ?? ""),
        };
  const testChanges: TestChangeReview[] = (value?.testChanges ?? []).map((entry: any) => ({
    test: String(entry?.test ?? ""),
    change: (["none", "strengthened", "weakened", "replaced", "removed", "added"].includes(entry?.change)
      ? entry.change
      : "none") as TestChangeReview["change"],
    // A missing flag is treated as unproven, never as satisfied: state written
    // before this review existed must not pass as if it had been reviewed.
    stillFailsOnDefect: entry?.stillFailsOnDefect === true,
    assertionPreserved: entry?.assertionPreserved === true,
    mocksBehavior: entry?.mocksBehavior === true,
    expectedValueValid: entry?.expectedValueValid === true,
    justification: String(entry?.justification ?? ""),
    evidence: Array.isArray(entry?.evidence) ? entry.evidence.map(String) : [],
  }));
  return {
    ...(value as FinalVerification),
    weakenedBehaviour: (value?.weakenedBehaviour ?? []).map(normalize),
    requirementChanges: (value?.requirementChanges ?? []).map(normalize),
    testChanges,
  };
}

function verificationOf(
  verification: FinalVerification,
  complete: boolean,
  reusedCi: boolean,
  head: string,
  blockers: string[],
) {  return {
    complete,
    outcome: complete
      ? "verified"
      : blockers.some((blocker) => blocker.startsWith("criterion-contradicted"))
        ? "failed"
        : "incomplete",
    reusedCi,
    head,
    blockers,
    criteria: verification.criteria.map((entry) => ({
      id: entry.id,
      status: entry.status,
      evidence: entry.evidence,
      note: entry.note,
    })),
    negativeRequirements: verification.negativeRequirements,
    documentation: verification.documentation,
    weakenedBehaviour: verification.weakenedBehaviour,
    requirementChanges: verification.requirementChanges,
    testChanges: verification.testChanges ?? [],
    incomplete: verification.incomplete,
    note: verification.note,
  };
}
// ---------------------------------------------------------------------------
// Store steps. Every clock read and store access happens inside a step.
// ---------------------------------------------------------------------------

function readStateStep(payload: any) {
  return Effect.gen(function* () {
    const current = Option.getOrUndefined(
      yield* store.entry(stateKey(payload.repository, payload.issue), StateSchema).get,
    );
    return { state: current ?? null };
  });
}

function writeStateStep(payload: any, snapshot: () => any) {
  return Effect.gen(function* () {
    const state = { ...snapshot(), updatedAt: new Date().toISOString() };
    yield* store.entry(stateKey(payload.repository, payload.issue), StateSchema).set(state);
    return { ok: true };
  });
}

function leaseStep(input: {
  payload: any;
  runId: string;
  leaseMinutes: number;
  pullRequestNumber: number | null;
}) {
  return Effect.gen(function* () {
    const now = Date.now();
    const at = new Date(now).toISOString();
    const leaseUntil = new Date(now + input.leaseMinutes * 60_000).toISOString();
    // The lease rule is shared with pr-delivery: one definition of when a lease
    // is held, renewed or expired means the two workflows cannot disagree about
    // ownership.
    const decide = (existing: any, runId: string) =>
      lockDecision(existing ?? null, runId, now).decision;

    const issueEntry = store.entry(
      `issue/${normalizeRepo(input.payload.repository)}#${input.payload.issue}/lease`,
      LeaseRecord,
    );
    const issueResult = yield* issueEntry.update((existing) => {
      const current = Option.getOrUndefined(existing);
      const decision = decide(current, input.runId);
      if (decision === "held" || decision === "expired-manual") return current;
      return {
        runId: input.runId,
        owner: `issue-implement/${normalizeRepo(input.payload.repository)}#${input.payload.issue}`,
        acquiredAt: current?.runId === input.runId ? current.acquiredAt : at,
        heartbeatAt: at,
        leaseUntil,
      };
    });
    const issueLease = Option.getOrUndefined(issueResult);
    const issueAcquired = issueLease?.runId === input.runId;
    const issueExpired = Boolean(
      issueLease && issueLease.runId !== input.runId && decide(issueLease, input.runId) === "expired-manual",
    );

    let prAcquired = true;
    let prHolder: string | null = null;
    let prExpired = false;
    if (issueAcquired && input.pullRequestNumber && input.pullRequestNumber > 0) {
      const prEntry = store.entry(prLockKey(input.payload.repository, input.pullRequestNumber), LeaseRecord);
      const prResult = yield* prEntry.update((existing) => {
        const current = Option.getOrUndefined(existing);
        const decision = decide(current, input.runId);
        if (decision === "held" || decision === "expired-manual") return current;
        return {
          runId: input.runId,
          owner: `issue-implement/${normalizeRepo(input.payload.repository)}#${input.pullRequestNumber}`,
          acquiredAt: current?.runId === input.runId ? current.acquiredAt : at,
          heartbeatAt: at,
          leaseUntil,
        };
      });
      const prLease = Option.getOrUndefined(prResult);
      prAcquired = prLease?.runId === input.runId;
      prHolder = prLease?.runId ?? null;
      prExpired = Boolean(
        prLease && prLease.runId !== input.runId && decide(prLease, input.runId) === "expired-manual",
      );
    }

    const acquired = issueAcquired && prAcquired;
    const expired = issueExpired || prExpired;
    return {
      acquired,
      holder: issueAcquired ? (prHolder ?? input.runId) : (issueLease?.runId ?? "unknown"),
      expired,
      reason: acquired
        ? "acquired"
        : expired
          ? "a previous run's lease expired; inspect the workspace and release it manually"
          : issueAcquired
            ? "the pull request is owned by another run"
            : "another run holds a live lease for this issue",
      nowMs: now,
    };
  });
}

function heartbeatStep(input: {
  payload: any;
  runId: string;
  leaseMinutes: number;
  pullRequestNumber: number | null;
}) {
  return Effect.gen(function* () {
    const now = Date.now();
    const at = new Date(now).toISOString();
    const leaseUntil = new Date(now + input.leaseMinutes * 60_000).toISOString();
    const issueEntry = store.entry(
      `issue/${normalizeRepo(input.payload.repository)}#${input.payload.issue}/lease`,
      LeaseRecord,
    );
    const issueResult = yield* issueEntry.update((existing) => {
      const current = Option.getOrUndefined(existing);
      if (!current || current.runId !== input.runId) return current;
      return { ...current, heartbeatAt: at, leaseUntil };
    });
    const issueLease = Option.getOrUndefined(issueResult);
    let owned = issueLease?.runId === input.runId;
    if (owned && input.pullRequestNumber && input.pullRequestNumber > 0) {
      const prEntry = store.entry(prLockKey(input.payload.repository, input.pullRequestNumber), LeaseRecord);
      const prResult = yield* prEntry.update((existing) => {
        const current = Option.getOrUndefined(existing);
        if (!current || current.runId !== input.runId) return current;
        return { ...current, heartbeatAt: at, leaseUntil };
      });
      const prLease = Option.getOrUndefined(prResult);
      owned = prLease?.runId === input.runId;
    }
    return { owned, holder: issueLease?.runId ?? "unknown", expired: false };
  });
}

/** Reads the clock once per loop iteration; work never reads it directly. */
function budgetStep(input: {
  payload: any;
  runId: string;
  leaseMinutes: number;
  pullRequestNumber: number | null;
  deadlineMs: number;
  label: string;
}) {
  return Effect.gen(function* () {
    const now = Date.now();
    const at = new Date(now).toISOString();
    const leaseUntil = new Date(now + input.leaseMinutes * 60_000).toISOString();
    const issueEntry = store.entry(
      `issue/${normalizeRepo(input.payload.repository)}#${input.payload.issue}/lease`,
      LeaseRecord,
    );
    const issueResult = yield* issueEntry.update((existing) => {
      const current = Option.getOrUndefined(existing);
      if (!current || current.runId !== input.runId) return current;
      return { ...current, heartbeatAt: at, leaseUntil };
    });
    const issueLease = Option.getOrUndefined(issueResult);
    let owned = issueLease?.runId === input.runId;
    if (owned && input.pullRequestNumber && input.pullRequestNumber > 0) {
      const prEntry = store.entry(prLockKey(input.payload.repository, input.pullRequestNumber), LeaseRecord);
      const prResult = yield* prEntry.update((existing) => {
        const current = Option.getOrUndefined(existing);
        if (!current || current.runId !== input.runId) return current;
        return { ...current, heartbeatAt: at, leaseUntil };
      });
      owned = Option.getOrUndefined(prResult)?.runId === input.runId;
    }
    return {
      nowMs: now,
      expiredBudget: now > input.deadlineMs,
      owned,
      holder: issueLease?.runId ?? "unknown",
    };
  });
}

// ---------------------------------------------------------------------------
// Workflow.
// ---------------------------------------------------------------------------

export const implementationWorkflow = workflow(
  "issue-implement",
  {
    version: 1,
    payload: Payload,
    returns: ResultSchema,
    onEnd: (payload: any, end: { id: string }) =>
      Effect.gen(function* () {
        const issueEntry = store.entry(
          `issue/${normalizeRepo(payload.repository)}#${payload.issue}/lease`,
          LeaseRecord,
        );
        yield* issueEntry.update((existing) => {
          const current = Option.getOrUndefined(existing);
          if (!current || current.runId !== end.id) return current;
          return undefined;
        });
        // The PR lease is released through the durable record, not through a
        // guessed pull-request number: an interrupted run may have created one.
        const state = Option.getOrUndefined(
          yield* store.entry(stateKey(payload.repository, payload.issue), StateSchema).get,
        );
        const number = state?.pullRequestNumber ?? 0;
        if (number > 0) {
          const prEntry = store.entry(prLockKey(payload.repository, number), LeaseRecord);
          yield* prEntry.update((existing) => {
            const current = Option.getOrUndefined(existing);
            if (!current || current.runId !== end.id) return current;
            return undefined;
          });
        }
      }),
  },
  Effect.fn(function* (payload, run) {
    const limits = limitsOf(payload);
    const mapping = mappingOf(payload);
    yield* title(`Implement issue #${payload.issue}: ${payload.repository}`);
    yield* tags(["issue-implement"]);
    yield* subject(`https://github.com/${payload.repository}/issues/${payload.issue}`);

    // ------------------------------------------------------------- models
    const resolved = yield* step("models", {
      returns: Schema.Struct({
        planning: Model,
        tests: Model,
        implementation: Model,
        verification: Model,
        diagnosis: Model,
      }),
    }, Effect.try({
      try: () =>
        resolveWorkflowModels({
          workflow: "issue-implement",
          overrides: payload.models,
        }),
      catch: (error) => String(error),
    }));

    const clock = yield* step("clock", {
      returns: Schema.Struct({ deadlineMs: Schema.Number }),
    }, Effect.sync(() => ({ deadlineMs: Date.now() + limits.maxMinutes * 60_000 })));

    // ------------------------------------------------------------ context
    const context = yield* step("context", {
      returns: Schema.Struct({
        ok: Schema.Boolean,
        error: Schema.optional(Schema.String),
        bundle: Schema.Unknown,
      }),
    }, io(async () => {
      const gathered = await gatherImplementationContext({
        project: payload.project,
        repository: payload.repository,
        issue: payload.issue,
        baseBranch: payload.baseBranch,
        labels: payload.labels,
        docs: payload.docs,
        maxLinkedIssues: payload.maxLinkedIssues,
        maxComments: payload.maxComments,
        acceptanceHeadings: payload.requirements?.acceptanceHeadings,
      });
      return { ok: gathered.ok, error: gathered.error, bundle: gathered };
    }));

    const resultBase = {
      repository: payload.repository,
      issueNumber: payload.issue,
      issueUrl: `https://github.com/${payload.repository}/issues/${payload.issue}`,
      title: "",
      baseBranch: payload.baseBranch ?? "main",
      baseSha: "",
      stateKey: stateKey(payload.repository, payload.issue),
    } as const;

    const finish = (outcome: any, overrides: Record<string, unknown>) => ({
      ...resultBase,
      ...(context.ok && context.bundle
        ? {
            title: String((context.bundle as any).base?.issue?.title ?? ""),
            baseBranch: String((context.bundle as any).base?.baseBranch ?? resultBase.baseBranch),
            baseSha: String((context.bundle as any).base?.baseSha ?? ""),
          }
        : {}),
      outcome,
      readyForReview: false,
      summary: "",
      rationale: "",
      branch: null,
      worktree: null,
      headSha: null,
      pullRequest: null,
      assessment: {
        source: "none" as const,
        outcome: null,
        confidence: null,
        fresh: false,
        baseSha: null,
        issueRevision: null,
        staleReasons: [] as string[],
      },
      requirements: [] as any[],
      plan: null,
      groups: [] as any[],
      verification: null,
      ci: {
        executions: 0,
        observations: [] as any[],
        providers: [] as string[],
        configFiles: [] as string[],
      },
      corrections: 0,
      progress: [] as any[],
      escalations: [] as any[],
      models: [] as any[],
      availabilityFailures: [] as any[],
      skills: [] as any[],
      blockers: [] as string[],
      nextAction: "",
      nextWorkflow: null,
      ...overrides,
    });

    const blocked = (outcome: any, blockers: string[], rationale: string, extra: Record<string, unknown> = {}) =>
      finish(outcome, {
        blockers,
        rationale,
        summary: rationale,
        nextAction:
          (extra.nextAction as string | undefined) ??
          "Resolve the reported blocker, then start a new run with a new key.",
        nextWorkflow: null,
        ...extra,
      });

    if (!context.ok || !context.bundle) {
      return blocked(
        "verification-unavailable",
        [`context-unreadable: ${context.error ?? "unknown"}`],
        "The issue context could not be read from GitHub or the repository.",
      );
    }
    const bundle = context.bundle as any;
    const issue = bundle.base.issue;
    const criteriaSelection = criteriaFromContext(bundle, payload.assessment ?? null);
    const criteria = criteriaSelection.criteria;
    const current = {
      baseSha: String(bundle.base.baseSha ?? ""),
      issueRevision: String(bundle.base.issueRevision ?? ""),
    };

    const stored = yield* step("state", {
      returns: Schema.Struct({ state: Schema.NullOr(StateSchema) }),
    }, readStateStep(payload));
    const previousState = stored.state;
    const stateMatches = Boolean(
      previousState &&
        previousState.baseSha === current.baseSha &&
        previousState.issueRevision === current.issueRevision,
    );

    // ------------------------------------------------------- active runs
    const activeRuns = yield* step("active-runs", {
      returns: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          workflow: Schema.String,
          status: Schema.String,
          title: Schema.String,
        }),
      ),
    }, Effect.gen(function* () {
      const rows = yield* runs({ subject: `https://github.com/${payload.repository}/issues/${payload.issue}` });
      const ignored = new Set(payload.ignoreRuns ?? []);
      return rows
        .filter(
          (candidate: any) =>
            candidate.id !== run.id &&
            !ignored.has(candidate.id) &&
            ["running", "waiting", "paused"].includes(candidate.status) &&
            candidate.workflow !== "issue-assess" &&
            candidate.workflow !== "issue-decompose",
        )
        .map((candidate: any) => ({
          id: candidate.id,
          workflow: candidate.workflow,
          status: candidate.status,
          title: candidate.title ?? "",
        }));
    }));

    // ------------------------------------------------------- pull requests
    const listed = yield* step("pull-requests", {
      returns: Schema.Struct({
        ok: Schema.Boolean,
        error: Schema.optional(Schema.String),
        pullRequests: Schema.Array(Schema.Unknown),
      }),
    }, io(async () => {
      const result = await listPullRequestsForIssue(payload.repository, payload.issue);
      return { ok: result.ok, error: result.error, pullRequests: result.pullRequests };
    }));
    if (!listed.ok) {
      return blocked(
        "verification-unavailable",
        [`pull-request-lookup-failed: ${listed.error ?? "unknown"}`],
        "Open pull requests for this issue could not be read, so implementation ownership cannot be established.",
      );
    }
    const openPullRequests = (listed.pullRequests as any[]) ?? [];
    const ownedPullRequest =
      openPullRequests.find((pr) => markerBelongsToIssue(pr.body, payload.repository, payload.issue)) ?? null;
    const foreignPullRequest = openPullRequests.find(
      (pr) => !markerBelongsToIssue(pr.body, payload.repository, payload.issue),
    );
    const resumed = Boolean(ownedPullRequest);
    const openBlockedBy = (bundle.parent?.blockedBy ?? [])
      .filter((entry: any) => String(entry.state).toUpperCase() === "OPEN")
      .map((entry: any) => Number(entry.number));
    const deterministicFacts = {
      labels: (bundle.base.labels ?? []) as string[],
      state: String(issue.state ?? ""),
      openBlockedBy,
      openChildren: (bundle.parent?.openChildren ?? []).map((child: any) => Number(child.number)),
      parentNumber: bundle.parent?.parentNumber ?? null,
      parentState: bundle.parent?.parentState ?? null,
      activeImplementation: activeRuns.filter(
        (candidate: any) => !["issue-assess", "issue-decompose"].includes(candidate.workflow),
      ),
      openPullRequests: foreignPullRequest ? [foreignPullRequest] : [],
      ownsPullRequest: resumed,
    };

    // The pre-gate runs before any model call: a decomposed parent, an open
    // dependency or an already-owned issue costs nothing to reject.
    const preGate = deterministicEligibility(deterministicFacts, mapping);
    if (!preGate.eligible && !(resumed && preGate.outcome === null)) {
      const outcome = preGate.outcome ?? "requires-human";
      return blocked(
        outcome,
        preGate.blockers.length > 0 ? preGate.blockers : [`not-eligible:${outcome}`],
        preGate.reasons.join(" ") || "The issue is not eligible for autonomous implementation.",
        {
          requirements: requirementsOf(criteria, [], null),
          nextAction:
            outcome === "needs-decomposition"
              ? "Run issue-decompose for this issue first."
              : outcome === "blocked-dependency"
                ? "Wait for the native blockers to close; a ready label does not satisfy a dependency."
                : outcome === "already-in-progress"
                  ? "Inspect the owning run; do not start a second implementation."
                  : "Resolve the reported condition, then start a new run.",
          nextWorkflow: outcome === "needs-decomposition" ? "issue-decompose" : null,
        },
      );
    }

    // --------------------------------------------------------- assessment
    let assessment: any = payload.assessment ?? null;
    let assessmentSource: "supplied" | "invoked" | "none" = assessment ? "supplied" : "none";
    let staleReasons: string[] = [];
    if (assessment) {
      const freshness = freshnessOf(assessment, current);
      if (!freshness.fresh) {
        staleReasons = freshness.reasons;
        assessment = null;
        assessmentSource = "none";
      }
    }
    if (!assessment) {
      const ended = yield* invoke(
        "assess",
        assessWorkflowV8,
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
          ignoreRuns: [run.id],
          exploration: { timeoutMinutes: 20, advisoryToolCalls: 60 },
          agent: { runtimeMode: limits.runtimeMode },
        },
        { key: `issue-implement/${normalizeRepo(payload.repository)}#${payload.issue}/assess/${run.id}` },
      );
      if (ended.outcome !== "completed") {
        return blocked(
          "assessment-inconclusive",
          [`assessment-${ended.outcome}: ${ended.reason ?? "no result"}`],
          "The assessment invoked by this workflow did not complete, so readiness is unknown.",
          {
            nextAction: "Resolve the assessment limitation, then run issue-assess or this workflow again.",
            nextWorkflow: "issue-assess",
            assessment: {
              source: "invoked",
              outcome: null,
              confidence: null,
              fresh: false,
              baseSha: current.baseSha || null,
              issueRevision: current.issueRevision || null,
              staleReasons: [],
            },
          },
        );
      }
      assessment = ended.value;
      assessmentSource = "invoked";
      const after = freshnessOf(assessment, current);
      if (!after.fresh) {
        return blocked(
          "assessment-inconclusive",
          [`assessment-stale-after-invocation: ${after.reasons.join(",")}`],
          "The issue or the base branch changed while it was being assessed.",
          {
            nextAction: "Run the assessment again against the current revision.",
            nextWorkflow: "issue-assess",
          },
        );
      }
    }

    const assessmentSummary = {
      source: assessmentSource,
      outcome: String(assessment?.outcome ?? "unknown"),
      confidence: String(assessment?.confidence ?? "unknown"),
      fresh: assessmentSource !== "none",
      baseSha: String(assessment?.baseSha ?? current.baseSha ?? ""),
      issueRevision: String(assessment?.issueRevision ?? current.issueRevision ?? ""),
      staleReasons,
    };
    const requirements = requirementsOf(criteria, [], null);

    // -------------------------------------------------------- eligibility
    const eligibility = implementationEligibility(
      {
        ...deterministicFacts,
        assessmentOutcome: assessment?.outcome ?? null,
        decompositionRecommended:
          assessment?.dimensions?.decomposition?.recommended === true ||
          assessment?.assessment?.granularity?.decompositionRecommended === true,
        granularity: String(
          assessment?.dimensions?.granularity?.status ??
            assessment?.assessment?.granularity?.size ??
            "unknown",
        ),
        requirementsStatus: String(assessment?.dimensions?.requirements?.status ?? "unknown"),
      },
      mapping,
    );

    if (!eligibility.eligible) {
      // A resumable execution is the only eligible path when ownership exists.
      const resumable = resumed && eligibility.outcome === null;
      if (!resumable) {
        const outcome = eligibility.outcome ?? "requires-human";
        return blocked(
          outcome,
          eligibility.blockers.length > 0 ? eligibility.blockers : [`not-eligible:${outcome}`],
          eligibility.reasons.join(" ") || "The issue is not eligible for autonomous implementation.",
          {
            assessment: assessmentSummary,
            requirements,
            nextAction:
              outcome === "needs-decomposition"
                ? "Run issue-decompose for this issue first."
                : outcome === "blocked-dependency"
                  ? "Wait for the native blockers to close; a ready label does not satisfy a dependency."
                  : outcome === "already-in-progress"
                    ? "Inspect the owning run; do not start a second implementation."
                    : outcome === "assessment-inconclusive"
                      ? "Resolve the assessment disagreement before implementing."
                      : "Resolve the reported condition, then start a new run.",
            nextWorkflow:
              outcome === "needs-decomposition"
                ? "issue-decompose"
                : outcome === "assessment-inconclusive"
                  ? "issue-assess"
                  : null,
          },
        );
      }
    }

    // ------------------------------------------------------------ leases
    const lease = yield* step("lease", { returns: LeaseResultSchema }, leaseStep({
      payload,
      runId: run.id,
      leaseMinutes: limits.leaseMinutes,
      pullRequestNumber: resumed ? Number(ownedPullRequest.number) : null,
    }));
    if (!lease.acquired) {
      return blocked(
        "already-in-progress",
        [lease.expired ? "lease-expired-manual-release" : `lease-held-by:${lease.holder}`],
        lease.reason,
        {
          assessment: assessmentSummary,
          requirements,
          nextAction: lease.expired
            ? "Inspect the workspace, release the stale lease with `t3 workflow store delete`, then run again."
            : "Wait for the owning run to finish, or inspect it with `t3 workflow show`.",
        },
      );
    }

    let pullRequestNumber = resumed ? Number(ownedPullRequest.number) : 0;
    const checkpoint = function* (label: string, deadlineMs: number) {
      return yield* step(`budget-${label}`, { returns: OsSchema }, budgetStep({
        payload,
        runId: run.id,
        leaseMinutes: limits.leaseMinutes,
        pullRequestNumber: pullRequestNumber || null,
        deadlineMs,
        label,
      }));
    };

    // ---------------------------------------------------------- workspace
    const baseBranch = yield* step("base-branch", {
      returns: Schema.Struct({ branch: Schema.String }),
    }, io(async () => ({ branch: await resolveBaseBranch(payload.project, payload.baseBranch) })));

    const reusableWorktree =
      previousState?.worktreePath && existsSync(previousState.worktreePath) ? previousState.worktreePath : null;
    const recordedHead = stateMatches
      ? ([...(previousState?.groups ?? [])]
          .reverse()
          .map((group) => group.greenHead ?? group.redHead)
          .find((head): head is string => Boolean(head)) ?? null)
      : null;

    const workspace = yield* step("workspace", { returns: ProcessSchema }, io(async () => {
      const prepared = await prepareWorkspace({
        project: payload.project,
        repository: payload.repository,
        issue: payload.issue,
        baseBranch: baseBranch.branch,
        baseSha: current.baseSha,
        branch: (stateMatches ? previousState?.branch : undefined) ?? ownedPullRequest?.headRefName ?? branchName(payload.issue),
        adoptPath: payload.worktree ?? reusableWorktree,
        existingHead: recordedHead,
      });
      return prepared;
    }));
    if (!workspace.ok) {
      return blocked(
        "verification-unavailable",
        workspace.reasons.length > 0 ? workspace.reasons : [`workspace-unavailable: ${workspace.detail}`],
        workspace.detail || "The isolated implementation worktree could not be prepared.",
        {
          assessment: assessmentSummary,
          requirements,
          nextAction:
            "Inspect the existing worktree and branch. An unrelated, dirty or unrecorded workspace is never overwritten.",
        },
      );
    }

    // Recorded group evidence is only valid on the branch that earned it. Prove
    // every recorded RED and GREEN commit is reachable from this worktree's HEAD
    // before trusting a group as verified; otherwise a recreated worktree would
    // carry "verified" records for commits it does not contain.
    const recordedHeads = stateMatches
      ? [...new Set(
          (previousState?.groups ?? []).flatMap((group) =>
            [group.redHead, group.greenHead].filter((head): head is string => Boolean(head)),
          ),
        )]
      : [];
    const presentHeads: string[] = recordedHeads.length > 0
      ? (yield* step("verify-heads", {
          returns: Schema.Struct({ present: Schema.Array(Schema.String) }),
        }, io(async () => {
          const present: string[] = [];
          for (const head of recordedHeads) {
            const reachable = await git(workspace.worktree, ["merge-base", "--is-ancestor", head, "HEAD"]);
            if (reachable.ok) present.push(head);
          }
          return { present };
        }))).present
      : [];

    const registration = previousState?.projectRegistered
      ? { registered: true, detail: "already registered" }
      : yield* step("register-project", { returns: RegistrationSchema }, io(() =>
          registerProject(workspace.worktree, `${payload.repository} issue ${payload.issue}`),
        ));

    const worktree = workspace.worktree;
    const branch = workspace.branch;
    let currentHead = workspace.head;

    // ------------------------------------------------------------- skills
    const skills = yield* step("skills", {
      returns: Schema.Struct({ tdd: SkillSchema, diagnosingBugs: SkillSchema }),
    }, io(async () => {
      const read = async (name: string, explicit: string | undefined) => {
        const candidates = [
          explicit,
          join(worktree, ".agents", "skills", name, "SKILL.md"),
          join(worktree, ".opencode", "skills", name, "SKILL.md"),
          join(worktree, ".claude", "skills", name, "SKILL.md"),
          join(homedir(), ".agents", "skills", name, "SKILL.md"),
          join(homedir(), ".config", "opencode", "skills", name, "SKILL.md"),
          join(homedir(), ".opencode", "skills", name, "SKILL.md"),
          join(homedir(), ".codex", "skills", name, "SKILL.md"),
        ].filter(Boolean) as string[];
        for (const path of candidates) {
          if (!existsSync(path)) continue;
          try {
            const text = await readFile(path, "utf8");
            return { requested: name, path, available: true, mode: "inlined-in-brief", text };
          } catch {
            // keep looking
          }
        }
        return { requested: name, path: candidates[0] ?? name, available: false, mode: "unavailable", text: "" };
      };
      return {
        tdd: await read("tdd", payload.skills?.tdd),
        diagnosingBugs: await read("diagnosing-bugs", payload.skills?.diagnosingBugs),
      };
    }));

    const ciConfig = yield* step("ci-config", {
      returns: Schema.Struct({ providers: Schema.Array(Schema.String), files: Schema.Array(Schema.String) }),
    }, io(() => readCiConfigFiles(worktree)));

    // --------------------------------------------------------- pull request
    /** Creates the draft PR or updates its body and phase marker. */
    const syncPullRequest = function* (
      label: string,
      phase: ImplementationPhase,
      body: { summary: string; sections?: string } | null,
    ) {
      return yield* step(`pr-${label}`, { returns: PullRequestSchema }, io(async () => {
        const existing = resumed
          ? await readPullRequestState(payload.repository, Number(ownedPullRequest.number))
          : await findOwnBranchPullRequest(payload.repository, branch);
        if (!existing.ok) {
          return {
            ok: false,
            number: null,
            url: null,
            isDraft: true,
            body: "",
            detail: existing.error ?? "pull request lookup failed",
          };
        }
        if (existing.pullRequest) {
          const pullRequest = existing.pullRequest;
          if (!markerBelongsToIssue(pullRequest.body, payload.repository, payload.issue)) {
            return {
              ok: false,
              number: pullRequest.number,
              url: pullRequest.url,
              isDraft: pullRequest.isDraft,
              body: pullRequest.body,
              detail: `pull request #${pullRequest.number} is on this branch but is not owned by this issue implementation`,
            };
          }
          const nextBody = body
            ? withPrMarker(body.sections ?? "", {
                repository: payload.repository,
                issue: payload.issue,
                runId: run.id,
                phase,
              })
            : withPrMarker(pullRequest.body, {
                repository: payload.repository,
                issue: payload.issue,
                runId: run.id,
                phase,
                ...(body?.summary ? { summary: body.summary } : {}),
              });
          const edited = await editPullRequestBody({
            repository: payload.repository,
            number: pullRequest.number,
            body: nextBody,
          });
          return edited.ok
            ? {
                ok: true,
                number: pullRequest.number,
                url: pullRequest.url,
                isDraft: pullRequest.isDraft,
                body: nextBody,
                detail: "updated the implementation pull request",
              }
            : {
                ok: false,
                number: pullRequest.number,
                url: pullRequest.url,
                isDraft: pullRequest.isDraft,
                body: pullRequest.body,
                detail: `could not record the implementation phase: ${edited.detail}`,
              };
        }

        const created = await createDraftPullRequest({
          repository: payload.repository,
          branch,
          baseBranch: workspace.baseBranch,
          title: (payload.pullRequest?.title ?? issue.title).slice(0, 120),
          body: withPrMarker(body?.sections ?? payload.pullRequest?.body ?? "", {
            repository: payload.repository,
            issue: payload.issue,
            runId: run.id,
            phase,
            summary:
              body?.summary ??
              `Implements #${payload.issue}. Produced by the issue-implement workflow; it becomes eligible for pr-prepare and pr-merge only once the workflow marks it ready.`,
          }),
          worktree,
        });
        if (!created.ok || !created.pullRequest) {
          return {
            ok: false,
            number: null,
            url: null,
            isDraft: true,
            body: "",
            detail: created.error ?? "draft pull request creation failed",
          };
        }
        const pullRequest = created.pullRequest;
        return pullRequest.isDraft
          ? {
              ok: true,
              number: pullRequest.number,
              url: pullRequest.url,
              isDraft: true,
              body: pullRequest.body,
              detail: "created the draft pull request",
            }
          : {
              ok: false,
              number: pullRequest.number,
              url: pullRequest.url,
              isDraft: false,
              body: pullRequest.body,
              detail: "the pull request was not created as a draft; refusing to continue",
            };
      }));
    };

    /**
     * The draft pull request is created lazily, after the first commit exists:
     * GitHub refuses a pull request whose head has no commits ahead of base.
     * Until then CI is observed on the branch head instead.
     */
    let lastPullRequest: { number: number | null; url: string | null; isDraft: boolean } | null =
      resumed && ownedPullRequest
        ? { number: Number(ownedPullRequest.number), url: String(ownedPullRequest.url ?? ""), isDraft: true }
        : null;
    const currentPullRequest = () => lastPullRequest;

    const ensurePullRequest = function* (
      label: string,
      phase: ImplementationPhase,
      body: { summary: string; sections?: string } | null,
    ) {
      const pr = yield* syncPullRequest(label, phase, body);
      if (!pr.ok || !pr.number) return pr;
      lastPullRequest = { number: Number(pr.number), url: pr.url, isDraft: pr.isDraft };
      if (pullRequestNumber === Number(pr.number)) return pr;
      pullRequestNumber = Number(pr.number);
      const lease = yield* step(`pr-lease-${label}`, { returns: LeaseResultSchema }, leaseStep({
        payload,
        runId: run.id,
        leaseMinutes: limits.leaseMinutes,
        pullRequestNumber,
      }));
      if (!lease.acquired) {
        return {
          ok: false,
          number: pullRequestNumber,
          url: pr.url,
          isDraft: true,
          body: pr.body,
          detail: `the pull request lease is held elsewhere: ${lease.reason}`,
        };
      }
      return pr;
    };

    // ----------------------------------------------------------- planning
    const reusablePlan =
      stateMatches && previousState?.plan && previousState.worktreePath === worktree
        ? (previousState.plan as PlanValue)
        : null;

    const modelsSeen: any[] = [];
    const availabilityFailures: any[] = [];
    const recordAvailability = (attempts: any[], role: string, fallbackReason: string) => {
      for (const attempt of attempts) {
        if (attempt.used) continue;
        availabilityFailures.push({
          role,
          model: attempt.model,
          reason: attempt.reason ?? fallbackReason,
        });
      }
    };

    const planning = reusablePlan
      ? { value: reusablePlan, thread: null as any, attempts: [] as any[], outcome: "done" as const }
      : yield* agentWithFallback({
          agent,
          name: "plan",
          role: "planning",
          model: resolved.planning,
          options: {
            project: worktree,
            interactionMode: "plan",
            runtimeMode: limits.runtimeMode,
            timeout: limits.planningTimeout,
            title: `Plan issue #${payload.issue}`,
            returns: PlanSchema,
            brief: planningBrief({
              repository: payload.repository,
              issue,
              parent: bundle.parent,
              criteria,
              criteriaLimitation: criteriaSelection.limitation,
              docs: bundle.base.docs ?? [],
              assessment,
              workspace: worktree,
              branch,
              baseSha: current.baseSha,
              skills,
              limits,
              revisionErrors: [],
              revisionWarnings: [],
            }),
          },
        });
    modelsSeen.push(...planning.attempts);
    if (!reusablePlan) recordAvailability(planning.attempts, "planning", "planning model unavailable");
    if (planning.outcome === "failed") {
      return blocked(
        "verification-unavailable",
        [`planning-model-unavailable: ${planning.reason ?? "unknown"}`],
        "The planning session could not run, so no implementation plan exists.",
        {
          assessment: assessmentSummary,
          requirements,
          models: modelsSeen,
          availabilityFailures,
          nextAction: "Resolve provider availability or the model configuration, then run again.",
        },
      );
    }
    let plan = planning.value as PlanValue;

    const validate = (candidate: PlanValue) =>
      validatePlan({
        plan: candidate as unknown as ImplementationPlan,
        criteria,
        maxGroups: limits.maxGroups,
        minGroupRationaleChars: limits.minGroupRationaleChars,
      });

    let validation = yield* step("validate-plan", { returns: PlanValidationSchema }, Effect.sync(() => validate(plan)));
    if (!validation.ok && planning.thread) {
      const revised = yield* agent.try("revise-plan-1", {
        thread: planning.thread,
        timeout: limits.planningTimeout,
        returns: PlanSchema,
        brief: [
          "The proposed plan failed deterministic validation. Correct it; do not defend it.",
          "",
          "## Errors",
          ...validation.errors.map((error) => `- ${error}`),
          ...(validation.warnings.length > 0
            ? ["", "## Warnings", ...validation.warnings.map((warning) => `- ${warning}`)]
            : []),
          "",
          "Return the complete corrected plan in the same schema. Keep every valid behavior and group.",
          "Do not drop an original criterion to make validation pass: cover it or explain in unresolvedQuestions why it is out of scope for this issue.",
        ].join("\n"),
      });
      if (revised.outcome !== "failed") {
        plan = revised.value as PlanValue;
        validation = yield* step("validate-plan-1", { returns: PlanValidationSchema }, Effect.sync(() => validate(plan)));
      }
    }
    if (!validation.ok) {
      return blocked(
        "implementation-incomplete",
        [`plan-invalid: ${validation.errors.slice(0, 3).join("; ")}`],
        "The planning session did not produce a plan whose behaviors and groups can be verified.",
        {
          assessment: assessmentSummary,
          requirements,
          models: modelsSeen,
          availabilityFailures,
          nextAction: "Inspect the planning thread on this run and correct the issue scope or the model configuration.",
        },
      );
    }

    const behaviorMap = new Map(plan.behaviors.map((behavior) => [behavior.id, behavior]));
    const criteriaById = new Map(criteria.map((criterion) => [criterion.id, criterion]));

    // ------------------------------------------------------- shared state
    const observations: Array<{ label: string; head: string; state: string; evidence: string }> = [];
    const progress: Array<{ group: string; classification: string; before: string[]; after: string[] }> = [];
    const escalations: any[] = [];
    let correctionsUsed = 0;
    let redAttemptsUsed = 0;
    let inconclusiveCount = 0;
    let infrastructureRetriesUsed = 0;
    let lastObservation: Observation | null = null;

    const groupRecords: GroupRecordValue[] = plan.groups.map((group) => {
      const previous = stateMatches
        ? previousState?.groups?.find((candidate) => candidate.id === group.id)
        : undefined;
      return {
        id: group.id,
        title: group.title,
        kind: group.kind,
        behaviorIds: group.behaviorIds,
        criteria: [...new Set(group.behaviorIds.flatMap((id) => behaviorMap.get(id)?.criteria ?? []))],
        expectedRed: group.expectedRed,
        rationale: group.rationale,
        status: previous?.status ?? "pending",
        redHead: previous?.redHead ?? null,
        redVerdict: previous?.redVerdict ?? null,
        redEvidence: previous?.redEvidence ?? null,
        greenHead: previous?.greenHead ?? null,
        greenState: previous?.greenState ?? null,
        corrections: previous?.corrections ?? 0,
        testFiles: previous?.testFiles ?? [],
        notes: previous?.notes ?? [],
      };
    });

    // A resumed run whose recorded commits are not reachable replays those
    // groups from scratch instead of inheriting "verified" state that this
    // branch does not contain.
    const evidence = missingGroupEvidence({ groups: groupRecords, presentHeads });
    if (evidence.staleGroups.length > 0) {
      for (const group of groupRecords) {
        if (!evidence.staleGroups.includes(group.id)) continue;
        group.status = "pending";
        group.redHead = null;
        group.redVerdict = null;
        group.redEvidence = null;
        group.greenHead = null;
        group.greenState = null;
        group.notes = [...group.notes, "Recorded commits were not present on this branch; the group is replayed."];
      }
    }

    const stateOf = (status: string, verification: FinalVerification | null) => () => ({
      version: 1,
      repository: payload.repository,
      issue: payload.issue,
      runId: run.id,
      baseBranch: workspace.baseBranch,
      baseSha: current.baseSha,
      issueRevision: current.issueRevision,
      branch,
      worktreePath: worktree,
      mainPath: workspace.mainPath,
      projectRegistered: registration.registered,
      pullRequestNumber,
      pullRequestUrl: currentPullRequest()?.url ?? null,
      criteria,
      plan,
      groups: groupRecords,
      escalations,
      availabilityFailures,
      corrections: correctionsUsed,
      redAttempts: redAttemptsUsed,
      finalVerification: verification,
      status,
    });
    const saveState = function* (label: string, status: string, verification: FinalVerification | null) {
      yield* step(`state-${label}`, { returns: OkSchema }, writeStateStep(payload, stateOf(status, verification)));
    };
    yield* saveState("planned", "planning", null);

    // ----------------------------------------------------------- escalation
    const diffOf = function* (label: string, against: string) {
      return yield* step(`diff-${label}`, { returns: DiffSchema }, io(() => attemptDiff(worktree, against)));
    };
    const prDiffOf = function* (label: string) {
      return yield* step(`prdiff-${label}`, { returns: DiffSchema }, io(() => prDiff(worktree, workspace.baseBranch)));
    };
    const headOf = function* (label: string) {
      return yield* step(`head-${label}`, {
        returns: Schema.Struct({ head: Schema.String }),
      }, io(async () => ({ head: (await git(worktree, ["rev-parse", "HEAD"])).stdout.trim() })));
    };

    const historyLine = (excludeId: string) =>
      groupRecords
        .filter((group) => group.id !== excludeId)
        .flatMap((group) => [
          `${group.id} (${group.status}): red=${group.redVerdict ?? "none"} corrections=${group.corrections}`,
          ...group.notes,
        ])
        .join("\n");

    const discoveryNotes = () =>
      groupRecords
        .filter((group) => group.status === "verified")
        .flatMap((group) => [
          `${group.id} verified at ${String(group.greenHead ?? "").slice(0, 10)}`,
          ...group.notes,
        ]);

    const placeholderGroup: GroupRecordValue = {
      id: "planning",
      title: "Initial plan",
      kind: "group",
      behaviorIds: [],
      criteria: [],
      expectedRed: "",
      rationale: "",
      status: "pending",
      redHead: null,
      redVerdict: null,
      redEvidence: null,
      greenHead: null,
      greenState: null,
      corrections: 0,
      testFiles: [],
      notes: [],
    };

    const resolveEscalation = function* (
      label: string,
      decision: EscalationDecision,
      group: GroupRecordValue | null,
    ) {
      if (!decision.escalate) return null;
      const diff = yield* prDiffOf(`escalation-${label}`);
      const diagnosis = yield* agentWithFallback({
        agent,
        name: `diagnosis-${label}`,
        role: "diagnosis",
        model: resolved.diagnosis,
        options: {
          project: worktree,
          interactionMode: "plan",
          runtimeMode: limits.runtimeMode,
          timeout: limits.planningTimeout,
          title: `Diagnose issue #${payload.issue}: ${decision.trigger}`,
          returns: DiagnosisOutput,
          brief: diagnosisBrief({
            repository: payload.repository,
            issue,
            group: group ?? placeholderGroup,
            criteria,
            question: decision.question,
            evidence: decision.evidence,
            workspace: worktree,
            head: currentHead,
            observation: lastObservation ?? emptyObservation(current.baseSha, workspace.baseBranch),
            history: escalations
              .map((entry) => `${entry.trigger}: ${entry.question} -> resolved=${entry.resolved}`)
              .join("\n"),
            diff: diff.patch.slice(0, 12_000),
          }),
        },
      });
      modelsSeen.push(...diagnosis.attempts);
      if (diagnosis.outcome === "failed") {
        recordAvailability(diagnosis.attempts, "diagnosis", diagnosis.reason ?? "diagnosis unavailable");
        escalations.push({
          groupId: group?.id ?? null,
          trigger: decision.trigger ?? "unknown",
          question: decision.question,
          evidence: decision.evidence,
          instanceId: resolved.diagnosis.instanceId,
          model: resolved.diagnosis.model,
          resolved: false,
          detail: `strong model unavailable after ${diagnosis.attempts.length} attempt(s): ${diagnosis.reason ?? "unknown"}`,
        });
        return null;
      }
      escalations.push({
        groupId: group?.id ?? null,
        trigger: decision.trigger ?? "unknown",
        question: decision.question,
        evidence: decision.evidence,
        instanceId: diagnosis.model.instanceId,
        model: diagnosis.model.model,
        resolved: Boolean(diagnosis.value.resolved),
        detail: String(diagnosis.value.rootCause).slice(0, 400),
      });
      return diagnosis.value as any;
    };

    // The plan's own architectural claims only escalate when their evidence
    // names a file this implementation actually changes.
    const initialDiff = yield* prDiffOf("initial");
    const architecturalSignals = architecturalSignalsFromPlan(
      plan.architecturalChanges as ArchitecturalChange[],
      initialDiff.files,
    );
    const initialEscalation = escalationDecision({
      enabled: limits.escalationEnabled,
      maxEscalations: limits.maxEscalations,
      escalationsUsed: escalations.length,
      architecturalThreshold: limits.architecturalThreshold,
      agentSignal: plan.agentSignal as AgentSignal | null,
      architecturalSignals,
      attemptsWithoutProgress: 0,
      progressThreshold: limits.progressThreshold,
      question: null,
      previousEscalations: [],
    });
    if (initialEscalation.escalate) {
      const diagnosis = yield* resolveEscalation("initial", initialEscalation, null);
      if (diagnosis && diagnosis.recommendation.length > 0) {
        plan = {
          ...plan,
          notes: [
            plan.notes,
            `Strong-model direction (${initialEscalation.trigger}): ${diagnosis.rootCause} ${diagnosis.recommendation.join(" ")}`,
          ].join("\n"),
        };
        yield* step("replan-note", { returns: OkSchema }, writeStateStep(payload, stateOf("planning", null)));
      }
    }

    // ------------------------------------------------------------- CI wait
    const waitForCi = function* (label: string, sha: string) {
      let poll = 0;
      let deadline = 0;
      let observation = emptyObservation(sha, workspace.baseBranch);
      while (true) {
        const observed = yield* step(`ci-${label}-${poll}`, { returns: ObserveSchema }, io((signal) =>
          observe({
            repository: payload.repository,
            number: pullRequestNumber,
            sha,
            base: workspace.baseBranch,
            required: limits.require,
            providers: limits.providers,
            includeMergeRef: limits.includeMergeRef,
            protectionPolicy: limits.protectionPolicy,
            reviewsPolicy: limits.reviewsPolicy,
            deadlineMs: deadline,
            timeoutMinutes: limits.ciTimeoutMinutes,
            signal,
          }),
        ));
        observation = observed.observation as Observation;
        deadline = deadline || observed.deadlineMs;
        observations.push({
          label,
          head: observation.head,
          state: observation.state,
          evidence: observation.evidence,
        });
        if (!["pending", "none", "unknown"].includes(observation.state)) break;
        if (observed.nowMs > deadline) break;
        yield* sleep(`ci-wait-${label}-${poll}`, `${limits.ciPollSeconds} seconds`);
        poll += 1;
      }
      lastObservation = observation;
      return observation;
    };

    const retryInfrastructure = function* (label: string, observation: Observation) {
      if (infrastructureRetriesUsed >= limits.infrastructureRetries) return null;
      const failing = observation.checks.find(
        (check: any) => check.bucket === "fail" || check.bucket === "cancel",
      );
      if (!failing) return null;
      const retried = yield* step(`ci-retry-${label}`, {
        returns: Schema.Struct({ ok: Schema.Boolean, detail: Schema.String }),
      }, io((signal) => retryCheck(failing as any, payload.repository, signal)));
      infrastructureRetriesUsed += 1;
      if (!retried.ok) return null;
      yield* sleep(`ci-retry-wait-${label}`, `${limits.ciPollSeconds} seconds`);
      return yield* waitForCi(`${label}-retry`, observation.head);
    };

    const pushStep = function* (label: string, input: {
      expectedHead: string;
      message: string;
      marker: string;
    }) {
      return yield* step(`push-${label}`, { returns: PushSchema }, io(() =>
        commitAndPush({
          worktree,
          mainPath: workspace.mainPath,
          branch,
          expectedHead: input.expectedHead,
          message: input.message,
          marker: input.marker,
        }),
      ));
    };

    // --------------------------------------------------------------- groups
    const exhaustedResult = function* (label: string, groupId: string | null) {
      yield* saveState(`budget-${label}`, "blocked", null);
      return blocked(
        "budget-exhausted",
        ["execution-budget-exhausted"],
        "The configured execution budget was exhausted before the issue was fully implemented.",
        {
          assessment: assessmentSummary,
          requirements: requirementsOf(criteria, groupRecords, null),
          plan: planSummaryOf(plan, groupRecords),
          groups: groupRecords.map(groupOf),
          pullRequest: currentPullRequest(),
          branch,
          worktree,
          headSha: currentHead,
          corrections: correctionsUsed,
          progress,
          escalations,
          models: modelsSeen,
          availabilityFailures,
          ci: { executions: observations.length, observations, providers: ciConfig.providers, configFiles: ciConfig.files },
          nextAction: "Resume with a larger budget or complete the remaining work manually.",
        },
      );
    };

    let failedGroup: string | null = null;
    let failureReason = "";
    let replannedOnce = false;

    for (let groupIndex = 0; groupIndex < groupRecords.length; groupIndex += 1) {
      const group = groupRecords[groupIndex];
      if (group.status === "verified" || group.status === "already-passing") continue;

      const checkpointBefore = yield* checkpoint(`group-${group.id}`, clock.deadlineMs);
      if (!checkpointBefore.owned) {
        return blocked(
          "already-in-progress",
          [`lock-lost:${checkpointBefore.holder}`],
          "Another run took ownership of this implementation.",
          { branch, worktree, headSha: currentHead, pullRequest: currentPullRequest() },
        );
      }
      if (checkpointBefore.expiredBudget) {
        return yield* exhaustedResult(`start-${group.id}`, group.id);
      }

      const behaviors = group.behaviorIds
        .map((id) => behaviorMap.get(id))
        .filter((behavior): behavior is Behavior => Boolean(behavior));

      // ------------------------------------------------------------- RED
      let redAccepted = group.status === "red" && group.redVerdict === "expected-failure";
      let redObservation: Observation | null = null;
      let redVerdict = group.redVerdict ?? "";
      let redDetail = "";
      let redOffending: string[] = [];
      let redAttempt = 0;
      let testFiles = group.testFiles;

      while (!redAccepted) {
        if (redAttempt >= limits.redAttempts) {
          failedGroup = group.id;
          failureReason = `no valid RED evidence after ${limits.redAttempts} attempt(s)`;
          break;
        }
        const tick = yield* checkpoint(`red-${group.id}-${redAttempt}`, clock.deadlineMs);
        if (!tick.owned) {
          return blocked(
            "already-in-progress",
            [`lock-lost:${tick.holder}`],
            "Another run took ownership during the RED stage.",
            { branch, worktree, headSha: currentHead, pullRequest: currentPullRequest() },
          );
        }
        if (tick.expiredBudget) return yield* exhaustedResult(`red-${group.id}-${redAttempt}`, group.id);

        redAttempt += 1;
        redAttemptsUsed += 1;
        const tag = `${group.id}-${redAttempt}`;
        const before = (yield* headOf(`red-${tag}`)).head;
        currentHead = before;

        const tests = yield* agentWithFallback({
          agent,
          name: `tests-${tag}`,
          role: "tests",
          model: resolved.tests,
          options: {
            project: worktree,
            interactionMode: "default",
            runtimeMode: limits.runtimeMode,
            timeout: limits.tddTimeout,
            title: `Issue #${payload.issue}: RED ${group.id}`,
            returns: TestsOutput,
            brief: testsBrief({
              repository: payload.repository,
              issue,
              criteria,
              group,
              behaviors,
              workspace: worktree,
              baseSha: current.baseSha,
              head: before,
              skill: skills.tdd,
              discoveryNotes: discoveryNotes(),
              correction:
                redVerdict && redVerdict !== "expected-failure"
                  ? { verdict: redVerdict, detail: redDetail, offendingFiles: redOffending }
                  : null,
            }),
          },
          beforeFallback: ({ attempt }) =>
            Effect.gen(function* () {
              const check = yield* step(`red-reconcile-${tag}-${attempt}`, { returns: DiffSchema }, io(() =>
                attemptDiff(worktree, before),
              ));
              if (check.headMoved) {
                return { safe: false, detail: "the failed session moved HEAD; reconcile the worktree first" };
              }
              if (check.files.length > 0) {
                return { safe: false, detail: `the failed session left ${check.files.length} changed file(s)` };
              }
              return { safe: true, detail: "" };
            }),
        });
        modelsSeen.push(...tests.attempts);
        if (tests.outcome === "failed") {
          recordAvailability(tests.attempts, "tests", String(tests.reason ?? "tests model unavailable"));
          const outputFailure = /result did not fit|did not return a result|turn was stopped/i.test(
            String(tests.reason ?? ""),
          );
          if (outputFailure) {
            redVerdict = "invalid";
            redDetail = `The RED session did not return a usable result: ${String(tests.reason ?? "")}`;
            continue;
          }
          return blocked(
            "verification-unavailable",
            [`tests-model-unavailable: ${tests.reason ?? "unknown"}`],
            "The RED session could not run.",
            {
              assessment: assessmentSummary,
              requirements: requirementsOf(criteria, groupRecords, null),
              plan: planSummaryOf(plan, groupRecords),
              groups: groupRecords.map(groupOf),
              branch,
              worktree,
              headSha: currentHead,
              models: modelsSeen,
              availabilityFailures,
              pullRequest: currentPullRequest(),
            },
          );
        }
        const testsValue = tests.value as any;

        const diff = yield* diffOf(`red-${tag}`, before);
        if (diff.headMoved) {
          return blocked(
            "already-in-progress",
            ["agent-moved-head"],
            "The RED session committed or moved HEAD; the workflow owns commits.",
            {
              assessment: assessmentSummary,
              groups: groupRecords.map(groupOf),
              branch,
              worktree,
              headSha: currentHead,
              models: modelsSeen,
              pullRequest: currentPullRequest(),
            },
          );
        }
        const separation = testOnlyDiff({ files: diff.files, allowedSupportFiles: redSupportOf(testsValue, diff.files) });
        if (testsValue.testOnly === false || (testsValue.productionChanges ?? []).length > 0 || !separation.ok) {
          redVerdict = "invalid";
          redOffending =
            (testsValue.productionChanges ?? []).length > 0
              ? testsValue.productionChanges
              : separation.offending;
          redDetail = `The RED change touched non-test files: ${redOffending.join(", ") || "unknown"}. Tests and implementation must be separate commits.`;
          group.notes.push(`RED attempt ${redAttempt}: rejected, production files changed`);
          continue;
        }
        if (diff.files.length === 0) {
          redVerdict = "invalid";
          redDetail = "The RED session produced no test change.";
          group.notes.push(`RED attempt ${redAttempt}: no change`);
          continue;
        }

        testFiles = diff.files.filter(isTestPath);
        const push = yield* pushStep(`red-${tag}`, {
          expectedHead: before,
          message: `test(issue #${payload.issue}): ${group.title}`,
          marker: attemptMarker(run.id, `red:${group.id}`, redAttempt),
        });
        if (!push.ok) {
          return blocked(
            "verification-unavailable",
            [`red-push-failed: ${push.detail}`],
            "The RED commit could not be published, so remote verification is impossible.",
            {
              assessment: assessmentSummary,
              requirements: requirementsOf(criteria, groupRecords, null),
              plan: planSummaryOf(plan, groupRecords),
              groups: groupRecords.map(groupOf),
              branch,
              worktree,
              headSha: currentHead,
              pullRequest: currentPullRequest(),
            },
          );
        }
        currentHead = push.head;
        group.redHead = push.head;
        group.status = "red";
        group.testFiles = testFiles;
        // The first commit makes the branch publishable as a draft PR; from
        // here every remote observation has a real PR to build a merge ref for.
        const draft = yield* ensurePullRequest(`red-${tag}`, "red", null);
        if (!draft.ok) {
          return blocked(
            "verification-unavailable",
            [`pull-request-unavailable: ${draft.detail}`],
            "A draft pull request is required to obtain remote verification and it could not be established.",
            {
              assessment: assessmentSummary,
              requirements: requirementsOf(criteria, groupRecords, null),
              plan: planSummaryOf(plan, groupRecords),
              groups: groupRecords.map(groupOf),
              branch,
              worktree,
              headSha: currentHead,
              pullRequest: currentPullRequest(),
            },
          );
        }
        yield* saveState(`red-${tag}`, "red", null);

        let observation = yield* waitForCi(`red-${tag}`, push.head);
        if (["pending", "none", "unknown"].includes(observation.state)) {
          const retried = yield* retryInfrastructure(`red-${tag}`, observation);
          if (retried) observation = retried;
        }
        redObservation = observation;

        if (["pending", "none", "unknown"].includes(observation.state)) {
          inconclusiveCount += 1;
          if (inconclusiveCount > limits.inconclusive) {
            return blocked(
              "verification-unavailable",
              ["ci-evidence-insufficient"],
              "Remote CI evidence did not become available for the RED commit.",
              {
                assessment: assessmentSummary,
                requirements: requirementsOf(criteria, groupRecords, null),
                plan: planSummaryOf(plan, groupRecords),
                groups: groupRecords.map(groupOf),
                branch,
                worktree,
                headSha: currentHead,
                pullRequest: currentPullRequest(),
                ci: { executions: observations.length, observations, providers: ciConfig.providers, configFiles: ciConfig.files },
                nextAction: "Inspect the CI configuration and provider access; a failing pipeline is not RED evidence.",
              },
            );
          }
          redVerdict = "missing-evidence";
          redDetail = `No usable CI result was observed for ${push.head.slice(0, 12)} (${observation.state}).`;
          continue;
        }

        const redAssessment = assessRed({
          observation,
          expectedTest: testsValue.expectedTest,
          expectedFailure: testsValue.expectedFailure,
        });
        redVerdict = redAssessment.verdict;
        redDetail = redAssessment.detail;
        group.redVerdict = redAssessment.verdict;
        observations.push({
          label: `red-verdict-${tag}`,
          head: observation.head,
          state: redAssessment.verdict,
          evidence: redDetail,
        });

        if (redAssessment.verdict === "expected-failure") {
          group.redEvidence = [
            redDetail,
            ...redAssessment.matchingFailures.slice(0, 5),
            `commit ${push.head}`,
          ].join("\n");
          group.status = "red";
          group.redHead = push.head;
          group.notes.push(`RED verified at ${push.head.slice(0, 10)}`);
          redAccepted = true;
          yield* saveState(`red-ok-${tag}`, "red", null);
          break;
        }

        if (redAssessment.verdict === "already-passing") {
          const investigation = yield* agentWithFallback({
            agent,
            name: `investigate-${tag}`,
            role: "verification",
            model: resolved.verification,
            options: {
              project: worktree,
              interactionMode: "plan",
              runtimeMode: limits.runtimeMode,
              timeout: limits.tddTimeout,
              title: `Issue #${payload.issue}: investigate already-passing tests`,
              returns: InvestigationOutput,
              brief: investigationBrief({
                repository: payload.repository,
                issue,
                group,
                workspace: worktree,
                head: push.head,
                tests: testFiles,
                observation,
              }),
            },
          });
          modelsSeen.push(...investigation.attempts);
          if (investigation.outcome === "failed") {
            recordAvailability(
              investigation.attempts,
              "verification",
              String(investigation.reason ?? "investigation unavailable"),
            );
            redDetail = `The tests already pass and the investigation failed: ${investigation.reason ?? "unknown"}`;
            continue;
          }
          const verdict = (investigation.value as any).verdict;
          if (verdict === "already-implemented") {
            group.status = "already-passing";
            group.redVerdict = "already-passing";
            group.redEvidence = [
              "The required behavior already existed; no manufactured RED cycle was recorded.",
              ...(investigation.value as any).evidence.slice(0, 5),
            ].join("\n");
            group.notes.push(
              `Required behavior already present; regression tests added at ${push.head.slice(0, 10)}.`,
              `Investigation: ${(investigation.value as any).recommendation}`,
            );
            group.greenHead = push.head;
            group.greenState = "passing";
            group.status = "verified";
            yield* saveState(`already-${tag}`, "verifying", null);
            break;
          }
          redDetail = `${verdict}: ${(investigation.value as any).recommendation}`;
          group.notes.push(`RED attempt ${redAttempt}: tests passed; ${verdict}`);
          continue;
        }

        if (redAssessment.verdict === "infrastructure") {
          const retried = yield* retryInfrastructure(`red-infra-${tag}`, observation);
          if (retried) {
            const retriedAssessment = assessRed({
              observation: retried,
              expectedTest: testsValue.expectedTest,
              expectedFailure: testsValue.expectedFailure,
            });
            redVerdict = retriedAssessment.verdict;
            redDetail = retriedAssessment.detail;
            if (retriedAssessment.verdict === "expected-failure") {
              group.redEvidence = [redDetail, `commit ${push.head}`].join("\n");
              group.status = "red";
              group.redHead = push.head;
              group.notes.push(`RED verified after an infrastructure retry at ${push.head.slice(0, 10)}`);
              redAccepted = true;
              yield* saveState(`red-ok-retry-${tag}`, "red", null);
              break;
            }
          }
          group.notes.push(`RED attempt ${redAttempt}: infrastructure failure`);
          continue;
        }

        group.notes.push(`RED attempt ${redAttempt}: ${redAssessment.verdict} — ${redAssessment.detail}`);
      }

      if (failedGroup === group.id) break;
      if (group.status === "verified") continue;

      // ----------------------------------------------------------- GREEN
      let greenAccepted = false;
      let greenAttempt = 0;
      let stagnation = 0;
      let diagnosis: any = null;

      while (!greenAccepted) {
        if (failedGroup === group.id) break;
        if (correctionsUsed >= limits.corrections) {
          failedGroup = group.id;
          failureReason = "correction budget exhausted";
          break;
        }
        if (greenAttempt >= limits.corrections + 2) {
          failedGroup = group.id;
          failureReason = "attempt budget exhausted";
          break;
        }
        const tick = yield* checkpoint(`green-${group.id}-${greenAttempt}`, clock.deadlineMs);
        if (!tick.owned) {
          return blocked(
            "already-in-progress",
            [`lock-lost:${tick.holder}`],
            "Another run took ownership during implementation.",
            { branch, worktree, headSha: currentHead, pullRequest: currentPullRequest() },
          );
        }
        if (tick.expiredBudget) return yield* exhaustedResult(`green-${group.id}-${greenAttempt}`, group.id);

        greenAttempt += 1;
        const tag = `${group.id}-${greenAttempt}`;
        const before = (yield* headOf(`green-${tag}`)).head;
        currentHead = before;

        const failureContext =
          greenAttempt > 1
            ? {
                observation: redObservation ?? lastObservation ?? emptyObservation(before, workspace.baseBranch),
                history: historyLine(group.id),
                diagnosis,
              }
            : null;

        const implementation = yield* agentWithFallback({
          agent,
          name: `implement-${tag}`,
          role: "implementation",
          model: resolved.implementation,
          options: {
            project: worktree,
            interactionMode: "default",
            runtimeMode: limits.runtimeMode,
            timeout: limits.tddTimeout,
            title: `Issue #${payload.issue}: GREEN ${group.id}`,
            returns: ImplementationOutput,
            brief: implementationBrief({
              repository: payload.repository,
              issue,
              criteria,
              group,
              behaviors,
              workspace: worktree,
              head: before,
              testFiles,
              redEvidence: group.redEvidence ?? "",
              redVerdict: group.redVerdict ?? "expected-failure",
              discoveryNotes: discoveryNotes(),
              skills,
              refactor: limits.refactor,
              failure: failureContext,
            }),
          },
          beforeFallback: ({ attempt }) =>
            Effect.gen(function* () {
              const check = yield* step(`impl-reconcile-${tag}-${attempt}`, { returns: DiffSchema }, io(() =>
                attemptDiff(worktree, before),
              ));
              if (check.headMoved) {
                return { safe: false, detail: "the failed session moved HEAD; reconcile the worktree first" };
              }
              if (check.files.length > 0) {
                return { safe: false, detail: `the failed session left ${check.files.length} changed file(s)` };
              }
              return { safe: true, detail: "" };
            }),
        });
        modelsSeen.push(...implementation.attempts);
        if (implementation.outcome === "failed") {
          recordAvailability(
            implementation.attempts,
            "implementation",
            String(implementation.reason ?? "implementation unavailable"),
          );
          const fallbackBlocked = (implementation as any).fallbackBlocked;
          return blocked(
            "verification-unavailable",
            [
              `implementation-model-unavailable: ${implementation.reason ?? "unknown"}`,
              ...(fallbackBlocked ? [`fallback-blocked: ${fallbackBlocked.detail}`] : []),
            ],
            "The implementation session could not run and the workspace must be reconciled first.",
            {
              assessment: assessmentSummary,
              requirements: requirementsOf(criteria, groupRecords, null),
              plan: planSummaryOf(plan, groupRecords),
              groups: groupRecords.map(groupOf),
              branch,
              worktree,
              headSha: currentHead,
              models: modelsSeen,
              availabilityFailures,
              pullRequest: currentPullRequest(),
              nextAction: "Inspect the worktree for leftover changes, then run again.",
            },
          );
        }
        const implementationValue = implementation.value as any;

        const diff = yield* diffOf(`green-${tag}`, before);
        if (diff.headMoved) {
          return blocked(
            "already-in-progress",
            ["agent-moved-head"],
            "The implementation session moved HEAD; the workflow owns commits.",
            {
              assessment: assessmentSummary,
              groups: groupRecords.map(groupOf),
              branch,
              worktree,
              headSha: currentHead,
              models: modelsSeen,
              pullRequest: currentPullRequest(),
            },
          );
        }
        if (diff.files.length === 0) {
          group.corrections += 1;
          correctionsUsed += 1;
          stagnation += 1;
          group.notes.push(`GREEN attempt ${greenAttempt}: no change`);
          progress.push({ group: group.id, classification: "no-observable-progress", before: [], after: [] });
          const decision = escalationDecision({
            enabled: limits.escalationEnabled,
            maxEscalations: limits.maxEscalations,
            escalationsUsed: escalations.length,
            architecturalThreshold: limits.architecturalThreshold,
            agentSignal: null,
            architecturalSignals: [],
            attemptsWithoutProgress: stagnation,
            progressThreshold: limits.progressThreshold,
            question: `Why does the implementation for ${group.id} produce no change?`,
            previousEscalations: escalations,
          });
          if (decision.escalate) {
            diagnosis = yield* resolveEscalation(`${group.id}-nochange-${greenAttempt}`, decision, group);
          }
          continue;
        }

        const push = yield* pushStep(`green-${tag}`, {
          expectedHead: before,
          message: `feat(issue #${payload.issue}): ${group.title}`,
          marker: attemptMarker(run.id, `green:${group.id}`, greenAttempt),
        });
        if (!push.ok) {
          return blocked(
            "verification-unavailable",
            [`green-push-failed: ${push.detail}`],
            "The implementation commit could not be published, so remote verification is impossible.",
            {
              assessment: assessmentSummary,
              requirements: requirementsOf(criteria, groupRecords, null),
              plan: planSummaryOf(plan, groupRecords),
              groups: groupRecords.map(groupOf),
              branch,
              worktree,
              headSha: currentHead,
              pullRequest: currentPullRequest(),
            },
          );
        }
        currentHead = push.head;
        group.greenHead = push.head;
        group.status = "green";
        yield* saveState(`green-${tag}`, "green", null);

        let observation = yield* waitForCi(`green-${tag}`, push.head);
        if (["pending", "none", "unknown"].includes(observation.state) || observation.infrastructure) {
          const retried = yield* retryInfrastructure(`green-${tag}`, observation);
          if (retried) observation = retried;
        }

        if (observation.state === "passing") {
          const integrity = testIntegritySignals({
            redTests: (redObservation?.tests ?? []) as any[],
            greenTests: (observation.tests ?? []) as any[],
            redTestsComplete: Boolean(redObservation?.testsComplete),
            greenTestsComplete: observation.testsComplete,
            changedTestFiles: diff.files.filter(isTestPath),
            redTestFiles: group.testFiles,
            documentedReason:
              (implementationValue.testAdjustments ?? [])
                .filter((entry: any) => entry.justified)
                .map((entry: any) => `${entry.test}: ${entry.reason}`)
                .join("; ") || null,
          });
          if (integrity.blocking) {
            group.notes.push(`Test integrity failure: ${integrity.signals.join(", ")}`);
            group.corrections += 1;
            correctionsUsed += 1;
            progress.push({
              group: group.id,
              classification: "test-weakened",
              before: integrity.signals,
              after: [],
            });
            redObservation = observation;
            continue;
          }
          if (integrity.signals.length > 0) {
            group.notes.push(
              ...integrity.signals.map((signal) => `Recorded test adjustment: ${signal}`),
              ...(implementationValue.testAdjustments ?? []).map(
                (entry: any) => `Test adjustment ${entry.test}: ${entry.reason}`,
              ),
            );
          }
          if (implementationValue.documentation?.required && !implementationValue.documentation.reviewed) {
            group.notes.push("Documentation was reported as required but not confirmed as reviewed.");
          }
          if (implementationValue.refactor) group.notes.push(`Refactor: ${implementationValue.refactor}`);
          group.status = "verified";
          group.greenState = "passing";
          group.greenHead = push.head;
          group.notes.push(`GREEN verified at ${push.head.slice(0, 10)}`);
          lastObservation = observation;
          greenAccepted = true;
          yield* saveState(`verified-${tag}`, "verifying", null);
          break;
        }

        if (["pending", "none", "unknown"].includes(observation.state)) {
          inconclusiveCount += 1;
          progress.push({ group: group.id, classification: "inconclusive", before: [], after: [] });
          if (inconclusiveCount > limits.inconclusive) {
            return blocked(
              "verification-unavailable",
              ["ci-evidence-insufficient"],
              "Remote CI evidence did not become available for the implementation commit.",
              {
                assessment: assessmentSummary,
                requirements: requirementsOf(criteria, groupRecords, null),
                plan: planSummaryOf(plan, groupRecords),
                groups: groupRecords.map(groupOf),
                branch,
                worktree,
                headSha: currentHead,
                pullRequest: currentPullRequest(),
                ci: { executions: observations.length, observations, providers: ciConfig.providers, configFiles: ciConfig.files },
                nextAction: "Inspect why the configured checks did not execute on this commit.",
              },
            );
          }
          continue;
        }

        if (observation.infrastructure) {
          progress.push({ group: group.id, classification: "infrastructure-failure", before: [], after: [] });
          group.notes.push(`GREEN attempt ${greenAttempt}: infrastructure failure, no correction consumed`);
          continue;
        }

        const classification = classifyProgress(
          lastObservation ?? redObservation ?? undefined,
          observation,
        );
        const outcome = correctionOutcome({
          classification: classification.outcome as Classification,
          meaningfulChange: diff.files.length > 0,
          stagnation,
          threshold: limits.progressThreshold,
        });
        stagnation = outcome.stagnation;
        progress.push({
          group: group.id,
          classification: classification.outcome,
          before: (lastObservation?.failures ?? []).map(failureId),
          after: observation.failures.map(failureId),
        });
        lastObservation = observation;
        redObservation = observation;
        group.corrections += 1;
        if (outcome.consumedAttempt) correctionsUsed += 1;
        group.notes.push(`GREEN attempt ${greenAttempt}: ${classification.outcome} — ${classification.reason}`);

        if (outcome.escalate) {
          const decision = escalationDecision({
            enabled: limits.escalationEnabled,
            maxEscalations: limits.maxEscalations,
            escalationsUsed: escalations.length,
            architecturalThreshold: limits.architecturalThreshold,
            agentSignal: null,
            architecturalSignals: [],
            attemptsWithoutProgress: stagnation,
            progressThreshold: limits.progressThreshold,
            question: `Why do the same failures persist for group ${group.id}?`,
            previousEscalations: escalations,
          });
          if (decision.escalate) {
            diagnosis = yield* resolveEscalation(`${group.id}-green-${greenAttempt}`, decision, group);
          }
        }
      }

      if (!greenAccepted) {
        group.status = "failed";
        if (failedGroup !== group.id) {
          failedGroup = group.id;
          failureReason = failureReason || "group did not reach verified GREEN";
        }
        break;
      }
      yield* saveState(`done-${group.id}`, "verifying", null);

      // Adaptive grouping: verified work can invalidate the rest of the plan.
      // This runs once, after the first verified group, so a normal run pays for
      // at most one extra planning session and never redoes completed work.
      const remaining = groupRecords.filter(
        (candidate) => candidate.status !== "verified" && candidate.status !== "already-passing",
      );
      if (!replannedOnce && limits.replan && remaining.length > 1) {
        replannedOnce = true;
        const planRevision = yield* agentWithFallback({
          agent,
          name: `replan-${group.id}`,
          role: "planning",
          model: resolved.planning,
          options: {
            project: worktree,
            interactionMode: "plan",
            runtimeMode: limits.runtimeMode,
            timeout: limits.planningTimeout,
            title: `Issue #${payload.issue}: revise remaining groups`,
            returns: PlanSchema,
            brief: [
              "You are revising the remaining TDD groups of an in-progress implementation. You are a fresh, read-only session.",
              "Earlier groups are already implemented and remotely verified. Do not re-open them.",
              "",
              `Repository: ${payload.repository}`,
              `Issue: #${payload.issue} — ${issue.title}`,
              `Worktree: ${worktree} at ${currentHead}`,
              "",
              "## Original requirements",
              requirementsBrief(criteria),
              "",
              "## Completed groups (immutable)",
              ...groupRecords
                .filter((candidate) => candidate.status === "verified" || candidate.status === "already-passing")
                .map((candidate) => `- ${candidate.id}: ${candidate.title} (verified at ${String(candidate.greenHead).slice(0, 10)})`),
              "",
              "## Current remaining groups",
              ...remaining.map((candidate) => `- ${candidate.id}: ${candidate.title} — behaviors ${candidate.behaviorIds.join(", ")}`),
              "",
              "## What the completed work taught",
              ...discoveryNotes().map((note) => `- ${note}`),
              "",
              "## Rules",
              "- Keep every completed group id and every completed behavior id exactly as it is.",
              "- Revise only the unfinished groups: split, merge, reorder or replace them when the verified work made the old plan wrong.",
              "- Every original criterion must still be covered by a behavior, and every behavior must belong to exactly one remaining group.",
              "- Return the COMPLETE plan: the immutable behaviors plus the revised behaviors, and the revised remaining groups only. Do not repeat completed groups.",
              "- If the current remaining plan is still correct, return it unchanged.",
            ].join("\n"),
          },
        });
        modelsSeen.push(...planRevision.attempts);
        if (planRevision.outcome === "failed") {
          recordAvailability(planRevision.attempts, "planning", String(planRevision.reason ?? "replan unavailable"));
        } else {
          const revision = planRevision.value as PlanValue;
          const check = validateReplan({
            revision: {
              summary: revision.summary,
              behaviors: revision.behaviors,
              groups: revision.groups,
              notes: revision.notes,
            },
            completedGroupIds: groupRecords
              .filter((candidate) => candidate.status === "verified" || candidate.status === "already-passing")
              .map((candidate) => candidate.id),
            completedBehaviors: groupRecords
              .filter((candidate) => candidate.status === "verified" || candidate.status === "already-passing")
              .flatMap((candidate) => candidate.behaviorIds),
            criteria,
            maxTotalGroups: limits.maxGroups,
          });
          if (check.ok) {
            for (const behavior of revision.behaviors) behaviorMap.set(behavior.id, behavior);
            const completed = groupRecords.filter(
              (candidate) => candidate.status === "verified" || candidate.status === "already-passing",
            );
            const revised = revision.groups.map((candidate) => {
              const previous = groupRecords.find((entry) => entry.id === candidate.id);
              return {
                id: candidate.id,
                title: candidate.title,
                kind: candidate.kind,
                behaviorIds: candidate.behaviorIds,
                criteria: [...new Set(candidate.behaviorIds.flatMap((id) => behaviorMap.get(id)?.criteria ?? []))],
                expectedRed: candidate.expectedRed,
                rationale: candidate.rationale,
                status: previous?.status === "verified" ? "verified" : "pending",
                redHead: previous?.redHead ?? null,
                redVerdict: previous?.redVerdict ?? null,
                redEvidence: previous?.redEvidence ?? null,
                greenHead: previous?.greenHead ?? null,
                greenState: previous?.greenState ?? null,
                corrections: previous?.corrections ?? 0,
                testFiles: previous?.testFiles ?? [],
                notes: [...(previous?.notes ?? []), `Plan revised after ${group.id} was verified.`],
              } as GroupRecordValue;
            });
            groupRecords.length = 0;
            groupRecords.push(...completed, ...revised);
            plan = { ...plan, groups: revised, behaviors: revision.behaviors, notes: revision.notes };
            yield* saveState(`revised-${group.id}`, "verifying", null);
          } else {
            groupRecords[groupRecords.indexOf(group)].notes.push(
              `A proposed revision was rejected: ${check.errors.slice(0, 2).join("; ")}`,
            );
          }
        }
      }
    }

    if (failedGroup) {
      yield* saveState("failed", "incomplete", null);
      return blocked(
        "implementation-incomplete",
        [`group-not-verified:${failedGroup}`, `reason:${failureReason}`],
        `Group "${failedGroup}" could not be brought to a remotely verified state within the configured budgets.`,
        {
          assessment: assessmentSummary,
          requirements: requirementsOf(criteria, groupRecords, null),
          plan: planSummaryOf(plan, groupRecords),
          groups: groupRecords.map(groupOf),
          pullRequest: currentPullRequest(),
          branch,
          worktree,
          headSha: currentHead,
          corrections: correctionsUsed,
          progress,
          escalations,
          models: modelsSeen,
          availabilityFailures,
          ci: { executions: observations.length, observations, providers: ciConfig.providers, configFiles: ciConfig.files },
          nextAction:
            "Inspect the failed group's sessions and the latest CI observation. The draft pull request stays ineligible for delivery.",
        },
      );
    }

    // A run cannot claim completeness with zero verified groups: the plan's
    // behaviors were never exercised. (Groups resumed as already verified keep
    // their record, so a resumed run still counts them.)
    const verifiedGroups = groupRecords.filter(
      (group) => group.status === "verified" || group.status === "already-passing",
    );
    if (verifiedGroups.length === 0) {
      yield* saveState("no-groups", "incomplete", null);
      return blocked(
        "implementation-incomplete",
        ["no-group-verified"],
        "No TDD group reached a verified state, so there is nothing to present as implemented.",
        {
          assessment: assessmentSummary,
          requirements: requirementsOf(criteria, groupRecords, null),
          plan: planSummaryOf(plan, groupRecords),
          groups: groupRecords.map(groupOf),
          branch,
          worktree,
          headSha: currentHead,
          pullRequest: currentPullRequest(),
          nextAction: "Inspect why no group could be verified before resuming.",
        },
      );
    }

    // ------------------------------------------- final verification rounds
    // The phase marker is written after the branch is known to exist: GitHub
    // refuses a pull request without commits ahead of base, so a run that
    // resumed with no group work yet has no pull request to mark. The marker
    // still lands before any readiness claim.
    if (pullRequestNumber > 0) {
      const phaseMark = yield* ensurePullRequest("verifying", "verifying", null);
      if (!phaseMark.ok) {
        return blocked(
          "verification-unavailable",
          [`pull-request-unavailable: ${phaseMark.detail}`],
          "The implementation pull request could not record the verification phase.",
          {
            assessment: assessmentSummary,
            requirements: requirementsOf(criteria, groupRecords, null),
            plan: planSummaryOf(plan, groupRecords),
            groups: groupRecords.map(groupOf),
            branch,
            worktree,
            headSha: currentHead,
            pullRequest: currentPullRequest(),
          },
        );
      }
    }
    yield* saveState("verifying", "verifying", null);

    let finalVerification: FinalVerification | null = null;
    let verificationBlockers: string[] = [];
    let verificationOutcome = "incomplete";
    let verificationRound = 0;
    let ciReused = false;
    let verificationUnavailable: string | null = null;

    while (verificationRound < limits.finalVerifications) {
      verificationRound += 1;
      const tick = yield* checkpoint(`verify-${verificationRound}`, clock.deadlineMs);
      if (!tick.owned) {
        return blocked(
          "already-in-progress",
          [`lock-lost:${tick.holder}`],
          "Another run took ownership before final verification.",
          { branch, worktree, headSha: currentHead, pullRequest: currentPullRequest(), groups: groupRecords.map(groupOf) },
        );
      }
      if (tick.expiredBudget) return yield* exhaustedResult(`verify-${verificationRound}`, null);

      const head = (yield* headOf(`verify-${verificationRound}`)).head;
      currentHead = head;

      ciReused = canReuseVerification({
        verifiedHead: lastObservation?.head ?? null,
        verifiedState: lastObservation?.state ?? null,
        currentHead: head,
      });
      let observation = lastObservation;
      if (!ciReused) observation = yield* waitForCi(`verify-${verificationRound}`, head);

      if (!observation || observation.state !== "passing" || observation.head !== head) {
        verificationUnavailable = `final-ci-${observation?.state ?? "unknown"} at ${observation?.head ?? "none"}`;
        verificationBlockers = [verificationUnavailable];
        break;
      }

      const finalDiff = yield* prDiffOf(`final-${verificationRound}`);
      const verification = yield* agentWithFallback({
        agent,
        name: `verify-${verificationRound}`,
        role: "verification",
        model: resolved.verification,
        options: {
          project: worktree,
          interactionMode: "plan",
          runtimeMode: limits.runtimeMode,
          timeout: limits.verificationTimeout,
          title: `Verify issue #${payload.issue}`,
          returns: VerificationSchema,
          brief: verificationBrief({
            repository: payload.repository,
            issue,
            criteria,
            criteriaLimitation: criteriaSelection.limitation,
            docs: bundle.base.docs ?? [],
            workspace: worktree,
            baseSha: current.baseSha,
            head,
            files: finalDiff.files,
            patch: finalDiff.patch,
            groups: groupRecords,
            observation,
            changes: groupRecords.flatMap((group) => group.notes),
            previous: finalVerification,
            previousBlockers: verificationBlockers,
          }),
        },
      });
      modelsSeen.push(...verification.attempts);
      if (verification.outcome === "failed") {
        recordAvailability(
          verification.attempts,
          "verification",
          String(verification.reason ?? "verification unavailable"),
        );
        verificationUnavailable = `verification-model-unavailable: ${verification.reason ?? "unknown"}`;
        verificationBlockers = [verificationUnavailable];
        break;
      }
      finalVerification = normalizeVerification(verification.value);
      const verdict = coverageVerdict({ criteria, verification: finalVerification, ciReused });
      verificationOutcome = verdict.outcome;
      verificationBlockers = verdict.blockers;
      if (verdict.complete) break;
      if (verificationRound >= limits.finalVerifications) break;

      // Return to the implementation stage with the concrete gaps.
      const gaps = finalVerification.incomplete.length > 0 ? finalVerification.incomplete : verdict.blockers;
      const remediation = yield* agentWithFallback({
        agent,
        name: `remediate-${verificationRound}`,
        role: "implementation",
        model: resolved.implementation,
        options: {
          project: worktree,
          interactionMode: "default",
          runtimeMode: limits.runtimeMode,
          timeout: limits.tddTimeout,
          title: `Issue #${payload.issue}: close verification gaps`,
          returns: ImplementationOutput,
          brief: [
            "You are completing the implementation of an issue. Final verification found mandatory work that is missing or unproven.",
            "",
            `Repository: ${payload.repository}`,
            `Issue: #${payload.issue} — ${issue.title}`,
            `Worktree: ${worktree} at ${head}`,
            "",
            "## Original requirements",
            requirementsBrief(criteria),
            "",
            "## Verification blockers",
            ...gaps.map((gap) => `- ${gap}`),
            "",
            "## Rules",
            "- Close exactly these gaps. Do not widen the scope of the issue.",
            "- Do not weaken or delete tests, and do not bypass a check.",
            "- Update canonical documentation when the documented behavior changes.",
            "- Do not commit, push or open pull requests; the workflow publishes.",
            "- If a blocker cannot be closed without a product decision, say so in notes and change nothing.",
          ].join("\n"),
        },
        beforeFallback: ({ attempt }) =>
          Effect.gen(function* () {
            const check = yield* step(`remediate-reconcile-${verificationRound}-${attempt}`, {
              returns: DiffSchema,
            }, io(() => attemptDiff(worktree, head)));
            if (check.headMoved) return { safe: false, detail: "the failed session moved HEAD" };
            if (check.files.length > 0) return { safe: false, detail: `left ${check.files.length} changed file(s)` };
            return { safe: true, detail: "" };
          }),
      });
      modelsSeen.push(...remediation.attempts);
      if (remediation.outcome === "failed") {
        recordAvailability(remediation.attempts, "implementation", String(remediation.reason ?? "remediation unavailable"));
        break;
      }
      const remediationDiff = yield* diffOf(`remediate-${verificationRound}`, head);
      if (remediationDiff.headMoved || remediationDiff.files.length === 0) break;

      const push = yield* pushStep(`remediate-${verificationRound}`, {
        expectedHead: head,
        message: `fix(issue #${payload.issue}): close verification gaps`,
        marker: attemptMarker(run.id, "remediate", verificationRound),
      });
      if (!push.ok) {
        return blocked(
          "verification-unavailable",
          [`remediation-push-failed: ${push.detail}`],
          "The remediation commit could not be published.",
          {
            assessment: assessmentSummary,
            requirements: requirementsOf(criteria, groupRecords, finalVerification),
            plan: planSummaryOf(plan, groupRecords),
            groups: groupRecords.map(groupOf),
            branch,
            worktree,
            headSha: currentHead,
            pullRequest: currentPullRequest(),
          },
        );
      }
      currentHead = push.head;
      lastObservation = null;
      yield* saveState(`remediated-${verificationRound}`, "verifying", finalVerification);
    }

    const verified = verificationOutcome === "verified" && finalVerification !== null;
    const phase: ImplementationPhase = verified ? "ready" : "incomplete";

    const bodySections = [
      `Implements #${payload.issue}.`,
      "",
      "## Behaviors implemented",
      ...plan.behaviors.map((behavior) => `- ${behavior.id}: ${behavior.description}`),
      "",
      "## Verification",
      ...groupRecords.map(
        (group) =>
          `- ${group.id}: ${group.status}; red=${group.redVerdict ?? "none"} green=${group.greenState ?? "none"} head=${String(group.greenHead ?? group.redHead ?? "-").slice(0, 10)}`,
      ),
      `- Remote CI on the final commit: ${verified ? "passed" : "not verified"}`,
      "",
      "## Requirements",
      ...requirementsOf(criteria, groupRecords, finalVerification).map(
        (requirement) => `- [${requirement.covered ? "x" : " "}] ${requirement.id}: ${requirement.text}`,
      ),
      "",
      "## Limitations",
      ...(finalVerification?.incomplete?.length
        ? finalVerification.incomplete.map((entry) => `- ${entry}`)
        : verificationBlockers.length > 0
          ? verificationBlockers.map((entry) => `- ${entry}`)
          : ["- None reported."]),
      "",
      `Workflow: issue-implement run ${run.id}`,
    ].join("\n");

    const finalized = yield* ensurePullRequest("final", phase, {
      summary: verified
        ? `Implements #${payload.issue}; every planned behavior reached remotely verified GREEN evidence.`
        : `Implements #${payload.issue}; implementation is incomplete and excluded from delivery until the workflow completes.`,
      sections: bodySections,
    });
    if (!finalized.ok || !finalized.number) {
      return blocked(
        "verification-unavailable",
        [`pull-request-finalization-failed: ${finalized.detail}`],
        "The implementation finished but its pull request could not be finalized.",
        {
          assessment: assessmentSummary,
          requirements: requirementsOf(criteria, groupRecords, finalVerification),
          plan: planSummaryOf(plan, groupRecords),
          groups: groupRecords.map(groupOf),
          branch,
          worktree,
          headSha: currentHead,
          verification: finalVerification
            ? verificationOf(finalVerification, verified, ciReused, currentHead, verificationBlockers)
            : null,
        },
      );
    }

    if (!verified) {
      yield* saveState("incomplete", "incomplete", finalVerification);
      return blocked(
        verificationOutcome === "failed" ? "verification-failed" : "implementation-incomplete",
        verificationBlockers.length > 0 ? verificationBlockers : [`verification-${verificationOutcome}`],
        verificationUnavailable
          ? "The exact final commit does not have a complete, passing remote CI execution."
          : "The implementation did not satisfy every mandatory requirement, so the pull request stays a draft and ineligible for delivery.",
        {
          assessment: assessmentSummary,
          requirements: requirementsOf(criteria, groupRecords, finalVerification),
          plan: planSummaryOf(plan, groupRecords),
          groups: groupRecords.map(groupOf),
          pullRequest: pullRequestOf(finalized),
          branch,
          worktree,
          headSha: currentHead,
          corrections: correctionsUsed,
          progress,
          escalations,
          models: modelsSeen,
          availabilityFailures,
          verification: finalVerification
            ? verificationOf(finalVerification, false, ciReused, currentHead, verificationBlockers)
            : null,
          ci: { executions: observations.length, observations, providers: ciConfig.providers, configFiles: ciConfig.files },
          nextAction:
            "Inspect the verification findings, close the mandatory gaps and run again. The draft pull request remains excluded from pr-prepare, pr-merge and pr-delivery.",
        },
      );
    }

    const readied = yield* step("ready", {
      returns: Schema.Struct({ ok: Schema.Boolean, detail: Schema.String }),
    }, io(() =>
      markPullRequestReady({ repository: payload.repository, number: Number(finalized.number) }),
    ));

    // Ownership hand-off: the body marker says ready, so the PR workflows may
    // act; the leases are released now rather than only in onEnd.
    yield* step("handoff", { returns: OkSchema }, Effect.gen(function* () {
      const issueEntry = store.entry(
        `issue/${normalizeRepo(payload.repository)}#${payload.issue}/lease`,
        LeaseRecord,
      );
      yield* issueEntry.update((existing) => {
        const current = Option.getOrUndefined(existing);
        if (!current || current.runId !== run.id) return current;
        return undefined;
      });
      const prEntry = store.entry(prLockKey(payload.repository, pullRequestNumber), LeaseRecord);
      yield* prEntry.update((existing) => {
        const current = Option.getOrUndefined(existing);
        if (!current || current.runId !== run.id) return current;
        return undefined;
      });
      return { ok: true };
    }));

    yield* saveState("ready", "ready", finalVerification);

    return finish("ready", {
      readyForReview: readied.ok,
      summary: readied.ok
        ? `Issue #${payload.issue} is implemented and verified at ${String(currentHead).slice(0, 10)}; pull request #${finalized.number} is ready for review.`
        : `Implementation verified at ${String(currentHead).slice(0, 10)}, but pull request #${finalized.number} could not be marked ready: ${readied.detail}`,
      rationale: `All ${groupRecords.length} TDD group(s) reached remotely verified evidence and final verification confirmed every requirement.`,
      branch,
      worktree,
      headSha: currentHead,
      pullRequest: {
        number: Number(finalized.number),
        url: String(finalized.url ?? ""),
        isDraft: !readied.ok,
        state: "OPEN",
      },
      assessment: assessmentSummary,
      requirements: requirementsOf(criteria, groupRecords, finalVerification),
      plan: planSummaryOf(plan, groupRecords),
      groups: groupRecords.map(groupOf),
      verification: finalVerification
        ? verificationOf(finalVerification, true, ciReused, currentHead, verificationBlockers)
        : null,
      ci: { executions: observations.length, observations, providers: ciConfig.providers, configFiles: ciConfig.files },
      corrections: correctionsUsed,
      progress,
      escalations,
      models: modelsSeen,
      availabilityFailures,
      skills: [
        {
          requested: skills.tdd.requested,
          path: skills.tdd.path,
          available: skills.tdd.available,
          loaded: skills.tdd.available ? "inlined-in-brief" : "unavailable",
        },
        {
          requested: skills.diagnosingBugs.requested,
          path: skills.diagnosingBugs.path,
          available: skills.diagnosingBugs.available,
          loaded: skills.diagnosingBugs.available ? "inlined-in-brief" : "unavailable",
        },
      ],
      blockers: readied.ok ? [] : [`pull-request-not-ready: ${readied.detail}`],
      nextAction: readied.ok
        ? "Run pr-prepare (or pr-delivery) to take the pull request through independent review and merge."
        : "Mark the pull request ready manually, then run pr-prepare.",
      nextWorkflow: readied.ok ? "pr-prepare" : null,
    });
  }),
);

/**
 * Non-test files the RED session explicitly declared as test support are
 * allowed; anything else is a production change smuggled into a test commit.
 */
function redSupportOf(testsValue: any, changed: string[]): string[] {
  const declared: string[] = Array.isArray(testsValue.supportFiles) ? testsValue.supportFiles : [];
  return declared.filter((file) => changed.includes(file));
}

export default implementationWorkflow;
