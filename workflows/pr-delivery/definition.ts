// pr-delivery — CI-provider-neutral delivery procedure, version 3.
// Check observations come from GitHub check runs and commit statuses; CircleCI and
// GitHub Actions only provide log retrieval and retry capabilities.
//
// Start:
//   t3 workflow start pr-delivery --input '<json>' --key "<unique>"
// The highest version is used by the CLI.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

import {
  applyStagnation,
  classifyProgress,
  cleanupBlockers,
  deliveryOutcome,
  extractFailures,
  extractTests,
  failureId,
  lockDecision,
  looksInfrastructure,
  prLockKey,
  mergeBlockers,
  normalizeRepository,
  reconcileUpdate,
  redactSecrets,
  shouldRequestDiagnosis,
  type CheckResult,
  type CiRequirements,
  type Classification,
  type FailureEvidence,
  type Observation,
  type TestRecord,
} from "./engine-logic.ts";
import {
  attemptDiff,
  commitAndPush,
  createWorktree,
  execAsync,
  gh,
  git,
  inspectWorktree,
  mainWorktree,
  prDiff,
  sha256,
} from "./engine-git.ts";
import {
  emptyAuthority,
  inspectCi,
  observe,
  readCiConfig,
  retryCheck,
} from "./engine-ci.ts";
import {
  modelEntrySchema,
  modelSchema,
  resolveWorkflowModels,
} from "../models/config.ts";
import { agentWithFallback } from "../models/agent.ts";
import { implementationDeliveryBlocker, parsePrMarker } from "../issue-implement/ownership.ts";

const { workflow, step, agent, invoke, sleep, title, tags, subject, store } = T3;

// ---------------------------------------------------------------------------
// Payload and result schemas.
// ---------------------------------------------------------------------------

const Model = modelSchema();
const ModelEntry = modelEntrySchema();

const Payload = Schema.Struct({
  project: Schema.String,
  repository: Schema.String,
  pullRequest: Schema.Number,
  models: Schema.optional(
    Schema.Struct({ correction: Schema.optional(Model), diagnosis: Schema.optional(Model) }),
  ),
  objective: Schema.optional(Schema.String),
  acceptanceCriteria: Schema.optional(Schema.Array(Schema.String)),
  issues: Schema.optional(
    Schema.Array(Schema.Struct({ url: Schema.String, completes: Schema.Boolean })),
  ),
  worktree: Schema.optional(Schema.String),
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
      corrections: Schema.optional(Schema.Number),
      infrastructureRetries: Schema.optional(Schema.Number),
      inconclusive: Schema.optional(Schema.Number),
      maxMinutes: Schema.optional(Schema.Number),
      ciPollSeconds: Schema.optional(Schema.Number),
      ciTimeoutMinutes: Schema.optional(Schema.Number),
      postMergeTimeoutMinutes: Schema.optional(Schema.Number),
    }),
  ),
  stagnationThreshold: Schema.optional(Schema.Number),
  lock: Schema.optional(Schema.Struct({ leaseMinutes: Schema.optional(Schema.Number) })),
  method: Schema.optional(Schema.Literals(["merge", "squash", "rebase"])),
  tdd: Schema.optional(Schema.Struct({ enabled: Schema.optional(Schema.Boolean) })),
  cleanup: Schema.optional(
    Schema.Struct({
      removeWorktree: Schema.optional(Schema.Boolean),
      removeAdopted: Schema.optional(Schema.Boolean),
      deleteRemoteBranch: Schema.optional(Schema.Boolean),
    }),
  ),
  comment: Schema.optional(Schema.Struct({ onIssues: Schema.optional(Schema.Boolean) })),
  agent: Schema.optional(
    Schema.Struct({
      runtimeMode: Schema.optional(
        Schema.Literals(["full-access", "auto", "auto-accept-edits", "approval-required"]),
      ),
      timeout: Schema.optional(Schema.String),
      diagnoseRegressions: Schema.optional(Schema.Boolean),
      cooldownMinutes: Schema.optional(Schema.Number),
    }),
  ),
  /**
   * Blocking findings from an independent `pr-review` for the current head.
   * CI is usually already green when these arrive, so they are treated as the
   * first correction input instead of waiting for a CI failure that may never
   * happen. Omitted by ordinary callers; `pr-delivery` and `issue-delivery`
   * supply it.
   */
  review: Schema.optional(
    Schema.Struct({
      reviewedHead: Schema.String,
      outcome: Schema.String,
      requirementsFingerprint: Schema.optional(Schema.String),
      blocking: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          category: Schema.String,
          requirement: Schema.String,
          file: Schema.String,
          line: Schema.optional(Schema.NullOr(Schema.Number)),
          defect: Schema.String,
          correction: Schema.String,
          evidence: Schema.Array(Schema.String),
        }),
      ),
      unresolved: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
});

const CheckSchema = Schema.Struct({
  name: Schema.String,
  bucket: Schema.Literals(["pass", "fail", "pending", "skip", "cancel", "unknown"]),
  required: Schema.Boolean,
  description: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
  stale: Schema.optional(Schema.Boolean),
  provider: Schema.optional(Schema.String),
  viaMerge: Schema.optional(Schema.Boolean),
});

const FailureSchema = Schema.Struct({
  check: Schema.String,
  kind: Schema.Literals(["test", "lint", "typecheck", "build", "config", "infra", "unknown"]),
  signature: Schema.String,
  message: Schema.String,
  runId: Schema.optional(Schema.String),
  workflowId: Schema.optional(Schema.String),
  jobId: Schema.optional(Schema.String),
  logRef: Schema.optional(Schema.String),
});

const TestSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  status: Schema.Literals(["pass", "fail", "skip"]),
  file: Schema.optional(Schema.String),
});

const AuthoritySchema = Schema.Struct({
  expected: Schema.Array(Schema.String),
  observed: Schema.Array(Schema.String),
  failed: Schema.Array(Schema.String),
  missing: Schema.Array(Schema.String),
  providers: Schema.optional(Schema.Array(Schema.String)),
  executed: Schema.Boolean,
  passing: Schema.Boolean,
});

const RequirementsSchema = Schema.Struct({
  protection: Schema.Literals(["enforced", "none", "unknown"]),
  reviewsRequired: Schema.Union([Schema.Boolean, Schema.Literals(["unknown"])]),
});

const ObservationSchema = Schema.Struct({
  head: Schema.String,
  base: Schema.String,
  state: Schema.Literals(["passing", "failing", "pending", "none", "unknown"]),
  checks: Schema.Array(CheckSchema),
  failures: Schema.Array(FailureSchema),
  tests: Schema.Array(TestSchema),
  testsComplete: Schema.Boolean,
  apiOk: Schema.Boolean,
  authority: AuthoritySchema,
  requirements: RequirementsSchema,
  infrastructure: Schema.Boolean,
  evidence: Schema.Literals(["complete", "partial", "missing"]),
  observedAt: Schema.String,
});

const SkillUse = Schema.Struct({
  requested: Schema.String,
  resolved: Schema.NullOr(Schema.String),
  loading: Schema.Literals(["verified", "reported", "unavailable"]),
  evidence: Schema.String,
});

const DocumentationRecord = Schema.Struct({
  required: Schema.Boolean,
  changedFiles: Schema.Array(Schema.String),
  reviewed: Schema.Boolean,
  note: Schema.String,
});

const AgentOutput = Schema.Struct({
  hypothesis: Schema.String,
  evidence: Schema.Array(Schema.String),
  changes: Schema.Array(Schema.String),
  expectedEffect: Schema.String,
  skills: Schema.Array(SkillUse),
  documentation: DocumentationRecord,
  redTest: Schema.NullOr(
    Schema.Struct({
      required: Schema.Boolean,
      only: Schema.Boolean,
      description: Schema.String,
      expectedFailure: Schema.String,
    }),
  ),
  notes: Schema.Array(Schema.String),
});

const DiagnosisOutput = Schema.Struct({
  rootCause: Schema.String,
  weaknesses: Schema.Array(Schema.String),
  alternatives: Schema.Array(Schema.String),
  recommendation: Schema.Array(Schema.String),
  confidence: Schema.Literals(["low", "medium", "high"]),
});

const AgentRecord = Schema.Struct({
  role: Schema.Literals(["correction", "red", "diagnosis"]),
  instanceId: Schema.String,
  model: Schema.String,
  threadId: Schema.String,
  hypothesis: Schema.String,
  changes: Schema.Array(Schema.String),
  expectedEffect: Schema.String,
  skills: Schema.Array(SkillUse),
  documentation: DocumentationRecord,
  notes: Schema.Array(Schema.String),
});

const DiagnosisRecord = Schema.Struct({
  instanceId: Schema.String,
  model: Schema.String,
  threadId: Schema.String,
  rootCause: Schema.String,
  recommendation: Schema.Array(Schema.String),
  alternatives: Schema.Array(Schema.String),
  confidence: Schema.String,
});

const AttemptSchema = Schema.Struct({
  id: Schema.String,
  runId: Schema.String,
  round: Schema.Number,
  kind: Schema.Literals(["correction", "tdd-red", "no-change"]),
  createdAt: Schema.String,
  agent: Schema.NullOr(AgentRecord),
  diagnosis: Schema.NullOr(DiagnosisRecord),
  headBefore: Schema.String,
  headAfter: Schema.NullOr(Schema.String),
  pushed: Schema.Boolean,
  changedFiles: Schema.Array(Schema.String),
  attemptFingerprint: Schema.NullOr(Schema.String),
  attemptPatch: Schema.String,
  /**
   * The CI observation this correction answered. Null when the correction came
   * from an independent review instead of a failing pipeline: that path runs
   * before CI is observed, so there is no "before" observation to record.
   */
  before: Schema.NullOr(ObservationSchema),
  after: Schema.NullOr(ObservationSchema),
  classification: Schema.NullOr(Schema.String),
  meaningfulChanges: Schema.Boolean,
  redEvidence: Schema.NullOr(Schema.String),
  notes: Schema.Array(Schema.String),
});

const LockRecord = Schema.Struct({
  runId: Schema.String,
  owner: Schema.String,
  acquiredAt: Schema.String,
  heartbeatAt: Schema.String,
  leaseUntil: Schema.String,
});

const WorktreeState = Schema.Struct({
  path: Schema.String,
  mainPath: Schema.String,
  created: Schema.Boolean,
  projectRegistered: Schema.Boolean,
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
  number: Schema.Number,
  lock: Schema.NullOr(LockRecord),
  stagnation: Schema.Number,
  episodeDiagnosed: Schema.Boolean,
  lastObservation: Schema.NullOr(ObservationSchema),
  lastHead: Schema.NullOr(Schema.String),
  lastBase: Schema.NullOr(Schema.String),
  worktree: Schema.NullOr(WorktreeState),
  gptCooldownUntil: Schema.NullOr(Schema.String),
  runs: Schema.Number,
  availabilityFailures: Schema.Array(AvailabilityFailure),
  escalations: Schema.Array(
    Schema.Struct({ round: Schema.Number, kind: Schema.String, available: Schema.Boolean, detail: Schema.String }),
  ),
  updatedAt: Schema.String,
});

const LockResultSchema = Schema.Struct({
  acquired: Schema.Boolean,
  holder: Schema.String,
  expired: Schema.Boolean,
  reason: Schema.String,
  nowMs: Schema.Number,
  stagnation: Schema.Number,
  episodeDiagnosed: Schema.Boolean,
});

const PrSchema = Schema.Struct({
  url: Schema.String,
  state: Schema.String,
  isDraft: Schema.Boolean,
  isCrossRepository: Schema.Boolean,
  headRefName: Schema.String,
  headRefOid: Schema.String,
  baseRefName: Schema.String,
  title: Schema.String,
  body: Schema.String,
  mergeStateStatus: Schema.String,
  mergeable: Schema.String,
  reviewDecision: Schema.String,
  mergedAt: Schema.NullOr(Schema.String),
  mergeCommit: Schema.NullOr(Schema.Struct({ oid: Schema.String })),
  closingIssuesReferences: Schema.Array(Schema.Struct({ number: Schema.Number })),
});

const WorktreeFactsSchema = Schema.Struct({
  ok: Schema.Boolean,
  path: Schema.String,
  mainPath: Schema.String,
  belongsToRepository: Schema.Boolean,
  created: Schema.Boolean,
  registered: Schema.Boolean,
  head: Schema.String,
  branch: Schema.String,
  clean: Schema.Boolean,
  reasons: Schema.Array(Schema.String),
});

const ObserveSchema = Schema.Struct({
  observation: ObservationSchema,
  deadlineMs: Schema.Number,
  nowMs: Schema.Number,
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
  pushed: Schema.Boolean,
  head: Schema.String,
  reason: Schema.String,
});

const EligibilitySchema = Schema.Struct({
  blockers: Schema.Array(Schema.String),
  state: Schema.String,
  head: Schema.String,
  base: Schema.String,
  mergeable: Schema.String,
  mergeStateStatus: Schema.String,
  reviewDecision: Schema.String,
  isDraft: Schema.Boolean,
  mergeCommit: Schema.NullOr(Schema.String),
  changedFiles: Schema.Array(Schema.String),
  documentationRequired: Schema.Boolean,
  documentationAccepted: Schema.Boolean,
  closingRefsPresent: Schema.Boolean,
  body: Schema.String,
  authority: AuthoritySchema,
  requirements: RequirementsSchema,
  ciState: Schema.String,
  ciApiOk: Schema.Boolean,
  approvalCommit: Schema.NullOr(Schema.String),
});

