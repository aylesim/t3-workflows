// pr-delivery — CircleCI-driven delivery procedure, version 2.
// Version 1 was retired after its last run ended; this implementation keeps the
// merge gate fail-closed, compares attempt diffs, and owns a version-independent
// PR lock.
//
// Start:
//   t3 workflow start pr-delivery --input '<json>' --key "<unique>"
// The highest version is used by the CLI.

import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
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
  parseCircleCiIds,
  reconcileUpdate,
  redactSecrets,
  shouldRequestDiagnosis,
  type CheckResult,
  type CiAuthority,
  type CiRequirements,
  type Classification,
  type FailureEvidence,
  type Observation,
  type TestRecord,
} from "./pr-delivery/logic.ts";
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
} from "./pr-delivery/git.ts";

const { workflow, step, agent, sleep, title, tags, subject, store } = T3;

// ---------------------------------------------------------------------------
// Payload and result schemas.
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

const Payload = Schema.Struct({
  project: Schema.String,
  repository: Schema.String,
  pullRequest: Schema.Number,
  models: Schema.Struct({ correction: Model, diagnosis: Schema.optional(Model) }),
  objective: Schema.optional(Schema.String),
  acceptanceCriteria: Schema.optional(Schema.Array(Schema.String)),
  issues: Schema.optional(
    Schema.Array(Schema.Struct({ url: Schema.String, completes: Schema.Boolean })),
  ),
  worktree: Schema.optional(Schema.String),
  verification: Schema.optional(
    Schema.Struct({
      require: Schema.optional(Schema.Array(Schema.String)),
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
  merge: Schema.optional(
    Schema.Struct({
      authorized: Schema.optional(Schema.Boolean),
      method: Schema.optional(Schema.Literals(["merge", "squash", "rebase"])),
    }),
  ),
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
});

const CheckSchema = Schema.Struct({
  name: Schema.String,
  bucket: Schema.Literals(["pass", "fail", "pending", "skip", "cancel", "unknown"]),
  required: Schema.Boolean,
  description: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
  stale: Schema.optional(Schema.Boolean),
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
  before: ObservationSchema,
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
  models: Schema.Array(
    Schema.Struct({ role: Schema.String, instanceId: Schema.String, model: Schema.String, used: Schema.Boolean }),
  ),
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
});

// ---------------------------------------------------------------------------
// Small helpers.
// ---------------------------------------------------------------------------

const OkSchema = Schema.Struct({ ok: Schema.Boolean });
const WrittenSchema = Schema.Struct({ key: Schema.String, createdAt: Schema.String });
const RegistrationSchema = Schema.Struct({ registered: Schema.Boolean, detail: Schema.String });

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
  mergeAuthorized: boolean;
  mergeMethod: "merge" | "squash" | "rebase";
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
    mergeAuthorized: payload.merge?.authorized === true,
    mergeMethod: payload.merge?.method ?? "squash",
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

function emptyAuthority(): CiAuthority {
  return { expected: [], observed: [], failed: [], missing: [], executed: false, passing: false };
}

function jsonOf<T>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// GitHub / CircleCI reads.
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

interface StatusEntry {
  context: string;
  state: string;
  description?: string;
  target_url?: string;
  updated_at?: string;
}

interface CheckRunEntry {
  name: string;
  status: string;
  conclusion: string | null;
  details_url?: string;
  completed_at?: string;
  output?: { title?: string; summary?: string; text?: string };
}

function bucketOfStatus(state: string): CheckResult["bucket"] {
  if (state === "success") return "pass";
  if (state === "failure" || state === "error") return "fail";
  if (state === "pending") return "pending";
  return "unknown";
}

function bucketOfRun(run: CheckRunEntry): CheckResult["bucket"] {
  if (run.status !== "completed") return "pending";
  switch (run.conclusion) {
    case "success":
      return "pass";
    case "neutral":
      return "skip";
    case "failure":
    case "timed_out":
    case "action_required":
    case "startup_failure":
      return "fail";
    case "cancelled":
      return "cancel";
    case "skipped":
    case "stale":
      return "skip";
    default:
      return "unknown";
  }
}

async function commitCommittedAt(repository: string, sha: string): Promise<number | null> {
  const result = await gh(["api", `repos/${repository}/commits/${sha}`]);
  if (!result.ok) return null;
  try {
    const data = JSON.parse(result.stdout) as { commit?: { committer?: { date?: string } } };
    const date = data.commit?.committer?.date;
    return date ? Date.parse(date) : null;
  } catch {
    return null;
  }
}

interface ProtectionFacts {
  protection: "enforced" | "none" | "unknown";
  contexts: string[] | null;
  reviewsRequired: boolean | "unknown";
  notes: string[];
}

async function protectionFacts(
  repository: string,
  base: string,
  policy: "enforced" | "none" | undefined,
  reviewsPolicy: boolean | undefined,
): Promise<ProtectionFacts> {
  const notes: string[] = [];
  const status = await gh(["api", `repos/${repository}/branches/${base}/protection/required_status_checks`]);
  let protection: "enforced" | "none" | "unknown";
  let contexts: string[] | null = null;
  if (status.ok) {
    protection = "enforced";
    try {
      const data = jsonOf<{ contexts?: string[]; checks?: Array<{ context: string }> }>(status.stdout) ?? {};
      contexts = [...new Set([...(data.contexts ?? []), ...(data.checks ?? []).map((item) => item.context)])];
    } catch {
      protection = "unknown";
      notes.push("branch protection response was not valid JSON");
    }
  } else if (status.status === 404) {
    protection = "none";
  } else {
    protection = "unknown";
    notes.push(`branch protection is unavailable (${status.status ?? "network"}); caller policy is required`);
  }
  if (policy) {
    protection = policy;
    if (policy === "none") contexts = null;
  }

  let reviews: boolean | "unknown";
  if (reviewsPolicy !== undefined) {
    reviews = reviewsPolicy;
  } else if (protection === "none") {
    reviews = false;
  } else if (protection === "unknown") {
    reviews = "unknown";
  } else {
    const required = await gh(["api", `repos/${repository}/branches/${base}/protection/required_pull_request_reviews`]);
    reviews = required.ok ? true : required.status === 404 ? false : "unknown";
    if (reviews === "unknown") notes.push("required review policy is unavailable");
  }
  return { protection, contexts, reviewsRequired: reviews, notes };
}

interface CiFacts {
  ok: boolean;
  checks: CheckResult[];
  failures: FailureEvidence[];
  tests: TestRecord[];
  testsComplete: boolean;
  authority: CiAuthority;
  requirements: CiRequirements;
  infrastructure: boolean;
  evidence: "complete" | "partial" | "missing";
  notes: string[];
  error?: string;
}

function circleCiToken(): string | undefined {
  const fromEnv = process.env.CIRCLE_TOKEN ?? process.env.CIRCLECI_TOKEN;
  if (fromEnv) return fromEnv;
  const file = join(homedir(), ".circleci", "api-token");
  if (existsSync(file)) {
    try {
      const value = readFileSync(file, "utf8").trim();
      if (value) return value;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

async function circleCi(args: string[], signal: AbortSignal): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const token = circleCiToken();
  if (!token) return { ok: false, stdout: "", stderr: "no CircleCI token" };
  return execAsync("circleci", args, { env: { CIRCLE_TOKEN: token }, timeout: 120_000, signal });
}

async function gatherEvidence(check: CheckResult, run: CheckRunEntry | undefined, signal: AbortSignal) {
  const ids = parseCircleCiIds(check.url, check.description);
  const parts: string[] = [];
  if (check.description) parts.push(check.description);
  if (run?.output?.summary) parts.push(run.output.summary);
  if (run?.output?.text) parts.push(run.output.text);
  let logRef = check.url ?? "";
  if (ids.runId) {
    logRef = `circleci:run/${ids.runId}`;
    const report = await circleCi(["run", "get", ids.runId, "--failure-report"], signal);
    if (report.ok && report.stdout) parts.push(report.stdout.slice(-12_000));
    else if (report.stderr) parts.push(report.stderr.slice(0, 500));
  }
  if (ids.jobId && parts.join("\n").length < 500) {
    const output = await circleCi(["job", "output", "list", ids.jobId], signal);
    if (output.ok && output.stdout) {
      logRef = logRef || `circleci:job/${ids.jobId}`;
      parts.push(output.stdout.slice(-12_000));
    }
  }
  const text = redactSecrets(parts.join("\n")).slice(-20_000);
  return { ids, text, logRef };
}

async function inspectCi(input: {
  repository: string;
  sha: string;
  base: string;
  required: string[];
  protectionPolicy: "enforced" | "none" | undefined;
  reviewsPolicy: boolean | undefined;
  signal: AbortSignal;
}): Promise<CiFacts> {
  const notes: string[] = [];
  const protection = await protectionFacts(input.repository, input.base, input.protectionPolicy, input.reviewsPolicy);
  notes.push(...protection.notes);

  const statusResult = await gh(["api", `repos/${input.repository}/commits/${input.sha}/status?per_page=100`]);
  const runsResult = await gh(["api", `repos/${input.repository}/commits/${input.sha}/check-runs?per_page=100`]);
  if (!statusResult.ok && !runsResult.ok) {
    return {
      ok: false,
      checks: [],
      failures: [],
      tests: [],
      testsComplete: false,
      authority: emptyAuthority(),
      requirements: { protection: protection.protection, reviewsRequired: protection.reviewsRequired },
      infrastructure: false,
      evidence: "missing",
      notes,
      error: "both GitHub status endpoints failed",
    };
  }
  const statuses = statusResult.ok ? jsonOf<{ statuses?: StatusEntry[] }>(statusResult.stdout)?.statuses ?? [] : [];
  const runs = runsResult.ok ? jsonOf<{ check_runs?: CheckRunEntry[] }>(runsResult.stdout)?.check_runs ?? [] : [];
  if (!statusResult.ok) notes.push("commit statuses could not be read");
  if (!runsResult.ok) notes.push("check runs could not be read");

  const committedAt = await commitCommittedAt(input.repository, input.sha);
  if (committedAt === null) notes.push("commit metadata could not be read; results cannot be proven current");
  const requiredSet = protection.contexts === null ? null : new Set(protection.contexts);
  const staleBefore = committedAt === null ? null : committedAt - 5 * 60_000;
  const observedChecks: CheckResult[] = [
    ...statuses.map((status) => {
      const updated = status.updated_at ? Date.parse(status.updated_at) : NaN;
      return {
        name: status.context,
        bucket: bucketOfStatus(status.state),
        required: requiredSet === null ? true : requiredSet.has(status.context),
        ...(status.description ? { description: status.description } : {}),
        ...(status.target_url ? { url: status.target_url } : {}),
        ...(staleBefore !== null && Number.isFinite(updated) && updated < staleBefore ? { stale: true } : {}),
      };
    }),
    ...runs.map((run) => {
      const updated = run.completed_at ? Date.parse(run.completed_at) : NaN;
      return {
        name: run.name,
        bucket: bucketOfRun(run),
        required: requiredSet === null ? true : requiredSet.has(run.name),
        ...(run.output?.title ? { description: run.output.title } : {}),
        ...(run.details_url ? { url: run.details_url } : {}),
        ...(staleBefore !== null && Number.isFinite(updated) && updated < staleBefore ? { stale: true } : {}),
      };
    }),
  ];

  // Stale results are not execution evidence.
  const checks = observedChecks.map((check) => (check.stale ? { ...check, bucket: "unknown" as const } : check));
  const circle = checks.filter((check) => /circleci/i.test(check.name) || /circleci/i.test(check.url ?? ""));
  const expected = input.required.length > 0 ? input.required : circle.map((check) => check.name);
  const observedNames = new Set(circle.map((check) => check.name));
  const missing = expected.filter((name) => !observedNames.has(name));
  const failed = circle
    .filter((check) => check.bucket !== "pass")
    .map((check) => check.name);
  const passingExpected = expected.filter((name) => {
    const found = circle.find((check) => check.name === name);
    return found?.bucket === "pass" && !found.stale;
  });
  const authority: CiAuthority = {
    expected,
    observed: [...observedNames],
    failed: [...new Set(failed)],
    missing,
    executed: expected.length > 0 && missing.length === 0 && failed.length === 0 && passingExpected.length === expected.length,
    passing: expected.length > 0 && missing.length === 0 && failed.length === 0 && passingExpected.length === expected.length,
  };

  const requiredChecks = checks.filter((check) => check.required);
  let state: Observation["state"];
  if (checks.length === 0) state = "none";
  else if (requiredChecks.some((check) => check.bucket === "pending")) state = "pending";
  else if (requiredChecks.some((check) => check.bucket === "fail" || check.bucket === "cancel")) state = "failing";
  else if (requiredChecks.some((check) => check.bucket === "skip" || check.bucket === "unknown" || check.stale)) state = "unknown";
  else if (!authority.executed) state = "unknown";
  else if (requiredChecks.every((check) => check.bucket === "pass")) state = "passing";
  else state = "unknown";

  const failing = requiredChecks.filter((check) => check.bucket !== "pass");
  const failures: FailureEvidence[] = [];
  const tests: TestRecord[] = [];
  let testLogs = 0;
  let completeLogs = 0;
  for (const check of failing) {
    const run = runs.find((candidate) => candidate.name === check.name);
    const evidence = await gatherEvidence(check, run, input.signal);
    const extracted = extractFailures(check.name, evidence.text, evidence.ids);
    failures.push(...extracted.map((failure) => ({ ...failure, logRef: evidence.logRef || undefined })));
    const parsed = extractTests(check.name, evidence.text);
    tests.push(...parsed.tests);
    if (evidence.text.length > 200) completeLogs += 1;
    else if (evidence.text.length > 0) testLogs += 1;
    if (parsed.complete) testLogs += 1;
  }
  const uniqueTests = [...new Map(tests.map((test) => [test.id, test])).values()];
  const testsComplete =
    uniqueTests.length > 0 &&
    uniqueTests.some((test) => test.status === "fail") &&
    failing.every((check) => !/lint|typecheck|tsc|eslint|build/i.test(`${check.name} ${check.description ?? ""}`)) &&
    completeLogs === failing.length;
  const infrastructure =
    state === "failing" &&
    failing.length > 0 &&
    failing.every((check) => {
      if (check.bucket === "cancel") return true;
      const text = failures
        .filter((failure) => failure.check === check.name)
        .map((failure) => `${failure.message} ${failure.signature}`)
        .join(" ");
      return looksInfrastructure(text);
    });
  const evidence: CiFacts["evidence"] =
    failing.length === 0
      ? "complete"
      : completeLogs === failing.length
        ? "complete"
        : testLogs > 0
          ? "partial"
          : "missing";

  const uniqueFailures = [...new Map(failures.map((failure) => [failureId(failure), failure])).values()];
  return {
    ok: committedAt !== null,
    checks,
    failures: uniqueFailures,
    tests: uniqueTests,
    testsComplete,
    authority,
    requirements: { protection: protection.protection, reviewsRequired: protection.reviewsRequired },
    infrastructure,
    evidence,
    notes,
  };
}

async function observe(input: {
  repository: string;
  number: number;
  sha: string;
  base: string;
  required: string[];
  protectionPolicy: "enforced" | "none" | undefined;
  reviewsPolicy: boolean | undefined;
  deadlineMs: number;
  timeoutMinutes: number;
  signal: AbortSignal;
}): Promise<{ observation: Observation; deadlineMs: number; nowMs: number }> {
  const now = Date.now();
  const deadline = input.deadlineMs > 0 ? input.deadlineMs : now + input.timeoutMinutes * 60_000;
  const facts = await inspectCi(input);
  return {
    observation: {
      head: input.sha,
      base: input.base,
      state: facts.ok ? deriveState(facts) : "unknown",
      checks: facts.checks,
      failures: facts.failures,
      tests: facts.tests,
      testsComplete: facts.testsComplete,
      apiOk: facts.ok,
      authority: facts.authority,
      requirements: facts.requirements,
      infrastructure: facts.infrastructure,
      evidence: facts.evidence,
      observedAt: new Date(now).toISOString(),
    },
    deadlineMs: deadline,
    nowMs: now,
  };
}

function deriveState(facts: CiFacts): Observation["state"] {
  if (!facts.ok) return "unknown";
  const requiredChecks = facts.checks.filter((check) => check.required);
  if (facts.checks.length === 0) return "none";
  if (requiredChecks.some((check) => check.bucket === "pending")) return "pending";
  if (requiredChecks.some((check) => check.bucket === "fail" || check.bucket === "cancel")) return "failing";
  if (requiredChecks.some((check) => check.bucket === "skip" || check.bucket === "unknown" || check.stale)) return "unknown";
  if (!facts.authority.executed) return "unknown";
  return requiredChecks.every((check) => check.bucket === "pass") ? "passing" : "unknown";
}

// ---------------------------------------------------------------------------
// Worktree, skills, registration.
// ---------------------------------------------------------------------------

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

async function circleCiConfig(worktree: string): Promise<{ exists: boolean; jobs: string[]; excerpt: string }> {
  if (!worktree) return { exists: false, jobs: [], excerpt: "" };
  const file = join(worktree, ".circleci", "config.yml");
  if (!existsSync(file)) return { exists: false, jobs: [], excerpt: "" };
  const text = await readFile(file, "utf8");
  const jobs = [...text.matchAll(/^\s{2}([A-Za-z0-9_-]+):\s*$/gm)].map((match) => match[1]);
  return { exists: true, jobs: [...new Set(jobs)].slice(0, 30), excerpt: text.slice(0, 4_000) };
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
    "## Current CircleCI evidence (authoritative)",
    `State: ${input.observation.state}; evidence: ${input.observation.evidence}; head: ${input.observation.head}`,
    `Expected CircleCI checks: ${input.observation.authority.expected.join(", ") || "(none reported)"}`,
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
    input.reconsider
      ? "The workflow detected stagnation. Reconsider from first principles, challenge previous hypotheses and do not repeat a disproven approach without new evidence."
      : "Form one evidence-backed hypothesis and implement the smallest targeted correction.",
    input.redOnly
      ? "TDD RED PHASE: write ONLY a regression test that fails for the current defect. Do not fix it. Set redTest.required=true, redTest.only=true and redTest.expectedFailure to the assertion or test name CircleCI should report."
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
    "- Do not run the project's test suite locally; CircleCI is authoritative. Read-only checks are fine.",
    "- Add or update regression tests when behaviour changes.",
    "- Do not commit, push, rerun CI, create branches, open pull requests, or start other workflows.",
    "- Never weaken or skip tests, bypass checks or force-push.",
    "- When documented behaviour changes, update the canonical documentation in the same change and set documentation.reviewed=true only after reviewing it.",
    "- If no code change is justified, return an empty changes list and explain why.",
    "",
    "Return: hypothesis, evidence, changes, expectedEffect, skills, documentation, redTest, notes.",
  ].filter(Boolean).join("\n");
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
          version: 2,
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
    sha: pr.headRefOid,
    base: pr.baseRefName,
    required: input.observation.authority.expected.length > 0 ? input.observation.authority.expected : [],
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
    ciState: deriveState(facts),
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
    ciState: deriveState(facts),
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

const workflowV2 = workflow(
  "pr-delivery",
  {
    version: 2,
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
    yield* title(`PR #${payload.pullRequest}: ${payload.repository}`);
    yield* tags(["pr-delivery"]);
    yield* subject(prUrl(payload.repository, payload.pullRequest));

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
    yield* step("circleci-config", {
      returns: Schema.Struct({ exists: Schema.Boolean, jobs: Schema.Array(Schema.String), excerpt: Schema.String }),
    }, io(() => circleCiConfig(worktree.path)));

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
    const models = [
      { role: "correction", instanceId: payload.models.correction.instanceId, model: payload.models.correction.model, used: false },
      ...(payload.models.diagnosis
        ? [{ role: "diagnosis", instanceId: payload.models.diagnosis.instanceId, model: payload.models.diagnosis.model, used: false }]
        : []),
    ];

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
        preMergeCi: preMerge(),
        ...overrides,
      });

    const blocked = (blockers: string[], status: ResultSchemaValue = "blocked", extra: Record<string, unknown> = {}) =>
      finish(status, { blockers, delivery: status === "budget-exhausted" ? "budget-exhausted" : "blocked", ...extra });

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

    // ---- Finalize (shared by the live and already-merged paths) -------------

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
            `CircleCI on the integrated commit: ${validated ? "passed" : postObservation?.state ?? "unverified"}`,
            allChangedFiles.length > 0 ? `Changed: ${[...new Set(allChangedFiles)].slice(0, 12).join(", ")}` : "",
          ].join("\n"),
        }),
      ));
      const cleanup = yield* step("cleanup", { returns: CleanupSchema }, io((signal) =>
        cleanupWorktree({
          worktree,
          branch: initialPr.headRefName,
          deliveredHead: currentHead,
          mergeSha: mergedSha,
          merged: Boolean(mergedSha),
          authorized: plan.removeWorktree,
          removeAdopted: plan.removeAdopted,
          signal,
        }),
      ));
      const delivery = deliveryOutcome(postObservation?.state ?? null, validated);
      return finish("merged", {
        delivery,
        validated,
        mergeCommit: mergedSha,
        baseBranch: mergedBase,
        postMergeCi: postObservation
          ? {
              state: postObservation.state,
              evidence: postObservation.evidence,
              head: postObservation.head,
              validated,
              checks: postObservation.checks,
            }
          : null,
        issues: issueResults,
        cleanup,
        blockers: validated
          ? []
          : [postObservation?.state === "failing" ? "post-merge-ci-failed" : "post-merge-ci-unverified"],
      });
    };

    if (initialPr.state === "MERGED" && initialPr.mergeCommit?.oid) {
      return yield* finalize(initialPr.mergeCommit.oid, initialPr.baseRefName, true);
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
        }, io(() => resolveClosingRefs(plan.mergeAuthorized)));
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
            protectionPolicy: plan.protectionPolicy,
            reviewsPolicy: plan.reviewsPolicy,
            signal,
          }),
        ));
        if (revalidated.blockers.length > 0) {
          return blocked(revalidated.blockers, "blocked", { head: revalidated.head, baseBranch: revalidated.base });
        }
        if (!plan.mergeAuthorized) {
          return finish("ready", { delivery: "ready", head: revalidated.head, baseBranch: revalidated.base });
        }

        // Revalidate the complete gate immediately before the mutation.
        const immediately = yield* step(`premerge-${round}-${poll}`, { returns: EligibilitySchema }, io((signal) =>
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
            protectionPolicy: plan.protectionPolicy,
            reviewsPolicy: plan.reviewsPolicy,
            signal,
          }),
        ));
        if (immediately.blockers.length > 0) return blocked(immediately.blockers);
        if (immediately.head !== currentHead || immediately.base !== base) {
          return blocked(["head-changed-before-merge"]);
        }
        const mergeOwner = yield* owned(`before-merge-${round}-${poll}`);
        if (!mergeOwner.owned) return blocked([`lock-lost:${mergeOwner.holder}`]);

        const merge = yield* step(`merge-${round}-${poll}`, {
          returns: Schema.Struct({ ok: Schema.Boolean, detail: Schema.String }),
        }, io(async () => {
          const method = plan.mergeMethod === "squash" ? "--squash" : plan.mergeMethod === "rebase" ? "--rebase" : "--merge";
          const args = ["pr", "merge", String(payload.pullRequest), "--repo", payload.repository, method, "--match-head-commit", currentHead];
          if (plan.deleteRemoteBranch) args.push("--delete-branch");
          const result = await gh(args);
          if (result.ok) return { ok: true, detail: "merged" };
          const after = await readPr(payload.repository, payload.pullRequest);
          if (after.ok && after.pr.state === "MERGED") return { ok: true, detail: "merged after retry read" };
          return { ok: false, detail: result.stderr || result.stdout };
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
            ? {
                state: read.pr.state,
                mergeSha: read.pr.mergeCommit?.oid ?? null,
                base: read.pr.baseRefName,
                head: read.pr.headRefOid,
                mergedAt: read.pr.mergedAt,
              }
            : { state: "UNKNOWN", mergeSha: null, base, head: currentHead, mergedAt: null };
        }));
        if (confirmed.state !== "MERGED" || !confirmed.mergeSha || !confirmed.mergedAt) {
          return blocked(["merge-not-confirmed"]);
        }
        return yield* finalize(confirmed.mergeSha, confirmed.base, false);
      }

      if (observation.infrastructure) {
        if (infraRetries >= plan.infrastructureRetries) {
          return blocked(["infrastructure-retries-exhausted"]);
        }
        const retry = yield* step(`ci-retry-${round}-${poll}`, {
          returns: Schema.Struct({ ok: Schema.Boolean, detail: Schema.String }),
        }, io(async () => {
          const failing = observation.checks.find((check) => check.bucket === "fail" || check.bucket === "cancel");
          const ids = parseCircleCiIds(failing?.url, failing?.description);
          if (!ids.workflowId) return { ok: false, detail: "no CircleCI workflow id" };
          const token = circleCiToken();
          if (!token) return { ok: false, detail: "no CircleCI token" };
          const rerun = await execAsync("circleci", ["workflow", "rerun", ids.workflowId, "--from-failed"], {
            env: { CIRCLE_TOKEN: token },
            timeout: 120_000,
          });
          return { ok: rerun.ok, detail: rerun.ok ? "rerun requested" : rerun.stderr };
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
        if (payload.models.diagnosis && !cooling) {
          const diagnosis = yield* agent.try(`diagnose-${round}`, {
            project: worktree.path,
            model: payload.models.diagnosis,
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
          });
          if (diagnosis.outcome === "failed") {
            availabilityFailures.push({ role: "diagnosis", model: payload.models.diagnosis.model, reason: diagnosis.reason });
            escalations.push({ round, kind: "diagnosis", available: false, detail: diagnosis.reason });
            cooldownUntil = new Date(clockNow.nowMs + plan.cooldownMinutes * 60_000).toISOString();
            yield* step(`cooldown-${round}`, { returns: OkSchema }, recordStateStep(payload, {
              stagnation,
              episodeDiagnosed: true,
              gptCooldownUntil: cooldownUntil,
              availabilityFailure: {
                role: "diagnosis",
                model: payload.models.diagnosis.model,
                reason: diagnosis.reason,
                at: new Date(clockNow.nowMs).toISOString(),
              },
            }));
            pendingDiagnosis = null;
            reconsider = true;
          } else {
            pendingDiagnosis = {
              rootCause: diagnosis.value.rootCause,
              recommendation: diagnosis.value.recommendation,
              alternatives: diagnosis.value.alternatives,
            };
            models[1] = { ...models[1], used: true };
            escalations.push({ round, kind: "diagnosis", available: true, detail: diagnosis.value.rootCause });
            yield* step(`diagnosis-record-${round}`, { returns: WrittenSchema }, writeAttemptStep(payload, {
              id: `${run.id}-${round}-diagnosis`,
              runId: run.id,
              round,
              kind: "correction",
              agent: null,
              diagnosis: {
                instanceId: payload.models.diagnosis.instanceId,
                model: payload.models.diagnosis.model,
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
            kind: payload.models.diagnosis ? "diagnosis" : "deepseek-reconsideration",
            available: false,
            detail: payload.models.diagnosis ? `cooling down until ${cooldownUntil}` : "no diagnosis model configured",
          });
          episodeDiagnosed = true;
          reconsider = true;
        }
      }

      if (corrections >= plan.corrections) return blocked(["correction-budget-exhausted"], "budget-exhausted");
      const beforeCorrection = yield* owned(`before-correct-${round}`);
      if (!beforeCorrection.owned) return blocked([`lock-lost:${beforeCorrection.holder}`]);

      const correction = yield* agent.try(`correct-${round}`, {
        project: worktree.path,
        model: payload.models.correction,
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
      });
      if (correction.outcome === "failed") {
        availabilityFailures.push({ role: "correction", model: payload.models.correction.model, reason: correction.reason });
        return blocked([`correction-model-unavailable: ${correction.reason}`]);
      }
      models[0] = { ...models[0], used: true };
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
          instanceId: payload.models.correction.instanceId,
          model: payload.models.correction.model,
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
              instanceId: payload.models.diagnosis?.instanceId ?? "unknown",
              model: payload.models.diagnosis?.model ?? "unknown",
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

export default workflowV2;
