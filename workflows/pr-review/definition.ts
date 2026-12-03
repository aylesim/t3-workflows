// pr-review — independent, evidence-driven review of an existing pull request.
//
//   t3 workflow start pr-review \
//     --input '{"project":"/abs/project","repository":"owner/repo","pullRequest":41}' \
//     --key "pr-review/owner-repo-41-<unique>"
//
// The procedure is read-only with respect to the repository and GitHub. One
// fresh session, started in plan mode, inspects the exact head, the diff, the
// original requirements, repository instructions and the CI evidence; the
// workflow then decides the outcome in TypeScript through the shared review
// contract. Green CI is necessary evidence, never proof, and an incomplete or
// unsupported review can never become an approval.
//
// Nothing is corrected, merged, labelled or closed. No target-project checks run
// locally. After the agent turn the head, base and issue revisions are re-read:
// if the head moved, the result is blocked and no approval is persisted.

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

import {
  deriveReviewOutcome,
  issueRevisionOf,
  REVIEW_CATEGORIES,
  REVIEW_OUTCOMES,
  reviewKey,
  reviewLatestKey,
  reviewValidity,
} from "../shared/review-contract.ts";
import { extractRequirements, selectRelevantPaths } from "../issue-assess/assess-v9.ts";
import { execAsync, gh, git, mainWorktree, prDiff } from "../pr-delivery/engine-git.ts";
import { observe } from "../pr-delivery/engine-ci.ts";
import { modelEntrySchema, modelSchema, resolveWorkflowModels } from "../models/config.ts";
import { agentWithFallback } from "../models/agent.ts";
import {
  blockedForHeadChange,
  doubtsFor,
  downgradeNotes,
  finalDecision,
  findingsFrom,
  inventedRequirementIds,
  issueRefsFrom,
  nextActionOf,
  requirementsFingerprintOf,
  requirementsFrom,
  summaryOf,
  suppliedCiUsable,
  toRecord,
  verdictsFrom,
  type CanonicalRequirement,
} from "./core.ts";

const { workflow, step, agent, title, tags, subject, store } = T3;

const Model = modelSchema();
const ModelEntry = modelEntrySchema();

const CiObservation = Schema.Struct({
  state: Schema.Literals(["passing", "failing", "pending", "none", "unknown"]),
  head: Schema.String,
  evidence: Schema.Literals(["complete", "partial", "missing"]),
  // Optional: a caller that only holds a CI summary may supply one. The review
  // records the observation it was given and never invents per-check evidence.
  checks: Schema.optional(Schema.Array(Schema.Unknown)),
  observedAt: Schema.optional(Schema.String),
  authority: Schema.optional(Schema.Unknown),
  requirements: Schema.optional(Schema.Unknown),
});

const Payload = Schema.Struct({
  project: Schema.String,
  repository: Schema.String,
  pullRequest: Schema.Number,
  expectedHead: Schema.optional(Schema.String),
  issues: Schema.optional(Schema.Array(Schema.Number)),
  objective: Schema.optional(Schema.String),
  acceptanceCriteria: Schema.optional(Schema.Array(Schema.String)),
  /**
   * A previous `issue-assess` result. It is context for the reviewer, never a
   * requirement, so it is accepted as-is instead of being re-specified here.
   */
  assessment: Schema.optional(Schema.Unknown),
  /** The implementer's own report: claims to check, never verification. */
  implementationReport: Schema.optional(Schema.Unknown),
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
  docs: Schema.optional(
    Schema.Struct({
      instructions: Schema.optional(Schema.Array(Schema.String)),
      context: Schema.optional(Schema.Array(Schema.String)),
      glossary: Schema.optional(Schema.Array(Schema.String)),
      adr: Schema.optional(Schema.Array(Schema.String)),
      include: Schema.optional(Schema.Array(Schema.String)),
      maxSources: Schema.optional(Schema.Number),
      maxCharsPerSource: Schema.optional(Schema.Number),
    }),
  ),
  ciObservation: Schema.optional(CiObservation),
  models: Schema.optional(Schema.Struct({ review: Schema.optional(Model) })),
  budgets: Schema.optional(
    Schema.Struct({
      maxMinutes: Schema.optional(Schema.Number),
      explorationMinutes: Schema.optional(Schema.Number),
    }),
  ),
  agent: Schema.optional(
    Schema.Struct({
      runtimeMode: Schema.optional(
        Schema.Literals(["full-access", "auto", "auto-accept-edits", "approval-required"]),
      ),
      timeout: Schema.optional(Schema.String),
    }),
  ),
});

const FindingSchema = Schema.Struct({
  id: Schema.String,
  severity: Schema.Literals(["blocking", "non-blocking", "inconclusive"]),
  category: Schema.Literals([...REVIEW_CATEGORIES]),
  requirement: Schema.String,
  file: Schema.String,
  line: Schema.NullOr(Schema.Number),
  evidence: Schema.Array(Schema.String),
  defect: Schema.String,
  correction: Schema.String,
});

const RequirementSchema = Schema.Struct({
  id: Schema.String,
  requirement: Schema.String,
  status: Schema.Literals(["verified", "partially-verified", "unverified", "contradicted"]),
  evidence: Schema.Array(Schema.String),
  note: Schema.String,
});

const SnapshotSchema = Schema.Struct({
  repository: Schema.String,
  pullRequest: Schema.Number,
  head: Schema.String,
  base: Schema.String,
  baseBranch: Schema.String,
  issueRefs: Schema.Array(Schema.Number),
  issueRevision: Schema.String,
  requirementsFingerprint: Schema.String,
  reviewedAt: Schema.String,
});

const RecordSchema = Schema.Struct({
  repository: Schema.String,
  pullRequest: Schema.Number,
  head: Schema.String,
  base: Schema.String,
  baseBranch: Schema.String,
  issueRefs: Schema.Array(Schema.Number),
  issueRevision: Schema.String,
  requirementsFingerprint: Schema.String,
  reviewedAt: Schema.String,
  outcome: Schema.Literals([...REVIEW_OUTCOMES]),
  completed: Schema.Boolean,
  findings: Schema.Array(FindingSchema),
  verifiedRequirements: Schema.Array(RequirementSchema),
  unresolvedObligations: Schema.Array(Schema.String),
  ciPassing: Schema.Boolean,
  summary: Schema.String,
});

const LatestSchema = Schema.Struct({
  head: Schema.String,
  outcome: Schema.Literals([...REVIEW_OUTCOMES]),
  reviewedAt: Schema.String,
});