const IssueSchema = Schema.Struct({
  url: Schema.String,
  expectedClose: Schema.Boolean,
  state: Schema.String,
  closed: Schema.Boolean,
  commented: Schema.Boolean,
  commentError: Schema.NullOr(Schema.String),
});

const CleanupSchema = Schema.Struct({
  worktree: Schema.String,
  removed: Schema.Boolean,
  branchDeleted: Schema.Boolean,
  remoteBranchDeleted: Schema.Boolean,
  removedProject: Schema.Boolean,
  reasons: Schema.Array(Schema.String),
});

const ResultSchema = Schema.Struct({
  repository: Schema.String,
  pullRequest: Schema.Number,
  url: Schema.String,
  status: Schema.Literals(["merged", "ready", "blocked", "budget-exhausted"]),
  delivery: Schema.Literals([
    "ready",
    "merged-validated",
    "merged-ci-failed",
    "merged-unverified",
    "blocked",
    "budget-exhausted",
  ]),
  validated: Schema.Boolean,
  ready: Schema.Boolean,
  summary: Schema.String,
  worktree: Schema.NullOr(WorktreeState),
  head: Schema.String,
  baseBranch: Schema.String,
  mergeCommit: Schema.NullOr(Schema.String),
  preMergeCi: Schema.Struct({
    state: Schema.String,
    evidence: Schema.String,
    head: Schema.String,
    apiOk: Schema.Boolean,
    authority: AuthoritySchema,
    checks: Schema.Array(CheckSchema),
  }),
  postMergeCi: Schema.NullOr(
    Schema.Struct({
      state: Schema.String,
      evidence: Schema.String,
      head: Schema.String,
      validated: Schema.Boolean,
      checks: Schema.Array(CheckSchema),
    }),
  ),
  corrections: Schema.Number,
  stagnation: Schema.Number,
  progressHistory: Schema.Array(
    Schema.Struct({ round: Schema.Number, classification: Schema.String, before: Schema.Array(Schema.String), after: Schema.Array(Schema.String) }),
  ),
  models: Schema.Array(ModelEntry),
  skills: Schema.Array(SkillUse),
  escalations: Schema.Array(
    Schema.Struct({ round: Schema.Number, kind: Schema.String, available: Schema.Boolean, detail: Schema.String }),
  ),
  availabilityFailures: Schema.Array(
    Schema.Struct({ role: Schema.String, model: Schema.String, reason: Schema.String }),
  ),
  changes: Schema.Array(Schema.String),
  issues: Schema.Array(IssueSchema),
  cleanup: CleanupSchema,
  blockers: Schema.Array(Schema.String),
  memoryKey: Schema.String,
  historyCount: Schema.Number,
  worktreePath: Schema.NullOr(Schema.String),
  prepared: Schema.optional(
    Schema.Struct({
      ready: Schema.Boolean,
      head: Schema.String,
      base: Schema.String,
      blockers: Schema.Array(Schema.String),
      summary: Schema.String,
    }),
  ),
});

// ---------------------------------------------------------------------------
// Small helpers.
// ---------------------------------------------------------------------------

const OkSchema = Schema.Struct({ ok: Schema.Boolean });
const WrittenSchema = Schema.Struct({ key: Schema.String, createdAt: Schema.String });
const RegistrationSchema = Schema.Struct({ registered: Schema.Boolean, detail: Schema.String });

/** Parse a `gh --json` payload, or undefined when it is not JSON. */
function jsonOf<T>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

function io<A>(fn: (signal: AbortSignal) => Promise<A>) {
  return Effect.tryPromise({ try: fn, catch: (error: unknown) => String(error) });
}

function stateKey(repository: string, number: number): string {
  return `pr-delivery/v2/${normalizeRepository(repository)}#${number}/state`;
}

// Version-independent: every future workflow version shares this lock.
function lockKey(repository: string, number: number): string {
  return prLockKey(repository, number);
}

function attemptsPrefix(repository: string, number: number): string {
  return `pr-delivery/v2/${normalizeRepository(repository)}#${number}/attempts/`;
}

function attemptKey(repository: string, number: number, id: string): string {
  return `${attemptsPrefix(repository, number)}${id}`;
}

function prUrl(repository: string, number: number): string {
  return `https://github.com/${repository}/pull/${number}`;
}

