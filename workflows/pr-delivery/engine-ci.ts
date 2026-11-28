// Provider adapters for pr-delivery. Check observations are normalized from
// GitHub check runs and commit statuses; CircleCI and GitHub Actions only supply
// log retrieval and retry capabilities.

import { existsSync, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { execAsync, gh } from "./engine-git.ts";
import {
  extractFailures,
  extractTests,
  failureId,
  looksInfrastructure,
  parseCircleCiIds,
  redactSecrets,
  type CiAuthority,
  type CiProviderCheck,
  type CiRequirements,
  type FailureEvidence,
  type Observation,
  type TestRecord,
} from "./engine-logic.ts";

export type CiProvider = "github-actions" | "circleci" | "github-status" | "other";

export interface RawStatus {
  context: string;
  state: string;
  description?: string;
  target_url?: string;
  updated_at?: string;
}

export interface RawCheck {
  id?: number;
  name: string;
  status: string;
  conclusion: string | null;
  details_url?: string;
  completed_at?: string;
  started_at?: string;
  app?: { slug?: string; name?: string };
  output?: { title?: string; summary?: string; text?: string };
}

export interface CiFacts {
  ok: boolean;
  state: Observation["state"];
  checks: CiProviderCheck[];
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

export function emptyAuthority(): CiAuthority {
  return { expected: [], observed: [], failed: [], missing: [], providers: [], executed: false, passing: false };
}

export function classifyProvider(name: string, url: string | undefined, appSlug: string | undefined): CiProvider {
  const value = `${name} ${url ?? ""}`.toLowerCase();
  if (value.includes("circleci") || appSlug === "circleci") return "circleci";
  if (appSlug === "github-actions" || /\/actions\/runs\//.test(url ?? "")) return "github-actions";
  if (appSlug) return "other";
  return "github-status";
}

function bucketOfStatus(state: string): CiProviderCheck["bucket"] {
  if (state === "success") return "pass";
  if (state === "failure" || state === "error") return "fail";
  if (state === "pending") return "pending";
  return "unknown";
}

function bucketOfRun(run: RawCheck): CiProviderCheck["bucket"] {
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

export interface NormalizeInput {
  headSha: string;
  runs: RawCheck[];
  statuses: RawStatus[];
  mergeRuns?: RawCheck[];
  mergeStatuses?: RawStatus[];
  merge?: { sha: string; head: string; base: string; currentBase: string } | null;
  required: string[];
  protectionContexts: string[] | null;
  providers?: string[];
  committedAt: number | null;
}

export interface NormalizedChecks {
  checks: CiProviderCheck[];
  authority: CiAuthority;
  state: Observation["state"];
  notes: string[];
  mergeValid: boolean;
}

function withinProviders(provider: CiProvider, providers: string[] | undefined): boolean {
  return !providers || providers.length === 0 || providers.includes(provider);
}

export function normalizeChecks(input: NormalizeInput): NormalizedChecks {
  const notes: string[] = [];
  const staleBefore = input.committedAt === null ? null : input.committedAt - 5 * 60_000;
  const configured = input.required.length > 0 ? input.required : input.protectionContexts ?? [];
  const requiredSet = configured.length > 0 ? new Set(configured) : null;
  const isRequired = (name: string, provider: CiProvider) =>
    requiredSet ? requiredSet.has(name) : provider !== "other";

  const fromStatus = (status: RawStatus, executionCommit: string, viaMerge: boolean): CiProviderCheck => {
    const provider = classifyProvider(status.context, status.target_url, undefined);
    const updated = status.updated_at ? Date.parse(status.updated_at) : NaN;
    return {
      name: status.context,
      bucket: bucketOfStatus(status.state),
      required: isRequired(status.context, provider),
      ...(status.description ? { description: status.description } : {}),
      ...(status.target_url ? { url: status.target_url } : {}),
      ...(staleBefore !== null && Number.isFinite(updated) && updated < staleBefore ? { stale: true } : {}),
      provider,
      executionCommit,
      viaMerge,
    };
  };

  const fromRun = (run: RawCheck, executionCommit: string, viaMerge: boolean): CiProviderCheck => {
    const provider = classifyProvider(run.name, run.details_url, run.app?.slug);
    const updated = run.completed_at ? Date.parse(run.completed_at) : NaN;
    return {
      name: run.name,
      bucket: bucketOfRun(run),
      required: isRequired(run.name, provider),
      ...(run.output?.title ? { description: run.output.title } : {}),
      ...(run.details_url ? { url: run.details_url } : {}),
      ...(staleBefore !== null && Number.isFinite(updated) && updated < staleBefore ? { stale: true } : {}),
      provider,
      executionCommit,
      viaMerge,
      ...(run.id ? { externalId: String(run.id) } : {}),
    };
  };

  const candidates: CiProviderCheck[] = [
    ...input.runs.map((run) => fromRun(run, input.headSha, false)),
    ...input.statuses.map((status) => fromStatus(status, input.headSha, false)),
  ];

  let mergeValid = false;
  if (input.merge) {
    if (input.merge.head !== input.headSha) {
      notes.push("synthetic merge ref does not contain the PR head; merge-ref checks ignored");
    } else {
      mergeValid = true;
      const staleBase = input.merge.base !== input.merge.currentBase;
      if (staleBase) notes.push("synthetic merge ref was built on an older base; its checks are not execution evidence");
      for (const run of input.mergeRuns ?? []) {
        const check = fromRun(run, input.merge.sha, true);
        candidates.push({ ...check, ...(staleBase ? { stale: true } : {}) });
      }
      for (const status of input.mergeStatuses ?? []) {
        const check = fromStatus(status, input.merge.sha, true);
        candidates.push({ ...check, ...(staleBase ? { stale: true } : {}) });
      }
    }
  }

  // Head checks win over synthetic-merge checks with the same name. A required
  // name only needs one successful observation; a failing head observation is
  // never hidden by a passing merge-ref observation.
  const byName = new Map<string, CiProviderCheck>();
  for (const check of candidates) {
    if (!withinProviders(check.provider as CiProvider, input.providers)) continue;
    const current = byName.get(check.name);
    if (!current || (current.viaMerge && !check.viaMerge)) byName.set(check.name, check);
  }
  const checks = [...byName.values()].map((check) =>
    check.stale ? { ...check, bucket: "unknown" as const } : check,
  );

  const expected = configured.length > 0
    ? [...new Set(configured)]
    : checks.map((check) => check.name);
  const observedNames = new Set(checks.map((check) => check.name));
  const missing = expected.filter((name) => !observedNames.has(name));
  const blocking = (check: CiProviderCheck) =>
    check.bucket === "fail" ||
    check.bucket === "cancel" ||
    (check.required && check.bucket !== "pass");
  const failed = checks.filter(blocking).map((check) => check.name);
  const passingExpected = expected.filter((name) => {
    const found = checks.find((check) => check.name === name);
    return found?.bucket === "pass" && !found.stale;
  });
  const authority: CiAuthority = {
    expected,
    observed: [...observedNames],
    failed: [...new Set(failed)],
    missing,
    providers: [...new Set(checks.map((check) => check.provider))].sort(),
    executed:
      expected.length > 0 &&
      missing.length === 0 &&
      failed.length === 0 &&
      passingExpected.length === expected.length,
    passing:
      expected.length > 0 &&
      missing.length === 0 &&
      failed.length === 0 &&
      passingExpected.length === expected.length,
  };

  const requiredChecks = checks.filter((check) => check.required);
  let state: Observation["state"];
  if (checks.length === 0) state = "none";
  else if (requiredChecks.some((check) => check.bucket === "pending")) state = "pending";
  else if (checks.some((check) => check.bucket === "fail" || check.bucket === "cancel")) state = "failing";
  else if (requiredChecks.some((check) => check.bucket === "skip" || check.bucket === "unknown" || check.stale)) {
    state = "unknown";
  } else if (!authority.executed) state = "unknown";
  else if (requiredChecks.every((check) => check.bucket === "pass")) state = "passing";
  else state = "unknown";

  return { checks, authority, state, notes, mergeValid };
}

export async function protectionFacts(
  repository: string,
  base: string,
  policy: "enforced" | "none" | undefined,
  reviewsPolicy: boolean | undefined,
): Promise<{ protection: "enforced" | "none" | "unknown"; contexts: string[] | null; reviewsRequired: boolean | "unknown"; notes: string[] }> {
  const notes: string[] = [];
  const status = await gh(["api", `repos/${repository}/branches/${base}/protection/required_status_checks`]);
  let protection: "enforced" | "none" | "unknown";
  let contexts: string[] | null = null;
  if (status.ok) {
    protection = "enforced";
    try {
      const data = JSON.parse(status.stdout) as { contexts?: string[]; checks?: Array<{ context: string }> };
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
  if (reviewsPolicy !== undefined) reviews = reviewsPolicy;
  else if (protection === "none") reviews = false;
  else if (protection === "unknown") reviews = "unknown";
  else {
    const required = await gh(["api", `repos/${repository}/branches/${base}/protection/required_pull_request_reviews`]);
    reviews = required.ok ? true : required.status === 404 ? false : "unknown";
    if (reviews === "unknown") notes.push("required review policy is unavailable");
  }
  return { protection, contexts, reviewsRequired: reviews, notes };
}

interface CommitMeta {
  committedAt: number | null;
  parents: string[];
}

async function commitMeta(repository: string, sha: string): Promise<CommitMeta> {
  const result = await gh(["api", `repos/${repository}/commits/${sha}`]);
  if (!result.ok) return { committedAt: null, parents: [] };
  try {
    const data = JSON.parse(result.stdout) as {
      commit?: { committer?: { date?: string } };
      parents?: Array<{ sha: string }>;
    };
    return {
      committedAt: data.commit?.committer?.date ? Date.parse(data.commit.committer.date) : null,
      parents: (data.parents ?? []).map((parent) => parent.sha),
    };
  } catch {
    return { committedAt: null, parents: [] };
  }
}

async function baseHead(repository: string, base: string): Promise<string> {
  const result = await gh(["api", `repos/${repository}/git/ref/heads/${base}`]);
  if (!result.ok) return "";
  try {
    return (JSON.parse(result.stdout) as { object?: { sha?: string } }).object?.sha ?? "";
  } catch {
    return "";
  }
}

async function syntheticMergeRef(repository: string, number: number): Promise<string> {
  const result = await gh(["api", `repos/${repository}/git/ref/pull/${number}/merge`]);
  if (!result.ok) return "";
  try {
    return (JSON.parse(result.stdout) as { object?: { sha?: string } }).object?.sha ?? "";
  } catch {
    return "";
  }
}

async function statusesFor(repository: string, sha: string): Promise<{ ok: boolean; statuses: RawStatus[] }> {
  const result = await gh(["api", `repos/${repository}/commits/${sha}/status?per_page=100`]);
  if (!result.ok) return { ok: false, statuses: [] };
  try {
    return { ok: true, statuses: (JSON.parse(result.stdout) as { statuses?: RawStatus[] }).statuses ?? [] };
  } catch {
    return { ok: false, statuses: [] };
  }
}

async function runsFor(repository: string, sha: string): Promise<{ ok: boolean; runs: RawCheck[] }> {
  const result = await gh(["api", `repos/${repository}/commits/${sha}/check-runs?per_page=100`]);
  if (!result.ok) return { ok: false, runs: [] };
  try {
    return { ok: true, runs: (JSON.parse(result.stdout) as { check_runs?: RawCheck[] }).check_runs ?? [] };
  } catch {
    return { ok: false, runs: [] };
  }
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

function actionsIds(url: string | undefined): { runId?: string; jobId?: string } {
  const match = url?.match(/\/actions\/runs\/(\d+)(?:\/job\/(\d+))?/);
  return match ? { runId: match[1], jobId: match[2] } : {};
}

export interface EvidenceResult {
  text: string;
  logRef: string;
  provider: CiProvider;
  supported: boolean;
  detail?: string;
}

async function gatherEvidence(
  check: CiProviderCheck,
  raw: RawCheck | undefined,
  repository: string,
  signal: AbortSignal,
): Promise<EvidenceResult> {
  const parts: string[] = [];
  if (check.description) parts.push(check.description);
  if (raw?.output?.summary) parts.push(raw.output.summary);
  if (raw?.output?.text) parts.push(raw.output.text);
  let logRef = check.url ?? "";
  let supported = Boolean(raw);
  let detail: string | undefined;

  if (check.provider === "circleci") {
    const ids = parseCircleCiIds(check.url, check.description);
    if (ids.runId) {
      logRef = `circleci:run/${ids.runId}`;
      const report = await circleCi(["run", "get", ids.runId, "--failure-report"], signal);
      if (report.ok && report.stdout) parts.push(report.stdout.slice(-12_000));
      else if (report.stderr) detail = report.stderr.slice(0, 300);
      supported = report.ok;
    }
    if (ids.jobId && parts.join("\n").length < 500) {
      const output = await circleCi(["job", "output", "list", ids.jobId], signal);
      if (output.ok && output.stdout) {
        logRef = logRef || `circleci:job/${ids.jobId}`;
        parts.push(output.stdout.slice(-12_000));
        supported = true;
      }
    }
  } else if (check.provider === "github-actions") {
    const ids = actionsIds(check.url);
    if (ids.runId) {
      logRef = `github-actions:run/${ids.runId}`;
      const output = await execAsync("gh", [
        "run", "view", ids.runId, "--repo", repository, "--log-failed",
      ], { timeout: 120_000, signal });
      if (output.ok && output.stdout) {
        parts.push(output.stdout.slice(-12_000));
        supported = true;
      } else {
        detail = output.stderr.slice(0, 300);
        supported = false;
      }
    } else {
      detail = "no GitHub Actions run id in the check URL";
      supported = false;
    }
  } else {
    detail = "provider does not expose detailed logs";
    supported = false;
  }

  return {
    text: redactSecrets(parts.join("\n")).slice(-20_000),
    logRef,
    provider: check.provider as CiProvider,
    supported,
    ...(detail ? { detail } : {}),
  };
}

export async function retryCheck(check: CiProviderCheck, repository: string, signal: AbortSignal): Promise<{ ok: boolean; detail: string }> {
  if (check.provider === "circleci") {
    const ids = parseCircleCiIds(check.url, check.description);
    if (!ids.workflowId) return { ok: false, detail: "no CircleCI workflow id on the check" };
    const result = await circleCi(["workflow", "rerun", ids.workflowId, "--from-failed"], signal);
    return { ok: result.ok, detail: result.ok ? "rerun requested" : result.stderr || result.stdout };
  }
  if (check.provider === "github-actions") {
    const ids = actionsIds(check.url);
    if (!ids.runId) return { ok: false, detail: "no GitHub Actions run id on the check" };
    const result = await execAsync("gh", ["run", "rerun", ids.runId, "--repo", repository, "--failed"], {
      timeout: 120_000,
      signal,
    });
    return { ok: result.ok, detail: result.ok ? "rerun requested" : result.stderr || result.stdout };
  }
  return { ok: false, detail: `provider ${check.provider} does not expose a retry identifier` };
}

export async function readCiConfig(worktree: string): Promise<{ providers: string[]; files: string[] }> {
  if (!worktree) return { providers: [], files: [] };
  const files: string[] = [];
  const providers = new Set<string>();
  if (existsSync(join(worktree, ".circleci", "config.yml"))) {
    files.push(".circleci/config.yml");
    providers.add("circleci");
  }
  const workflows = join(worktree, ".github", "workflows");
  if (existsSync(workflows)) {
    try {
      for (const entry of await readdir(workflows)) {
        if (/\.ya?ml$/.test(entry)) {
          files.push(`.github/workflows/${entry}`);
          providers.add("github-actions");
        }
      }
    } catch {
      // A missing/unreadable workflows folder is not a verification failure.
    }
  }
  return { providers: [...providers], files };
}

export async function inspectCi(input: {
  repository: string;
  number: number;
  sha: string;
  base: string;
  required: string[];
  providers?: string[];
  includeMergeRef: boolean;
  protectionPolicy: "enforced" | "none" | undefined;
  reviewsPolicy: boolean | undefined;
  signal: AbortSignal;
}): Promise<CiFacts> {
  const notes: string[] = [];
  const protection = await protectionFacts(input.repository, input.base, input.protectionPolicy, input.reviewsPolicy);
  notes.push(...protection.notes);

  const [headStatus, headRuns] = await Promise.all([
    statusesFor(input.repository, input.sha),
    runsFor(input.repository, input.sha),
  ]);
  if (!headStatus.ok && !headRuns.ok) {
    return {
      ok: false,
      state: "unknown",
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
  if (!headStatus.ok) notes.push("commit statuses could not be read");
  if (!headRuns.ok) notes.push("check runs could not be read");

  const headMeta = await commitMeta(input.repository, input.sha);
  if (headMeta.committedAt === null) notes.push("commit metadata could not be read; results cannot be proven current");

  let merge: NormalizeInput["merge"] = null;
  let mergeRuns: RawCheck[] = [];
  let mergeStatuses: RawStatus[] = [];
  if (input.includeMergeRef && input.number > 0) {
    const mergeSha = await syntheticMergeRef(input.repository, input.number);
    if (mergeSha) {
      const meta = await commitMeta(input.repository, mergeSha);
      if (meta.parents[1] === input.sha) {
        const currentBase = await baseHead(input.repository, input.base);
        merge = { sha: mergeSha, head: input.sha, base: meta.parents[0] ?? "", currentBase };
        const [mergeStatus, mergeCheckRuns] = await Promise.all([
          statusesFor(input.repository, mergeSha),
          runsFor(input.repository, mergeSha),
        ]);
        if (mergeStatus.ok) mergeStatuses = mergeStatus.statuses;
        if (mergeCheckRuns.ok) mergeRuns = mergeCheckRuns.runs;
      } else {
        notes.push("synthetic merge ref does not have the PR head as its second parent");
      }
    } else {
      notes.push("no synthetic merge ref for this PR");
    }
  }

  const normalized = normalizeChecks({
    headSha: input.sha,
    runs: headRuns.runs,
    statuses: headStatus.statuses,
    mergeRuns,
    mergeStatuses,
    merge,
    required: input.required,
    protectionContexts: protection.contexts,
    providers: input.providers,
    committedAt: headMeta.committedAt,
  });
  notes.push(...normalized.notes);

  const failing = normalized.checks.filter(
    (check) =>
      check.bucket === "fail" ||
      check.bucket === "cancel" ||
      (check.required && check.bucket !== "pass"),
  );
  const failures: FailureEvidence[] = [];
  const tests: TestRecord[] = [];
  let completeLogs = 0;
  let partialLogs = 0;
  for (const check of failing) {
    const raw = check.viaMerge
      ? mergeRuns.find((candidate) => candidate.name === check.name)
      : headRuns.runs.find((candidate) => candidate.name === check.name);
    const evidence = await gatherEvidence(check, raw, input.repository, input.signal);
    const extracted = extractFailures(check.name, evidence.text, parseCircleCiIds(check.url, check.description));
    failures.push(...extracted.map((failure) => ({ ...failure, logRef: evidence.logRef || undefined })));
    const parsed = extractTests(check.name, evidence.text);
    tests.push(...parsed.tests);
    if (evidence.supported && evidence.text.length > 200) completeLogs += 1;
    else if (evidence.text.length > 0) partialLogs += 1;
    if (evidence.detail) notes.push(`${check.name}: ${evidence.detail}`);
  }
  const uniqueTests = [...new Map(tests.map((test) => [test.id, test])).values()];
  const testsComplete =
    uniqueTests.length > 0 &&
    uniqueTests.some((test) => test.status === "fail") &&
    failing.every((check) => !/lint|typecheck|tsc|eslint|build/i.test(`${check.name} ${check.description ?? ""}`)) &&
    completeLogs === failing.length;
  const infrastructure =
    normalized.state === "failing" &&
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
        : partialLogs > 0
          ? "partial"
          : "missing";

  const uniqueFailures = [...new Map(failures.map((failure) => [failureId(failure), failure])).values()];
  return {
    ok: headMeta.committedAt !== null,
    state: normalized.state,
    checks: normalized.checks,
    failures: uniqueFailures,
    tests: uniqueTests,
    testsComplete,
    authority: normalized.authority,
    requirements: { protection: protection.protection, reviewsRequired: protection.reviewsRequired },
    infrastructure,
    evidence,
    notes,
  };
}

export async function observe(input: {
  repository: string;
  number: number;
  sha: string;
  base: string;
  required: string[];
  providers?: string[];
  includeMergeRef: boolean;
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
      state: facts.ok ? facts.state : "unknown",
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