const ResultSchema = Schema.Struct({
  repository: Schema.String,
  pullRequest: Schema.Number,
  url: Schema.String,
  outcome: Schema.Literals([...REVIEW_OUTCOMES]),
  approved: Schema.Boolean,
  completed: Schema.Boolean,
  snapshot: SnapshotSchema,
  findings: Schema.Array(FindingSchema),
  verifiedRequirements: Schema.Array(RequirementSchema),
  unresolvedObligations: Schema.Array(Schema.String),
  ciPassing: Schema.Boolean,
  ci: CiObservation,
  sources: Schema.Array(Schema.String),
  models: Schema.Array(ModelEntry),
  limitations: Schema.Array(Schema.String),
  summary: Schema.String,
  nextAction: Schema.String,
  /** When the review itself finished; `elapsedMs` bounds the phase. */
  exploredAt: Schema.String,
  elapsedMs: Schema.Number,
  budget: Schema.Struct({ maxMinutes: Schema.Number, explorationMinutes: Schema.Number }),
  persisted: Schema.Boolean,
  reviewKey: Schema.String,
  latestKey: Schema.String,
  headMoved: Schema.Boolean,
  blockers: Schema.Array(Schema.String),
});

const ReviewOutput = Schema.Struct({
  completed: Schema.Boolean,
  findings: Schema.Array(
    Schema.Struct({
      severity: Schema.Literals(["blocking", "non-blocking", "inconclusive"]),
      category: Schema.Literals([...REVIEW_CATEGORIES]),
      requirement: Schema.String,
      file: Schema.String,
      line: Schema.optional(Schema.NullOr(Schema.Number)),
      evidence: Schema.Array(Schema.String),
      defect: Schema.String,
      correction: Schema.String,
    }),
  ),
  requirements: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      status: Schema.Literals(["verified", "partially-verified", "unverified", "contradicted"]),
      evidence: Schema.Array(Schema.String),
      note: Schema.String,
    }),
  ),
  unresolvedObligations: Schema.Array(Schema.String),
  summary: Schema.String,
  limitations: Schema.Array(Schema.String),
});

// ---------------------------------------------------------------------------
// Small helpers.
// ---------------------------------------------------------------------------

function io<A>(fn: (signal: AbortSignal) => Promise<A>) {
  return Effect.tryPromise({ try: fn, catch: (error: unknown) => String(error) });
}

function numberInRange(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.floor(value)))
    : fallback;
}

function prUrl(repository: string, number: number): string {
  return `https://github.com/${repository}/pull/${number}`;
}

interface ReviewPlan {
  maxMinutes: number;
  explorationMinutes: number;
  runtimeMode: string;
  agentTimeout: string;
  require: string[];
  providers?: string[];
  includeMergeRef: boolean;
  protectionPolicy: "enforced" | "none" | undefined;
  reviewsPolicy: boolean | undefined;
  maxSources: number;
  maxCharsPerSource: number;
}

function planOf(payload: any): ReviewPlan {
  const explorationMinutes = numberInRange(payload.budgets?.explorationMinutes, 25, 1, 120);
  return {
    maxMinutes: numberInRange(payload.budgets?.maxMinutes, 45, 5, 240),
    explorationMinutes,
    // In this installed build, shell calls in workflow threads only execute
    // under full-access; plan mode plus the read-only brief is the read-only
    // contract for the analysis itself.
    runtimeMode: payload.agent?.runtimeMode ?? "full-access",
    agentTimeout: payload.agent?.timeout ?? `${explorationMinutes} minutes`,
    require: Array.isArray(payload.verification?.require) ? payload.verification.require.map(String) : [],
    providers: Array.isArray(payload.verification?.providers) ? payload.verification.providers : undefined,
    includeMergeRef: payload.verification?.includeMergeRef !== false,
    protectionPolicy: payload.verification?.branchProtection,
    reviewsPolicy: payload.verification?.reviewsRequired,
    maxSources: numberInRange(payload.docs?.maxSources, 8, 1, 30),
    maxCharsPerSource: numberInRange(payload.docs?.maxCharsPerSource, 6_000, 500, 40_000),
  };
}

const EMPTY_SNAPSHOT = {
  repository: "",
  pullRequest: 0,
  head: "",
  base: "",
  baseBranch: "",
  issueRefs: [] as number[],
  issueRevision: "",
  requirementsFingerprint: "",
  reviewedAt: "",
};

const EMPTY_CI = { state: "unknown" as const, head: "", evidence: "missing" as const, checks: [] as unknown[] };

/**
 * A typed, complete result. Transport fields exist for the caller; the durable
 * record is written only after revalidation.
 */
function makeResult(payload: any, input: Record<string, unknown>): any {
  const snapshot = (input.snapshot as any) ?? {
    ...EMPTY_SNAPSHOT,
    repository: payload.repository,
    pullRequest: payload.pullRequest,
  };
  return {
    repository: payload.repository,
    pullRequest: payload.pullRequest,
    url: prUrl(payload.repository, payload.pullRequest),
    outcome: "blocked",
    approved: false,
    completed: false,
    snapshot,
    findings: [],
    verifiedRequirements: [],
    unresolvedObligations: [],
    ciPassing: false,
    ci: EMPTY_CI,
    sources: [],
    models: [],
    limitations: [],
    summary: "",
    nextAction: nextActionOf("blocked"),
    exploredAt: "",
    elapsedMs: 0,
    budget: { maxMinutes: 45, explorationMinutes: 25 },
    persisted: false,
    reviewKey: "",
    latestKey: "",
    headMoved: false,
    blockers: [],
    ...input,
  };
}

// ---------------------------------------------------------------------------
// Repository reads (all inside steps).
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
    "url,state,isDraft,isCrossRepository,headRefName,headRefOid,baseRefName,title,body,mergeStateStatus,mergeable,reviewDecision,closingIssuesReferences",
  ]);
  if (!result.ok) return { ok: false, error: result.stderr || result.stdout || "gh pr view failed" };
  try {
    const pr = JSON.parse(result.stdout) as PullRequestData;
    return { ok: true, pr };
  } catch {
    return { ok: false, error: "gh pr view returned invalid JSON" };
  }
}

interface IssueData {
  number: number;
  title: string;
  body: string;
  state: string;
  url: string;
  updatedAt: string;
  criteria: string[];
  readable: boolean;
}

function unreadableIssue(repository: string, number: number): IssueData {
  return {
    number,
    title: "",
    body: "",
    state: "UNKNOWN",
    url: `https://github.com/${repository}/issues/${number}`,
    updatedAt: "",
    criteria: [],
    readable: false,
  };
}