function numberInRange(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

interface Plan {
  corrections: number;
  infrastructureRetries: number;
  inconclusive: number;
  maxMinutes: number;
  ciPollSeconds: number;
  ciTimeoutMinutes: number;
  postMergeTimeoutMinutes: number;
  stagnationThreshold: number;
  leaseMinutes: number;
  tdd: boolean;
  runtimeMode: string;
  agentTimeout: string;
  diagnoseRegressions: boolean;
  cooldownMinutes: number;
  removeWorktree: boolean;
  removeAdopted: boolean;
  deleteRemoteBranch: boolean;
  commentOnIssues: boolean;
  require: string[];
  providers?: string[];
  includeMergeRef: boolean;
  protectionPolicy: "enforced" | "none" | undefined;
  reviewsPolicy: boolean | undefined;
}

function planOf(payload: any): Plan {
  return {
    corrections: numberInRange(payload.budgets?.corrections, 6, 0, 50),
    infrastructureRetries: numberInRange(payload.budgets?.infrastructureRetries, 2, 0, 10),
    inconclusive: numberInRange(payload.budgets?.inconclusive, 4, 0, 20),
    maxMinutes: numberInRange(payload.budgets?.maxMinutes, 240, 5, 1440),
    ciPollSeconds: numberInRange(payload.budgets?.ciPollSeconds, 60, 10, 3600),
    ciTimeoutMinutes: numberInRange(payload.budgets?.ciTimeoutMinutes, 35, 1, 1440),
    postMergeTimeoutMinutes: numberInRange(payload.budgets?.postMergeTimeoutMinutes, 35, 1, 1440),
    stagnationThreshold: numberInRange(payload.stagnationThreshold, 2, 2, 10),
    leaseMinutes: numberInRange(payload.lock?.leaseMinutes, 180, 15, 1440),
    tdd: payload.tdd?.enabled === true,
    runtimeMode: payload.agent?.runtimeMode ?? "auto",
    agentTimeout: payload.agent?.timeout ?? "45 minutes",
    diagnoseRegressions: payload.agent?.diagnoseRegressions === true,
    cooldownMinutes: numberInRange(payload.agent?.cooldownMinutes, 30, 1, 1440),
    removeWorktree: payload.cleanup?.removeWorktree ?? true,
    removeAdopted: payload.cleanup?.removeAdopted === true,
    deleteRemoteBranch: payload.cleanup?.deleteRemoteBranch === true,
    commentOnIssues: payload.comment?.onIssues === true,
    require: Array.isArray(payload.verification?.require) ? payload.verification.require : [],
    providers: Array.isArray(payload.verification?.providers) ? payload.verification.providers : undefined,
    includeMergeRef: payload.verification?.includeMergeRef !== false,
    protectionPolicy: payload.verification?.branchProtection,
    reviewsPolicy: payload.verification?.reviewsRequired,
  };
}

function makeResult(payload: any, status: ResultSchemaValue, overrides: Record<string, unknown> = {}): any {
  return {
    repository: payload.repository,
    pullRequest: payload.pullRequest,
    url: prUrl(payload.repository, payload.pullRequest),
    status,
    delivery: status === "merged" ? "merged-unverified" : status,
    validated: false,
    ready: false,
    summary: status === "budget-exhausted" ? "Execution budget exhausted." : status === "blocked" ? "Blocked." : "",
    worktree: null,
    head: "",
    baseBranch: "",
    mergeCommit: null,
    preMergeCi: { state: "unknown", evidence: "missing", head: "", apiOk: false, authority: emptyAuthority(), checks: [] },
    postMergeCi: null,
    corrections: 0,
    stagnation: 0,
    progressHistory: [],
    models: [],
    skills: [],
    escalations: [],
    availabilityFailures: [],
    changes: [],
    issues: (payload.issues ?? []).map((issue: any) => ({
      url: issue.url,
      expectedClose: issue.completes,
      state: "unknown",
      closed: false,
      commented: false,
      commentError: null,
    })),
    cleanup: {
      worktree: "",
      removed: false,
      branchDeleted: false,
      remoteBranchDeleted: false,
      removedProject: false,
      reasons: [],
    },
    blockers: [],
    memoryKey: stateKey(payload.repository, payload.pullRequest),
    historyCount: 0,
    worktreePath: null,
    ...overrides,
  };
}

type ResultSchemaValue = "merged" | "ready" | "blocked" | "budget-exhausted";

// ---------------------------------------------------------------------------
// GitHub reads.
// ---------------------------------------------------------------------------

interface PullRequestData {
  url: string;
  state: string;
  isDraft: boolean;
  isCrossRepository: boolean;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  title: string;
  body: string;
  mergeStateStatus: string;
  mergeable: string;
  reviewDecision: string;
  mergedAt: string | null;
  mergeCommit: { oid: string } | null;
  closingIssuesReferences: Array<{ number: number }>;
}

async function readPr(repository: string, number: number): Promise<{ ok: true; pr: PullRequestData } | { ok: false; error: string }> {
  const result = await gh([
    "pr",
    "view",
    String(number),
    "--repo",
    repository,
    "--json",
    "url,state,isDraft,isCrossRepository,headRefName,headRefOid,baseRefName,title,body,mergeStateStatus,mergeable,reviewDecision,mergedAt,mergeCommit,closingIssuesReferences",
  ]);
  if (!result.ok) return { ok: false, error: result.stderr || result.stdout || "gh pr view failed" };
  try {
    return { ok: true, pr: JSON.parse(result.stdout) as PullRequestData };
  } catch {
    return { ok: false, error: "gh pr view returned invalid JSON" };
  }
}

// ---------------------------------------------------------------------------
// Worktree, skills, registration.
// ---------------------------------------------------------------------------

/** The implementation phase an issue-implement run recorded in a PR body. */
function parseImplementationPhase(body: string): string | null {
  return parsePrMarker(body ?? "")?.phase ?? null;
}

async function registerProject(path: string, title: string): Promise<{ registered: boolean; detail: string }> {
  const candidates = [process.env.T3_BIN, join(homedir(), ".t3", "bin", "t3"), "/opt/homebrew/bin/t3", "/usr/local/bin/t3"];
  const bin = candidates.find((candidate) => candidate && existsSync(candidate));
  if (!bin) return { registered: false, detail: "t3 CLI not found" };
  const result = await execAsync(bin, ["project", "add", "--title", title, path], { timeout: 90_000 });
  const registered = result.ok || /already|exist/i.test(`${result.stderr} ${result.stdout}`);
  return { registered, detail: registered ? "registered or already present" : (result.stderr || result.stdout).slice(0, 500) };
}

function resolveSkill(name: string, project: string): { requested: string; path: string | null } {
  const candidates = [
    join(project, ".agents", "skills", name, "SKILL.md"),
    join(project, ".opencode", "skills", name, "SKILL.md"),
    join(project, ".claude", "skills", name, "SKILL.md"),
    join(homedir(), ".agents", "skills", name, "SKILL.md"),
    join(homedir(), ".config", "opencode", "skills", name, "SKILL.md"),
    join(homedir(), ".opencode", "skills", name, "SKILL.md"),
    join(homedir(), ".codex", "skills", name, "SKILL.md"),
  ];
  for (const candidate of candidates) if (existsSync(candidate)) return { requested: name, path: candidate };
  return { requested: name, path: null };
}

function noteSkillClaims(
  claims: Array<{ requested: string; resolved: string | null; loading: string; evidence: string }>,
  resolved: Array<{ requested: string; path: string | null }>,
): Array<{ requested: string; resolved: string | null; loading: "verified" | "reported" | "unavailable"; evidence: string }> {
  return claims.map((claim) => {
    const known = resolved.find((candidate) => candidate.requested === claim.requested);
    if (!known || !known.path) return { ...claim, resolved: null, loading: "unavailable" as const };
    return {
      ...claim,
      resolved: known.path,
      loading: claim.loading === "unavailable" ? ("unavailable" as const) : ("reported" as const),
    };
  });
}

// ---------------------------------------------------------------------------
// Briefs.
// ---------------------------------------------------------------------------

function skillLine(skill: { requested: string; path: string | null }): string {
  return skill.path
    ? `- ${skill.requested}: invoke the provider's skill tool for "${skill.requested}". If unavailable, read ${skill.path} and its referenced files yourself.`
    : `- ${skill.requested}: unavailable on this machine. Follow the explicit engineering requirements instead.`;
}

function failureDigest(observation: Observation): string {
  const tests = observation.tests
    .filter((test) => test.status === "fail")
    .slice(0, 20)
    .map((test) => `test: ${test.file ?? "?"} :: ${test.name}`);
  const failures = observation.failures.slice(0, 8).map((failure) =>
    [`check: ${failure.check}`, `kind: ${failure.kind}`, `signature: ${failure.signature}`, `message: ${failure.message}`, failure.logRef ? `log: ${failure.logRef}` : ""]
      .filter(Boolean)
      .join("\n"),
  );
  return [...tests, ...failures].join("\n---\n");
}

function historyBrief(attempts: any[]): string {
  return attempts.slice(-8).map((attempt) => {
    const before = (attempt.before?.failures ?? []).map((failure: any) => failure.signature).slice(0, 4);
    const after = (attempt.after?.failures ?? []).map((failure: any) => failure.signature).slice(0, 4);
    return [
      `Attempt ${attempt.round + 1} (${attempt.kind})`,
      `head ${String(attempt.headBefore).slice(0, 10)}${attempt.headAfter ? ` -> ${String(attempt.headAfter).slice(0, 10)}` : ""}`,
      `hypothesis: ${attempt.agent?.hypothesis ?? "(none)"}`,
      `changes: ${(attempt.agent?.changes ?? []).slice(0, 5).join("; ") || "(none)"}`,
      `failures before: ${before.join(" | ") || "none"}`,
      `failures after: ${after.join(" | ") || "unverified"}`,
      `outcome: ${attempt.classification ?? "pending"}`,
    ].join("\n");
  }).join("\n\n");
}

function correctionBrief(input: {
  repository: string;
  number: number;
  title: string;
  body: string;
  objective?: string;
  criteria?: string[];
  worktree: string;
  head: string;
  base: string;
  observation: Observation;
  history: string;
  skills: Array<{ requested: string; path: string | null }>;
  diagnosis: { rootCause: string; recommendation: string[]; alternatives: string[] } | null;
  reconsider: boolean;
  redOnly: boolean;
  redEvidence?: string;
  /** Blocking findings from an independent pr-review, when this correction answers one. */
  review?: CorrectionReviewInput | null;
}): string {
  return [
    "You are the CORRECTION step of an autonomous PR delivery workflow. You are a fresh session; you receive the workflow's compact memory, not earlier conversations.",
    "",
    `Repository: ${input.repository}`,
    `Pull request: #${input.number}`,
    `Worktree: ${input.worktree}`,
    `Head commit: ${input.head}`,
    `Base branch: ${input.base}`,
    "",
    "## PR objective",
    input.title,
    input.body.slice(0, 4_000),
    input.objective ? `\nCaller objective: ${input.objective}` : "",
    input.criteria?.length ? `\nAcceptance criteria:\n${input.criteria.map((line) => `- ${line}`).join("\n")}` : "",
    "",
    input.review ? reviewBrief(input.review) : "",
    "## Current CI evidence (authoritative)",
    `State: ${input.observation.state}; evidence: ${input.observation.evidence}; head: ${input.observation.head}`,
    `Expected CI checks: ${input.observation.authority.expected.join(", ") || "(none reported)"}`,
    failureDigest(input.observation) || "No failure detail was retrievable. Investigate the check before changing code.",
    "",
    "## Verified attempt history",
    input.history || "No previous attempts for this PR are recorded.",
    "",
    "Historical attempts are evidence, not a description of the current code. Revalidate them against this head.",
    "",
    "## Skills",
    ...input.skills.map(skillLine),
    "Use diagnosing-bugs for substantive or unclear failures. Use tdd when the change alters observable behaviour or needs regression coverage. In skills[], report `verified` only if the provider's skill tool loaded it, `reported` if you read SKILL.md yourself, `unavailable` otherwise.",
    "",
    "## Your job",
    input.review
      ? "An independent reviewer found the blocking defects below against this exact head. Address those defects and nothing else. CI may already be green; passing CI is not a rebuttal. Do not change the product contract to make a finding disappear: implement the required behaviour or correct the test so it proves it. If a finding is factually wrong, say so with concrete repository evidence in notes and leave the code unchanged for that finding."
      : input.reconsider
        ? "The workflow detected stagnation. Reconsider from first principles, challenge previous hypotheses and do not repeat a disproven approach without new evidence."
        : "Form one evidence-backed hypothesis and implement the smallest targeted correction.",
    input.redOnly
      ? "TDD RED PHASE: write ONLY a regression test that fails for the current defect. Do not fix it. Set redTest.required=true, redTest.only=true and redTest.expectedFailure to the assertion or test name the CI check should report."
      : "",
    input.redEvidence ? `The red state was verified in CI:\n${input.redEvidence}\nNow implement the correction.` : "",
    input.diagnosis
      ? [
          "## Specialist diagnosis",
          `Root cause: ${input.diagnosis.rootCause}`,
          `Recommendation:\n${input.diagnosis.recommendation.map((line) => `- ${line}`).join("\n")}`,
          `Alternatives:\n${input.diagnosis.alternatives.map((line) => `- ${line}`).join("\n")}`,
        ].join("\n")
      : "",
    "",
    "## Constraints",
    "- Read the target repository's AGENTS.md and documentation rules before changing code.",
    "- Do not run the project's test suite locally; the configured CI checks are authoritative. Read-only checks are fine.",
    "- Add or update regression tests when behaviour changes.",
    "- Do not commit, push, rerun CI, create branches, open pull requests, or start other workflows.",
    "- Never weaken or skip tests, bypass checks or force-push.",
    "- When documented behaviour changes, update the canonical documentation in the same change and set documentation.reviewed=true only after reviewing it.",
    "- If no code change is justified, return an empty changes list and explain why.",
    "",
    "Return: hypothesis, evidence, changes, expectedEffect, skills, documentation, redTest, notes.",
  ].filter(Boolean).join("\n");
}

/** The compact review evidence a correction session needs. Never the transcript. */
export interface CorrectionReviewInput {
  reviewedHead: string;
  outcome: string;
  requirementsFingerprint: string;
  blocking: Array<{
    id: string;
    category: string;
    requirement: string;
    file: string;
    line: number | null;
    defect: string;
    correction: string;
    evidence: string[];
  }>;
  unresolved: string[];
}

function reviewBrief(review: CorrectionReviewInput): string {
  return [
    "## Independent review findings (blocking)",
    `Reviewed head: ${review.reviewedHead}`,
    `Review outcome: ${review.outcome}`,
    `Requirements digest: ${review.requirementsFingerprint}`,
    ...review.blocking.map((finding) =>
      [
        `### ${finding.id} — ${finding.category} (blocking)`,
        `Requirement or invariant: ${finding.requirement}`,
        `Location: ${finding.file}${finding.line ? `:${finding.line}` : ""}`,
        `Defect: ${finding.defect}`,
        `Required correction: ${finding.correction}`,
        finding.evidence.length ? `Evidence:\n${finding.evidence.map((line) => `- ${line}`).join("\n")}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    ),
    review.unresolved.length ? `Unresolved obligations:\n${review.unresolved.map((line) => `- ${line}`).join("\n")}` : "",
    "",
  ].join("\n");
}

function diagnosisBrief(input: {
  repository: string;
  number: number;
  title: string;
  body: string;
  worktree: string;
  head: string;
  base: string;
  observation: Observation;
  history: string;
  skill: { requested: string; path: string | null };
  diff: string;
}): string {
  return [
    "You are the independent DIAGNOSIS step of an autonomous PR delivery workflow. You are a fresh, read-only session.",
    "",
    `Repository: ${input.repository}`,
    `Pull request: #${input.number} in ${input.worktree} at ${input.head} (base ${input.base})`,
    "",
    "## PR objective",
    input.title,
    input.body.slice(0, 3_000),
    "",
    "## Current CI failure evidence",
    failureDigest(input.observation) || "No structured failure detail was retrievable.",
    "",
    "## Attempt history (workflow-verified)",
    input.history || "No previous attempts recorded.",
    "",
    "## Current PR diff",
    input.diff || "No diff was retrievable.",
    "",
    "## Skill",
    skillLine(input.skill),
    "",
    "WORK READ-ONLY: do not edit, create or delete files, do not commit, and do not change CI.",
    "",
    "Reconsider from first principles. Identify weak or untested hypotheses, look for a different root cause, and give the next correction an actionable strategy.",
    "Return: rootCause, weaknesses, alternatives, recommendation, confidence.",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Store operations.
// ---------------------------------------------------------------------------

function lockStep(payload: any, runId: string, leaseMinutes: number) {
  return Effect.gen(function* () {
    const lockEntry = store.entry(lockKey(payload.repository, payload.pullRequest), LockRecord);
    const stateEntry = store.entry(stateKey(payload.repository, payload.pullRequest), StateSchema);
    const now = Date.now();
    const at = new Date(now).toISOString();
    const leaseUntil = new Date(now + leaseMinutes * 60_000).toISOString();
    const result = yield* lockEntry.update((current) => {
      const existing = Option.getOrUndefined(current);
      const decision = existing ? lockDecision(existing, runId, now).decision : "acquired";
      if (decision === "held" || decision === "expired-manual") return existing;
      return {
        runId,
        owner: `pr-delivery/${normalizeRepository(payload.repository)}#${payload.pullRequest}`,
        acquiredAt: existing?.runId === runId ? existing.acquiredAt : at,
        heartbeatAt: at,
        leaseUntil,
      };
    });
    const lock = Option.getOrUndefined(result);
    const acquired = lock?.runId === runId;
    const expired = Boolean(
      lock && lock.runId !== runId && lockDecision(lock, runId, now).decision === "expired-manual",
    );
    if (acquired) {
      yield* stateEntry.update((current) => {
        const state = Option.getOrUndefined(current);
        if (state) return state;
        return {
          version: 3,
          repository: normalizeRepository(payload.repository),
          number: payload.pullRequest,
          lock: null,
          stagnation: 0,
          episodeDiagnosed: false,
          lastObservation: null,
          lastHead: null,
          lastBase: null,
          worktree: null,
          gptCooldownUntil: null,
          runs: 0,
          availabilityFailures: [],
          escalations: [],
          updatedAt: at,
        };
      });
    }
    const state = Option.getOrUndefined(yield* stateEntry.get);
    return {
      acquired,
      holder: lock?.runId ?? "unknown",
      expired,
      reason: acquired
        ? "acquired"
        : expired
          ? "the previous run's lease expired; manual release is required"
          : "another run holds a live lease for this pull request",
      nowMs: now,
      stagnation: state?.stagnation ?? 0,
      episodeDiagnosed: state?.episodeDiagnosed ?? false,
    };
  });
}

function heartbeatStep(payload: any, runId: string, leaseMinutes: number) {
  return Effect.gen(function* () {
    const lockEntry = store.entry(lockKey(payload.repository, payload.pullRequest), LockRecord);
    const now = Date.now();
    const at = new Date(now).toISOString();
    const result = yield* lockEntry.update((current) => {
      const lock = Option.getOrUndefined(current);
      if (!lock) return lock;
      if (lock.runId !== runId) return lock;
      return {
        ...lock,
        heartbeatAt: at,
        leaseUntil: new Date(now + leaseMinutes * 60_000).toISOString(),
      };
    });
    const lock = Option.getOrUndefined(result);
    return { owned: lock?.runId === runId, holder: lock?.runId ?? "unknown" };
  });
}

function readHistoryStep(payload: any) {
  return Effect.gen(function* () {
    const state = Option.getOrUndefined(
      yield* store.entry(stateKey(payload.repository, payload.pullRequest), StateSchema).get,
    );
    const entries = yield* store.entries(attemptsPrefix(payload.repository, payload.pullRequest), AttemptSchema);
    return {
      state: state ?? null,
      attempts: entries.map((entry) => entry.value).sort((left, right) => left.createdAt.localeCompare(right.createdAt)),
    };
  });
}

function writeAttemptStep(payload: any, input: any) {
  return Effect.gen(function* () {
    const createdAt = new Date().toISOString();
    yield* store.entry(attemptKey(payload.repository, payload.pullRequest, input.id), AttemptSchema).set({
      ...input,
      createdAt,
    });
    return { key: attemptKey(payload.repository, payload.pullRequest, input.id), createdAt };
  });
}

function updateAttemptStep(payload: any, input: {
  id: string;
  headAfter: string | null;
  pushed?: boolean;
  after?: Observation | null;
  classification?: Classification | null;
}) {
  return Effect.gen(function* () {
    const entry = store.entry(attemptKey(payload.repository, payload.pullRequest, input.id), AttemptSchema);
    yield* entry.update((current) => {
      const attempt = Option.getOrUndefined(current);
      if (!attempt) return undefined;
      return {
        ...attempt,
        ...(input.headAfter !== null ? { headAfter: input.headAfter } : {}),
        ...(input.pushed !== undefined ? { pushed: input.pushed } : {}),
        ...(input.after !== undefined ? { after: input.after } : {}),
        ...(input.classification !== undefined ? { classification: input.classification } : {}),
      };
    });
    return { ok: true };
  });
}

function recordStateStep(payload: any, input: {
  stagnation: number;
  episodeDiagnosed: boolean;
  observation?: Observation | null;
  head?: string | null;
  base?: string | null;
  worktree?: { path: string; mainPath: string; created: boolean; projectRegistered: boolean } | null;
  gptCooldownUntil?: string | null;
  availabilityFailure?: { role: string; model: string; reason: string; at: string } | null;
  escalation?: { round: number; kind: string; available: boolean; detail: string } | null;
}) {
  return Effect.gen(function* () {
    const now = new Date().toISOString();
    const entry = store.entry(stateKey(payload.repository, payload.pullRequest), StateSchema);
    yield* entry.update((current) => {
      const state = Option.getOrUndefined(current);
      if (!state) return undefined;
      return {
        ...state,
        stagnation: input.stagnation,
        episodeDiagnosed: input.episodeDiagnosed,
        ...(input.observation !== undefined ? { lastObservation: input.observation } : {}),
        ...(input.head !== undefined ? { lastHead: input.head } : {}),
        ...(input.base !== undefined ? { lastBase: input.base } : {}),
        ...(input.worktree !== undefined ? { worktree: input.worktree } : {}),
        ...(input.gptCooldownUntil !== undefined ? { gptCooldownUntil: input.gptCooldownUntil } : {}),
        ...(input.availabilityFailure
          ? { availabilityFailures: [...state.availabilityFailures, input.availabilityFailure].slice(-20) }
          : {}),
        ...(input.escalation ? { escalations: [...state.escalations, input.escalation].slice(-50) } : {}),
        updatedAt: now,
      };
    });
    return { ok: true };
  });
}

function recordOutcomeStep(payload: any, input: {
  attemptId: string;
  head: string;
  observation: Observation;
  classification: Classification;
  stagnation: number;
  episodeDiagnosed: boolean;
}) {
  return Effect.gen(function* () {
    yield* store.transaction(
      Effect.gen(function* () {
        yield* updateAttemptStep(payload, {
          id: input.attemptId,
          headAfter: input.head,
          after: input.observation,
          classification: input.classification,
        });
        yield* recordStateStep(payload, {
          stagnation: input.stagnation,
          episodeDiagnosed: input.episodeDiagnosed,
          observation: input.observation,
          head: input.head,
        });
      }),
    );
    return { ok: true };
  });
}

// ---------------------------------------------------------------------------
// Merge, issues, cleanup (all inside steps).
// ---------------------------------------------------------------------------

async function authorizationOf(repository: string, number: number): Promise<{
  approver: string | null;
}> {
  const result = await gh(["api", `repos/${repository}/pulls/${number}/reviews?per_page=100`]);
  if (!result.ok) return { approver: null };
  try {
    const reviews = JSON.parse(result.stdout) as Array<{ state: string; commit_id?: string | null; submitted_at: string }>;
    const approvals = reviews
      .filter((review) => review.state === "APPROVED" && review.commit_id)
      .sort((a, b) => a.submitted_at.localeCompare(b.submitted_at));
    return { approver: approvals.at(-1)?.commit_id ?? null };
  } catch {
    return { approver: null };
  }
}

async function eligibilityFacts(input: {
  repository: string;
  number: number;
  expectedHead: string;
  observation: Observation;
  changedFiles: string[];
  documentationRequired: boolean;
  documentationAccepted: boolean;
  closingRefsRequired: boolean;
  closingRefsPresent: boolean;
  providers?: string[];
  includeMergeRef: boolean;
  protectionPolicy: "enforced" | "none" | undefined;
  reviewsPolicy: boolean | undefined;
  signal: AbortSignal;
}): Promise<any> {
  const read = await readPr(input.repository, input.number);
  if (!read.ok) {
    return {
      blockers: [`pr-read-failed: ${read.error}`],
      state: "UNKNOWN", head: input.expectedHead, base: "", mergeable: "UNKNOWN",
      mergeStateStatus: "UNKNOWN", reviewDecision: "", isDraft: true, mergeCommit: null,
      changedFiles: input.changedFiles, documentationRequired: input.documentationRequired,
      documentationAccepted: input.documentationAccepted, closingRefsPresent: false, body: "",
      authority: emptyAuthority(), requirements: { protection: "unknown", reviewsRequired: "unknown" },
      ciState: "unknown", ciApiOk: false, approvalCommit: null,
    };
  }
  const pr = read.pr;
  const facts = await inspectCi({
    repository: input.repository,
    number: input.number,
    sha: pr.headRefOid,
    base: pr.baseRefName,
    required: input.observation.authority.expected.length > 0 ? input.observation.authority.expected : [],
    providers: input.providers,
    includeMergeRef: input.includeMergeRef,
    protectionPolicy: input.protectionPolicy,
    reviewsPolicy: input.reviewsPolicy,
    signal: input.signal,
  });
  const approval = await authorizationOf(input.repository, input.number);
  const blockers = mergeBlockers({
    state: pr.state,
    expectedHead: input.expectedHead,
    head: pr.headRefOid,
    validatedHead: input.observation.head,
    ciState: facts.state,
    ciApiOk: facts.ok,
    authority: facts.authority,
    protection: facts.requirements.protection,
    reviewsRequired: facts.requirements.reviewsRequired,
    reviewDecision: pr.reviewDecision ?? "",
    approvalCommit: approval.approver,
    isDraft: pr.isDraft,
    mergeable: pr.mergeable,
    mergeStateStatus: pr.mergeStateStatus,
    documentationRequired: input.documentationRequired,
    documentationAccepted: input.documentationAccepted,
    closingRefsRequired: input.closingRefsRequired,
    closingRefsPresent: input.closingRefsPresent,
    implementationPhase: parseImplementationPhase(pr.body),
  });
  return {
    blockers,
    state: pr.state,
    head: pr.headRefOid,
    base: pr.baseRefName,
    mergeable: pr.mergeable,
    mergeStateStatus: pr.mergeStateStatus,
    reviewDecision: pr.reviewDecision ?? "",
    isDraft: pr.isDraft,
    mergeCommit: pr.mergeCommit?.oid ?? null,
    changedFiles: input.changedFiles,
    documentationRequired: input.documentationRequired,
    documentationAccepted: input.documentationAccepted,
    closingRefsPresent: input.closingRefsPresent,
    body: pr.body ?? "",
    authority: facts.authority,
    requirements: facts.requirements,
    ciState: facts.state,
    ciApiOk: facts.ok,
    approvalCommit: approval.approver,
  };
}

async function reconcileIssues(input: {
  repository: string;
  number: number;
  mergeSha: string;
  issues: Array<{ url: string; completes: boolean }>;
  comment: boolean;
  summary: string;
}): Promise<Array<{ url: string; expectedClose: boolean; state: string; closed: boolean; commented: boolean; commentError: string | null }>> {
  const results = [];
  for (const issue of input.issues) {
    const view = await gh(["issue", "view", issue.url, "--json", "state"]);
    const state = view.ok ? jsonOf<{ state: string }>(view.stdout)?.state ?? "UNKNOWN" : "UNKNOWN";
    let commented = false;
    let commentError: string | null = null;
    if (input.comment) {
      const commentsResult = await gh(["issue", "view", issue.url, "--json", "comments"]);
      if (!commentsResult.ok) {
        commentError = "could not inspect existing comments; refusing to duplicate";
      } else {
        const comments = jsonOf<{ comments?: Array<{ body: string }> }>(commentsResult.stdout)?.comments ?? [];
        const marker = `<!-- pr-delivery:${normalizeRepository(input.repository)}#${input.number}:${input.mergeSha}:${sha256(issue.url).slice(0, 12)} -->`;
        if (comments.some((comment) => comment.body.includes(marker))) {
          commented = true;
        } else {
          const post = await gh(["issue", "comment", issue.url, "--body", [marker, input.summary].join("\n\n")]);
          commented = post.ok;
          if (!post.ok) commentError = post.stderr || "comment failed";
        }
      }
    }
    results.push({
      url: issue.url,
      expectedClose: issue.completes,
      state,
      closed: state === "CLOSED",
      commented,
      commentError,
    });
  }
  return results;
}

async function cleanupWorktree(input: {
  worktree: { path: string; mainPath: string; created: boolean; projectRegistered: boolean };
  branch: string;
  deliveredHead: string;
  mergeSha: string;
  merged: boolean;
  authorized: boolean;
  removeAdopted: boolean;
  signal: AbortSignal;
}): Promise<any> {
  const reasons: string[] = [];
  if (!input.worktree.path) {
    return {
      worktree: "",
      removed: false,
      branchDeleted: false,
      remoteBranchDeleted: false,
      removedProject: false,
      reasons: ["no-worktree"],
    };
  }
  if (!input.merged) reasons.push("pr-not-merged");
  if (!input.worktree.created && !input.removeAdopted) reasons.push("caller-owned-worktree-preserved");
  if (!input.authorized) reasons.push("cleanup-not-authorized");
  if (input.worktree.path && !existsSync(input.worktree.path) && input.merged && input.mergeSha) {
    return {
      worktree: input.worktree.path,
      removed: true,
      branchDeleted: false,
      remoteBranchDeleted: false,
      removedProject: false,
      reasons: ["worktree was already absent; cleanup reconciled"],
    };
  }

  let facts = null;
  let remoteHead: string | null = null;
  if (input.worktree.path) {
    facts = await inspectWorktree(input.worktree.path, input.worktree.mainPath);
    reasons.push(...facts.reasons);
    if (facts.head !== input.deliveredHead) reasons.push("worktree-head-changed");
    const remote = await git(input.worktree.mainPath, ["ls-remote", "origin", `refs/heads/${input.branch}`]);
    if (!remote.ok) reasons.push("could-not-read-remote-branch");
    else remoteHead = remote.stdout.split(/\s+/)[0] || null;
    if (remoteHead !== null && remoteHead !== input.deliveredHead) reasons.push("remote-branch-advanced");
  }

  const blockers = cleanupBlockers({
    prMerged: input.merged,
    prMergeShaMatches: Boolean(input.mergeSha),
    worktreeOwned: input.worktree.created || input.removeAdopted,
    worktreeClean: facts ? facts.clean : false,
    worktreeHead: facts ? facts.head : "",
    deliveredHead: input.deliveredHead,
    remoteHead,
    branchDeletionAuthorized: false,
  });
  const allReasons = [...new Set([...reasons, ...blockers])];
  if (allReasons.length > 0) {
    return {
      worktree: input.worktree.path,
      removed: false,
      branchDeleted: false,
      remoteBranchDeleted: false,
      removedProject: false,
      reasons: allReasons,
    };
  }

  const branch = facts?.branch && facts.branch !== "HEAD" ? facts.branch : input.branch;
  const remove = await git(input.worktree.mainPath, ["worktree", "remove", input.worktree.path]);
  if (!remove.ok) {
    return {
      worktree: input.worktree.path,
      removed: false,
      branchDeleted: false,
      remoteBranchDeleted: false,
      removedProject: false,
      reasons: [remove.stderr],
    };
  }
  const deleted = branch ? await git(input.worktree.mainPath, ["branch", "-d", branch]) : { ok: false };
  return {
    worktree: input.worktree.path,
    removed: true,
    branchDeleted: Boolean(deleted.ok),
    remoteBranchDeleted: false,
    removedProject: false,
    reasons: deleted.ok ? [] : ["local branch kept; it is not merged into the main checkout"],
  };
}


// ---------------------------------------------------------------------------
// Workflow.
// ---------------------------------------------------------------------------

export const prepareWorkflow = workflow(
  "pr-prepare",
  {
    version: 1,
    payload: Payload,
    returns: ResultSchema,
    onEnd: (payload: any, end: { id: string }) =>
      Effect.gen(function* () {
        const lockEntry = store.entry(lockKey(payload.repository, payload.pullRequest), LockRecord);
        yield* lockEntry.update((current) => {
          const lock = Option.getOrUndefined(current);
          if (!lock || lock.runId !== end.id) return lock;
          return undefined;
        });
        // Clear the legacy in-state lock left by earlier v2 runs.
        const stateEntry = store.entry(stateKey(payload.repository, payload.pullRequest), StateSchema);
        yield* stateEntry.update((current) => {
          const state = Option.getOrUndefined(current);
          if (!state || state.lock?.runId !== end.id) return state;
          return { ...state, lock: null, updatedAt: new Date().toISOString() };
        });
      }),
  },
  Effect.fn(function* (payload, run) {
    const plan = planOf(payload);
    yield* title(`PR #${payload.pullRequest}: prepare`);
    yield* tags(["pr-prepare"]);
    yield* subject(prUrl(payload.repository, payload.pullRequest));

    const resolved = yield* step("models", {
      returns: Schema.Struct({ correction: Model, diagnosis: Model }),
    }, Effect.try({
      try: () => resolveWorkflowModels({
        workflow: "pr-prepare",
        overrides: payload.models,
      }),
      catch: (error) => String(error),
    }));

    const lock = yield* step("lock", { returns: LockResultSchema }, lockStep(payload, run.id, plan.leaseMinutes));
    if (!lock.acquired) {
      return makeResult(payload, "blocked", {
        blockers: [lock.expired ? "lock-expired-manual-release" : `lock-held-by:${lock.holder}`],
        stagnation: lock.stagnation,
      });
    }
    const deadline = lock.nowMs + plan.maxMinutes * 60_000;

    const prRead = yield* step("pr-0", {
      returns: Schema.Struct({ ok: Schema.Boolean, error: Schema.optional(Schema.String), pr: Schema.optional(PrSchema) }),
    }, io(() => readPr(payload.repository, payload.pullRequest)));
    if (!prRead.ok || !prRead.pr) {
      return makeResult(payload, "blocked", { blockers: [`pr-unreadable: ${prRead.error ?? "unknown"}`] });
    }
    const initialPr = prRead.pr;
    if (initialPr.isCrossRepository && initialPr.state === "OPEN") {
      return makeResult(payload, "blocked", { blockers: ["fork-pull-request-unsupported"] });
    }
    if (initialPr.state === "CLOSED") {
      return makeResult(payload, "blocked", { blockers: ["pull-request-closed"] });
    }
    if (initialPr.state === "MERGED" && !initialPr.mergeCommit?.oid) {
      return makeResult(payload, "blocked", { blockers: ["merged-without-merge-commit"] });
    }
    // A pull request produced by issue-implement is only eligible once that
    // workflow recorded the `ready` phase. A draft flag alone is not ownership:
    // it can be cleared by hand while the implementation is still incomplete.
    const implementationBlocker = implementationDeliveryBlocker(initialPr.body ?? "", initialPr.isDraft);
    if (implementationBlocker) {
      return makeResult(payload, "blocked", {
        blockers: [implementationBlocker],
        head: initialPr.headRefOid,
        baseBranch: initialPr.baseRefName,
        summary: "The pull request belongs to an incomplete issue-implement execution.",
      });
    }

    const issues = payload.issues ?? [];
    const history = yield* step("history-0", {
      returns: Schema.Struct({
        state: Schema.NullOr(StateSchema),
        attempts: Schema.Array(AttemptSchema),
      }),
    }, readHistoryStep(payload));

    const priorWorktree = history.state?.worktree ?? null;
    const requestedPath = payload.worktree ?? priorWorktree?.path;
    const worktreeResult = yield* step("worktree-0", {
      returns: WorktreeFactsSchema,
    }, io(async (signal) => {
      if (initialPr.state === "MERGED") {
        return {
          ok: true,
          path: requestedPath ?? "",
          mainPath: priorWorktree?.mainPath ?? payload.project,
          belongsToRepository: Boolean(requestedPath),
          created: priorWorktree?.created ?? false,
          registered: priorWorktree?.projectRegistered ?? false,
          head: initialPr.headRefOid,
          branch: initialPr.headRefName,
          clean: true,
          reasons: [],
        };
      }
      const mainPath = await mainWorktree(payload.project);
      await git(mainPath, ["fetch", "origin", initialPr.baseRefName]);
      if (!payload.worktree && priorWorktree && !priorWorktree.created && !existsSync(priorWorktree.path)) {
        return {
          ok: false,
          path: priorWorktree.path,
          mainPath,
          belongsToRepository: false,
          created: false,
          registered: false,
          head: initialPr.headRefOid,
          branch: initialPr.headRefName,
          clean: false,
          reasons: ["the caller-owned worktree is missing; provide payload.worktree explicitly"],
        };
      }
      const target = requestedPath ?? join(dirname(mainPath), `${basename(mainPath)}-pr-${payload.pullRequest}`);
      if (!requestedPath && existsSync(target)) {
        return {
          ok: false,
          path: target,
          mainPath,
          belongsToRepository: false,
          created: false,
          registered: false,
          head: initialPr.headRefOid,
          branch: initialPr.headRefName,
          clean: false,
          reasons: [`worktree path already exists; pass it as payload.worktree to adopt it`],
        };
      }

      if (existsSync(target)) {
        const facts = await inspectWorktree(target, payload.project);
        return {
          ...facts,
          created: priorWorktree?.created ?? false,
          registered: priorWorktree?.projectRegistered ?? false,
          reasons: [
            ...facts.reasons,
            ...(facts.head !== initialPr.headRefOid ? ["worktree is not at the PR head"] : []),
          ],
          ok: facts.ok && facts.head === initialPr.headRefOid,
        };
      }
      const created = await createWorktree({
        mainPath,
        path: target,
        head: initialPr.headRefOid,
        branch: initialPr.headRefName,
        number: payload.pullRequest,
      });
      if (!created.ok) return {
        ok: false, path: target, mainPath, belongsToRepository: false,
        created: false, registered: false, head: "", branch: "", clean: false,
        reasons: [created.detail],
      };
      const facts = await inspectWorktree(target, payload.project);
      return {
        ...facts,
        created: true,
        registered: false,
        reasons: [...facts.reasons, ...(facts.head !== initialPr.headRefOid ? ["worktree is not at the PR head"] : [])],
        ok: facts.ok && facts.head === initialPr.headRefOid,
      };
    }));
    if (!worktreeResult.ok) {
      return makeResult(payload, "blocked", { blockers: worktreeResult.reasons });
    }

    const registration = worktreeResult.path
      ? yield* step("register-project", { returns: RegistrationSchema }, io(() =>
          registerProject(worktreeResult.path, `${payload.repository} PR ${payload.pullRequest}`),
        ))
      : { registered: false, detail: "no worktree" };
    const worktree = {
      path: worktreeResult.path,
      mainPath: worktreeResult.mainPath,
      created: worktreeResult.created,
      projectRegistered: registration.registered,
    };
    yield* step("remember-worktree", { returns: OkSchema }, recordStateStep(payload, {
      stagnation: history.state?.stagnation ?? 0,
      episodeDiagnosed: history.state?.episodeDiagnosed ?? false,
      worktree,
    }));

    const skills = yield* step("skills-0", {
      returns: Schema.Struct({
        diagnosingBugs: Schema.Struct({ requested: Schema.String, path: Schema.NullOr(Schema.String) }),
        tdd: Schema.Struct({ requested: Schema.String, path: Schema.NullOr(Schema.String) }),
      }),
    }, Effect.sync(() => ({
      diagnosingBugs: resolveSkill("diagnosing-bugs", worktree.path || payload.project),
      tdd: resolveSkill("tdd", worktree.path || payload.project),
    })));
    yield* step("ci-config", {
      returns: Schema.Struct({ providers: Schema.Array(Schema.String), files: Schema.Array(Schema.String) }),
    }, io(() => readCiConfig(worktree.path)));

    let stagnation = history.state?.stagnation ?? 0;
    let episodeDiagnosed = history.state?.episodeDiagnosed ?? false;
    let currentHead = initialPr.headRefOid;
    let base = initialPr.baseRefName;
    let cooldownUntil = history.state?.gptCooldownUntil ?? null;
    const openAttempt = [...history.attempts].reverse().find(
      (attempt) => attempt.pushed && attempt.after === null && attempt.headAfter === currentHead,
    );
    let lastObserved: Observation | null =
      openAttempt?.before ??
      (history.state?.lastObservation?.head === currentHead ? history.state.lastObservation : null);
    let round = openAttempt ? openAttempt.round + 1 : 0;
    let poll = 0;
    let awaitingResult = Boolean(openAttempt);
    let awaitingAttemptId: string | null = openAttempt?.id ?? null;
    let awaitingRound = openAttempt?.round ?? 0;
    let corrections = 0;
    let infraRetries = 0;
    let inconclusive = 0;
    let ciDeadline = 0;
    let pendingDiagnosis: { rootCause: string; recommendation: string[]; alternatives: string[] } | null = null;
    let pendingDiagnosisModel: { instanceId: string; model: string } | null = null;
    let reconsider = stagnation >= plan.stagnationThreshold;
    let documentationRequired = false;
    let documentationAccepted = true;
    let allChangedFiles: string[] = [];
    let finalObservation: Observation | null = lastObserved?.head === currentHead ? lastObserved : null;

    const progressHistory: Array<{ round: number; classification: string; before: string[]; after: string[] }> = [];
    const escalations: Array<{ round: number; kind: string; available: boolean; detail: string }> = [];
    const availabilityFailures: Array<{ role: string; model: string; reason: string }> = [];
    const allChanges: string[] = [];
    const currentAttempts: any[] = [];
    const skillsSeen: any[] = [];
    for (const skill of [skills.diagnosingBugs, skills.tdd]) {
      if (!skill.path) skillsSeen.push({ requested: skill.requested, resolved: null, loading: "unavailable", evidence: "SKILL.md not found" });
    }
    const models: any[] = [];

    const preMerge = () => ({
      state: finalObservation?.state ?? "unknown",
      evidence: finalObservation?.evidence ?? "missing",
      head: finalObservation?.head ?? "",
      apiOk: finalObservation?.apiOk ?? false,
      authority: finalObservation?.authority ?? emptyAuthority(),
      checks: finalObservation?.checks ?? [],
    });

    const finish = (status: ResultSchemaValue, overrides: Record<string, unknown>) =>
      makeResult(payload, status, {
        head: currentHead,
        baseBranch: base,
        stagnation,
        corrections,
        progressHistory,
        models,
        skills: skillsSeen,
        escalations,
        availabilityFailures,
        changes: [...new Set(allChanges)],
        historyCount: history.attempts.length + round,
        worktreePath: worktree.path || null,
        worktree,
        preMergeCi: preMerge(),
        ...overrides,
      });

    const blocked = (blockers: string[], status: ResultSchemaValue = "blocked", extra: Record<string, unknown> = {}) =>
      finish(status, {
        blockers,
        delivery: status === "budget-exhausted" ? "budget-exhausted" : "blocked",
        summary: blockers.join("; "),
        ...extra,
      });

    const owned = (label: string) =>
      step(`owner-${label}`, {
        returns: Schema.Struct({ owned: Schema.Boolean, holder: Schema.String }),
      }, heartbeatStep(payload, run.id, plan.leaseMinutes));

    const resolveClosingRefs = async (authorized: boolean) => {
      const read = await readPr(payload.repository, payload.pullRequest);
      if (!read.ok) return { ok: false, body: "", present: false, detail: read.error };
      const needed = issues.filter((issue: any) => issue.completes);
      const numbers = new Set((read.pr.closingIssuesReferences ?? []).map((issue) => issue.number));
      const present = needed.every((issue: any) => {
        const number = Number(issue.url.match(/\/issues\/(\d+)/)?.[1] ?? "0");
        return numbers.has(number) || new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s+#${number}\\b`, "i").test(read.pr.body);
      });
      if (present || !authorized || needed.length === 0) {
        return { ok: true, body: read.pr.body, present, detail: present ? "present" : "missing" };
      }
      const lines = needed
        .map((issue: any) => Number(issue.url.match(/\/issues\/(\d+)/)?.[1] ?? "0"))
        .filter((number: number) => number > 0)
        .map((number: number) => `Closes #${number}`)
        .filter((line: string) => !read.pr.body.includes(line));
      if (lines.length === 0) return { ok: true, body: read.pr.body, present: true, detail: "present" };
      const body = `${read.pr.body.trim()}\n\n${lines.join("\n")}\n`;
      const edit = await gh(["pr", "edit", String(payload.pullRequest), "--repo", payload.repository, "--body-file", "-"], { input: body });
      return edit.ok
        ? { ok: true, body, present: true, detail: "added" }
        : { ok: false, body: read.pr.body, present, detail: edit.stderr };
    };

    if (initialPr.state === "MERGED") {
      return blocked(["pull-request-already-merged"]);
    }

    // A review-only correction runs before CI observation. CI is often already
    // green when an independent review rejects a head, so waiting for a failure
    // that may never appear would waste a whole CI cycle. The findings are the
    // evidence for this round, and the result never becomes `ready` for the old
    // head: the correction moves the head, and the loop re-observes it.
    if (
      payload.review &&
      payload.review.blocking.length > 0 &&
      payload.review.reviewedHead === currentHead
    ) {
      if (corrections >= plan.corrections) return blocked(["correction-budget-exhausted"], "budget-exhausted");
      const owner = yield* owned("review-correction");
      if (!owner.owned) return blocked([`lock-lost:${owner.holder}`]);
      const reviewInput: CorrectionReviewInput = {
        reviewedHead: payload.review.reviewedHead,
        outcome: payload.review.outcome,
        requirementsFingerprint: payload.review.requirementsFingerprint ?? "",
        blocking: payload.review.blocking.map((finding: any) => ({
          id: String(finding.id),
          category: String(finding.category),
          requirement: String(finding.requirement),
          file: String(finding.file),
          line: finding.line ?? null,
          defect: String(finding.defect),
          correction: String(finding.correction),
          evidence: Array.isArray(finding.evidence) ? finding.evidence.map(String) : [],
        })),
        unresolved: payload.review.unresolved ?? [],
      };
      const correction = yield* agentWithFallback({
        agent,
        name: "review-correct",
        role: "correction",
        model: resolved.correction,
        options: {
          project: worktree.path,
          runtimeMode: plan.runtimeMode,
          timeout: plan.agentTimeout,
          title: `PR #${payload.pullRequest}: address review findings`,
          returns: AgentOutput,
          brief: correctionBrief({
            repository: payload.repository,
            number: payload.pullRequest,
            title: initialPr.title,
            body: initialPr.body,
            objective: payload.objective,
            criteria: payload.acceptanceCriteria,
            worktree: worktree.path,
            head: currentHead,
            base,
            // CI has not been observed for this round: the review, not a failure,
            // is the input. Passing green CI is not a rebuttal to a finding.
            observation: {
              head: currentHead,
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
              observedAt: "",
            },
            history: historyBrief([...history.attempts, ...currentAttempts]),
            skills: [skills.diagnosingBugs, skills.tdd],
            diagnosis: null,
            reconsider: false,
            redOnly: false,
            review: reviewInput,
          }),
        },
        beforeFallback: ({ attempt }) =>
          Effect.gen(function* () {
            const changes = yield* step(
              `review-correct-reconcile-${attempt}`,
              { returns: DiffSchema },
              io(() => attemptDiff(worktree.path, currentHead)),
            );
            if (changes.headMoved) {
              return { safe: false, detail: "the failed session moved HEAD; reconcile the worktree before retrying" };
            }
            if (changes.files.length > 0) {
              return { safe: false, detail: `the failed session left ${changes.files.length} changed file(s)` };
            }
            return { safe: true, detail: "" };
          }),
      });
      models.push(...correction.attempts);
      if (correction.outcome === "failed") {
        for (const attempt of correction.attempts.filter((item: any) => !item.used)) {
          availabilityFailures.push({
            role: "correction",
            model: attempt.model,
            reason: attempt.reason ?? correction.reason,
          });
        }
        const blockers = [`correction-model-unavailable: ${correction.reason}`];
        if (correction.fallbackBlocked) blockers.push(`fallback-blocked: ${correction.fallbackBlocked.detail}`);
        return blocked(blockers);
      }
      const claimed = noteSkillClaims(correction.value.skills, [skills.diagnosingBugs, skills.tdd]);
      skillsSeen.push(...claimed);
      if (correction.value.documentation.required) {
        documentationRequired = true;
        documentationAccepted = correction.value.documentation.reviewed;
      }
      const reviewDiff = yield* step("review-correct-diff", { returns: DiffSchema }, io(() =>
        attemptDiff(worktree.path, currentHead),
      ));
      if (reviewDiff.headMoved) return blocked(["agent-moved-head"]);
      allChangedFiles = [...new Set([...allChangedFiles, ...reviewDiff.files])];
      allChanges.push(...correction.value.changes);
      if (!reviewDiff.files.length && correction.value.changes.length === 0) {
        // An unchanged head cannot resolve a blocking finding. Say so instead of
        // letting the caller believe the observation was addressed.
        return blocked([
          "review-findings-unaddressed",
          ...reviewInput.blocking.map((finding) => `review-finding:${finding.id}:${finding.category}`),
        ]);
      }
      const beforePush = yield* owned("review-before-push");
      if (!beforePush.owned) return blocked([`lock-lost:${beforePush.holder}`]);
      yield* step("review-correct-pending", { returns: WrittenSchema }, writeAttemptStep(payload, {
        id: `${run.id}-review`,
        runId: run.id,
        round,
        kind: "correction",
        agent: {
          role: "correction",
          instanceId: correction.model.instanceId,
          model: correction.model.model,
          threadId: correction.thread?.threadId ?? "",
          hypothesis: correction.value.hypothesis,
          changes: correction.value.changes,
          expectedEffect: correction.value.expectedEffect,
          skills: claimed,
          documentation: correction.value.documentation,
          notes: correction.value.notes,
        },
        diagnosis: null,
        headBefore: currentHead,
        headAfter: null,
        pushed: false,
        changedFiles: reviewDiff.files,
        attemptFingerprint: reviewDiff.fingerprint,
        attemptPatch: reviewDiff.patch,
        before: null,
        after: null,
        classification: null,
        meaningfulChanges: true,
        redEvidence: null,
        notes: ["independent review findings"],
      }));
      const push = yield* step("review-correct-push", { returns: PushSchema }, io(() =>
        commitAndPush({
          worktree: worktree.path,
          mainPath: worktree.mainPath,
          branch: initialPr.headRefName,
          headBefore: currentHead,
          marker: `PR-Delivery-Attempt: ${run.id}/review`,
          message: `fix: address review findings on PR #${payload.pullRequest}`,
        }),
      ));
      if (!push.ok) return blocked([`push-failed: ${push.reason}`]);
      corrections += 1;
      currentHead = push.head;
      lastObserved = null;
      finalObservation = null;
      awaitingResult = false;
      awaitingAttemptId = null;
      ciDeadline = 0;
      round += 1;
      poll = 0;
      yield* step("review-correct-state", { returns: OkSchema }, recordStateStep(payload, {
        stagnation: 0,
        episodeDiagnosed: false,
        head: currentHead,
        base,
      }));
    }

    while (true) {
      const clock = yield* step(`clock-${round}-${poll}`, {
        returns: Schema.Struct({ nowMs: Schema.Number, expired: Schema.Boolean }),
      }, Effect.sync(() => ({ nowMs: Date.now(), expired: Date.now() > deadline })));
      if (clock.expired) return blocked(["execution-budget-exhausted"], "budget-exhausted");

      const owner = yield* owned(`loop-${round}-${poll}`);
      if (!owner.owned) return blocked([`lock-lost:${owner.holder}`]);

      const prNow = yield* step(`head-${round}-${poll}`, {
        returns: Schema.Struct({
          ok: Schema.Boolean,
          head: Schema.String,
          base: Schema.String,
          remoteHead: Schema.String,
          error: Schema.optional(Schema.String),
        }),
      }, io(async () => {
        const read = await readPr(payload.repository, payload.pullRequest);
        const remote = await git(worktree.mainPath, ["ls-remote", "origin", `refs/heads/${initialPr.headRefName}`]);
        return read.ok
          ? {
              ok: true,
              head: read.pr.headRefOid,
              base: read.pr.baseRefName,
              remoteHead: remote.ok ? remote.stdout.split(/\s+/)[0] ?? "" : "",
            }
          : { ok: false, head: currentHead, base, remoteHead: "", error: read.error };
      }));
      if (!prNow.ok) return blocked([`pr-unreadable: ${prNow.error ?? "unknown"}`]);
      const reconciliation = reconcileUpdate({
        currentHead,
        currentBase: base,
        prHead: prNow.head,
        prBase: prNow.base,
        remoteHead: prNow.remoteHead,
      });
      if (reconciliation === "external-base") {
        return blocked(["external-base-update"], "blocked", { baseBranch: prNow.base });
      }
      if (reconciliation === "external-head") {
        return blocked(["external-head-update"], "blocked", { head: prNow.head });
      }

      const observed = yield* step(`observe-${round}-${poll}`, { returns: ObserveSchema }, io((signal) =>
        observe({
          repository: payload.repository,
          number: payload.pullRequest,
          sha: currentHead,
          base,
          required: plan.require,
          providers: plan.providers,
          includeMergeRef: plan.includeMergeRef,
          protectionPolicy: plan.protectionPolicy,
          reviewsPolicy: plan.reviewsPolicy,
          deadlineMs: ciDeadline,
          timeoutMinutes: plan.ciTimeoutMinutes,
          signal,
        }),
      ));
      const observation = observed.observation;
      ciDeadline = ciDeadline || observed.deadlineMs;
      finalObservation = observation;

      if (observation.state === "pending" || observation.state === "none" || observation.state === "unknown") {
        if (observed.nowMs > ciDeadline) {
          return blocked(
            [observation.state === "pending" ? "ci-results-did-not-settle" : "ci-evidence-insufficient"],
            "budget-exhausted",
            { preMergeCi: preMerge() },
          );
        }
        yield* sleep(`poll-${round}-${poll}`, `${plan.ciPollSeconds} seconds`);
        poll += 1;
        continue;
      }

      const classification = classifyProgress(lastObserved ?? undefined, observation);

      if (awaitingResult) {
        const attemptRound = awaitingAttemptId ? awaitingRound : Math.max(0, round - 1);
        const attemptId = awaitingAttemptId ?? `${run.id}-${attemptRound}`;
        if (classification.outcome === "progress" || classification.outcome === "resolved") {
          stagnation = 0;
          episodeDiagnosed = false;
          pendingDiagnosis = null;
          pendingDiagnosisModel = null;
          reconsider = false;
          inconclusive = 0;
        } else if (classification.outcome === "no-observable-progress") {
          stagnation = applyStagnation(stagnation, classification.outcome, true);
        } else if (classification.outcome === "regression") {
          stagnation = 0;
          episodeDiagnosed = false;
        } else if (classification.outcome === "inconclusive") {
          inconclusive += 1;
        }
        progressHistory.push({
          round: attemptRound,
          classification: classification.outcome,
          before: (lastObserved?.failures ?? []).map(failureId),
          after: observation.failures.map(failureId),
        });
        yield* step(`outcome-${attemptRound}`, { returns: OkSchema }, recordOutcomeStep(payload, {
          attemptId,
          head: observation.head,
          observation,
          classification: classification.outcome,
          stagnation,
          episodeDiagnosed,
        }));
        const completed = {
          ...(currentAttempts.find((candidate) => candidate.id === attemptId) ?? openAttempt ?? {}),
          round: attemptRound,
          kind: "correction",
          headAfter: observation.head,
          after: observation,
          classification: classification.outcome,
        };
        const index = currentAttempts.findIndex((candidate) => candidate.id === attemptId);
        if (index >= 0) currentAttempts[index] = completed;
        else currentAttempts.push(completed);
        awaitingResult = false;
        awaitingAttemptId = null;
      }

      if (observation.state === "passing") {
        yield* step(`state-passing-${round}-${poll}`, { returns: OkSchema }, recordStateStep(payload, {
          stagnation,
          episodeDiagnosed,
          observation,
          head: observation.head,
          base,
        }));

        const prFiles = yield* step(`pr-diff-${round}-${poll}`, { returns: DiffSchema }, io(() => prDiff(worktree.path, base)));
        const closing = yield* step(`closing-${round}-${poll}`, {
          returns: Schema.Struct({ ok: Schema.Boolean, body: Schema.String, present: Schema.Boolean, detail: Schema.String }),
        }, io(() => resolveClosingRefs(false)));
        if (!closing.ok) return blocked([`closing-reference-check-failed: ${closing.detail}`]);
        if (!closing.present) return blocked(["closing-reference-missing"]);

        const revalidated = yield* step(`eligibility-${round}-${poll}`, { returns: EligibilitySchema }, io((signal) =>
          eligibilityFacts({
            repository: payload.repository,
            number: payload.pullRequest,
            expectedHead: currentHead,
            observation,
            changedFiles: prFiles.files,
            documentationRequired,
            documentationAccepted,
            closingRefsRequired: issues.some((issue: any) => issue.completes),
            closingRefsPresent: closing.present,
            providers: plan.providers,
            includeMergeRef: plan.includeMergeRef,
            protectionPolicy: plan.protectionPolicy,
            reviewsPolicy: plan.reviewsPolicy,
            signal,
          }),
        ));
        if (revalidated.blockers.length > 0) {
          return blocked(revalidated.blockers, "blocked", { head: revalidated.head, baseBranch: revalidated.base });
        }
        return finish("ready", {
          delivery: "ready",
          ready: true,
          head: revalidated.head,
          baseBranch: revalidated.base,
          summary: `PR is ready to merge at ${revalidated.head}.`,
        });
      }

      if (observation.infrastructure) {
        if (infraRetries >= plan.infrastructureRetries) {
          return blocked(["infrastructure-retries-exhausted"]);
        }
        const retry = yield* step(`ci-retry-${round}-${poll}`, {
          returns: Schema.Struct({ ok: Schema.Boolean, detail: Schema.String }),
        }, io((signal) => {
          const failing = observation.checks.find(
            (check) => check.bucket === "fail" || check.bucket === "cancel",
          );
          if (!failing) return Promise.resolve({ ok: false, detail: "no failing check to retry" });
          return retryCheck(failing as any, payload.repository, signal);
        }));
        infraRetries += 1;
        if (!retry.ok) return blocked([`infrastructure-retry-failed: ${retry.detail}`]);
        yield* sleep(`ci-retry-wait-${round}-${poll}`, `${plan.ciPollSeconds} seconds`);
        poll += 1;
        continue;
      }

      if (inconclusive > plan.inconclusive) return blocked(["inconclusive-evidence-budget"], "budget-exhausted");

      const escalation =
        shouldRequestDiagnosis(stagnation, plan.stagnationThreshold, episodeDiagnosed) ||
        (plan.diagnoseRegressions && classification.outcome === "regression");
      if (escalation) {
        const clockNow = yield* step(`diag-clock-${round}`, {
          returns: Schema.Struct({ nowMs: Schema.Number }),
        }, Effect.sync(() => ({ nowMs: Date.now() })));
        const cooling = cooldownUntil ? Date.parse(cooldownUntil) > clockNow.nowMs : false;
        if (!cooling) {
          const diagnosis = yield* agentWithFallback({
            agent,
            name: `diagnose-${round}`,
            role: "diagnosis",
            model: resolved.diagnosis,
            options: {
              project: worktree.path,
              interactionMode: "plan",
              runtimeMode: plan.runtimeMode,
              timeout: plan.agentTimeout,
              title: `Diagnose stalled PR #${payload.pullRequest}`,
              returns: DiagnosisOutput,
              brief: diagnosisBrief({
                repository: payload.repository,
                number: payload.pullRequest,
                title: initialPr.title,
                body: initialPr.body,
                worktree: worktree.path,
                head: currentHead,
                base,
                observation,
                history: historyBrief([...history.attempts, ...currentAttempts]),
                skill: skills.diagnosingBugs,
                diff: (yield* step(`diagnosis-diff-${round}`, { returns: DiffSchema }, io(() => prDiff(worktree.path, base)))).patch.slice(0, 12_000),
              }),
            },
          });
          models.push(...diagnosis.attempts);
          if (diagnosis.outcome === "failed") {
            for (const attempt of diagnosis.attempts.filter((item: any) => !item.used)) {
              availabilityFailures.push({
                role: "diagnosis",
                model: attempt.model,
                reason: attempt.reason ?? diagnosis.reason,
              });
            }
            escalations.push({ round, kind: "diagnosis", available: false, detail: diagnosis.reason });
            cooldownUntil = new Date(clockNow.nowMs + plan.cooldownMinutes * 60_000).toISOString();
            yield* step(`cooldown-${round}`, { returns: OkSchema }, recordStateStep(payload, {
              stagnation,
              episodeDiagnosed: true,
              gptCooldownUntil: cooldownUntil,
              availabilityFailure: {
                role: "diagnosis",
                model: diagnosis.model.model,
                reason: diagnosis.reason,
                at: new Date(clockNow.nowMs).toISOString(),
              },
            }));
            pendingDiagnosis = null;
            pendingDiagnosisModel = null;
            reconsider = true;
          } else {
            pendingDiagnosis = {
              rootCause: diagnosis.value.rootCause,
              recommendation: diagnosis.value.recommendation,
              alternatives: diagnosis.value.alternatives,
            };
            pendingDiagnosisModel = {
              instanceId: diagnosis.model.instanceId,
              model: diagnosis.model.model,
            };
            escalations.push({ round, kind: "diagnosis", available: true, detail: diagnosis.value.rootCause });
            yield* step(`diagnosis-record-${round}`, { returns: WrittenSchema }, writeAttemptStep(payload, {
              id: `${run.id}-${round}-diagnosis`,
              runId: run.id,
              round,
              kind: "correction",
              agent: null,
              diagnosis: {
                instanceId: diagnosis.model.instanceId,
                model: diagnosis.model.model,
                threadId: diagnosis.thread?.threadId ?? "",
                rootCause: diagnosis.value.rootCause,
                recommendation: diagnosis.value.recommendation,
                alternatives: diagnosis.value.alternatives,
                confidence: diagnosis.value.confidence,
              },
              headBefore: currentHead,
              headAfter: null,
              pushed: false,
              changedFiles: [],
              attemptFingerprint: null,
              attemptPatch: "",
              before: observation,
              after: null,
              classification: null,
              meaningfulChanges: false,
              redEvidence: null,
              notes: ["specialist diagnosis"],
            }));
            yield* step(`escalation-state-${round}`, { returns: OkSchema }, recordStateStep(payload, {
              stagnation,
              episodeDiagnosed: true,
              escalation: { round, kind: "diagnosis", available: true, detail: diagnosis.value.rootCause.slice(0, 300) },
            }));
          }
          episodeDiagnosed = true;
        } else {
          escalations.push({
            round,
            kind: "diagnosis",
            available: false,
            detail: `cooling down until ${cooldownUntil}`,
          });
          episodeDiagnosed = true;
          reconsider = true;
        }
      }

      if (corrections >= plan.corrections) return blocked(["correction-budget-exhausted"], "budget-exhausted");
      const beforeCorrection = yield* owned(`before-correct-${round}`);
      if (!beforeCorrection.owned) return blocked([`lock-lost:${beforeCorrection.holder}`]);

      const correction = yield* agentWithFallback({
        agent,
        name: `correct-${round}`,
        role: "correction",
        model: resolved.correction,
        options: {
          project: worktree.path,
          runtimeMode: plan.runtimeMode,
          timeout: plan.agentTimeout,
          title: `PR #${payload.pullRequest}: correction ${round + 1}`,
          returns: AgentOutput,
          brief: correctionBrief({
            repository: payload.repository,
            number: payload.pullRequest,
            title: initialPr.title,
            body: initialPr.body,
            objective: payload.objective,
            criteria: payload.acceptanceCriteria,
            worktree: worktree.path,
            head: currentHead,
            base,
            observation,
            history: historyBrief([...history.attempts, ...currentAttempts]),
            skills: [skills.diagnosingBugs, skills.tdd],
            diagnosis: pendingDiagnosis,
            reconsider,
            redOnly: false,
          }),
        },
        beforeFallback: ({ attempt }) =>
          Effect.gen(function* () {
            const changes = yield* step(
              `correct-reconcile-${round}-${attempt}`,
              { returns: DiffSchema },
              io(() => attemptDiff(worktree.path, currentHead)),
            );
            if (changes.headMoved) {
              return { safe: false, detail: "the failed session moved HEAD; reconcile the worktree before retrying" };
            }
            if (changes.files.length > 0) {
              return {
                safe: false,
                detail: `the failed session left ${changes.files.length} changed file(s); reconcile them before retrying`,
              };
            }
            return { safe: true, detail: "" };
          }),
      });
      models.push(...correction.attempts);
      if (correction.outcome === "failed") {
        for (const attempt of correction.attempts.filter((item: any) => !item.used)) {
          availabilityFailures.push({
            role: "correction",
            model: attempt.model,
            reason: attempt.reason ?? correction.reason,
          });
        }
        const blockers = [`correction-model-unavailable: ${correction.reason}`];
        if (correction.fallbackBlocked) {
          blockers.push(`fallback-blocked: ${correction.fallbackBlocked.detail}`);
        }
        return blocked(blockers);
      }
      const claimed = noteSkillClaims(correction.value.skills, [skills.diagnosingBugs, skills.tdd]);
      skillsSeen.push(...claimed);
      if (correction.value.documentation.required) {
        documentationRequired = true;
        documentationAccepted = correction.value.documentation.reviewed;
      }

      const diff = yield* step(`attempt-diff-${round}`, { returns: DiffSchema }, io(() => attemptDiff(worktree.path, currentHead)));
      if (diff.headMoved) {
        return blocked(["agent-moved-head"], "blocked", {
          preMergeCi: preMerge(),
        });
      }
      allChangedFiles = [...new Set([...allChangedFiles, ...diff.files])];
      allChanges.push(...correction.value.changes);

      const attempt = {
        id: `${run.id}-${round}`,
        runId: run.id,
        round,
        kind: "correction" as const,
        agent: {
          role: "correction" as const,
          instanceId: correction.model.instanceId,
          model: correction.model.model,
          threadId: correction.thread?.threadId ?? "",
          hypothesis: correction.value.hypothesis,
          changes: correction.value.changes,
          expectedEffect: correction.value.expectedEffect,
          skills: claimed,
          documentation: correction.value.documentation,
          notes: correction.value.notes,
        },
        diagnosis: pendingDiagnosis
          ? {
              instanceId: pendingDiagnosisModel?.instanceId ?? resolved.diagnosis.instanceId,
              model: pendingDiagnosisModel?.model ?? resolved.diagnosis.model,
              threadId: "",
              rootCause: pendingDiagnosis.rootCause,
              recommendation: pendingDiagnosis.recommendation,
              alternatives: pendingDiagnosis.alternatives,
              confidence: "reported",
            }
          : null,
        headBefore: currentHead,
        headAfter: null,
        pushed: false,
        changedFiles: diff.files,
        attemptFingerprint: diff.fingerprint,
        attemptPatch: diff.patch,
        before: observation,
        after: null,
        classification: null,
        meaningfulChanges: diff.files.length > 0,
        redEvidence: null,
        notes: [] as string[],
      };

      if (!attempt.meaningfulChanges) {
        corrections += 1;
        currentAttempts.push({ ...attempt, kind: "no-change", after: observation, classification: "no-observable-progress" });
        yield* step(`noop-${round}`, { returns: WrittenSchema }, writeAttemptStep(payload, {
          ...attempt,
          kind: "no-change",
          notes: ["the agent produced no worktree change"],
        }));
        yield* step(`noop-state-${round}`, { returns: OkSchema }, recordStateStep(payload, {
          stagnation,
          episodeDiagnosed,
          observation,
          head: currentHead,
        }));
        pendingDiagnosis = null;
        reconsider = false;
        round += 1;
        poll = 0;
        lastObserved = observation;
        awaitingResult = false;
        continue;
      }

      const beforePush = yield* owned(`before-push-${round}`);
      if (!beforePush.owned) return blocked([`lock-lost:${beforePush.holder}`]);
      yield* step(`pending-${round}`, { returns: WrittenSchema }, writeAttemptStep(payload, attempt));
      const push = yield* step(`push-${round}`, { returns: PushSchema }, io(() =>
        commitAndPush({
          worktree: worktree.path,
          mainPath: worktree.mainPath,
          branch: initialPr.headRefName,
          headBefore: currentHead,
          marker: `PR-Delivery-Attempt: ${run.id}/${round}`,
          message: `fix: address PR #${payload.pullRequest} CI failure`,
        }),
      ));
      if (!push.ok) return blocked([`push-failed: ${push.reason}`]);
      yield* step(`pushed-${round}`, { returns: OkSchema }, updateAttemptStep(payload, {
        id: attempt.id,
        headAfter: push.head,
        pushed: true,
      }));
      currentAttempts.push({ ...attempt, pushed: true, headAfter: push.head });
      corrections += 1;
      currentHead = push.head;
      lastObserved = observation;
      awaitingResult = true;
      awaitingAttemptId = attempt.id;
      awaitingRound = round;
      ciDeadline = 0;
      pendingDiagnosis = null;
      reconsider = false;
      round += 1;
      poll = 0;
    }
  }),
);


// ---------------------------------------------------------------------------
// pr-merge — deterministic merge and post-merge verification. No model calls.
// ---------------------------------------------------------------------------

const MergePayload = Schema.Struct({
  project: Schema.String,
  repository: Schema.String,
  pullRequest: Schema.Number,
  expectedHead: Schema.optional(Schema.String),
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
  worktree: Schema.optional(WorktreeState),
  issues: Schema.optional(
    Schema.Array(Schema.Struct({ url: Schema.String, completes: Schema.Boolean })),
  ),
  budgets: Schema.optional(
    Schema.Struct({
      maxMinutes: Schema.optional(Schema.Number),
      ciPollSeconds: Schema.optional(Schema.Number),
      ciTimeoutMinutes: Schema.optional(Schema.Number),
      postMergeTimeoutMinutes: Schema.optional(Schema.Number),
    }),
  ),
  cleanup: Schema.optional(
    Schema.Struct({
      removeWorktree: Schema.optional(Schema.Boolean),
      removeAdopted: Schema.optional(Schema.Boolean),
      deleteRemoteBranch: Schema.optional(Schema.Boolean),
    }),
  ),
  comment: Schema.optional(Schema.Struct({ onIssues: Schema.optional(Schema.Boolean) })),
  lock: Schema.optional(Schema.Struct({ leaseMinutes: Schema.optional(Schema.Number) })),
  method: Schema.optional(Schema.Literals(["merge", "squash", "rebase"])),
});

export const mergeWorkflow = workflow(
  "pr-merge",
  {
    version: 1,
    payload: MergePayload,
    returns: ResultSchema,
    onEnd: (payload: any, end: { id: string }) =>
      Effect.gen(function* () {
        const lockEntry = store.entry(lockKey(payload.repository, payload.pullRequest), LockRecord);
        yield* lockEntry.update((current) => {
          const lock = Option.getOrUndefined(current);
          if (!lock || lock.runId !== end.id) return lock;
          return undefined;
        });
        const stateEntry = store.entry(stateKey(payload.repository, payload.pullRequest), StateSchema);
        yield* stateEntry.update((current) => {
          const state = Option.getOrUndefined(current);
          if (!state || state.lock?.runId !== end.id) return state;
          return { ...state, lock: null, updatedAt: new Date().toISOString() };
        });
      }),
  },
  Effect.fn(function* (payload, run) {
    const plan = {
      leaseMinutes: numberInRange(payload.lock?.leaseMinutes, 180, 15, 1440),
      ciPollSeconds: numberInRange(payload.budgets?.ciPollSeconds, 60, 10, 3600),
      ciTimeoutMinutes: numberInRange(payload.budgets?.ciTimeoutMinutes, 35, 1, 1440),
      postMergeTimeoutMinutes: numberInRange(payload.budgets?.postMergeTimeoutMinutes, 35, 1, 1440),
      require: payload.verification?.require ?? [],
      providers: payload.verification?.providers,
      includeMergeRef: payload.verification?.includeMergeRef !== false,
      protectionPolicy: payload.verification?.branchProtection,
      reviewsPolicy: payload.verification?.reviewsRequired,
      method: payload.method ?? "squash",
      deleteRemoteBranch: payload.cleanup?.deleteRemoteBranch === true,
      removeWorktree: payload.cleanup?.removeWorktree ?? true,
      removeAdopted: payload.cleanup?.removeAdopted === true,
      commentOnIssues: payload.comment?.onIssues === true,
    };
    const issues = payload.issues ?? [];
    const lock = yield* step("lock", { returns: LockResultSchema }, lockStep(payload, run.id, plan.leaseMinutes));
    if (!lock.acquired) {
      return makeResult(payload, "blocked", {
        blockers: [lock.expired ? "lock-expired-manual-release" : `lock-held-by:${lock.holder}`],
        summary: "The PR lease is held by another run.",
      });
    }
    const deadline = lock.nowMs + numberInRange(payload.budgets?.maxMinutes, 30, 5, 240) * 60_000;

    const history = yield* step("history-0", {
      returns: Schema.Struct({ state: Schema.NullOr(StateSchema), attempts: Schema.Array(AttemptSchema) }),
    }, readHistoryStep(payload));
    const worktree = payload.worktree ?? history.state?.worktree ?? {
      path: "",
      mainPath: payload.project,
      created: false,
      projectRegistered: false,
    };

    const prRead = yield* step("pr-0", {
      returns: Schema.Struct({ ok: Schema.Boolean, error: Schema.optional(Schema.String), pr: Schema.optional(PrSchema) }),
    }, io(() => readPr(payload.repository, payload.pullRequest)));
    if (!prRead.ok || !prRead.pr) {
      return makeResult(payload, "blocked", { blockers: [`pr-unreadable: ${prRead.error ?? "unknown"}`], worktree, summary: "The PR could not be read." });
    }
    const pr = prRead.pr;
    let currentHead = pr.headRefOid;
    const base = pr.baseRefName;
    if (pr.state === "CLOSED") {
      return makeResult(payload, "blocked", { blockers: ["pull-request-closed"], head: currentHead, baseBranch: base, worktree, summary: "The PR is closed." });
    }
    const implementationBlocker = implementationDeliveryBlocker(pr.body ?? "", pr.isDraft);
    if (implementationBlocker) {
      return makeResult(payload, "blocked", {
        blockers: [implementationBlocker],
        head: currentHead,
        baseBranch: base,
        worktree,
        summary: "The pull request belongs to an incomplete issue-implement execution.",
      });
    }
    if (payload.expectedHead && pr.headRefOid !== payload.expectedHead) {
      return makeResult(payload, "blocked", {
        blockers: ["head-changed"],
        head: pr.headRefOid,
        baseBranch: base,
        worktree,
        summary: `Expected head ${payload.expectedHead.slice(0, 10)} but found ${pr.headRefOid.slice(0, 10)}.`,
      });
    }

    let preMergeCi: Record<string, unknown> = {
      state: "unknown",
      evidence: "missing",
      head: currentHead,
      apiOk: false,
      authority: emptyAuthority(),
      checks: [],
    };
    const result = (status: ResultSchemaValue, overrides: Record<string, unknown> = {}) =>
      makeResult(payload, status, {
        head: currentHead,
        baseBranch: base,
        worktree,
        worktreePath: worktree.path || null,
        preMergeCi,
        ...overrides,
      });
    const blocked = (blockers: string[]) => result("blocked", { blockers, summary: blockers.join("; ") });

    const finalize = function* (mergedSha: string, mergedBase: string, alreadyMerged: boolean) {
      const postStarted = yield* step(`post-clock-${alreadyMerged ? "resume" : "live"}`, {
        returns: Schema.Struct({ nowMs: Schema.Number }),
      }, Effect.sync(() => ({ nowMs: Date.now() })));
      const postDeadline = postStarted.nowMs + plan.postMergeTimeoutMinutes * 60_000;
      let postObservation: Observation | null = null;
      let postPoll = 0;
      while (true) {
        const observed = yield* step(`post-observe-${alreadyMerged ? "r" : "l"}-${postPoll}`, {
          returns: ObserveSchema,
        }, io((signal) => observe({
          repository: payload.repository,
          number: payload.pullRequest,
          sha: mergedSha,
          base: mergedBase,
          required: plan.require,
          providers: plan.providers,
          includeMergeRef: plan.includeMergeRef,
          protectionPolicy: plan.protectionPolicy,
          reviewsPolicy: plan.reviewsPolicy,
          deadlineMs: postDeadline,
          timeoutMinutes: plan.postMergeTimeoutMinutes,
          signal,
        })));
        postObservation = observed.observation;
        if (postObservation.state === "passing" || observed.nowMs > postDeadline) break;
        yield* sleep(`post-wait-${alreadyMerged ? "r" : "l"}-${postPoll}`, `${plan.ciPollSeconds} seconds`);
        postPoll += 1;
      }
      const validated = postObservation?.state === "passing" && postObservation.authority.executed;
      const issueResults = yield* step("post-merge-issues", { returns: Schema.Array(IssueSchema) }, io(() =>
        reconcileIssues({
          repository: payload.repository,
          number: payload.pullRequest,
          mergeSha: mergedSha,
          issues,
          comment: plan.commentOnIssues,
          summary: [
            "Delivered by the pr-delivery workflow.",
            "",
            `Pull request: #${payload.pullRequest}`,
            `Integrated commit: ${mergedSha}`,
            `CI on the integrated commit: ${validated ? "passed" : postObservation?.state ?? "unverified"}`,
          ].join("\n"),
        }),
      ));
      const cleanup = yield* step("cleanup", { returns: CleanupSchema }, io((signal) =>
        cleanupWorktree({
          worktree,
          branch: pr.headRefName,
          deliveredHead: currentHead,
          mergeSha: mergedSha,
          merged: Boolean(mergedSha),
          authorized: plan.removeWorktree,
          removeAdopted: plan.removeAdopted,
          signal,
        }),
      ));
      const delivery = deliveryOutcome(postObservation?.state ?? null, validated);
      return result("merged", {
        delivery,
        validated,
        mergeCommit: mergedSha,
        baseBranch: mergedBase,
        postMergeCi: postObservation
          ? { state: postObservation.state, evidence: postObservation.evidence, head: postObservation.head, validated, checks: postObservation.checks }
          : null,
        issues: issueResults,
        cleanup,
        blockers: validated ? [] : [postObservation?.state === "failing" ? "post-merge-ci-failed" : "post-merge-ci-unverified"],
        summary: validated ? `Merged ${mergedSha} and verified the integrated commit.` : `Merged ${mergedSha}; integrated CI is ${postObservation?.state ?? "unverified"}.`,
      });
    };

    if (pr.state === "MERGED" && pr.mergeCommit?.oid) {
      return yield* finalize(pr.mergeCommit.oid, pr.baseRefName, true);
    }

    const clock = yield* step("clock-0", {
      returns: Schema.Struct({ nowMs: Schema.Number, expired: Schema.Boolean }),
    }, Effect.sync(() => ({ nowMs: Date.now(), expired: Date.now() > deadline })));
    if (clock.expired) return result("budget-exhausted", { blockers: ["execution-budget-exhausted"], summary: "Execution budget exhausted." });

    const observed = yield* step("observe-0", { returns: ObserveSchema }, io((signal) =>
      observe({
        repository: payload.repository,
        number: payload.pullRequest,
        sha: currentHead,
        base,
        required: plan.require,
        providers: plan.providers,
        includeMergeRef: plan.includeMergeRef,
        protectionPolicy: plan.protectionPolicy,
        reviewsPolicy: plan.reviewsPolicy,
        deadlineMs: 0,
        timeoutMinutes: plan.ciTimeoutMinutes,
        signal,
      }),
    ));
    const observation = observed.observation;
    preMergeCi = {
      state: observation.state,
      evidence: observation.evidence,
      head: observation.head,
      apiOk: observation.apiOk,
      authority: observation.authority,
      checks: observation.checks,
    };
    if (observation.state !== "passing") {
      return blocked([`ci-${observation.state}`, ...observation.authority.missing.map((name) => `ci-expected-missing:${name}`)]);
    }

    const prFiles = worktree.path
      ? yield* step("pr-diff-0", { returns: DiffSchema }, io(() => prDiff(worktree.path, base)))
      : { head: currentHead, headMoved: false, files: [] as string[], patch: "", truncated: false, fingerprint: "", dirty: false };

    const closing = yield* step("closing-0", {
      returns: Schema.Struct({ ok: Schema.Boolean, present: Schema.Boolean, detail: Schema.String }),
    }, io(async () => {
      const read = await readPr(payload.repository, payload.pullRequest);
      if (!read.ok) return { ok: false, present: false, detail: read.error };
      const needed = issues.filter((issue: any) => issue.completes);
      const numbers = new Set((read.pr.closingIssuesReferences ?? []).map((issue) => issue.number));
      const present = needed.every((issue: any) => {
        const number = Number(issue.url.match(/\/issues\/(\d+)/)?.[1] ?? "0");
        return numbers.has(number) || new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s+#${number}\\b`, "i").test(read.pr.body);
      });
      if (present || needed.length === 0) return { ok: true, present, detail: present ? "present" : "missing" };
      const lines = needed
        .map((issue: any) => Number(issue.url.match(/\/issues\/(\d+)/)?.[1] ?? "0"))
        .filter((number: number) => number > 0)
        .map((number: number) => `Closes #${number}`)
        .filter((line: string) => !read.pr.body.includes(line));
      if (lines.length === 0) return { ok: true, present: true, detail: "present" };
      const edit = await gh(["pr", "edit", String(payload.pullRequest), "--repo", payload.repository, "--body-file", "-"], {
        input: `${read.pr.body.trim()}\n\n${lines.join("\n")}\n`,
      });
      return edit.ok ? { ok: true, present: true, detail: "added" } : { ok: false, present, detail: edit.stderr };
    }));
    if (!closing.ok) return blocked([`closing-reference-check-failed: ${closing.detail}`]);
    if (!closing.present) return blocked(["closing-reference-missing"]);

    const eligibility = yield* step("eligibility-0", { returns: EligibilitySchema }, io((signal) =>
      eligibilityFacts({
        repository: payload.repository,
        number: payload.pullRequest,
        expectedHead: currentHead,
        observation,
        changedFiles: prFiles.files,
        documentationRequired: false,
        documentationAccepted: true,
        closingRefsRequired: issues.some((issue: any) => issue.completes),
        closingRefsPresent: closing.present,
        providers: plan.providers,
        includeMergeRef: plan.includeMergeRef,
        protectionPolicy: plan.protectionPolicy,
        reviewsPolicy: plan.reviewsPolicy,
        signal,
      }),
    ));
    if (eligibility.blockers.length > 0) return blocked(eligibility.blockers);
    if (eligibility.head !== currentHead || eligibility.base !== base) return blocked(["head-changed-before-merge"]);

    const immediately = yield* step("premerge-0", { returns: EligibilitySchema }, io((signal) =>
      eligibilityFacts({
        repository: payload.repository,
        number: payload.pullRequest,
        expectedHead: currentHead,
        observation,
        changedFiles: prFiles.files,
        documentationRequired: false,
        documentationAccepted: true,
        closingRefsRequired: issues.some((issue: any) => issue.completes),
        closingRefsPresent: closing.present,
        providers: plan.providers,
        includeMergeRef: plan.includeMergeRef,
        protectionPolicy: plan.protectionPolicy,
        reviewsPolicy: plan.reviewsPolicy,
        signal,
      }),
    ));
    if (immediately.blockers.length > 0) return blocked(immediately.blockers);
    if (immediately.head !== currentHead || immediately.base !== base) return blocked(["head-changed-before-merge"]);

    const owner = yield* step("owner-merge", {
      returns: Schema.Struct({ owned: Schema.Boolean, holder: Schema.String }),
    }, heartbeatStep(payload, run.id, plan.leaseMinutes));
    if (!owner.owned) return blocked([`lock-lost:${owner.holder}`]);

    const merge = yield* step("merge-0", {
      returns: Schema.Struct({ ok: Schema.Boolean, detail: Schema.String }),
    }, io(async () => {
      const method = plan.method === "squash" ? "--squash" : plan.method === "rebase" ? "--rebase" : "--merge";
      const args = ["pr", "merge", String(payload.pullRequest), "--repo", payload.repository, method, "--match-head-commit", currentHead];
      if (plan.deleteRemoteBranch) args.push("--delete-branch");
      const merged = await gh(args);
      if (merged.ok) return { ok: true, detail: "merged" };
      const after = await readPr(payload.repository, payload.pullRequest);
      if (after.ok && after.pr.state === "MERGED") return { ok: true, detail: "merged after retry read" };
      return { ok: false, detail: merged.stderr || merged.stdout };
    }));
    if (!merge.ok) return blocked([`merge-failed: ${merge.detail}`]);

    const confirmed = yield* step("merge-confirm", {
      returns: Schema.Struct({
        state: Schema.String,
        mergeSha: Schema.NullOr(Schema.String),
        base: Schema.String,
        head: Schema.String,
        mergedAt: Schema.NullOr(Schema.String),
      }),
    }, io(async () => {
      const read = await readPr(payload.repository, payload.pullRequest);
      return read.ok
        ? { state: read.pr.state, mergeSha: read.pr.mergeCommit?.oid ?? null, base: read.pr.baseRefName, head: read.pr.headRefOid, mergedAt: read.pr.mergedAt }
        : { state: "UNKNOWN", mergeSha: null, base, head: currentHead, mergedAt: null };
    }));
    if (confirmed.state !== "MERGED" || !confirmed.mergeSha || !confirmed.mergedAt) return blocked(["merge-not-confirmed"]);
    currentHead = confirmed.head;
    return yield* finalize(confirmed.mergeSha, confirmed.base, false);
  }),
);

// ---------------------------------------------------------------------------
// pr-delivery — thin composition of pr-prepare and pr-merge.
// ---------------------------------------------------------------------------

export const deliveryWorkflow = workflow(
  "pr-delivery",
  { version: 4, payload: Payload, returns: ResultSchema },
  Effect.fn(function* (payload) {
    yield* title(`PR #${payload.pullRequest}: delivery`);
    yield* tags(["pr-delivery"]);

    const prepared = yield* invoke("prepare", prepareWorkflow, {
      ...payload,
      // A review is correction input for pr-prepare. Forwarding it keeps the
      // documented pr-delivery contract unchanged: callers that never set
      // payload.review behave exactly as before.
      ...(payload.review ? { review: payload.review } : {}),
    });
    if (prepared.outcome !== "completed") {
      return makeResult(payload, "blocked", {
        blockers: [`prepare-${prepared.outcome}: ${prepared.reason ?? "no result"}`],
        summary: `pr-prepare did not complete: ${prepared.reason ?? prepared.outcome}.`,
      });
    }
    const prep = prepared.value;
    const preparedSummary = {
      ready: prep.ready,
      head: prep.head,
      base: prep.baseBranch,
      blockers: prep.blockers,
      summary: prep.summary,
    };
    if (!prep.ready) {
      return makeResult(payload, prep.status === "budget-exhausted" ? "budget-exhausted" : "blocked", {
        blockers: prep.blockers,
        head: prep.head,
        baseBranch: prep.baseBranch,
        prepared: preparedSummary,
        summary: `Preparation did not reach readiness: ${prep.summary}`,
      });
    }

    const merged = yield* invoke("merge", mergeWorkflow, {
      project: payload.project,
      repository: payload.repository,
      pullRequest: payload.pullRequest,
      expectedHead: prep.head,
      verification: payload.verification,
      worktree: prep.worktree,
      issues: payload.issues,
      budgets: payload.budgets,
      cleanup: payload.cleanup,
      comment: payload.comment,
      lock: payload.lock,
      method: payload.method,
    });
    if (merged.outcome !== "completed") {
      return makeResult(payload, "blocked", {
        blockers: [`merge-${merged.outcome}: ${merged.reason ?? "no result"}`],
        head: prep.head,
        baseBranch: prep.baseBranch,
        prepared: preparedSummary,
        summary: `pr-merge did not complete: ${merged.reason ?? merged.outcome}.`,
      });
    }
    const value = merged.value;
    return {
      ...value,
      prepared: preparedSummary,
      summary: `${preparedSummary.summary} ${value.summary}`.trim(),
    };
  }),
);

export default [prepareWorkflow, mergeWorkflow, deliveryWorkflow];
