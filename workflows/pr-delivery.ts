// pr-delivery — take an existing pull request to a verified, mergeable state.
//
// The workflow owns the procedure: resolve the PR, inspect CircleCI for the exact
// head, remember every attempt in T3.store, decide progress in TypeScript, run
// fresh agent sessions for corrections, escalate once per stagnation episode when
// a diagnosis model is configured, gate the merge, and finalize after it.
//
// Start a run:
//   t3 workflow start pr-delivery \
//     --input '{"project":"/abs/registered/worktree","repository":"owner/repo","pullRequest":123,
//               "models":{"correction":{"instanceId":"opencode","model":"opencode-go/deepseek-v4.1-flash"}}}' \
//     --key "pr-delivery/owner-repo-123-20261128"
//
// Automatic merging is off unless payload.merge.authorized is true.
// The model policy is data; this file contains no repository, branch or model id.

import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

import {
  applyStagnation,
  attemptBriefLine,
  classifyProgress,
  documentationSatisfied,
  extractFailures,
  failureId,
  looksInfrastructure,
  mergeBlockers,
  parseCircleCiIds,
  redactSecrets,
  shouldRequestDiagnosis,
  uniqueFailures,
  type CheckResult,
  type Classification,
  type FailureEvidence,
  type Observation,
} from "./pr-delivery/logic.ts";

const { workflow, step, agent, sleep, title, tags, subject, store } = T3;

// ---------------------------------------------------------------------------
// Schemas.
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
  models: Schema.Struct({
    correction: Model,
    diagnosis: Schema.optional(Model),
  }),
  objective: Schema.optional(Schema.String),
  acceptanceCriteria: Schema.optional(Schema.Array(Schema.String)),
  issues: Schema.optional(Schema.Array(Schema.Struct({ url: Schema.String, completes: Schema.Boolean }))),
  worktree: Schema.optional(Schema.String),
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
  merge: Schema.optional(
    Schema.Struct({
      authorized: Schema.optional(Schema.Boolean),
      method: Schema.optional(Schema.Literals(["merge", "squash", "rebase"])),
    }),
  ),
  cleanup: Schema.optional(
    Schema.Struct({
      removeWorktree: Schema.optional(Schema.Boolean),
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
    }),
  ),
});