/**
 * The original requirements of every associated issue. Bounded in count and in
 * body size: the reviewer reads the rest from the repository when it matters.
 * An unreadable issue is recorded as unreadable instead of silently skipped.
 */
async function readIssues(repository: string, numbers: number[]): Promise<IssueData[]> {
  const issues: IssueData[] = [];
  for (const number of numbers.slice(0, 12)) {
    const result = await gh([
      "issue",
      "view",
      String(number),
      "--repo",
      repository,
      "--json",
      "number,title,body,state,url,updatedAt",
    ]);
    let raw: any = null;
    if (result.ok) {
      try {
        raw = JSON.parse(result.stdout);
      } catch {
        raw = null;
      }
    }
    if (!raw) {
      issues.push(unreadableIssue(repository, number));
      continue;
    }
    const body = String(raw.body ?? "");
    issues.push({
      number,
      title: String(raw.title ?? ""),
      body: body.slice(0, 3_000),
      state: String(raw.state ?? "UNKNOWN"),
      url: String(raw.url ?? ""),
      updatedAt: String(raw.updatedAt ?? ""),
      criteria: extractRequirements(body).acceptanceCriteria,
      readable: true,
    });
  }
  return issues;
}

interface CheckoutFacts {
  ok: boolean;
  path: string;
  mainPath: string;
  created: boolean;
  head: string;
  detail: string;
}

/**
 * A detached checkout of the exact PR head. It is observation infrastructure:
 * no branch is created or moved. The worktree is removed again at the end only
 * when this run created it; an adopted checkout is never deleted, because a
 * workflow cannot prove it owns a directory it did not create.
 */
async function checkoutHead(input: {
  project: string;
  repository: string;
  number: number;
  head: string;
  headRefName: string;
  baseBranch: string;
}): Promise<CheckoutFacts> {
  const mainPath = await mainWorktree(input.project);
  const pull = await git(mainPath, ["fetch", "origin", `pull/${input.number}/head`]);
  const present = await git(mainPath, ["cat-file", "-e", `${input.head}^{commit}`]);
  if (!present.ok) {
    const branch = await git(mainPath, ["fetch", "origin", input.headRefName]);
    const stillMissing = await git(mainPath, ["cat-file", "-e", `${input.head}^{commit}`]);
    if (!stillMissing.ok) {
      return {
        ok: false,
        path: "",
        mainPath,
        created: false,
        head: input.head,
        detail: `could not fetch the reviewed head (${pull.stderr || branch.stderr || "unknown"})`,
      };
    }
  }
  await git(mainPath, ["fetch", "origin", input.baseBranch]);

  const base = join(dirname(mainPath), `${basename(mainPath)}-review-${input.number}`);
  const candidates = [base, `${base}-${input.head.slice(0, 12)}`];
  for (const path of candidates) {
    if (!existsSync(path)) {
      const add = await git(mainPath, ["worktree", "add", "--detach", path, input.head]);
      return add.ok
        ? { ok: true, path, mainPath, created: true, head: input.head, detail: "created" }
        : {
            ok: false,
            path,
            mainPath,
            created: false,
            head: input.head,
            detail: `worktree creation failed: ${add.stderr}`,
          };
    }
    const head = await git(path, ["rev-parse", "HEAD"]);
    const status = await git(path, ["status", "--porcelain"]);
    if (head.ok && head.stdout.trim() === input.head && status.ok && !status.stdout.trim()) {
      return { ok: true, path, mainPath, created: false, head: input.head, detail: "adopted" };
    }
  }
  return {
    ok: false,
    path: base,
    mainPath,
    created: false,
    head: input.head,
    detail: "the review worktree path is occupied by a different or dirty checkout",
  };
}

/** The base tip as this checkout sees it, used only when GitHub is unreachable. */
async function localBaseSha(worktree: string, branch: string): Promise<string> {
  const remote = await git(worktree, ["rev-parse", "--verify", `origin/${branch}`]);
  if (remote.ok) return remote.stdout.trim();
  const local = await git(worktree, ["rev-parse", "--verify", branch]);
  return local.ok ? local.stdout.trim() : "";
}

/** The base branch tip GitHub currently reports; the authority for freshness. */
async function remoteBaseSha(repository: string, branch: string): Promise<string> {
  const result = await gh(["api", `repos/${repository}/git/ref/heads/${branch}`]);
  if (!result.ok) return "";
  try {
    return String((JSON.parse(result.stdout) as { object?: { sha?: string } }).object?.sha ?? "");
  } catch {
    return "";
  }
}

interface DocSource {
  ref: string;
  excerpt: string;
}

async function readDocs(input: {
  worktree: string;
  title: string;
  body: string;
  conventions: any;
  maxSources: number;
  maxCharsPerSource: number;
}): Promise<DocSource[]> {
  const listed = await git(input.worktree, ["ls-files", "-z"]);
  const paths = listed.stdout.split("\u0000").filter(Boolean);
  const selected = selectRelevantPaths({
    paths,
    title: input.title,
    body: input.body,
    conventions: input.conventions,
    limit: input.maxSources,
  });
  const docs: DocSource[] = [];
  let chars = 0;
  for (const path of selected) {
    let text = "";
    try {
      text = await readFile(join(input.worktree, path), "utf8");
    } catch {
      continue;
    }
    const excerpt = text.slice(0, input.maxCharsPerSource);
    // A step result must stay encodable and reasonably small; the reviewer can
    // read any remaining source from the checkout.
    if (chars + excerpt.length > 12_000) break;
    chars += excerpt.length;
    docs.push({ ref: path, excerpt });
  }
  return docs;
}

async function registerProject(path: string, label: string): Promise<{ registered: boolean; detail: string }> {
  const candidates = [
    process.env.T3_BIN,
    join(homedir(), ".t3", "bin", "t3"),
    "/opt/homebrew/bin/t3",
    "/usr/local/bin/t3",
  ];
  const bin = candidates.find((candidate) => candidate && existsSync(candidate));
  if (!bin) return { registered: false, detail: "t3 CLI not found" };
  const result = await execAsync(bin, ["project", "add", "--title", label, path], { timeout: 90_000 });
  const registered = result.ok || /already|exist/i.test(`${result.stderr} ${result.stdout}`);
  return {
    registered,
    detail: registered ? "registered or already present" : (result.stderr || result.stdout).slice(0, 500),
  };
}

async function removeReviewWorktree(input: {
  mainPath: string;
  path: string;
  created: boolean;
}): Promise<{ removed: boolean; detail: string }> {
  if (!input.created || !input.path) return { removed: false, detail: "not-created-by-this-run" };
  const status = await git(input.path, ["status", "--porcelain"]);
  if (!status.ok) return { removed: false, detail: "worktree unreadable" };
  if (status.stdout.trim()) return { removed: false, detail: "worktree was modified during the review" };
  const remove = await git(input.mainPath, ["worktree", "remove", input.path]);
  return { removed: remove.ok, detail: remove.ok ? "removed" : remove.stderr.slice(0, 300) };
}

// ---------------------------------------------------------------------------
// Brief.
// ---------------------------------------------------------------------------

function section(title: string, body: string): string {
  return body ? [`## ${title}`, body].join("\n") : "";
}

function briefOf(input: {
  repository: string;
  number: number;
  pr: PullRequestData;
  head: string;
  base: string;
  baseBranch: string;
  worktree: string;
  requirements: CanonicalRequirement[];
  issues: IssueData[];
  docs: DocSource[];
  files: string[];
  patch: string;
  truncated: boolean;
  ci: { state: string; head: string; evidence: string; checks: unknown[] };
  ciSource: string;
  assessment: any | null;
  implementationReport: any | null;
}): string {
  return [
    "You are the INDEPENDENT REVIEW of an existing pull request. You are a fresh, read-only session.",
    "You did not write this change and you do not trust the implementer's report. Your job is to decide, from evidence in the repository and the pull request, whether the change actually satisfies the original requirements and preserves the project's architectural and behavioural guarantees.",
    "WORK READ-ONLY: do not edit, create or delete files, do not commit, push or check out anything, do not run the target project's test suite, build, lint or typecheck locally, and do not change GitHub state (no labels, comments, reviews, closures or merges). Read-only shell and file reads are expected.",
    "",
    `Repository: ${input.repository}`,
    `Pull request: #${input.number} — ${input.pr.title}`,
    `Reviewed head: ${input.head}`,
    `Base: ${input.baseBranch} @ ${input.base || "(unknown)"}`,
    `State: ${input.pr.state}; draft: ${input.pr.isDraft}; mergeable: ${input.pr.mergeable}; merge state: ${input.pr.mergeStateStatus}`,
    `Exact checkout of the reviewed head: ${input.worktree}`,
    "Read code, tests and documentation from that checkout only: it is the commit under review. Do not review any other branch, worktree or the caller's working copy.",
    "",
    section("Pull-request description", String(input.pr.body ?? "").slice(0, 6_000) || "(empty)"),
    "",
    section(
      "Original requirements (authoritative ids)",
      [
        ...input.requirements.map((entry) => `- ${entry.id}: ${entry.requirement}`),
        input.requirements.length === 0
          ? "- No structured requirement was supplied. Derive the promised behaviour from the issue references and the pull-request description, and say explicitly that the original requirements were not available as structured criteria."
          : "",
      ]
        .filter(Boolean)
        .join("\n"),
    ),
    "",
    section(
      "Associated issues",
      input.issues
        .map((issue) =>
          [
            `### #${issue.number} ${issue.title} [${issue.state}]`,
            issue.readable ? String(issue.body ?? "").slice(0, 5_000) : "(the issue could not be read)",
            issue.criteria.length
              ? `Acceptance criteria:\n${issue.criteria.map((line) => `- ${line}`).join("\n")}`
              : "",
          ]
            .filter(Boolean)
            .join("\n"),
        )
        .join("\n\n") || "(no associated issue)",
    ),
    "",
    section(
      "Repository instructions and decisions",
      input.docs.map((doc) => `### ${doc.ref}\n${doc.excerpt}`).join("\n\n") || "(none selected)",
    ),
    "",
    section(
      "Changed files",
      `${input.files.length} file(s):\n${input.files.slice(0, 400).join("\n")}`,
    ),
    "",
    section(
      "Diff against the base",
      input.patch || "(the diff could not be read; inspect the checkout yourself and say so)",
    ),
    input.truncated ? "(the diff excerpt above was truncated; read the remaining files in the checkout)" : "",
    "",
    section(
      "CI evidence",
      [
        `State: ${input.ci.state}; evidence: ${input.ci.evidence}; observed for: ${input.ci.head || "(unknown)"}; source: ${input.ciSource}`,
        input.ci.head && input.ci.head !== input.head
          ? "This observation does not belong to the reviewed head. Treat CI as unverified for this commit."
          : "",
        `Checks: ${(input.ci.checks ?? []).length === 0 ? "(none reported)" : `${(input.ci.checks ?? []).length} reported`}`,
        "Green CI is necessary evidence, never proof. A passing pipeline does not show that a requirement is met, that a test is non-vacuous, or that architecture was preserved.",
      ]
        .filter(Boolean)
        .join("\n"),
    ),
    "",
    input.assessment
      ? section(
          "Supplied assessment (supporting evidence only, never a requirement)",
          JSON.stringify(input.assessment, null, 2).slice(0, 4_000),
        )
      : "",
    input.implementationReport
      ? section(
          "Implementer's report (claims, not verification)",
          JSON.stringify(input.implementationReport, null, 2).slice(0, 6_000),
        )
      : "",
    "",
    "## What to examine",
    "- Requirement satisfaction: for every requirement id above, does the change actually deliver it, including the negative cases the requirement promises?",
    "- Behavioural correctness: read the changed production code and the call sites. Look for wrong conditions, inverted checks, swallowed errors, unhandled paths, data loss and off-by-one or boundary defects.",
    "- Architectural consistency: does the change follow the repository's own structure, ownership, naming, module boundaries and documented decisions (AGENTS.md, GLOSSARY.md, docs/adr)?",
    "- Regression risk: what existing behaviour, contract or public interface could this break? Name the call site or test.",
    "- Security and privacy: authorization, authentication, input validation, secret handling, injection, unsafe defaults, logging of sensitive data.",
    "- Test adequacy: does each new or changed test fail for the right reason without the change, and assert the requirement rather than the implementation detail? A test that passes with and without the change proves nothing.",
    "- Unauthorized test weakening: removed, skipped, renamed to hide, loosened assertions, mocked-away behaviour, or an expected value changed to match incorrect behaviour.",
    "- Scope drift: unrelated behaviour changes, drive-by refactors, speculative abstractions, product decisions the requirements never authorized, or work the referenced issues do not ask for.",
    "- Documentation obligations: when documented behaviour changed, was the canonical documentation updated in the same change?",
    "- Compatibility with existing contracts: versioned interfaces, schema shape, migration safety, backwards compatibility for existing callers.",
    "",
    "## Rules",
    "- Evidence first. Every finding needs a concrete observation: a quoted path and line, a test name, a CI check identity or a command output. Style preferences, hypothetical concerns and unrelated improvements are not findings.",
    "- Classify severity as blocking, non-blocking or inconclusive. `blocking` means the change must not be merged as it is. `non-blocking` is a real, minor observation worth recording. `inconclusive` is a concern you could not substantiate: use it instead of inflating an unsupported claim.",
    "- Use exactly these categories: requirements, behaviour, architecture, regression, security, tests, test-weakening, scope, documentation, compatibility.",
    "- State the requirement or invariant each finding threatens, in the requirement's own words, and give an actionable correction: what to do instead.",
    "- Do not block on style, formatting, naming taste, hypothetical future problems, or improvements the issues never asked for.",
    "- Do not treat the implementer's confidence, a green pipeline, a merged sibling pull request or the implementer's own documentation as verification.",
    "- Return exactly one verdict per requirement id above, with the same id. Never invent an id and never rename a requirement. Use verified only with concrete evidence; partially-verified, unverified and contradicted otherwise.",
    "- Set completed to true only if you inspected the diff and every requirement and finished the review. Set it to false if you stopped early or could not obtain evidence. An honest false is required; it is not a failure.",
    "- `unresolvedObligations` lists work the requirements imply that the change does not contain and that no finding covers, such as missing documentation, a missing migration or an unaddressed acceptance criterion.",
    "- Return findings in report order, most consequential first.",
    "",
    "Return: completed, findings, requirements, unresolvedObligations, summary, limitations.",
  ]
    .filter(Boolean)
    .join("\n");
}