const CheckSchema = Schema.Struct({
  name: Schema.String,
  bucket: Schema.Literals(["pass", "fail", "pending", "skip", "cancel", "unknown"]),
  required: Schema.Boolean,
  description: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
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

const ObservationSchema = Schema.Struct({
  head: Schema.String,
  base: Schema.String,
  state: Schema.Literals(["passing", "failing", "pending", "none", "unknown"]),
  checks: Schema.Array(CheckSchema),
  failures: Schema.Array(FailureSchema),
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

const AgentRecord = Schema.Struct({
  role: Schema.Literals(["correction", "red", "diagnosis"]),
  instanceId: Schema.String,
  model: Schema.String,
  threadId: Schema.String,
  hypothesis: Schema.String,
  changes: Schema.Array(Schema.String),
  expectedEffect: Schema.String,
  skills: Schema.Array(SkillUse),
  documentation: Schema.Struct({
    required: Schema.Boolean,
    updated: Schema.Boolean,
    files: Schema.Array(Schema.String),
  }),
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
  diffFingerprint: Schema.NullOr(Schema.String),
  before: ObservationSchema,
  after: Schema.NullOr(ObservationSchema),
  classification: Schema.NullOr(Schema.String),
  meaningfulChanges: Schema.Boolean,
  notes: Schema.Array(Schema.String),
});

const Lock = Schema.Struct({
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

const StateSchema = Schema.Struct({
  version: Schema.Number,
  repository: Schema.String,
  number: Schema.Number,
  lock: Schema.NullOr(Lock),
  stagnation: Schema.Number,
  episodeDiagnosed: Schema.Boolean,
  lastObservation: Schema.NullOr(ObservationSchema),
  lastHead: Schema.NullOr(Schema.String),
  worktree: Schema.NullOr(WorktreeState),
  gptCooldownUntil: Schema.NullOr(Schema.String),
  runs: Schema.Number,
  updatedAt: Schema.String,
});

const AgentOutput = Schema.Struct({
  hypothesis: Schema.String,
  evidence: Schema.Array(Schema.String),
  changes: Schema.Array(Schema.String),
  expectedEffect: Schema.String,
  skills: Schema.Array(SkillUse),
  documentation: Schema.Struct({
    required: Schema.Boolean,
    updated: Schema.Boolean,
    files: Schema.Array(Schema.String),
  }),
  redTest: Schema.NullOr(
    Schema.Struct({
      required: Schema.Boolean,
      description: Schema.String,
      expectedFailure: Schema.String,
      testWritten: Schema.Boolean,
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

const OkSchema = Schema.Struct({ ok: Schema.Boolean });
const WrittenSchema = Schema.Struct({ key: Schema.String, createdAt: Schema.String });
const RegistrationSchema = Schema.Struct({ registered: Schema.Boolean, detail: Schema.String });

const LockSchema = Schema.Struct({
  acquired: Schema.Boolean,
  holder: Schema.String,
  reason: Schema.String,
  nowMs: Schema.Number,
  stagnation: Schema.Number,
  episodeDiagnosed: Schema.Boolean,
  runs: Schema.Number,
});

const PrSchema = Schema.Struct({
  url: Schema.String,
  state: Schema.String,
  isDraft: Schema.Boolean,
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
  isCrossRepository: Schema.Boolean,
});

const WorktreeSchema = Schema.Struct({
  ok: Schema.Boolean,
  path: Schema.String,
  mainPath: Schema.String,
  created: Schema.Boolean,
  registered: Schema.Boolean,
  head: Schema.String,
  branch: Schema.String,
  reasons: Schema.Array(Schema.String),
  notes: Schema.Array(Schema.String),
});

const SkillsSchema = Schema.Struct({
  diagnosingBugs: Schema.Struct({ requested: Schema.String, path: Schema.NullOr(Schema.String) }),
  tdd: Schema.Struct({ requested: Schema.String, path: Schema.NullOr(Schema.String) }),
});

const HistorySchema = Schema.Struct({
  stagnation: Schema.Number,
  episodeDiagnosed: Schema.Boolean,
  lastObservation: Schema.NullOr(ObservationSchema),
  lastHead: Schema.NullOr(Schema.String),
  worktree: Schema.NullOr(WorktreeState),
  gptCooldownUntil: Schema.NullOr(Schema.String),
  attempts: Schema.Array(AttemptSchema),
});

const ObserveSchema = Schema.Struct({
  observation: ObservationSchema,
  requiredKnown: Schema.Boolean,
  notes: Schema.Array(Schema.String),
  deadlineMs: Schema.Number,
  nowMs: Schema.Number,
});

const PushSchema = Schema.Struct({
  ok: Schema.Boolean,
  pushed: Schema.Boolean,
  head: Schema.String,
  reason: Schema.String,
});

const EligibilitySchema = Schema.Struct({
  blockers: Schema.Array(Schema.String),
  head: Schema.String,
  base: Schema.String,
  mergeable: Schema.String,
  mergeStateStatus: Schema.String,
  reviewDecision: Schema.String,
  isDraft: Schema.Boolean,
  url: Schema.String,
  mergeCommit: Schema.NullOr(Schema.String),
  state: Schema.String,
  documentationRequired: Schema.Boolean,
  changedFiles: Schema.Array(Schema.String),
  closingRefsPresent: Schema.Boolean,
  body: Schema.String,
  closingRefs: Schema.Array(Schema.Struct({ number: Schema.Number })),
});

const CleanupSchema = Schema.Struct({
  worktree: Schema.String,
  removed: Schema.Boolean,
  branchDeleted: Schema.Boolean,
  remoteBranchDeleted: Schema.Boolean,
  reasons: Schema.Array(Schema.String),
});

const IssueResultSchema = Schema.Array(
  Schema.Struct({
    url: Schema.String,
    expectedClose: Schema.Boolean,
    state: Schema.String,
    closed: Schema.Boolean,
  }),
);

const ResultSchema = Schema.Struct({
  repository: Schema.String,
  pullRequest: Schema.Number,
  url: Schema.String,
  status: Schema.Literals(["merged", "ready", "blocked", "budget-exhausted"]),
  validated: Schema.Boolean,
  head: Schema.String,
  baseBranch: Schema.String,
  mergeCommit: Schema.NullOr(Schema.String),
  preMergeCi: Schema.Struct({
    state: Schema.String,
    evidence: Schema.String,
    head: Schema.String,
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
    Schema.Struct({
      round: Schema.Number,
      classification: Schema.String,
      before: Schema.Array(Schema.String),
      after: Schema.Array(Schema.String),
    }),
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
  issues: IssueResultSchema,
  cleanup: CleanupSchema,
  blockers: Schema.Array(Schema.String),
  memoryKey: Schema.String,
  historyCount: Schema.Number,
  worktreePath: Schema.NullOr(Schema.String),
});

// ---------------------------------------------------------------------------
// Process helpers (run inside step effects only).
// ---------------------------------------------------------------------------

interface ExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  status?: number;
}

function exec(
  command: string,
  args: string[],
  options: { cwd?: string; env?: Record<string, string>; timeout?: number; input?: string } = {},
): ExecResult {
  try {
    const stdout = execFileSync(command, args, {
      encoding: "utf8",
      cwd: options.cwd,
      env: { ...process.env, ...(options.env ?? {}) },
      input: options.input,
      timeout: options.timeout ?? 120_000,
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return { ok: true, stdout: String(stdout).trim(), stderr: "" };
  } catch (error) {
    const cause = error as { stdout?: unknown; stderr?: unknown; message?: string; status?: number };
    return {
      ok: false,
      stdout: String(cause.stdout ?? "").trim(),
      stderr: String(cause.stderr ?? cause.message ?? "").trim(),
      status: typeof cause.status === "number" ? cause.status : undefined,
    };
  }
}

function gh(args: string[], options: { input?: string; timeout?: number } = {}): ExecResult {
  return exec("gh", args, options);
}

function execFileAsync(command: string, args: string[], timeout = 120_000): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { encoding: "utf8", timeout, maxBuffer: 8 * 1024 * 1024, env: process.env },
      (error, stdout, stderr) => {
        const out = String(stdout ?? "").trim();
        const err = String(stderr ?? "").trim();
        if (error) {
          resolve({
            ok: false,
            stdout: out,
            stderr: err || String(error.message ?? ""),
            status: typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : undefined,
          });
          return;
        }
        resolve({ ok: true, stdout: out, stderr: err });
      },
    );
  });
}

/**
 * Registers the worktree as a T3 project without blocking the server loop: the
 * CLI calls back into the same server, so a synchronous call would time out.
 */
async function registerProject(path: string, title: string): Promise<{ registered: boolean; detail: string }> {
  const t3 = t3Bin();
  if (!t3) return { registered: false, detail: "t3 CLI not found" };
  const result = await execFileAsync(t3, ["project", "add", "--title", title, path], 90_000);
  const registered = result.ok || /already|exist/i.test(`${result.stderr} ${result.stdout}`);
  return {
    registered,
    detail: registered ? "project registered or already present" : (result.stderr || result.stdout).slice(0, 500),
  };
}

function parseJson<T>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

function circleCiToken(): string | undefined {
  const fromEnv = process.env.CIRCLE_TOKEN ?? process.env.CIRCLECI_TOKEN;
  if (fromEnv) return fromEnv;
  const file = join(homedir(), ".circleci", "api-token");
  if (existsSync(file)) {
    const value = readFileSync(file, "utf8").trim();
    if (value) return value;
  }
  return undefined;
}

function circleCi(args: string[]): ExecResult {
  const token = circleCiToken();
  if (!token) return { ok: false, stdout: "", stderr: "no CircleCI token" };
  return exec("circleci", args, { env: { CIRCLE_TOKEN: token }, timeout: 120_000 });
}

function t3Bin(): string | undefined {
  const candidates = [
    process.env.T3_BIN,
    join(homedir(), ".t3", "bin", "t3"),
    "/opt/homebrew/bin/t3",
    "/usr/local/bin/t3",
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  const which = exec("sh", ["-lc", "command -v t3"]);
  return which.ok && which.stdout ? which.stdout : undefined;
}

function prUrl(repository: string, number: number): string {
  return `https://github.com/${repository}/pull/${number}`;
}

function stateKey(repository: string, number: number): string {
  return `pr-delivery/v1/${repository}#${number}/state`;
}

function attemptsPrefix(repository: string, number: number): string {
  return `pr-delivery/v1/${repository}#${number}/attempts/`;
}

function attemptKey(repository: string, number: number, id: string): string {
  return `${attemptsPrefix(repository, number)}${id}`;
}

function planOf(payload: any): any {
  return {
    corrections: payload.budgets?.corrections ?? 6,
    infrastructureRetries: payload.budgets?.infrastructureRetries ?? 2,
    inconclusive: payload.budgets?.inconclusive ?? 4,
    maxMinutes: payload.budgets?.maxMinutes ?? 240,
    ciPollSeconds: payload.budgets?.ciPollSeconds ?? 60,
    ciTimeoutMinutes: payload.budgets?.ciTimeoutMinutes ?? 35,
    postMergeTimeoutMinutes: payload.budgets?.postMergeTimeoutMinutes ?? 35,
    stagnationThreshold: payload.stagnationThreshold ?? 2,
    leaseMinutes: 180,
    mergeAuthorized: payload.merge?.authorized === true,
    mergeMethod: payload.merge?.method ?? "squash",
    runtimeMode: payload.agent?.runtimeMode ?? "auto",
    agentTimeout: payload.agent?.timeout ?? "45 minutes",
    diagnoseRegressions: payload.agent?.diagnoseRegressions === true,
    removeWorktree: payload.cleanup?.removeWorktree ?? true,
    deleteRemoteBranch: payload.cleanup?.deleteRemoteBranch ?? false,
    commentOnIssues: payload.comment?.onIssues === true,
  };
}

function makeResult(payload: any, status: "merged" | "ready" | "blocked" | "budget-exhausted", overrides: Record<string, unknown> = {}): any {
  return {
    repository: payload.repository,
    pullRequest: payload.pullRequest,
    url: prUrl(payload.repository, payload.pullRequest),
    status,
    validated: false,
    head: "",
    baseBranch: "",
    mergeCommit: null,
    preMergeCi: { state: "unknown", evidence: "missing", head: "", checks: [] },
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
    })),
    cleanup: { worktree: "", removed: false, branchDeleted: false, remoteBranchDeleted: false, reasons: [] },
    blockers: [],
    memoryKey: stateKey(payload.repository, payload.pullRequest),
    historyCount: 0,
    worktreePath: null,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// GitHub and CircleCI reads.
// ---------------------------------------------------------------------------

interface PullRequestData {
  url: string;
  state: string;
  isDraft: boolean;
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
  isCrossRepository: boolean;
}

function readPullRequest(repository: string, number: number): { ok: true; pr: PullRequestData } | { ok: false; error: string } {
  const result = gh([
    "pr",
    "view",
    String(number),
    "--repo",
    repository,
    "--json",
    "url,state,isDraft,headRefName,headRefOid,baseRefName,title,body,mergeStateStatus,mergeable,reviewDecision,mergedAt,mergeCommit,closingIssuesReferences,isCrossRepository",
  ]);
  if (!result.ok) return { ok: false, error: result.stderr || result.stdout || "gh pr view failed" };
  const pr = parseJson<PullRequestData>(result.stdout);
  if (!pr) return { ok: false, error: "gh pr view returned invalid JSON" };
  return { ok: true, pr };
}

function requiredContexts(repository: string, base: string): { contexts: string[] | null; notes: string[] } {
  const result = gh(["api", `repos/${repository}/branches/${base}/protection/required_status_checks`]);
  if (!result.ok) {
    return { contexts: null, notes: ["branch protection is unavailable; every reported check is required"] };
  }
  const data = parseJson<{ contexts?: string[]; checks?: Array<{ context: string }> }>(result.stdout);
  if (!data) return { contexts: null, notes: ["branch protection response was not valid JSON"] };
  return {
    contexts: [...new Set([...(data.contexts ?? []), ...(data.checks ?? []).map((check) => check.context)])],
    notes: [],
  };
}

function reviewsRequired(repository: string, base: string): boolean {
  return gh(["api", `repos/${repository}/branches/${base}/protection/required_pull_request_reviews`]).ok;
}

function latestApprovalCommit(repository: string, number: number): string | null {
  const result = gh(["api", `repos/${repository}/pulls/${number}/reviews?per_page=100`]);
  if (!result.ok) return null;
  const reviews = parseJson<Array<{ state: string; commit_id?: string | null; submitted_at: string }>>(result.stdout);
  if (!reviews) return null;
  const approvals = reviews
    .filter((review) => review.state === "APPROVED" && review.commit_id)
    .sort((a, b) => String(a.submitted_at).localeCompare(String(b.submitted_at)));
  return approvals.length > 0 ? approvals[approvals.length - 1].commit_id ?? null : null;
}

interface StatusEntry {
  context: string;
  state: string;
  description?: string;
  target_url?: string;
}

interface CheckRunEntry {
  name: string;
  status: string;
  conclusion: string | null;
  details_url?: string;
  output?: { title?: string; summary?: string; text?: string };
}

function bucketOfStatus(state: string): CheckResult["bucket"] {
  if (state === "success") return "pass";
  if (state === "failure" || state === "error") return "fail";
  if (state === "pending") return "pending";
  return "unknown";
}

function bucketOfCheck(run: CheckRunEntry): CheckResult["bucket"] {
  if (run.status !== "completed") return "pending";
  switch (run.conclusion) {
    case "success":
    case "neutral":
      return "pass";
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

function listChecks(repository: string, sha: string, base: string): {
  checks: CheckResult[];
  runs: CheckRunEntry[];
  requiredKnown: boolean;
  notes: string[];
} {
  const notes: string[] = [];
  const statusResult = gh(["api", `repos/${repository}/commits/${sha}/status?per_page=100`]);
  const statuses = statusResult.ok
    ? (parseJson<{ statuses?: StatusEntry[] }>(statusResult.stdout)?.statuses ?? [])
    : [];
  if (!statusResult.ok) notes.push("commit statuses could not be read");

  const runsResult = gh(["api", `repos/${repository}/commits/${sha}/check-runs?per_page=100`]);
  const runs = runsResult.ok
    ? (parseJson<{ check_runs?: CheckRunEntry[] }>(runsResult.stdout)?.check_runs ?? [])
    : [];
  if (!runsResult.ok) notes.push("check runs could not be read");

  const protection = requiredContexts(repository, base);
  notes.push(...protection.notes);
  const requiredSet = protection.contexts === null ? null : new Set(protection.contexts);

  const checks: CheckResult[] = [
    ...statuses.map((status) => ({
      name: status.context,
      bucket: bucketOfStatus(status.state),
      required: requiredSet === null ? true : requiredSet.has(status.context),
      ...(status.description ? { description: status.description } : {}),
      ...(status.target_url ? { url: status.target_url } : {}),
    })),
    ...runs.map((run) => ({
      name: run.name,
      bucket: bucketOfCheck(run),
      required: requiredSet === null ? true : requiredSet.has(run.name),
      ...(run.output?.title ? { description: run.output.title } : {}),
      ...(run.details_url ? { url: run.details_url } : {}),
    })),
  ];
  return { checks, runs, requiredKnown: protection.contexts !== null, notes };
}

function gatherCheckEvidence(check: CheckResult, run: CheckRunEntry | undefined): {
  text: string;
  logRef: string;
  ids: ReturnType<typeof parseCircleCiIds>;
} {
  const ids = parseCircleCiIds(check.url, check.description);
  const parts: string[] = [];
  if (check.description) parts.push(check.description);
  if (run?.output?.summary) parts.push(run.output.summary);
  if (run?.output?.text) parts.push(run.output.text);

  let logRef = check.url ?? "";
  if (ids.runId) {
    logRef = `circleci:run/${ids.runId}`;
    const report = circleCi(["run", "get", ids.runId, "--failure-report"]);
    if (report.ok && report.stdout) parts.push(report.stdout.slice(-8_000));
    else if (report.stderr) parts.push(report.stderr.slice(0, 500));
  }
  if (ids.jobId && parts.join("\n").length < 500) {
    const output = circleCi(["job", "output", "list", ids.jobId]);
    if (output.ok && output.stdout) {
      logRef = logRef || `circleci:job/${ids.jobId}`;
      parts.push(output.stdout.slice(-8_000));
    }
  }
  return { text: redactSecrets(parts.join("\n")).slice(-16_000), logRef, ids };
}

interface ObserveResult {
  observation: Observation;
  requiredKnown: boolean;
  notes: string[];
  deadlineMs: number;
  nowMs: number;
}

function observeCi(repository: string, sha: string, base: string, deadlineMs: number, timeoutMinutes: number): ObserveResult {
  const now = Date.now();
  const deadline = deadlineMs > 0 ? deadlineMs : now + timeoutMinutes * 60_000;
  const listed = listChecks(repository, sha, base);
  const required = listed.checks.filter((check) => check.required);
  const circle = listed.checks.filter(
    (check) => /circleci/i.test(check.name) || /circleci/i.test(check.url ?? ""),
  );

  let state: Observation["state"];
  if (listed.checks.length === 0) state = "none";
  else if (required.some((check) => check.bucket === "pending")) state = "pending";
  else if (required.some((check) => check.bucket === "fail" || check.bucket === "cancel")) state = "failing";
  else if (required.some((check) => check.bucket === "skip" || check.bucket === "unknown")) state = "unknown";
  else if (required.length > 0 && required.every((check) => check.bucket === "pass")) {
    state = circle.length > 0 ? "passing" : "unknown";
  } else state = "unknown";

  const failing = required.filter(
    (check) => check.bucket === "fail" || check.bucket === "cancel" || check.bucket === "unknown",
  );
  const failures: FailureEvidence[] = [];
  let complete = 0;
  let partial = 0;
  for (const check of failing) {
    const run = listed.runs.find((candidate) => candidate.name === check.name);
    const evidence = gatherCheckEvidence(check, run);
    for (const failure of extractFailures(check.name, evidence.text, evidence.ids)) {
      failures.push({ ...failure, logRef: evidence.logRef || undefined });
    }
    if (evidence.text.length > 200) complete += 1;
    else if (evidence.text.length > 0) partial += 1;
  }
  const unique = uniqueFailures(failures);
  const infrastructure =
    state === "failing" &&
    failing.length > 0 &&
    failing.every((check) => {
      if (check.bucket === "cancel") return true;
      const text = unique
        .filter((failure) => failure.check === check.name)
        .map((failure) => `${failure.message} ${failure.signature}`)
        .join(" ");
      return looksInfrastructure(text);
    });
  const evidence: Observation["evidence"] =
    failing.length === 0 ? "complete" : complete === failing.length ? "complete" : partial > 0 ? "partial" : "missing";

  return {
    observation: {
      head: sha,
      base,
      state,
      checks: listed.checks,
      failures: unique,
      infrastructure,
      evidence,
      observedAt: new Date(now).toISOString(),
    },
    requiredKnown: listed.requiredKnown,
    notes: listed.notes,
    deadlineMs: deadline,
    nowMs: now,
  };
}

// ---------------------------------------------------------------------------
// Worktree, skills, diffs.
// ---------------------------------------------------------------------------

interface WorktreeInfo {
  ok: boolean;
  path: string;
  mainPath: string;
  created: boolean;
  registered: boolean;
  head: string;
  branch: string;
  reasons: string[];
  notes: string[];
}

function prepareWorktree(input: {
  project: string;
  repository: string;
  number: number;
  requested: string | undefined;
  wantedHead: string;
  wantedBranch: string;
  wantedBase: string;
}): WorktreeInfo {
  const failed = (path: string, mainPath: string, reasons: string[]): WorktreeInfo => ({
    ok: false,
    path,
    mainPath,
    created: false,
    registered: false,
    head: "",
    branch: "",
    reasons,
    notes: [],
  });

  const toplevel = exec("git", ["-C", input.project, "rev-parse", "--show-toplevel"]);
  if (!toplevel.ok) {
    return failed(input.requested ?? "", input.project, [`project is not a git repository: ${toplevel.stderr}`]);
  }
  const listed = exec("git", ["-C", input.project, "worktree", "list", "--porcelain"]);
  const mainLine = listed.stdout.split(/\r?\n/).find((line) => line.startsWith("worktree "));
  const mainPath = mainLine ? mainLine.slice("worktree ".length) : toplevel.stdout;
  const path = input.requested ?? join(dirname(mainPath), `${basename(mainPath)}-pr-${input.number}`);
  const reasons: string[] = [];
  const notes: string[] = [];
  let created = false;

  const baseFetch = exec("git", ["-C", mainPath, "fetch", "origin", input.wantedBase]);
  if (!baseFetch.ok) notes.push(`base branch fetch failed: ${baseFetch.stderr}`);

  if (input.requested === undefined && existsSync(path)) {
    return failed(path, mainPath, [`worktree already exists at ${path}; pass it as payload.worktree to adopt it`]);
  }
  if (input.requested !== undefined && !existsSync(path)) {
    return failed(path, mainPath, [`declared worktree does not exist: ${path}`]);
  }

  if (!existsSync(path)) {
    const fetch = exec("git", ["-C", mainPath, "fetch", "origin", input.wantedBranch, input.wantedBase]);
    if (!fetch.ok) reasons.push(`fetch failed: ${fetch.stderr}`);
    const present = exec("git", ["-C", mainPath, "cat-file", "-e", `${input.wantedHead}^{commit}`]);
    if (!present.ok) {
      const pull = exec("git", ["-C", mainPath, "fetch", "origin", `pull/${input.number}/head`]);
      if (!pull.ok) reasons.push(`could not fetch the PR head: ${pull.stderr}`);
    }
    mkdirSync(dirname(path), { recursive: true });
    const add = exec("git", ["-C", mainPath, "worktree", "add", "--detach", path, input.wantedHead]);
    if (!add.ok) return failed(path, mainPath, [...reasons, `worktree add failed: ${add.stderr}`]);
    created = true;
  }

  const head = exec("git", ["-C", path, "rev-parse", "HEAD"]);
  const branch = exec("git", ["-C", path, "rev-parse", "--abbrev-ref", "HEAD"]);
  const status = exec("git", ["-C", path, "status", "--porcelain"]);
  const unmerged = exec("git", ["-C", path, "diff", "--name-only", "--diff-filter=U"]);
  const onBranch = branch.stdout === input.wantedBranch;
  const detached = branch.stdout === "HEAD" && head.stdout === input.wantedHead;
  if (head.stdout !== input.wantedHead) {
    reasons.push(`worktree HEAD ${head.stdout.slice(0, 10)} is not the PR head ${input.wantedHead.slice(0, 10)}`);
  }
  if (!onBranch && !detached) {
    reasons.push(`worktree branch ${branch.stdout} is not ${input.wantedBranch} or a detached HEAD at the PR head`);
  }
  if (status.stdout) reasons.push("worktree contains uncommitted changes");
  if (unmerged.stdout) reasons.push("worktree contains unresolved conflicts");

  let registered = false;

  return { ok: reasons.length === 0, path, mainPath, created, registered, head: head.stdout, branch: branch.stdout, reasons, notes };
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

function readCircleCiConfig(worktree: string): { exists: boolean; jobs: string[]; excerpt: string } {
  if (!worktree) return { exists: false, jobs: [], excerpt: "" };
  const file = join(worktree, ".circleci", "config.yml");
  if (!existsSync(file)) return { exists: false, jobs: [], excerpt: "" };
  const text = readFileSync(file, "utf8");
  const jobs = [...text.matchAll(/^\s{2}([A-Za-z0-9_-]+):\s*$/gm)].map((match) => match[1]);
  return { exists: true, jobs: [...new Set(jobs)].slice(0, 30), excerpt: text.slice(0, 4_000) };
}

function diffState(worktree: string, base: string): { files: string[]; patch: string; fingerprint: string } {
  // Compare against the merge base, not a moving base tip, so base drift is
  // not mistaken for a PR change.
  const mergeBase = exec("git", ["-C", worktree, "merge-base", `origin/${base}`, "HEAD"]);
  const baseline = mergeBase.ok && mergeBase.stdout ? mergeBase.stdout : `origin/${base}`;
  // Intent-to-add makes new files visible to `git diff` without staging content.
  exec("git", ["-C", worktree, "add", "-N", "."]);
  const files = exec("git", ["-C", worktree, "diff", "--name-only", baseline]);
  const patch = exec("git", ["-C", worktree, "diff", baseline]);
  return {
    files: files.stdout ? files.stdout.split(/\r?\n/).filter(Boolean) : [],
    patch: patch.stdout.slice(0, 20_000),
    fingerprint: failureId({
      check: `diff:${baseline}`,
      kind: "unknown",
      signature: `${files.stdout}\n${patch.stdout}`.slice(0, 60_000),
    }),
  };
}

function failureDigest(observation: Observation): string {
  return observation.failures
    .slice(0, 10)
    .map((failure) =>
      [
        `check: ${failure.check}`,
        `kind: ${failure.kind}`,
        `signature: ${failure.signature}`,
        `message: ${failure.message}`,
        failure.logRef ? `log: ${failure.logRef}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    )
    .join("\n---\n");
}

function historyBrief(attempts: any[]): string {
  return attempts
    .slice(-8)
    .map((attempt) =>
      attemptBriefLine({
        round: attempt.round,
        kind: attempt.kind,
        classification: attempt.classification ?? null,
        hypothesis: attempt.agent?.hypothesis ?? null,
        changes: attempt.agent?.changes ?? [],
        beforeFailures: (attempt.before?.failures ?? []).map((failure: any) => failure.signature).slice(0, 3),
        afterFailures: (attempt.after?.failures ?? []).map((failure: any) => failure.signature).slice(0, 3),
        headBefore: attempt.headBefore,
        headAfter: attempt.headAfter ?? null,
      }),
    )
    .join("\n\n");
}

function skillLine(skill: { requested: string; path: string | null }): string {
  return skill.path
    ? `- ${skill.requested}: invoke the provider's skill tool for "${skill.requested}". If unavailable, read ${skill.path} and its referenced files yourself.`
    : `- ${skill.requested}: unavailable on this machine. Follow the explicit engineering requirements instead.`;
}

function correctionBrief(input: {
  repository: string;
  number: number;
  title: string;
  body: string;
  objective?: string;
  acceptanceCriteria?: string[];
  worktree: string;
  head: string;
  base: string;
  observation: Observation;
  history: string;
  skills: Array<{ requested: string; path: string | null }>;
  diagnosis: { rootCause: string; recommendation: string[]; alternatives: string[] } | null;
  reconsider: boolean;
}): string {
  return [
    "You are the CORRECTION step of an autonomous PR delivery workflow.",
    "You are a fresh session. You receive the workflow's compact memory, not earlier conversations.",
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
    input.acceptanceCriteria?.length
      ? `\nAcceptance criteria:\n${input.acceptanceCriteria.map((line) => `- ${line}`).join("\n")}`
      : "",
    "",
    "## Current CircleCI evidence (authoritative)",
    `State: ${input.observation.state}; evidence: ${input.observation.evidence}; head: ${input.observation.head}`,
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
      ? "The workflow detected stagnation. Reconsider the problem from first principles: challenge the previous hypotheses, look for a different root cause, and do not repeat a disproven approach without new evidence."
      : "Form one evidence-backed hypothesis and implement the smallest targeted correction.",
    "",
    input.diagnosis
      ? [
          "## Specialist diagnosis",
          `Root cause: ${input.diagnosis.rootCause}`,
          `Recommendation:\n${input.diagnosis.recommendation.map((line) => `- ${line}`).join("\n")}`,
          `Alternatives considered:\n${input.diagnosis.alternatives.map((line) => `- ${line}`).join("\n")}`,
        ].join("\n")
      : "",
    "",
    "## Constraints",
    "- Read the target repository's AGENTS.md and canonical documentation rules before changing code.",
    "- Do not run the project's test suite locally. CircleCI is the only authoritative test environment; read-only checks are fine.",
    "- Add or update regression tests when the correction changes behaviour or fixes a defect.",
    "- Do not commit, push, rerun CI, create branches, open pull requests, or start other workflows. The workflow does this.",
    "- Never weaken, skip or delete tests, bypass required checks or force-push.",
    "- When the correction changes documented behaviour, contracts, terminology, permissions or capabilities, update the canonical documentation in the same change and report it in documentation.",
    "- If no code change is justified, return an empty changes list and explain why in notes.",
    "",
    "Return the structured result: hypothesis, evidence, changes, expectedEffect, skills, documentation, redTest, notes.",
  ]
    .filter(Boolean)
    .join("\n");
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
    "You are the independent DIAGNOSIS step of an autonomous PR delivery workflow.",
    "The correction agent has failed to make observable progress. You are a fresh, read-only session.",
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
    "## Current diff against the PR base",
    input.diff || "No diff was retrievable.",
    "",
    "## Skill",
    skillLine(input.skill),
    "",
    "WORK READ-ONLY: do not edit, create or delete files, and do not run commands that change the repository or CI.",
    "",
    "Reconsider the problem from first principles. Identify which previous hypotheses were weak or untested, look for a different root cause, and give the next correction session an actionable, evidence-backed strategy.",
    "Return: rootCause, weaknesses, alternatives, recommendation, confidence.",
  ].join("\n");
}

function noteSkillClaims(
  skills: Array<{ requested: string; resolved: string | null; loading: string; evidence: string }>,
  resolved: Array<{ requested: string; path: string | null }>,
): Array<{ requested: string; resolved: string | null; loading: "verified" | "reported" | "unavailable"; evidence: string }> {
  return skills.map((skill) => {
    const known = resolved.find((candidate) => candidate.requested === skill.requested);
    if (!known || !known.path) return { ...skill, resolved: null, loading: "unavailable" as const };
    // A workflow cannot observe provider skill events; an agent claim is recorded as reported.
    return {
      ...skill,
      resolved: known.path,
      loading: skill.loading === "unavailable" ? ("unavailable" as const) : ("reported" as const),
    };
  });
}

// ---------------------------------------------------------------------------
// Store-backed operations.
// ---------------------------------------------------------------------------

function lockStep(payload: any, runId: string, leaseMinutes: number) {
  return Effect.gen(function* () {
    const entry = store.entry(stateKey(payload.repository, payload.pullRequest), StateSchema);
    const now = Date.now();
    const at = new Date(now).toISOString();
    const leaseUntil = new Date(now + leaseMinutes * 60_000).toISOString();
    const result = yield* entry.update((current) => {
      const previous = Option.getOrUndefined(current);
      const state = previous ?? {
        version: 1,
        repository: payload.repository,
        number: payload.pullRequest,
        lock: null,
        stagnation: 0,
        episodeDiagnosed: false,
        lastObservation: null,
        lastHead: null,
        worktree: null,
        gptCooldownUntil: null,
        runs: 0,
        updatedAt: at,
      };
      if (state.lock && state.lock.runId !== runId && Date.parse(state.lock.leaseUntil) > now) {
        return state;
      }
      return {
        ...state,
        lock: {
          runId,
          owner: `pr-delivery/${payload.repository}#${payload.pullRequest}`,
          acquiredAt: state.lock?.runId === runId ? state.lock.acquiredAt : at,
          heartbeatAt: at,
          leaseUntil,
        },
        runs: state.runs + (state.lock?.runId === runId ? 0 : 1),
        updatedAt: at,
      };
    });
    const state = Option.getOrUndefined(result);
    const acquired = state?.lock?.runId === runId;
    return {
      acquired,
      holder: state?.lock?.runId ?? "unknown",
      reason: acquired ? "acquired" : "another run holds a live lease for this pull request",
      nowMs: now,
      stagnation: state?.stagnation ?? 0,
      episodeDiagnosed: state?.episodeDiagnosed ?? false,
      runs: state?.runs ?? 0,
    };
  });
}

function heartbeatStep(payload: any, runId: string, leaseMinutes: number) {
  return Effect.gen(function* () {
    const entry = store.entry(stateKey(payload.repository, payload.pullRequest), StateSchema);
    const now = Date.now();
    const at = new Date(now).toISOString();
    const result = yield* entry.update((current) => {
      const state = Option.getOrUndefined(current);
      if (!state) return undefined;
      if (state.lock?.runId !== runId) return state;
      return {
        ...state,
        lock: { ...state.lock, heartbeatAt: at, leaseUntil: new Date(now + leaseMinutes * 60_000).toISOString() },
        updatedAt: at,
      };
    });
    return { ok: Option.isSome(result) };
  });
}

function readHistoryStep(payload: any) {
  return Effect.gen(function* () {
    const state = Option.getOrUndefined(
      yield* store.entry(stateKey(payload.repository, payload.pullRequest), StateSchema).get,
    );
    const entries = yield* store.entries(attemptsPrefix(payload.repository, payload.pullRequest), AttemptSchema);
    return {
      stagnation: state?.stagnation ?? 0,
      episodeDiagnosed: state?.episodeDiagnosed ?? false,
      lastObservation: state?.lastObservation ?? null,
      lastHead: state?.lastHead ?? null,
      worktree: state?.worktree ?? null,
      gptCooldownUntil: state?.gptCooldownUntil ?? null,
      attempts: entries
        .map((entry) => entry.value)
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt)),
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

function recordOutcomeStep(
  payload: any,
  input: { attemptId: string; head: string; observation: Observation; classification: Classification; stagnation: number; episodeDiagnosed: boolean },
) {
  return Effect.gen(function* () {
    const now = new Date().toISOString();
    const stateEntry = store.entry(stateKey(payload.repository, payload.pullRequest), StateSchema);
    const attemptEntry = store.entry(attemptKey(payload.repository, payload.pullRequest, input.attemptId), AttemptSchema);
    yield* store.transaction(
      Effect.gen(function* () {
        yield* attemptEntry.update((current) => {
          const attempt = Option.getOrUndefined(current);
          if (!attempt) return undefined;
          return { ...attempt, headAfter: input.head, after: input.observation, classification: input.classification };
        });
        yield* stateEntry.update((current) => {
          const state = Option.getOrUndefined(current);
          if (!state) return undefined;
          return {
            ...state,
            stagnation: input.stagnation,
            episodeDiagnosed: input.episodeDiagnosed,
            lastObservation: input.observation,
            lastHead: input.head,
            updatedAt: now,
          };
        });
      }),
    );
    return { ok: true };
  });
}

function markPushedStep(payload: any, attemptId: string, head: string) {
  return Effect.gen(function* () {
    const entry = store.entry(attemptKey(payload.repository, payload.pullRequest, attemptId), AttemptSchema);
    yield* entry.update((current) => {
      const attempt = Option.getOrUndefined(current);
      if (!attempt) return undefined;
      return { ...attempt, pushed: true, headAfter: head };
    });
    return { ok: true };
  });
}

function recordStateStep(
  payload: any,
  input: {
    stagnation: number;
    episodeDiagnosed: boolean;
    observation?: Observation | null;
    head?: string | null;
    worktree?: { path: string; mainPath: string; created: boolean; projectRegistered: boolean } | null;
    gptCooldownUntil?: string | null;
  },
) {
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
        ...(input.worktree !== undefined ? { worktree: input.worktree } : {}),
        ...(input.gptCooldownUntil !== undefined ? { gptCooldownUntil: input.gptCooldownUntil } : {}),
        updatedAt: now,
      };
    });
    return { ok: true };
  });
}

// ---------------------------------------------------------------------------
// Git, eligibility, cleanup.
// ---------------------------------------------------------------------------

function commitAndPush(input: {
  worktree: string;
  mainPath: string;
  branch: string;
  headBefore: string;
  marker: string;
  message: string;
}): { ok: boolean; pushed: boolean; head: string; reason: string } {
  const log = exec("git", ["-C", input.worktree, "log", "-1", "--format=%B"]);
  const alreadyCommitted = log.ok && log.stdout.includes(input.marker);
  let localHead = exec("git", ["-C", input.worktree, "rev-parse", "HEAD"]).stdout;

  if (!alreadyCommitted) {
    const status = exec("git", ["-C", input.worktree, "status", "--porcelain"]);
    if (!status.ok) return { ok: false, pushed: false, head: "", reason: status.stderr };
    if (!status.stdout) return { ok: false, pushed: false, head: localHead, reason: "no changes to commit" };
    const add = exec("git", ["-C", input.worktree, "add", "-A"]);
    if (!add.ok) return { ok: false, pushed: false, head: "", reason: add.stderr };
    const commit = exec("git", [
      "-C",
      input.worktree,
      "-c",
      "user.name=t3-pr-delivery",
      "-c",
      "user.email=t3-pr-delivery@users.noreply.github.com",
      "commit",
      "-m",
      input.message,
      "-m",
      input.marker,
    ]);
    if (!commit.ok) return { ok: false, pushed: false, head: "", reason: commit.stderr };
    localHead = exec("git", ["-C", input.worktree, "rev-parse", "HEAD"]).stdout;
  }

  const fetch = exec("git", ["-C", input.mainPath, "fetch", "origin", input.branch]);
  if (!fetch.ok) return { ok: false, pushed: false, head: localHead, reason: fetch.stderr };
  const remote = exec("git", ["-C", input.mainPath, "rev-parse", `origin/${input.branch}`]);
  if (!remote.ok) return { ok: false, pushed: false, head: localHead, reason: remote.stderr };
  if (remote.stdout !== input.headBefore && remote.stdout !== localHead) {
    return {
      ok: false,
      pushed: false,
      head: localHead,
      reason: `remote branch advanced to ${remote.stdout.slice(0, 10)}; refusing to overwrite it`,
    };
  }
  if (remote.stdout !== localHead) {
    const push = exec("git", ["-C", input.worktree, "push", "origin", `HEAD:refs/heads/${input.branch}`]);
    if (!push.ok) return { ok: false, pushed: false, head: localHead, reason: push.stderr };
  }
  const verify = exec("git", ["-C", input.mainPath, "ls-remote", "origin", `refs/heads/${input.branch}`]);
  const remoteHead = verify.stdout.split(/\s+/)[0] ?? "";
  if (remoteHead !== localHead) {
    return { ok: false, pushed: false, head: localHead, reason: "remote head does not match the pushed commit" };
  }
  return { ok: true, pushed: remote.stdout !== localHead, head: localHead, reason: "pushed" };
}

function evaluateEligibility(input: {
  repository: string;
  number: number;
  base: string;
  expectedHead: string;
  observation: Observation;
  changedFiles: string[];
  documentationRequired: boolean;
  issues: Array<{ url: string; completes: boolean }>;
}): any {
  const read = readPullRequest(input.repository, input.number);
  if (!read.ok) {
    return {
      blockers: [`pr-read-failed: ${read.error}`],
      head: input.expectedHead,
      base: input.base,
      mergeable: "UNKNOWN",
      mergeStateStatus: "UNKNOWN",
      reviewDecision: "",
      isDraft: true,
      url: prUrl(input.repository, input.number),
      mergeCommit: null,
      state: "UNKNOWN",
      documentationRequired: input.documentationRequired,
      changedFiles: input.changedFiles,
      closingRefsPresent: false,
      body: "",
      closingRefs: [],
    };
  }
  const pr = read.pr;
  const checks = listChecks(input.repository, pr.headRefOid, pr.baseRefName);
  const reviews = reviewsRequired(input.repository, pr.baseRefName);
  const approval = reviews ? latestApprovalCommit(input.repository, input.number) : null;
  const needed = input.issues.filter((issue) => issue.completes);
  const closingNumbers = new Set((pr.closingIssuesReferences ?? []).map((issue) => issue.number));
  const closingRefsPresent =
    needed.length === 0 ||
    needed.every((issue) => {
      const number = Number(issue.url.match(/\/issues\/(\d+)/)?.[1] ?? "0");
      return (
        closingNumbers.has(number) ||
        new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s+#${number}\\b`, "i").test(pr.body)
      );
    });

  const blockers = mergeBlockers({
    expectedHead: input.expectedHead,
    head: pr.headRefOid,
    validatedHead: input.observation.head,
    ciState: input.observation.state,
    checks: checks.checks,
    isDraft: pr.isDraft,
    mergeable: pr.mergeable,
    mergeStateStatus: pr.mergeStateStatus,
    reviewDecision: pr.reviewDecision ?? "",
    reviewsRequired: reviews,
    approvalCommit: approval,
    documentationRequired: input.documentationRequired,
    documentationSatisfied: documentationSatisfied(input.documentationRequired, input.changedFiles),
    closingRefsRequired: needed.length > 0,
    closingRefsPresent,
  });
  return {
    blockers,
    head: pr.headRefOid,
    base: pr.baseRefName,
    mergeable: pr.mergeable,
    mergeStateStatus: pr.mergeStateStatus,
    reviewDecision: pr.reviewDecision ?? "",
    isDraft: pr.isDraft,
    url: pr.url,
    mergeCommit: pr.mergeCommit?.oid ?? null,
    state: pr.state,
    documentationRequired: input.documentationRequired,
    changedFiles: input.changedFiles,
    closingRefsPresent,
    body: pr.body ?? "",
    closingRefs: pr.closingIssuesReferences ?? [],
  };
}

function finalizeIssues(input: {
  repository: string;
  number: number;
  issues: Array<{ url: string; completes: boolean }>;
  mergeSha: string;
  comment: boolean;
  summary: string;
}) {
  const results: Array<{ url: string; expectedClose: boolean; state: string; closed: boolean }> = [];
  for (const issue of input.issues) {
    const view = gh(["issue", "view", issue.url, "--json", "state"]);
    const state = view.ok ? (parseJson<{ state: string }>(view.stdout)?.state ?? "UNKNOWN") : "UNKNOWN";
    results.push({ url: issue.url, expectedClose: issue.completes, state, closed: state === "CLOSED" });
    if (!input.comment) continue;
    const commentsResult = gh(["issue", "view", issue.url, "--json", "comments"]);
    const comments = commentsResult.ok
      ? (parseJson<{ comments?: Array<{ body: string }> }>(commentsResult.stdout)?.comments ?? [])
      : [];
    const marker = `<!-- pr-delivery:${input.repository}#${input.number}:${input.mergeSha} -->`;
    if (comments.some((comment) => comment.body.includes(marker))) continue;
    gh(["issue", "comment", issue.url, "--body", [marker, input.summary].join("\n\n")]);
  }
  return results;
}

function cleanupResources(input: {
  worktree: WorktreeInfo;
  branch: string;
  head: string;
  mergeSha: string;
  authorized: boolean;
  deleteRemoteBranch: boolean;
  requireAncestry: boolean;
}) {
  const reasons: string[] = [];
  const result = {
    worktree: input.worktree.path,
    removed: false,
    branchDeleted: false,
    remoteBranchDeleted: false,
    reasons,
  };
  if (!input.worktree.path) {
    reasons.push("no worktree path was recorded");
    return result;
  }
  if (!input.authorized) {
    reasons.push("worktree removal was not authorized");
    return result;
  }
  const status = exec("git", ["-C", input.worktree.path, "status", "--porcelain"]);
  if (!status.ok || status.stdout) {
    reasons.push("worktree has uncommitted or unreadable state; kept");
    return result;
  }
  const fetch = exec("git", ["-C", input.worktree.mainPath, "fetch", "origin"]);
  if (!fetch.ok) {
    reasons.push(`could not refresh origin; kept (${fetch.stderr})`);
    return result;
  }
  const integrated = exec("git", ["-C", input.worktree.mainPath, "merge-base", "--is-ancestor", input.head, input.mergeSha]);
  if (input.requireAncestry && !integrated.ok) {
    reasons.push("PR head is not an ancestor of the merge commit; kept");
    return result;
  }
  const remote = exec("git", ["-C", input.worktree.mainPath, "ls-remote", "origin", `refs/heads/${input.branch}`]);
  const remoteHead = remote.stdout.split(/\s+/)[0] ?? "";
  if (remote.ok && remoteHead && remoteHead !== input.head) {
    reasons.push("remote branch advanced after delivery; kept");
    return result;
  }
  const remove = exec("git", ["-C", input.worktree.mainPath, "worktree", "remove", input.worktree.path]);
  if (!remove.ok) {
    reasons.push(`worktree removal refused: ${remove.stderr}`);
    return result;
  }
  result.removed = true;
  const branchDelete = exec("git", ["-C", input.worktree.mainPath, "branch", "-d", input.branch]);
  result.branchDeleted = branchDelete.ok;
  if (!branchDelete.ok) reasons.push(`local branch kept: ${branchDelete.stderr}`);
  if (input.deleteRemoteBranch && remoteHead === input.head) {
    const del = exec("git", ["-C", input.worktree.mainPath, "push", "origin", "--delete", input.branch]);
    result.remoteBranchDeleted = del.ok;
    if (!del.ok) reasons.push(`remote branch kept: ${del.stderr}`);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Workflow.
// ---------------------------------------------------------------------------

export default workflow(
  "pr-delivery",
  {
    version: 1,
    payload: Payload,
    returns: ResultSchema,
    onEnd: (payload: any, end: { id: string }) =>
      Effect.gen(function* () {
        const entry = store.entry(stateKey(payload.repository, payload.pullRequest), StateSchema);
        yield* entry.update((current) => {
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

    const lock = yield* step("lock", { returns: LockSchema }, lockStep(payload, run.id, plan.leaseMinutes));
    if (!lock.acquired) {
      return makeResult(payload, "blocked", {
        blockers: [`another-run-holds-pr:${lock.holder}`],
        stagnation: lock.stagnation,
      });
    }
    const deadline = lock.nowMs + plan.maxMinutes * 60_000;

    const prRead = yield* step("pr-0", {
      returns: Schema.Struct({ ok: Schema.Boolean, error: Schema.optional(Schema.String), pr: Schema.optional(PrSchema) }),
    }, Effect.sync(() => readPullRequest(payload.repository, payload.pullRequest)));
    if (!prRead.ok || !prRead.pr) {
      return makeResult(payload, "blocked", { blockers: [`pr-unreadable: ${prRead.error ?? "unknown"}`] });
    }
    const initialPr = prRead.pr;
    if (initialPr.state === "CLOSED") {
      return makeResult(payload, "blocked", {
        blockers: ["pull-request-closed"],
        head: initialPr.headRefOid,
        baseBranch: initialPr.baseRefName,
      });
    }
    if (initialPr.isCrossRepository && initialPr.state === "OPEN") {
      return makeResult(payload, "blocked", {
        blockers: ["fork-pull-request-unsupported"],
        head: initialPr.headRefOid,
        baseBranch: initialPr.baseRefName,
      });
    }

    const issues = payload.issues ?? [];
    yield* step("issues-0", {
      returns: Schema.Array(Schema.Struct({ url: Schema.String, expectedClose: Schema.Boolean, state: Schema.String })),
    }, Effect.sync(() =>
      issues.map((issue: any) => {
        const view = gh(["issue", "view", issue.url, "--json", "state"]);
        return {
          url: issue.url,
          expectedClose: issue.completes,
          state: view.ok ? (parseJson<{ state: string }>(view.stdout)?.state ?? "UNKNOWN") : "UNKNOWN",
        };
      }),
    ));

    const history = yield* step("history-0", { returns: HistorySchema }, readHistoryStep(payload));
    const priorWorktree = history.worktree && existsSync(history.worktree.path) ? history.worktree : null;

    const worktreeResult: WorktreeInfo =
      initialPr.state === "MERGED"
        ? {
            ok: true,
            path: payload.worktree ?? priorWorktree?.path ?? "",
            mainPath: priorWorktree?.mainPath ?? payload.project,
            created: priorWorktree?.created ?? false,
            registered: priorWorktree?.projectRegistered ?? false,
            head: initialPr.headRefOid,
            branch: initialPr.headRefName,
            reasons: [],
            notes: [],
          }
        : yield* step("worktree-0", { returns: WorktreeSchema }, Effect.sync(() =>
            prepareWorktree({
              project: payload.project,
              repository: payload.repository,
              number: payload.pullRequest,
              requested: payload.worktree ?? priorWorktree?.path,
              wantedHead: initialPr.headRefOid,
              wantedBranch: initialPr.headRefName,
              wantedBase: initialPr.baseRefName,
            }),
          ));

    if (!worktreeResult.ok) {
      return makeResult(payload, "blocked", {
        blockers: worktreeResult.reasons,
        head: initialPr.headRefOid,
        baseBranch: initialPr.baseRefName,
        historyCount: history.attempts.length,
      });
    }

    const skills = yield* step("skills-0", { returns: SkillsSchema }, Effect.sync(() => ({
      diagnosingBugs: resolveSkill("diagnosing-bugs", worktreeResult.path || payload.project),
      tdd: resolveSkill("tdd", worktreeResult.path || payload.project),
    })));

    const registration = worktreeResult.path
      ? yield* step("register-project", { returns: RegistrationSchema }, Effect.tryPromise({
          try: () => registerProject(worktreeResult.path, `${payload.repository} PR ${payload.pullRequest}`),
          catch: (error: unknown) => ({ registered: false, detail: String(error) }),
        }))
      : { registered: false, detail: "no worktree to register" };
    worktreeResult.registered = registration.registered;

    if (worktreeResult.path) {
      yield* step("remember-worktree", { returns: OkSchema }, recordStateStep(payload, {
        stagnation: history.stagnation,
        episodeDiagnosed: history.episodeDiagnosed,
        worktree: {
          path: worktreeResult.path,
          mainPath: worktreeResult.mainPath,
          created: worktreeResult.created,
          projectRegistered: registration.registered,
        },
      }));
    }

    yield* step("circleci-config", {
      returns: Schema.Struct({ exists: Schema.Boolean, jobs: Schema.Array(Schema.String), excerpt: Schema.String }),
    }, Effect.sync(() => readCircleCiConfig(worktreeResult.path)));

    let currentPr = initialPr;
    let stagnation = history.stagnation;
    let episodeDiagnosed = history.episodeDiagnosed;
    let lastObservation: Observation | null = history.lastObservation;
    let currentHead = currentPr.headRefOid;
    let base = currentPr.baseRefName;
    const openAttempt = [...history.attempts]
      .reverse()
      .find((attempt) => attempt.pushed && attempt.after === null && attempt.headAfter === currentHead);
    let round = openAttempt ? openAttempt.round + 1 : 0;
    let poll = 0;
    let awaitingResult = Boolean(openAttempt);
    let awaitingAttemptId: string | null = openAttempt?.id ?? null;
    let awaitingRound = openAttempt?.round ?? 0;
    let inconclusiveCount = 0;
    let infraRetries = 0;
    let corrections = 0;
    let ciDeadline = 0;
    let pendingDiagnosis: { rootCause: string; recommendation: string[]; alternatives: string[] } | null = null;
    let reconsider = history.stagnation >= plan.stagnationThreshold;
    let lastObserved: Observation | null = openAttempt?.before ?? lastObservation;
    let finalObservation: Observation | null =
      lastObserved && lastObserved.head === currentHead ? lastObserved : null;
    let cooldownUntil: string | null = history.gptCooldownUntil;
    let documentationRequired = false;
    let allChangedFiles: string[] = [];

    const progressHistory: Array<{ round: number; classification: string; before: string[]; after: string[] }> = [];
    const escalations: Array<{ round: number; kind: string; available: boolean; detail: string }> = [];
    const availabilityFailures: Array<{ role: string; model: string; reason: string }> = [];
    const allChanges: string[] = [];
    const currentAttempts: any[] = [];
    const skillsSeen: Array<{ requested: string; resolved: string | null; loading: string; evidence: string }> = [];
    for (const skill of [skills.diagnosingBugs, skills.tdd]) {
      if (!skill.path) {
        skillsSeen.push({
          requested: skill.requested,
          resolved: null,
          loading: "unavailable",
          evidence: "SKILL.md was not found in the project or user skill folders",
        });
      }
    }
    const modelsUsed = [
      { role: "correction", instanceId: payload.models.correction.instanceId, model: payload.models.correction.model, used: false },
      ...(payload.models.diagnosis
        ? [{ role: "diagnosis", instanceId: payload.models.diagnosis.instanceId, model: payload.models.diagnosis.model, used: false }]
        : []),
    ];

    const finish = (status: "merged" | "ready" | "blocked" | "budget-exhausted", overrides: Record<string, unknown>) =>
      makeResult(payload, status, {
        head: currentHead,
        baseBranch: base,
        stagnation,
        corrections,
        progressHistory,
        models: modelsUsed,
        skills: skillsSeen,
        escalations,
        availabilityFailures,
        changes: [...new Set(allChanges)],
        historyCount: history.attempts.length + round,
        worktreePath: worktreeResult.path || null,
        ...overrides,
      });

    const blocked = (blockers: string[], status: "blocked" | "budget-exhausted" = "blocked", extra: Record<string, unknown> = {}) => {
      const preMerge = finalObservation
        ? {
            state: finalObservation.state,
            evidence: finalObservation.evidence,
            head: finalObservation.head,
            checks: finalObservation.checks,
          }
        : undefined;
      return finish(status, { blockers, ...(preMerge ? { preMergeCi: preMerge } : {}), ...extra });
    };

    // Already merged: only finalization remains.
    if (currentPr.state === "MERGED") {
      const mergeSha = currentPr.mergeCommit?.oid ?? "";
      const postStarted = yield* step("post-merge-clock", {
        returns: Schema.Struct({ nowMs: Schema.Number }),
      }, Effect.sync(() => ({ nowMs: Date.now() })));
      const postDeadline = postStarted.nowMs + plan.postMergeTimeoutMinutes * 60_000;
      let post: ObserveResult | null = null;
      let resumePoll = 0;
      while (mergeSha && resumePoll < 60) {
        const attempt = yield* step(`post-merge-ci-${resumePoll}`, { returns: ObserveSchema }, Effect.sync(() =>
          observeCi(payload.repository, mergeSha, base, postDeadline, plan.postMergeTimeoutMinutes),
        ));
        post = attempt;
        if (attempt.observation.state === "passing" || attempt.nowMs > postDeadline) break;
        yield* sleep(`post-merge-wait-${resumePoll}`, `${plan.ciPollSeconds} seconds`);
        resumePoll += 1;
      }
      const issueResults = mergeSha
        ? yield* step("post-merge-issues", { returns: IssueResultSchema }, Effect.sync(() =>
            finalizeIssues({
              repository: payload.repository,
              number: payload.pullRequest,
              issues,
              mergeSha,
              comment: plan.commentOnIssues,
              summary: `Delivered in ${payload.repository}#${payload.pullRequest} at ${mergeSha}.`,
            }),
          ))
        : [];
      const cleanup = mergeSha && worktreeResult.path
        ? yield* step("post-merge-cleanup", { returns: CleanupSchema }, Effect.sync(() =>
            cleanupResources({
              worktree: worktreeResult,
              branch: currentPr.headRefName,
              head: currentPr.headRefOid,
              mergeSha,
              authorized: plan.removeWorktree,
              deleteRemoteBranch: plan.deleteRemoteBranch,
              requireAncestry: false,
            }),
          ))
        : {
            worktree: worktreeResult.path,
            removed: false,
            branchDeleted: false,
            remoteBranchDeleted: false,
            reasons: ["no merge commit or worktree to clean up"],
          };
      const validated = post?.observation.state === "passing" && Boolean(mergeSha);
      const preMerge = lastObserved
        ? {
            state: lastObserved.state,
            evidence: lastObserved.evidence,
            head: lastObserved.head,
            checks: lastObserved.checks,
          }
        : undefined;
      return finish("merged", {
        validated,
        mergeCommit: mergeSha || null,
        ...(preMerge ? { preMergeCi: preMerge } : {}),
        postMergeCi: post
          ? {
              state: post.observation.state,
              evidence: post.observation.evidence,
              head: post.observation.head,
              validated,
              checks: post.observation.checks,
            }
          : null,
        issues: issueResults,
        blockers: validated ? [] : ["post-merge-ci-unverified"],
        cleanup,
      });
    }

    const heartbeat = (label: string) =>
      step(`heartbeat-${label}`, { returns: OkSchema }, heartbeatStep(payload, run.id, plan.leaseMinutes));

    while (true) {
      const clock = yield* step(`clock-${round}-${poll}`, {
        returns: Schema.Struct({ nowMs: Schema.Number, expired: Schema.Boolean }),
      }, Effect.sync(() => ({ nowMs: Date.now(), expired: Date.now() > deadline })));
      if (clock.expired) return blocked(["execution-budget-exhausted"], "budget-exhausted");

      const observed = yield* step(`observe-${round}-${poll}`, { returns: ObserveSchema }, Effect.sync(() => {
        // Read the PR head first so an external push is observed on the exact new
        // commit instead of inspecting the stale head forever.
        const current = readPullRequest(payload.repository, payload.pullRequest);
        const sha = current.ok ? current.pr.headRefOid : currentHead;
        const branch = current.ok ? current.pr.baseRefName : base;
        return observeCi(payload.repository, sha, branch, ciDeadline, plan.ciTimeoutMinutes);
      }));
      let observation = observed.observation;
      ciDeadline = ciDeadline || observed.deadlineMs;

      if (observation.head !== currentHead || observation.base !== base) {
        currentHead = observation.head;
        base = observation.base;
        lastObserved = null;
        awaitingResult = false;
        awaitingAttemptId = null;
      }
      finalObservation = observation;

      if (observation.state === "pending" || observation.state === "none" || observation.state === "unknown") {
        if (observed.nowMs > ciDeadline) {
          return blocked(
            [observation.state === "pending" ? "ci-results-did-not-settle" : "ci-evidence-missing"],
            "budget-exhausted",
            {
              preMergeCi: {
                state: observation.state,
                evidence: observation.evidence,
                head: observation.head,
                checks: observation.checks,
              },
            },
          );
        }
        yield* heartbeat(`wait-${round}-${poll}`);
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
          inconclusiveCount = 0;
        } else if (classification.outcome === "no-observable-progress") {
          stagnation = applyStagnation(stagnation, classification.outcome, true);
        } else if (classification.outcome === "regression") {
          stagnation = 0;
          episodeDiagnosed = false;
        } else if (classification.outcome === "inconclusive") {
          inconclusiveCount += 1;
        }
        progressHistory.push({
          round: attemptRound,
          classification: classification.outcome,
          before: (lastObserved?.failures ?? []).map(failureId),
          after: observation.failures.map(failureId),
        });
        yield* step(`record-outcome-${attemptRound}-${attemptId === awaitingAttemptId ? "open" : "own"}`, { returns: OkSchema }, recordOutcomeStep(payload, {
          attemptId,
          head: observation.head,
          observation,
          classification: classification.outcome,
          stagnation,
          episodeDiagnosed,
        }));
        awaitingResult = false;
        awaitingAttemptId = null;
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
      }

      if (observation.state === "passing") {
        const checks = observation.checks;
        yield* step(`state-passing-${round}-${poll}`, { returns: OkSchema }, recordStateStep(payload, {
          stagnation,
          episodeDiagnosed,
          observation,
          head: observation.head,
        }));
        const eligibility = yield* step(`eligibility-${round}-${poll}`, { returns: EligibilitySchema }, Effect.sync(() =>
          evaluateEligibility({
            repository: payload.repository,
            number: payload.pullRequest,
            base,
            expectedHead: currentHead,
            observation,
            changedFiles: allChangedFiles,
            documentationRequired,
            issues,
          }),
        ));
        if (eligibility.blockers.length > 0) {
          return blocked(eligibility.blockers, "blocked", {
            head: eligibility.head,
            baseBranch: eligibility.base,
            preMergeCi: { state: observation.state, evidence: observation.evidence, head: observation.head, checks },
          });
        }
        if (!plan.mergeAuthorized) {
          return finish("ready", {
            head: eligibility.head,
            baseBranch: eligibility.base,
            preMergeCi: { state: observation.state, evidence: observation.evidence, head: observation.head, checks },
          });
        }
        if (!eligibility.closingRefsPresent) {
          const edit = yield* step(`closing-refs-${round}-${poll}`, { returns: OkSchema }, Effect.sync(() => {
            const lines = issues
              .filter((issue: any) => issue.completes)
              .map((issue: any) => Number(issue.url.match(/\/issues\/(\d+)/)?.[1] ?? "0"))
              .filter((number: number) => number > 0)
              .map((number: number) => `Closes #${number}`)
              .filter((line: string) => !eligibility.body.includes(line));
            if (lines.length === 0) return { ok: false };
            const body = `${eligibility.body.trim()}\n\n${lines.join("\n")}\n`;
            return gh(
              ["pr", "edit", String(payload.pullRequest), "--repo", payload.repository, "--body-file", "-"],
              { input: body },
            ).ok
              ? { ok: true }
              : { ok: false };
          }));
          if (!edit.ok) return blocked(["closing-reference-edit-failed"]);
        }

        const revalidated = yield* step(`premerge-${round}-${poll}`, {
          returns: Schema.Struct({ ok: Schema.Boolean, head: Schema.String, base: Schema.String, merged: Schema.Boolean, error: Schema.optional(Schema.String) }),
        }, Effect.sync(() => {
          const read = readPullRequest(payload.repository, payload.pullRequest);
          return read.ok
            ? { ok: true, head: read.pr.headRefOid, base: read.pr.baseRefName, merged: read.pr.state === "MERGED" }
            : { ok: false, head: currentHead, base, merged: false, error: read.error };
        }));
        if (!revalidated.merged && (!revalidated.ok || revalidated.head !== currentHead || revalidated.base !== base)) {
          currentHead = revalidated.head;
          base = revalidated.base;
          lastObserved = null;
          poll += 1;
          continue;
        }

        const merge = yield* step(`merge-${round}-${poll}`, {
          returns: Schema.Struct({ ok: Schema.Boolean, detail: Schema.String, merged: Schema.Boolean }),
        }, Effect.sync(() => {
          const read = readPullRequest(payload.repository, payload.pullRequest);
          if (read.ok && read.pr.state === "MERGED") return { ok: true, detail: "already merged", merged: true };
          const method = plan.mergeMethod === "squash" ? "--squash" : plan.mergeMethod === "rebase" ? "--rebase" : "--merge";
          const result = gh([
            "pr",
            "merge",
            String(payload.pullRequest),
            "--repo",
            payload.repository,
            method,
            "--match-head-commit",
            currentHead,
          ]);
          if (result.ok) return { ok: true, detail: "merged", merged: true };
          const after = readPullRequest(payload.repository, payload.pullRequest);
          if (after.ok && after.pr.state === "MERGED") return { ok: true, detail: "merged after a retried read", merged: true };
          return { ok: false, detail: result.stderr || result.stdout, merged: false };
        }));
        if (!merge.ok) return blocked([`merge-failed: ${merge.detail}`]);

        const merged = yield* step("merge-confirm", {
          returns: Schema.Struct({ state: Schema.String, mergeSha: Schema.NullOr(Schema.String), base: Schema.String, head: Schema.String }),
        }, Effect.sync(() => {
          const read = readPullRequest(payload.repository, payload.pullRequest);
          return read.ok
            ? { state: read.pr.state, mergeSha: read.pr.mergeCommit?.oid ?? null, base: read.pr.baseRefName, head: read.pr.headRefOid }
            : { state: "UNKNOWN", mergeSha: null, base, head: currentHead };
        }));
        if (merged.state !== "MERGED" || !merged.mergeSha) return blocked(["merge-not-confirmed"]);

        yield* step("remember-merge", { returns: OkSchema }, recordStateStep(payload, {
          stagnation,
          episodeDiagnosed,
          head: merged.head,
          observation,
        }));

        const postStart = yield* step("post-clock", {
          returns: Schema.Struct({ nowMs: Schema.Number }),
        }, Effect.sync(() => ({ nowMs: Date.now() })));
        const postDeadline = postStart.nowMs + plan.postMergeTimeoutMinutes * 60_000;
        let postPoll = 0;
        let postObservation: Observation | null = null;
        while (postPoll < 60) {
          const post = yield* step(`post-observe-${postPoll}`, { returns: ObserveSchema }, Effect.sync(() =>
            observeCi(payload.repository, merged.mergeSha as string, merged.base, postDeadline, plan.postMergeTimeoutMinutes),
          ));
          postObservation = post.observation;
          if (postObservation.state === "passing" || post.nowMs > postDeadline) break;
          yield* sleep(`post-poll-${postPoll}`, `${plan.ciPollSeconds} seconds`);
          postPoll += 1;
        }
        const postValidated = postObservation?.state === "passing";
        const issueResults = yield* step("post-merge-issues", { returns: IssueResultSchema }, Effect.sync(() =>
          finalizeIssues({
            repository: payload.repository,
            number: payload.pullRequest,
            issues,
            mergeSha: merged.mergeSha as string,
            comment: plan.commentOnIssues,
            summary: [
              "Delivered by the pr-delivery workflow.",
              "",
              `Pull request: #${payload.pullRequest}`,
              `Integrated commit: ${merged.mergeSha}`,
              `Verified CircleCI on the integrated commit: ${postValidated ? "passing" : "not verified"}`,
              allChangedFiles.length > 0 ? `Changed: ${[...new Set(allChangedFiles)].slice(0, 12).join(", ")}` : "",
            ].join("\n"),
          }),
        ));

        const cleanup = yield* step("cleanup", { returns: CleanupSchema }, Effect.sync(() =>
          cleanupResources({
            worktree: worktreeResult,
            branch: currentPr.headRefName,
            head: merged.head,
            mergeSha: merged.mergeSha as string,
            authorized: plan.removeWorktree,
            deleteRemoteBranch: plan.deleteRemoteBranch,
            requireAncestry: plan.mergeMethod === "merge",
          }),
        ));

        return finish("merged", {
          validated: postValidated,
          mergeCommit: merged.mergeSha,
          head: merged.head,
          baseBranch: merged.base,
          preMergeCi: { state: observation.state, evidence: observation.evidence, head: observation.head, checks },
          postMergeCi: postObservation
            ? {
                state: postObservation.state,
                evidence: postObservation.evidence,
                head: postObservation.head,
                validated: postValidated,
                checks: postObservation.checks,
              }
            : null,
          issues: issueResults,
          cleanup,
          blockers: postValidated
            ? []
            : [postObservation?.state === "failing" ? "post-merge-ci-failed" : "post-merge-ci-unverified"],
        });
      }

      if (observation.infrastructure) {
        if (infraRetries < plan.infrastructureRetries) {
          const retry = yield* step(`ci-retry-${round}-${poll}`, {
            returns: Schema.Struct({ ok: Schema.Boolean, detail: Schema.String }),
          }, Effect.sync(() => {
            const failing = observation.checks.find((check) => check.bucket === "fail" || check.bucket === "cancel");
            const ids = parseCircleCiIds(failing?.url, failing?.description);
            if (!ids.workflowId) return { ok: false, detail: "no CircleCI workflow id on the failing check" };
            const rerun = circleCi(["workflow", "rerun", ids.workflowId, "--from-failed"]);
            return { ok: rerun.ok, detail: rerun.ok ? "rerun requested" : rerun.stderr || rerun.stdout };
          }));
          infraRetries += 1;
          if (retry.ok) {
            yield* sleep(`ci-retry-wait-${round}-${poll}`, `${plan.ciPollSeconds} seconds`);
            poll += 1;
            continue;
          }
          escalations.push({ round, kind: "infrastructure-retry", available: false, detail: retry.detail });
        } else {
          return blocked(["infrastructure-retries-exhausted"]);
        }
      }

      if (inconclusiveCount > plan.inconclusive) {
        return blocked(["inconclusive-evidence-budget-exhausted"], "budget-exhausted");
      }

      const escalatable = shouldRequestDiagnosis(stagnation, plan.stagnationThreshold, episodeDiagnosed);
      const regressionEscalation = plan.diagnoseRegressions && classification.outcome === "regression";
      if (escalatable || regressionEscalation) {
        const clockNow = yield* step(`diagnosis-clock-${round}`, {
          returns: Schema.Struct({ nowMs: Schema.Number }),
        }, Effect.sync(() => ({ nowMs: Date.now() })));
        const cooling = cooldownUntil ? Date.parse(cooldownUntil) > clockNow.nowMs : false;
        if (payload.models.diagnosis && !cooling) {
          const diagnosis = yield* agent.try(`diagnose-${round}`, {
            project: worktreeResult.path,
            model: payload.models.diagnosis,
            interactionMode: "plan",
            runtimeMode: plan.runtimeMode,
            timeout: plan.agentTimeout,
            title: `Diagnose stalled PR #${payload.pullRequest}`,
            returns: DiagnosisOutput,
            brief: diagnosisBrief({
              repository: payload.repository,
              number: payload.pullRequest,
              title: currentPr.title,
              body: currentPr.body,
              worktree: worktreeResult.path,
              head: currentHead,
              base,
              observation,
              history: historyBrief([...history.attempts, ...currentAttempts]),
              skill: skills.diagnosingBugs,
              diff: diffState(worktreeResult.path, base).patch.slice(0, 12_000),
            }),
          });
          if (diagnosis.outcome === "failed") {
            availabilityFailures.push({ role: "diagnosis", model: payload.models.diagnosis.model, reason: diagnosis.reason });
            escalations.push({ round, kind: "diagnosis", available: false, detail: diagnosis.reason });
            cooldownUntil = new Date(clockNow.nowMs + 30 * 60_000).toISOString();
            yield* step(`cooldown-${round}`, { returns: OkSchema }, recordStateStep(payload, {
              stagnation,
              episodeDiagnosed: true,
              gptCooldownUntil: cooldownUntil,
            }));
            pendingDiagnosis = null;
            reconsider = true;
          } else {
            pendingDiagnosis = {
              rootCause: diagnosis.value.rootCause,
              recommendation: diagnosis.value.recommendation,
              alternatives: diagnosis.value.alternatives,
            };
            modelsUsed[1] = { ...modelsUsed[1], used: true };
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
              diffFingerprint: null,
              before: observation,
              after: null,
              classification: null,
              meaningfulChanges: false,
              notes: ["specialist diagnosis"],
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

      yield* heartbeat(`correct-${round}`);

      const correction = yield* agent.try(`correct-${round}`, {
        project: worktreeResult.path,
        model: payload.models.correction,
        runtimeMode: plan.runtimeMode,
        timeout: plan.agentTimeout,
        title: `PR #${payload.pullRequest}: correction ${round + 1}`,
        returns: AgentOutput,
        brief: correctionBrief({
          repository: payload.repository,
          number: payload.pullRequest,
          title: currentPr.title,
          body: currentPr.body,
          objective: payload.objective,
          acceptanceCriteria: payload.acceptanceCriteria,
          worktree: worktreeResult.path,
          head: currentHead,
          base,
          observation,
          history: historyBrief([...history.attempts, ...currentAttempts]),
          skills: [skills.diagnosingBugs, skills.tdd],
          diagnosis: pendingDiagnosis,
          reconsider,
        }),
      });

      if (correction.outcome === "failed") {
        availabilityFailures.push({ role: "correction", model: payload.models.correction.model, reason: correction.reason });
        return blocked([`correction-model-unavailable: ${correction.reason}`]);
      }

      modelsUsed[0] = { ...modelsUsed[0], used: true };
      const claimedSkills = noteSkillClaims(correction.value.skills, [skills.diagnosingBugs, skills.tdd]);
      skillsSeen.push(...claimedSkills);
      if (correction.value.documentation.required) documentationRequired = true;

      const change = yield* step(`changes-${round}`, {
        returns: Schema.Struct({ files: Schema.Array(Schema.String), patch: Schema.String, fingerprint: Schema.String }),
      }, Effect.sync(() => diffState(worktreeResult.path, base)));
      allChangedFiles = [...new Set([...allChangedFiles, ...change.files])];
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
          skills: claimedSkills,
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
        changedFiles: change.files,
        diffFingerprint: change.fingerprint,
        before: observation,
        after: null,
        classification: null,
        meaningfulChanges: change.files.length > 0 && change.patch.trim().length > 0,
        notes: [] as string[],
      };

      if (!attempt.meaningfulChanges) {
        corrections += 1;
        currentAttempts.push({
          ...attempt,
          kind: "no-change",
          after: observation,
          classification: "no-observable-progress",
        });
        yield* step(`shipped-noop-${round}`, { returns: WrittenSchema }, writeAttemptStep(payload, {
          ...attempt,
          kind: "no-change",
          notes: ["the agent produced no worktree change"],
        }));
        yield* step(`noop-state-${round}`, { returns: OkSchema }, recordStateStep(payload, {
          stagnation,
          episodeDiagnosed,
          lastObservation: observation,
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

      yield* step(`pending-${round}`, { returns: WrittenSchema }, writeAttemptStep(payload, attempt));
      const push = yield* step(`push-${round}`, { returns: PushSchema }, Effect.sync(() =>
        commitAndPush({
          worktree: worktreeResult.path,
          mainPath: worktreeResult.mainPath,
          branch: currentPr.headRefName,
          headBefore: currentHead,
          marker: `PR-Delivery-Attempt: ${run.id}/${round}`,
          message: `fix: address PR #${payload.pullRequest} CI failure`,
        }),
      ));
      if (!push.ok) return blocked([`push-failed: ${push.reason}`]);
      yield* step(`pushed-${round}`, { returns: OkSchema }, markPushedStep(payload, attempt.id, push.head));

      currentAttempts.push({ ...attempt, pushed: true, headAfter: push.head, after: null, classification: null });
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