// ---------------------------------------------------------------------------
// Workflow.
// ---------------------------------------------------------------------------

export const prReviewWorkflow = workflow(
  "pr-review",
  {
    version: 1,
    payload: Payload,
    returns: ResultSchema,
  },
  Effect.fn(function* (payload) {
    const plan = planOf(payload);
    yield* title(`Review PR #${payload.pullRequest}: ${payload.repository}`);
    yield* tags(["pr-review"]);
    yield* subject(prUrl(payload.repository, payload.pullRequest));

    const resolved = yield* step("models", {
      returns: Schema.Struct({ review: Model }),
    }, Effect.try({
      try: () => resolveWorkflowModels({ workflow: "pr-review", overrides: payload.models }),
      catch: (error) => String(error),
    }));

    const clock = yield* step("clock-0", {
      returns: Schema.Struct({ startedAt: Schema.String, startedAtMs: Schema.Number }),
    }, Effect.sync(() => {
      const nowMs = Date.now();
      return { startedAt: new Date(nowMs).toISOString(), startedAtMs: nowMs };
    }));

    const context = yield* step("context", {
      returns: Schema.Struct({
        ok: Schema.Boolean,
        error: Schema.optional(Schema.String),
        pr: Schema.optional(
          Schema.Struct({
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
            closingIssuesReferences: Schema.Array(Schema.Struct({ number: Schema.Number })),
          }),
        ),
        baseSha: Schema.String,
        issueRefs: Schema.Array(Schema.Number),
        issues: Schema.Array(
          Schema.Struct({
            number: Schema.Number,
            title: Schema.String,
            body: Schema.String,
            state: Schema.String,
            url: Schema.String,
            updatedAt: Schema.String,
            criteria: Schema.Array(Schema.String),
            readable: Schema.Boolean,
          }),
        ),
        issueRevision: Schema.String,
        requirements: Schema.Array(
          Schema.Struct({
            id: Schema.String,
            requirement: Schema.String,
            origin: Schema.Literals(["objective", "criteria", "issue"]),
            issue: Schema.NullOr(Schema.Number),
          }),
        ),
        requirementsFingerprint: Schema.String,
        reviewedAt: Schema.String,
        worktree: Schema.Struct({
          ok: Schema.Boolean,
          path: Schema.String,
          mainPath: Schema.String,
          created: Schema.Boolean,
          head: Schema.String,
          detail: Schema.String,
        }),
        files: Schema.Array(Schema.String),
        patch: Schema.String,
        truncated: Schema.Boolean,
        docs: Schema.Array(Schema.Struct({ ref: Schema.String, excerpt: Schema.String })),
        ci: CiObservation,
        ciSource: Schema.String,
        ciNotes: Schema.Array(Schema.String),
      }),
    }, io(async (signal) => {
      const read = await readPr(payload.repository, payload.pullRequest);
      if (!read.ok || !read.pr) {
        return {
          ok: false,
          error: read.ok ? "pull request unreadable" : read.error,
          baseSha: "",
          issueRefs: [],
          issues: [],
          issueRevision: "",
          requirements: [],
          requirementsFingerprint: "",
          reviewedAt: "",
          worktree: { ok: false, path: "", mainPath: payload.project, created: false, head: "", detail: "not attempted" },
          files: [],
          patch: "",
          truncated: false,
          docs: [],
          ci: EMPTY_CI,
          ciSource: "none",
          ciNotes: [],
        };
      }
      const pr = read.pr;
      const checkout = await checkoutHead({
        project: payload.project,
        repository: payload.repository,
        number: payload.pullRequest,
        head: pr.headRefOid,
        headRefName: pr.headRefName,
        baseBranch: pr.baseRefName,
      });
      const baseSha =
        (await remoteBaseSha(payload.repository, pr.baseRefName)) ||
        (await localBaseSha(checkout.ok ? checkout.path : checkout.mainPath, pr.baseRefName));
      const diff = checkout.ok
        ? await prDiff(checkout.path, pr.baseRefName)
        : { head: pr.headRefOid, headMoved: false, files: [] as string[], patch: "", truncated: false, fingerprint: "", dirty: false };

      const issueRefs = issueRefsFrom({
        closing: (pr.closingIssuesReferences ?? []).map((entry) => entry.number),
        explicit: payload.issues?.map(Number) ?? [],
      });
      const issues = await readIssues(payload.repository, issueRefs);
      const requirements = requirementsFrom({
        objective: payload.objective,
        acceptanceCriteria: payload.acceptanceCriteria,
        issues: issues.map((issue) => ({ number: issue.number, criteria: issue.criteria })),
      });
      const issueRevision = issueRevisionOf(
        issues.map((issue) => ({ number: issue.number, updatedAt: issue.updatedAt })),
      );
      const requirementsFingerprint = requirementsFingerprintOf({
        objective: payload.objective,
        acceptanceCriteria: payload.acceptanceCriteria,
        issueRefs,
      });

      const docs = checkout.ok
        ? await readDocs({
            worktree: checkout.path,
            title: pr.title,
            body: pr.body,
            conventions: payload.docs,
            maxSources: plan.maxSources,
            maxCharsPerSource: plan.maxCharsPerSource,
          })
        : [];

      const supplied = suppliedCiUsable({ supplied: payload.ciObservation, head: pr.headRefOid });
      let ci: any;
      let ciSource: string;
      const ciNotes: string[] = [];
      if (supplied.usable) {
        const observation = payload.ciObservation!;
        ci = {
          state: observation.state,
          head: observation.head,
          evidence: observation.evidence,
          checks: observation.checks ?? [],
          ...(observation.observedAt ? { observedAt: observation.observedAt } : {}),
          ...(observation.authority ? { authority: observation.authority } : {}),
          ...(observation.requirements ? { requirements: observation.requirements } : {}),
        };
        ciSource = "supplied";
      } else {
        if (payload.ciObservation) {
          ciNotes.push(`supplied CI observation not reused: ${supplied.reason}`);
        }
        const observed = await observe({
          repository: payload.repository,
          number: payload.pullRequest,
          sha: pr.headRefOid,
          base: pr.baseRefName,
          required: plan.require,
          providers: plan.providers,
          includeMergeRef: plan.includeMergeRef,
          protectionPolicy: plan.protectionPolicy,
          reviewsPolicy: plan.reviewsPolicy,
          deadlineMs: 0,
          timeoutMinutes: Math.max(1, Math.min(10, plan.explorationMinutes)),
          signal,
        });
        ci = {
          state: observed.observation.state,
          head: observed.observation.head,
          evidence: observed.observation.evidence,
          checks: observed.observation.checks,
          observedAt: observed.observation.observedAt,
          authority: observed.observation.authority,
          requirements: observed.observation.requirements,
        };
        ciSource = "observed";
        if (!observed.observation.apiOk) ciNotes.push("the GitHub status endpoints could not be read");
        ciNotes.push(
          ...observed.observation.authority.missing.map((name) => `expected check not observed: ${name}`),
        );
      }

      return {
        ok: true,
        pr,
        baseSha,
        issueRefs,
        issues,
        issueRevision,
        requirements,
        requirementsFingerprint,
        reviewedAt: new Date().toISOString(),
        worktree: checkout,
        files: diff.files,
        patch: diff.patch.slice(0, 12_000),
        truncated: diff.truncated || diff.patch.length > 12_000,
        docs,
        ci,
        ciSource,
        ciNotes,
      };
    }));

    const budget = { maxMinutes: plan.maxMinutes, explorationMinutes: plan.explorationMinutes };

    if (!context.ok || !context.pr) {
      const reason = context.error ?? "pull request unreadable";
      return makeResult(payload, {
        outcome: "blocked",
        blockers: [`pr-unreadable: ${reason}`],
        summary: `The pull request could not be read: ${reason}`,
        limitations: [reason],
        nextAction: "Repair GitHub access or the pull-request number and run the review again.",
        exploredAt: clock.startedAt,
        budget,
      });
    }

    const pr = context.pr;
    const snapshot = {
      repository: payload.repository,
      pullRequest: payload.pullRequest,
      head: pr.headRefOid,
      base: context.baseSha,
      baseBranch: pr.baseRefName,
      issueRefs: context.issueRefs,
      issueRevision: context.issueRevision,
      requirementsFingerprint: context.requirementsFingerprint,
      reviewedAt: context.reviewedAt,
    };
    const canonical: CanonicalRequirement[] = context.requirements.map((entry) => ({
      id: entry.id,
      requirement: entry.requirement,
      origin: entry.origin,
      issue: entry.issue ?? null,
    }));
    const ci = context.ci;
    const ciForHead = Boolean(ci.head) && ci.head === snapshot.head;
    const ciPassing = ciForHead && ci.state === "passing" && ci.evidence !== "missing";

    const limitations: string[] = [];
    const sources = context.docs.map((doc) => doc.ref);
    sources.push(...context.issues.filter((issue) => issue.readable).map((issue) => issue.url));
    limitations.push(...context.ciNotes);
    if (!ciForHead) {
      limitations.push(
        `CI evidence was not available for the reviewed head ${snapshot.head.slice(0, 12)}; a passing pipeline on this commit is part of the approval contract, so approval is impossible.`,
      );
    } else if (ci.state === "none") {
      limitations.push(
        "No CI check was configured or observed for the reviewed head; a passing pipeline is part of the approval contract, so this cannot approve.",
      );
    } else if (ci.state === "pending") {
      limitations.push(
        "CI was still pending for the reviewed head. The review observes once and never polls; review again once the checks settle.",
      );
    } else if (ci.state === "failing") {
      limitations.push("CI was failing for the reviewed head; green CI is necessary evidence and it is missing.");
    } else if (ci.state === "unknown" || ci.evidence === "missing") {
      limitations.push(
        `CI state for the reviewed head was ${ci.state} with ${ci.evidence} evidence; that is not passing evidence.`,
      );
    }
    const unreadableIssues = context.issues.filter((issue) => !issue.readable).map((issue) => issue.number);
    if (unreadableIssues.length > 0) {
      limitations.push(`Issue(s) could not be read: ${unreadableIssues.map((number) => `#${number}`).join(", ")}.`);
    }
    if (pr.isDraft) limitations.push("The pull request was a draft at review time.");
    if (pr.isCrossRepository) limitations.push("The pull request comes from a fork; the checkout used the pull ref.");
    if (pr.state !== "OPEN") limitations.push(`The pull request state was ${pr.state} at review time.`);
    if (payload.expectedHead && payload.expectedHead !== pr.headRefOid) {
      yield* step("cleanup-expected-head", {
        returns: Schema.Struct({ removed: Schema.Boolean, detail: Schema.String }),
      }, io(() =>
        removeReviewWorktree({
          mainPath: context.worktree.mainPath,
          path: context.worktree.path,
          created: context.worktree.created,
        }),
      ));
      return makeResult(payload, {
        outcome: "blocked",
        snapshot,
        blockers: [
          `expected-head-mismatch:${String(payload.expectedHead).slice(0, 12)}`,
          `current-head:${pr.headRefOid.slice(0, 12)}`,
        ],
        summary: `The pull request head is ${pr.headRefOid.slice(0, 12)}, not the expected ${String(payload.expectedHead).slice(0, 12)}.`,
        limitations,
        exploredAt: clock.startedAt,
        budget,
        ci,
        ciPassing,
        sources,
        nextAction: "Review the current head explicitly instead of pinning an outdated one.",
      });
    }
    if (!context.worktree.ok) {
      yield* step("cleanup-checkout-failed", {
        returns: Schema.Struct({ removed: Schema.Boolean, detail: Schema.String }),
      }, io(() =>
        removeReviewWorktree({
          mainPath: context.worktree.mainPath,
          path: context.worktree.path,
          created: context.worktree.created,
        }),
      ));
      return makeResult(payload, {
        outcome: "blocked",
        snapshot,
        blockers: [`review-checkout-unavailable: ${context.worktree.detail}`],
        summary: `The reviewed head could not be checked out: ${context.worktree.detail}`,
        limitations,
        exploredAt: clock.startedAt,
        budget,
        ci,
        ciPassing,
        sources,
        nextAction: "Repair the local checkout and run the review again.",
      });
    }

    // Registering the exact-head checkout lets the agent read the reviewed code
    // from a project root. It is a local convenience, not a repository change.
    const registration = yield* step("register-project", {
      returns: Schema.Struct({ registered: Schema.Boolean, detail: Schema.String }),
    }, io(() => registerProject(context.worktree.path, `${payload.repository} PR ${payload.pullRequest} review`)));
    const agentProject = registration.registered ? context.worktree.path : payload.project;
    if (!registration.registered) {
      limitations.push(
        `The exact-head checkout could not be registered as a project (${registration.detail}); the reviewer started on ${payload.project} and must read the checkout at ${context.worktree.path}.`,
      );
    }

    const models: any[] = [];
    const reviewed = yield* agentWithFallback({
      agent,
      name: "review",
      role: "review",
      model: resolved.review,
      options: {
        project: agentProject,
        interactionMode: "plan",
        runtimeMode: plan.runtimeMode,
        timeout: plan.agentTimeout,
        title: `Review PR #${payload.pullRequest} at ${snapshot.head.slice(0, 10)}`,
        returns: ReviewOutput,
        brief: briefOf({
          repository: payload.repository,
          number: payload.pullRequest,
          pr: {
            url: pr.url,
            state: pr.state,
            isDraft: pr.isDraft,
            isCrossRepository: pr.isCrossRepository,
            headRefName: pr.headRefName,
            headRefOid: pr.headRefOid,
            baseRefName: pr.baseRefName,
            title: pr.title,
            body: pr.body,
            mergeStateStatus: pr.mergeStateStatus,
            mergeable: pr.mergeable,
            reviewDecision: pr.reviewDecision,
            closingIssuesReferences: pr.closingIssuesReferences,
          },
          head: snapshot.head,
          base: snapshot.base,
          baseBranch: snapshot.baseBranch,
          worktree: context.worktree.path,
          requirements: canonical,
          issues: context.issues,
          docs: context.docs,
          files: context.files,
          patch: context.patch,
          truncated: context.truncated,
          ci: { state: ci.state, head: ci.head, evidence: ci.evidence, checks: ci.checks },
          ciSource: context.ciSource,
          assessment: payload.assessment ?? null,
          implementationReport: payload.implementationReport ?? null,
        }),
      },
    });
    models.push(...reviewed.attempts);

    const exploredClock = yield* step("clock-1", {
      returns: Schema.Struct({ exploredAt: Schema.String, nowMs: Schema.Number }),
    }, Effect.sync(() => {
      const nowMs = Date.now();
      return { exploredAt: new Date(nowMs).toISOString(), nowMs };
    }));
    const elapsedMs = Math.max(0, exploredClock.nowMs - clock.startedAtMs);
    if (elapsedMs > plan.maxMinutes * 60_000) {
      limitations.push(
        `The review phase used ${Math.round(elapsedMs / 60_000)} minute(s), above the ${plan.maxMinutes}-minute budget.`,
      );
    }

    // Exact-head revalidation. This is the only step that may authorize
    // persistence, and it runs whatever the agent did.
    const revalidated = yield* step("revalidate", {
      returns: Schema.Struct({
        ok: Schema.Boolean,
        error: Schema.optional(Schema.String),
        head: Schema.String,
        base: Schema.String,
        baseBranch: Schema.String,
        issueRevision: Schema.String,
        requirementsFingerprint: Schema.String,
        current: SnapshotSchema,
      }),
    }, io(async () => {
      const read = await readPr(payload.repository, payload.pullRequest);
      if (!read.ok || !read.pr) {
        return {
          ok: false,
          error: read.ok ? "pull request unreadable" : read.error,
          head: snapshot.head,
          base: snapshot.base,
          baseBranch: snapshot.baseBranch,
          issueRevision: snapshot.issueRevision,
          requirementsFingerprint: snapshot.requirementsFingerprint,
          current: snapshot,
        };
      }
      const now = read.pr;
      const baseSha =
        (await remoteBaseSha(payload.repository, now.baseRefName)) ||
        (await localBaseSha(context.worktree.mainPath, now.baseRefName));
      const refs = issueRefsFrom({
        closing: (now.closingIssuesReferences ?? []).map((entry) => entry.number),
        explicit: payload.issues?.map(Number) ?? [],
      });
      const issues = await readIssues(payload.repository, refs);
      const revision = issueRevisionOf(issues.map((issue) => ({ number: issue.number, updatedAt: issue.updatedAt })));
      const fingerprint = requirementsFingerprintOf({
        objective: payload.objective,
        acceptanceCriteria: payload.acceptanceCriteria,
        issueRefs: refs,
      });
      return {
        ok: true,
        head: now.headRefOid,
        base: baseSha,
        baseBranch: now.baseRefName,
        issueRevision: revision,
        requirementsFingerprint: fingerprint,
        current: {
          repository: payload.repository,
          pullRequest: payload.pullRequest,
          head: now.headRefOid,
          base: baseSha,
          baseBranch: now.baseRefName,
          issueRefs: refs,
          issueRevision: revision,
          requirementsFingerprint: fingerprint,
          reviewedAt: new Date().toISOString(),
        },
      };
    }));

    const headMoved = revalidated.ok && String(revalidated.head) !== snapshot.head;
    const validity = revalidated.ok
      ? reviewValidity(snapshot, revalidated.current)
      : { valid: false, reconciliation: "invalid" as const, reasons: [`revalidation-failed:${revalidated.error ?? "unknown"}`] };

    const agentFailed = reviewed.outcome === "failed";
    if (agentFailed) {
      for (const attempt of reviewed.attempts.filter((entry: any) => !entry.used)) {
        limitations.push(
          `Review model ${attempt.instanceId}/${attempt.model} was unavailable: ${attempt.reason ?? reviewed.reason ?? "unknown"}`,
        );
      }
    }
    if (reviewed.fallbackBlocked) limitations.push(`Fallback blocked: ${reviewed.fallbackBlocked.detail}`);

    const reportedFindings = agentFailed ? [] : reviewed.value.findings;
    const findings = findingsFrom(reportedFindings);
    limitations.push(...downgradeNotes(reportedFindings, findings));

    const invented = agentFailed
      ? []
      : inventedRequirementIds(canonical, reviewed.value.requirements);
    if (invented.length > 0) {
      limitations.push(`The review reported verdicts for requirement id(s) the payload never stated: ${invented.join(", ")}.`);
    }
    const requirements = agentFailed
      ? verdictsFrom(canonical, [])
      : verdictsFrom(canonical, reviewed.value.requirements);
    const unresolvedObligations = agentFailed
      ? []
      : (reviewed.value.unresolvedObligations ?? []).map((entry: string) => String(entry)).filter(Boolean);
    if (!agentFailed) {
      for (const note of reviewed.value.limitations ?? []) limitations.push(String(note));
    }

    const doubts = doubtsFor({
      head: snapshot.head,
      ciHead: String(ci.head ?? ""),
      unreadableIssues,
      inventedRequirements: invented,
      unresolvedObligations,
    });
    if (agentFailed) doubts.push("review-agent-failed");
    if (!revalidated.ok) doubts.push("revalidation-failed");
    if (!validity.valid && !headMoved) {
      for (const reason of validity.reasons) doubts.push(`snapshot-${reason}`);
    }
    if (elapsedMs > plan.maxMinutes * 60_000) doubts.push("review-budget-exceeded");

    const decision = deriveReviewOutcome({
      completed: !agentFailed && reviewed.value.completed === true,
      findings,
      requirements,
      ciPassing,
      doubts,
    });

    // The last word: a moved head, a changed base or issue revision, or a failed
    // re-read makes the evidence stale. `finalDecision` decides what may be
    // stored, what may become the latest review, and what can only be reported.
    const headChange = revalidated.ok
      ? blockedForHeadChange({ reviewedHead: snapshot.head, currentHead: revalidated.head })
      : null;
    const final = finalDecision({
      derived: decision,
      headChange,
      revalidated: revalidated.ok,
      validity,
      snapshot,
    });
    const outcome = final.outcome;
    const blockers = final.blockers;
    const shouldPersist = final.persist;
    if (outcome === "blocked") {
      limitations.push(
        headChange
          ? headChange.rationale
          : "The reviewed snapshot could not be re-read after the review; the evidence is not tied to a known commit.",
      );
    } else if (outcome === "inconclusive" && !validity.valid) {
      limitations.push(
        `The reviewed snapshot is no longer exact (${validity.reasons.join(", ")}); the evidence describes the reviewed commit but not the current merge candidate, so it cannot be reused as an approval.`,
      );
    }

    const completed = !agentFailed && reviewed.value.completed === true;
    const blockReason = outcome === "blocked"
      ? headChange
        ? headChange.rationale
        : "The reviewed snapshot could not be re-read after the review; the evidence is not tied to a known commit."
      : "";
    const summary = blockReason
      ? blockReason
      : agentFailed
        ? `The review did not run: ${reviewed.reason ?? "unknown failure"}.`
        : completed
          ? summaryOf({
              repository: payload.repository,
              pullRequest: payload.pullRequest,
              head: snapshot.head,
              outcome,
              findings,
              requirements,
              ciState: ci.state,
            })
          : `The reviewer reported an incomplete review: ${String(reviewed.value.summary ?? "").slice(0, 400)}`;
    if (outcome !== "blocked" && !agentFailed && (reviewed.value.summary ?? "") && decision.outcome === "approved") {
      limitations.push(`Reviewer summary: ${String(reviewed.value.summary).slice(0, 1_000)}`);
    }

    const record = toRecord({
      snapshot,
      outcome,
      completed,
      findings,
      requirements,
      unresolvedObligations,
      ciPassing,
      summary,
    });

    let persisted = false;
    let recordKey = "";
    let latestKey = "";
    if (shouldPersist) {
      const written = yield* step("persist", {
        returns: Schema.Struct({ record: Schema.String, latest: Schema.String }),
      }, Effect.gen(function* () {
        const key = reviewKey(payload.repository, payload.pullRequest, snapshot.head);
        const latest = reviewLatestKey(payload.repository, payload.pullRequest);
        yield* store.entry(key, RecordSchema).set(record);
        // The index names the most recent review of the current candidate. A
        // superseded head keeps its record but must not become "latest".
        if (final.index) {
          yield* store.entry(latest, LatestSchema).set({
            head: snapshot.head,
            outcome: record.outcome,
            reviewedAt: snapshot.reviewedAt,
          });
        }
        return { record: key, latest: final.index ? latest : "" };
      }));
      persisted = true;
      recordKey = written.record;
      latestKey = written.latest;
    } else {
      limitations.push(
        `The review record was not persisted: ${final.reasons.join(", ") || "the snapshot is not exact"}.`,
      );
    }
    if (persisted && !final.index) {
      limitations.push(
        "The stored record is keyed by the reviewed head and was not promoted to the latest index: it does not describe the current merge candidate.",
      );
    }

    yield* step("cleanup", {
      returns: Schema.Struct({ removed: Schema.Boolean, detail: Schema.String }),
    }, io(() =>
      removeReviewWorktree({
        mainPath: context.worktree.mainPath,
        path: context.worktree.path,
        created: context.worktree.created,
      }),
    ));

    return {
      repository: payload.repository,
      pullRequest: payload.pullRequest,
      url: prUrl(payload.repository, payload.pullRequest),
      outcome,
      approved: outcome === "approved" && persisted,
      completed,
      snapshot,
      findings,
      verifiedRequirements: requirements,
      unresolvedObligations,
      ciPassing,
      ci: {
        state: ci.state,
        head: ci.head,
        evidence: ci.evidence,
        checks: ci.checks ?? [],
        ...(ci.observedAt ? { observedAt: ci.observedAt } : {}),
        ...(ci.authority ? { authority: ci.authority } : {}),
        ...(ci.requirements ? { requirements: ci.requirements } : {}),
      },
      sources,
      models,
      limitations: [...new Set(limitations)].slice(0, 40),
      summary,
      nextAction: nextActionOf(outcome),
      exploredAt: exploredClock.exploredAt,
      elapsedMs,
      budget,
      persisted,
      reviewKey: recordKey,
      latestKey,
      headMoved,
      blockers,
    };
  }),
);

export default prReviewWorkflow;
