// Decision logic for pr-delivery (provider-independent verification). Pure and deterministic: no T3, Effect or
// I/O. The v2 workflow keeps CircleCI authority, test-level progress, merge
// requirements and cleanup safety here so they are unit-testable.

import { createHash } from "node:crypto";

export type ObservationState = "passing" | "failing" | "pending" | "none" | "unknown";
export type CheckBucket = "pass" | "fail" | "pending" | "skip" | "cancel" | "unknown";
export type EvidenceQuality = "complete" | "partial" | "missing";
export type FailureKind = "test" | "lint" | "typecheck" | "build" | "config" | "infra" | "unknown";
export type Classification =
  | "baseline"
  | "resolved"
  | "progress"
  | "no-observable-progress"
  | "regression"
  | "inconclusive"
  | "infrastructure-failure"
  | "red-observed";

export interface CheckResult {
  name: string;
  bucket: CheckBucket;
  required: boolean;
  description?: string;
  url?: string;
  stale?: boolean;
  provider?: string;
  viaMerge?: boolean;
}

export interface CiProviderCheck extends CheckResult {
  provider: string;
  executionCommit: string;
  viaMerge: boolean;
  externalId?: string;
}

export interface FailureEvidence {
  check: string;
  kind: FailureKind;
  signature: string;
  message: string;
  runId?: string;
  workflowId?: string;
  jobId?: string;
  logRef?: string;
}

export interface TestRecord {
  id: string;
  name: string;
  status: "pass" | "fail" | "skip";
  file?: string;
}

export interface CiAuthority {
  expected: string[];
  observed: string[];
  failed: string[];
  missing: string[];
  providers: string[];
  executed: boolean;
  passing: boolean;
}

export interface CiRequirements {
  protection: "enforced" | "none" | "unknown";
  reviewsRequired: boolean | "unknown";
}

export interface Observation {
  head: string;
  base: string;
  state: ObservationState;
  checks: CheckResult[];
  failures: FailureEvidence[];
  tests: TestRecord[];
  testsComplete: boolean;
  apiOk: boolean;
  authority: CiAuthority;
  requirements: CiRequirements;
  infrastructure: boolean;
  evidence: EvidenceQuality;
  observedAt: string;
}

export interface ClassificationResult {
  outcome: Classification;
  resolved: string[];
  persisted: string[];
  added: string[];
  regressions: string[];
  reason: string;
}

const ANSI = /\u001b\[[0-9;]*m/g;
/**
 * CI logs prefix every line with `<job>\t<step>\t<timestamp>Z `. Stripping that
 * makes the Node/TAP lines the parser looks for appear at the start of a line
 * again; without it an indented `not ok` is invisible and a real failing test
 * is misreported as an undiscovered one.
 */
export function stripLogPrefix(input: string): string {
  return input
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(ANSI, "")
        .replace(/^[^\t]*\t[^\t]*\t\d{4}-\d{2}-\d{2}T[\d:.]+Z\s?/, "")
        .replace(/^\s*\d{4}-\d{2}-\d{2}T[\d:.]+Z\s?/, ""),
    )
    .join("\n");
}

const ISO_TIME = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g;
const CLOCK = /\b\d+(?:\.\d+)?\s?(?:ms|s|m|sec|secs|seconds|minutes)\b/g;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g;
const LONG_HEX = /\b[0-9a-f]{8,}\b/g;
const POSITION = /(?::\d+){1,3}\b/g;
const ABS_PATH = /(?:\/Users|\/home|\/private|\/tmp|\/var)[^\s:]*/g;

export function normalizeText(input: string, limit = 240): string {
  const text = input
    .replace(ANSI, "")
    .replace(ISO_TIME, "<time>")
    .replace(CLOCK, "<duration>")
    .replace(UUID, "<uuid>")
    .replace(ABS_PATH, "<path>")
    .replace(LONG_HEX, "<hex>")
    .replace(POSITION, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return text.slice(0, Math.max(0, limit));
}

export function normalizeRepository(repository: string): string {
  return repository.trim().toLowerCase().replace(/\.git$/, "");
}

/** Version-independent lock namespace: every workflow version shares one PR lock. */
export function prLockKey(repository: string, number: number): string {
  return `pr-delivery/locks/${normalizeRepository(repository)}#${number}`;
}

export function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

export function failureId(failure: Pick<FailureEvidence, "check" | "kind" | "signature">): string {
  return sha256(
    `${failure.check.toLowerCase()}\n${failure.kind}\n${normalizeText(failure.signature)}`,
  ).slice(0, 16);
}

export function failureIds(observation: Observation): string[] {
  return [...new Set(observation.failures.map(failureId))].sort();
}

export function testId(file: string | undefined, name: string): string {
  const normalized = normalizeText(name, 200);
  return `${file ? normalizeText(file, 120) : ""}::${normalized}`;
}

function requiredChecks(observation: Observation): CheckResult[] {
  return observation.checks.filter((check) => check.required);
}

function byCheck(checks: CheckResult[]): Map<string, CheckBucket> {
  return new Map(checks.map((check) => [check.name, check.bucket]));
}

function checkLevelComparison(
  previous: Observation,
  current: Observation,
): ClassificationResult {
  const empty = { resolved: [], persisted: [], added: [], regressions: [] };
  const previousById = new Map(previous.failures.map((failure) => [failureId(failure), failure]));
  const currentById = new Map(current.failures.map((failure) => [failureId(failure), failure]));
  const previousChecks = byCheck(previous.checks);
  const currentChecks = byCheck(current.checks);
  const shared = [...previousChecks.keys()].filter((name) => currentChecks.has(name));
  if (shared.length === 0) {
    return { outcome: "inconclusive", ...empty, reason: "no comparable checks" };
  }

  const resolved: string[] = [];
  const persisted: string[] = [];
  const added: string[] = [];
  const regressions: string[] = [];
  let unverifiable = false;

  for (const [id, failure] of previousById) {
    if (currentById.has(id)) {
      persisted.push(id);
    } else if (currentChecks.get(failure.check) === "pass") {
      resolved.push(id);
    } else {
      unverifiable = true;
    }
  }
  for (const [id, failure] of currentById) {
    if (previousById.has(id)) continue;
    added.push(id);
    if (previousChecks.get(failure.check) === "pass") regressions.push(id);
  }

  if (regressions.length > 0) {
    return { outcome: "regression", resolved, persisted, added, regressions, reason: "previously passing checks now fail" };
  }
  if (resolved.length > 0 && added.length === 0 && !unverifiable) {
    return { outcome: "progress", resolved, persisted, added, regressions, reason: "previous failures disappeared" };
  }
  if (resolved.length > 0 && (added.length > 0 || unverifiable)) {
    return { outcome: "inconclusive", resolved, persisted, added, regressions, reason: "mixed or incomparable evidence" };
  }
  if (resolved.length === 0 && persisted.length > 0 && !unverifiable) {
    return { outcome: "no-observable-progress", resolved, persisted, added, regressions, reason: "the same failures persist" };
  }
  if (resolved.length === 0 && persisted.length === 0 && added.length > 0) {
    return { outcome: "inconclusive", resolved, persisted, added, regressions, reason: "a different failure set was observed" };
  }
  return { outcome: "inconclusive", resolved, persisted, added, regressions, reason: "evidence cannot be compared" };
}

function testLevelComparison(
  previous: Observation,
  current: Observation,
): ClassificationResult | null {
  if (!previous.testsComplete || !current.testsComplete) return null;
  const previousTests = new Map(previous.tests.map((test) => [test.id, test]));
  const currentTests = new Map(current.tests.map((test) => [test.id, test]));
  const shared = [...previousTests.keys()].filter((id) => currentTests.has(id));
  if (shared.length === 0) return null;

  const previousFails = new Set(previous.tests.filter((test) => test.status === "fail").map((test) => test.id));
  const currentFails = new Set(current.tests.filter((test) => test.status === "fail").map((test) => test.id));
  const currentPass = new Set(current.tests.filter((test) => test.status === "pass").map((test) => test.id));
  const previousPass = new Set(previous.tests.filter((test) => test.status === "pass").map((test) => test.id));

  const resolved = [...previousFails].filter((id) => currentPass.has(id) && !currentFails.has(id));
  const persisted = [...previousFails].filter((id) => currentFails.has(id));
  const regressions = [...currentFails].filter((id) => previousPass.has(id));
  const added = [...currentFails].filter((id) => !previousFails.has(id) && !regressions.includes(id));

  if (regressions.length > 0) {
    return { outcome: "regression", resolved, persisted, added, regressions, reason: "a previously passing test now fails" };
  }
  if (resolved.length > 0 && added.length === 0) {
    return { outcome: "progress", resolved, persisted, added, regressions, reason: `${resolved.length} previously failing test(s) now pass` };
  }
  if (resolved.length === 0 && persisted.length > 0) {
    return { outcome: "no-observable-progress", resolved, persisted, added, regressions, reason: "the same tests still fail" };
  }
  if (resolved.length > 0 && added.length > 0) {
    return { outcome: "inconclusive", resolved, persisted, added, regressions, reason: "tests resolved and new tests failed" };
  }
  return null;
}

export function classifyProgress(
  previous: Observation | undefined,
  current: Observation,
  options: { expectedRedSignature?: string } = {},
): ClassificationResult {
  const empty = { resolved: [], persisted: [], added: [], regressions: [] };
  if (current.state === "infrastructure" || (current.infrastructure && current.state === "failing")) {
    return { outcome: "infrastructure-failure", ...empty, reason: "CI failed for infrastructure reasons" };
  }
  if (current.state === "pending") {
    return { outcome: "inconclusive", ...empty, reason: "CI results are still pending" };
  }
  if (current.state === "none" || current.state === "unknown") {
    return { outcome: "inconclusive", ...empty, reason: `no usable CI evidence (${current.state})` };
  }
  if (current.state === "passing") {
    if (current.failures.length === 0 && current.authority.passing) {
      return { outcome: "resolved", ...empty, reason: "the authoritative CircleCI check passed" };
    }
    return { outcome: "inconclusive", ...empty, reason: "the rollup passes without authoritative execution evidence" };
  }
  if (current.evidence === "missing") {
    return { outcome: "inconclusive", ...empty, reason: "failure evidence could not be retrieved" };
  }
  const expected = options.expectedRedSignature
    ? normalizeText(options.expectedRedSignature)
    : undefined;
  if (expected) {
    const matched = current.failures.filter((failure) =>
      normalizeText(failure.signature).includes(expected),
    );
    if (matched.length > 0) {
      return {
        outcome: "red-observed",
        resolved: [],
        persisted: [],
        added: matched.map(failureId).sort(),
        regressions: [],
        reason: "the expected red regression test failed",
      };
    }
  }
  if (previous === undefined) {
    return { outcome: "baseline", ...empty, reason: "first verified failure observation" };
  }
  if (previous.head === current.head) {
    return { outcome: "inconclusive", ...empty, reason: "the compared observations are the same commit" };
  }

  const testLevel = testLevelComparison(previous, current);
  if (testLevel) return testLevel;
  return checkLevelComparison(previous, current);
}

export function isProgress(outcome: Classification): boolean {
  return outcome === "progress" || outcome === "resolved";
}

export function applyStagnation(
  counter: number,
  outcome: Classification,
  meaningfulChange: boolean,
): number {
  if (isProgress(outcome)) return 0;
  if (outcome === "no-observable-progress" && meaningfulChange) return counter + 1;
  return counter;
}

export function shouldRequestDiagnosis(
  stagnation: number,
  threshold: number,
  episodeDiagnosed: boolean,
): boolean {
  return stagnation >= threshold && !episodeDiagnosed;
}

export interface MergeFacts {
  state: string;
  expectedHead: string;
  head: string;
  validatedHead: string;
  ciState: ObservationState;
  ciApiOk: boolean;
  authority: CiAuthority;
  protection: "enforced" | "none" | "unknown";
  reviewsRequired: boolean | "unknown";
  reviewDecision: string;
  approvalCommit: string | null;
  isDraft: boolean;
  mergeable: string;
  mergeStateStatus: string;
  documentationRequired: boolean;
  documentationAccepted: boolean;
  closingRefsRequired: boolean;
  closingRefsPresent: boolean;
  /** Implementation phase recorded in the PR body, when issue-implement owns it. */
  implementationPhase?: string | null;
}

/**
 * A merge gate that fails closed. Unknown protection, reviews or mergeability
 * are blockers unless the caller supplied an explicit policy stating there is
 * nothing to require.
 */
export function mergeBlockers(facts: MergeFacts): string[] {
  const blockers: string[] = [];
  if (facts.state !== "OPEN") blockers.push(`pull-request-not-open:${facts.state}`);
  if (!facts.expectedHead || facts.head !== facts.expectedHead) blockers.push("head-changed");
  if (facts.validatedHead !== facts.expectedHead) blockers.push("ci-head-mismatch");
  if (!facts.ciApiOk) blockers.push("ci-api-failed");
  if (facts.ciState !== "passing") blockers.push(`ci-${facts.ciState}`);
  if (!facts.authority.executed) blockers.push("ci-not-executed");
  for (const name of facts.authority.missing) blockers.push(`ci-expected-missing:${name}`);
  for (const name of facts.authority.failed) blockers.push(`ci-failed:${name}`);
  if (facts.protection === "unknown") blockers.push("branch-protection-unknown");
  if (facts.reviewsRequired === "unknown") blockers.push("review-requirements-unknown");
  if (facts.reviewsRequired === true && facts.reviewDecision !== "APPROVED") {
    blockers.push("approval-required");
  }
  if (facts.reviewsRequired === true && facts.approvalCommit !== facts.expectedHead) {
    blockers.push("approvals-stale");
  }
  if (facts.reviewDecision === "CHANGES_REQUESTED") blockers.push("changes-requested");
  if (facts.isDraft) blockers.push("pull-request-is-draft");
  if (facts.mergeable !== "MERGEABLE") blockers.push(`mergeability-${facts.mergeable.toLowerCase() || "unknown"}`);
  if (facts.mergeStateStatus !== "CLEAN") {
    blockers.push(`merge-state-${facts.mergeStateStatus.toLowerCase() || "unknown"}`);
  }
  if (facts.documentationRequired && !facts.documentationAccepted) {
    blockers.push("documentation-not-accepted");
  }
  if (facts.closingRefsRequired && !facts.closingRefsPresent) {
    blockers.push("closing-reference-missing");
  }
  // A PR owned by an in-flight issue-implement execution is never eligible,
  // even if someone cleared the draft flag by hand.
  if (facts.implementationPhase && facts.implementationPhase !== "ready") {
    blockers.push(`implementation-incomplete:${facts.implementationPhase}`);
  }
  return [...new Set(blockers)];
}

export function isDocumentationPath(path: string): boolean {
  const lower = path.toLowerCase();
  return (
    lower.startsWith("docs/") ||
    lower === "readme.md" ||
    lower === "glossary.md" ||
    lower.endsWith("/readme.md") ||
    /(^|\/)(adr|adrs)\//.test(lower)
  );
}

const INFRA_PATTERNS = [
  /machine-agent/,
  /task-agent/,
  /no executor/,
  /executor.*(?:not found|unavailable|capacity)/,
  /docker.*(?:daemon|pull|rate limit|unavailable)/,
  /(?:network|connection) (?:error|refused|reset|timed out)/,
  /temporary failure in name resolution/,
  /could not resolve host/,
  /rate limit/,
  /resource class.*(?:unavailable|not available)/,
  /out of memory/,
  /the job was (?:canceled|cancelled)/,
  /received external signal/,
  /spot instance/,
];

export function looksInfrastructure(text: string): boolean {
  const lower = text.toLowerCase();
  return INFRA_PATTERNS.some((pattern) => pattern.test(lower));
}

const SETUP_FAILURE_PATTERNS = [
  /cannot find module/i,
  /cannot find package/i,
  /err_module_not_found/,
  /modulenotfounderror/,
  /no module named/,
  /failed to resolve import/i,
  /cannot resolve/i,
  /syntaxerror/,
  /unexpected token/i,
  /is not a function: .*import/i,
  /does not provide an export named/i,
];

/**
 * A failure that prevented the test body from running at all. A missing module,
 * a broken import or a syntax error is not a behavioral assertion failure: the
 * assertion never executed, so it cannot prove anything about the behavior.
 */
export function looksLikeSetupFailure(text: string): boolean {
  return SETUP_FAILURE_PATTERNS.some((pattern) => pattern.test(text));
}

export interface CircleCiIds {
  workflowId?: string;
  jobId?: string;
  runId?: string;
}

export function parseCircleCiIds(url: string | undefined, description: string | undefined): CircleCiIds {
  const ids: CircleCiIds = {};
  const fromUrl = url?.match(/\/workflow\/([0-9a-f-]{36})\/job\/([0-9a-f-]{36})/i);
  if (fromUrl) {
    ids.workflowId = fromUrl[1];
    ids.jobId = fromUrl[2];
  }
  const fromDescription = description?.match(/circleci run get ([0-9a-f-]{36})/i);
  if (fromDescription) ids.runId = fromDescription[1];
  if (!ids.jobId) {
    const anyJob = url?.match(/\/job\/([0-9a-f-]{36})/i);
    if (anyJob) ids.jobId = anyJob[1];
  }
  return ids;
}

const SECRET_PATTERNS = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bsk-[A-Za-z0-9]{20,}\b/g,
  /\b[A-Za-z0-9_-]{40,}\b/g,
];

export function redactSecrets(text: string): string {
  let redacted = text;
  for (const pattern of SECRET_PATTERNS) redacted = redacted.replace(pattern, "<redacted>");
  return redacted;
}

function kindOf(check: string, text: string): FailureKind {
  const value = `${check} ${text}`.toLowerCase();
  if (looksInfrastructure(value)) return "infra";
  if (/\blint|eslint|prettier|stylelint\b/.test(value)) return "lint";
  if (/\btypecheck|tsc\b|typescript|error ts\d+/i.test(value)) return "typecheck";
  if (/\bbuild|bundle|compile|next build|vite build\b/.test(value)) return "build";
  if (/\btest|vitest|jest|mocha|spec\b|✖|●/.test(value)) return "test";
  if (/\bconfig|yaml|ci\b/.test(value)) return "config";
  return "unknown";
}

const CANDIDATE = [
  /(?:✖|×)\s+(.{3,180})/,
  /●\s+(.{3,180})/,
  /^\s*FAIL\s+(.{3,180})$/i,
  /^\s*(?:Error|AssertionError|TypeError|ReferenceError|RangeError):\s*(.{3,180})$/i,
  // Node's test runner reports a thrown setup error as `error: "<message>"`;
  // without this the only captured failure is the generic tail, which hides
  // whether the test body ever ran.
  /^\s*error:\s*["'](.{3,180})["']?\s*$/i,
  /^\s*error\s+(?:TS\d+|\S+):\s*(.{3,180})$/i,
];

export function extractFailures(
  check: string,
  output: string,
  ids: CircleCiIds = {},
  limit = 8,
): FailureEvidence[] {
  const text = redactSecrets(stripLogPrefix(output));
  const evidence: FailureEvidence[] = [];
  const seen = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    for (const pattern of CANDIDATE) {
      const match = line.match(pattern);
      if (!match) continue;
      const message = (match[1] ?? "").trim();
      const signature = normalizeText(message);
      if (!signature || seen.has(signature)) break;
      seen.add(signature);
      evidence.push({
        check,
        kind: kindOf(check, `${message} ${line}`),
        signature,
        message: redactSecrets(message).slice(0, 400),
        ...ids,
      });
      break;
    }
    if (evidence.length >= limit) break;
  }
  if (evidence.length === 0) {
    const tail = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(-20)
      .join(" ");
    if (tail) {
      evidence.push({
        check,
        kind: kindOf(check, tail),
        signature: normalizeText(tail, 300),
        message: redactSecrets(tail).slice(0, 400),
        ...ids,
      });
    }
  }
  return evidence;
}

const FAIL_TEST = /^\s*(?:✖|×|not ok\s+\d+\s*-?)\s+(.+?)(?:\s+\(\d+(?:\.\d+)?\s*(?:ms|s)\))?\s*$/i;
const PASS_TEST = /^\s*(?:✔|✓|ok\s+\d+\s*-?)\s+(.+?)(?:\s+\(\d+(?:\.\d+)?\s*(?:ms|s)\))?\s*$/i;
const SKIP_TEST = /^\s*(?:-\s+|#\s*SKIP\s+)(.+?)\s*$/i;
const TEST_FILE = /((?:^|\/)[\w./-]+\.(?:test|spec)\.(?:[cm]?[jt]sx?|mjs))$/;

/** Parse Node/TAP-style tests from a log without inventing execution. */
export function extractTests(check: string, output: string): { tests: TestRecord[]; complete: boolean } {
  const text = redactSecrets(stripLogPrefix(output));
  const tests = new Map<string, TestRecord>();
  let file: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const fileMatch = line.match(TEST_FILE);
    if (fileMatch && !/^\s*(?:✔|✓|✖|×)/.test(line)) {
      file = fileMatch[1];
    }
    const fail = line.match(FAIL_TEST);
    const pass = line.match(PASS_TEST);
    const skip = line.match(SKIP_TEST);
    const match = fail ?? pass ?? skip;
    if (!match) continue;
    const name = match[1].trim();
    if (!name || name.length < 3) continue;
    if (/^(tests?|suites?|pass|fail|duration)\b/i.test(name)) continue;
    const id = testId(file, name);
    const status = fail ? "fail" : pass ? "pass" : "skip";
    tests.set(id, { id, name, status, ...(file ? { file } : {}) });
  }
  const complete =
    tests.size > 0 &&
    [...tests.values()].some((test) => test.status !== "skip") &&
    !/error TS\d+|eslint|prettier|failed to compile|syntaxerror/i.test(text);
  return { tests: [...tests.values()], complete };
}

export interface LockSnapshot {
  runId: string;
  leaseUntil: string;
}

/**
 * A lease is never taken over automatically. An expired lease owned by another
 * run is an explicit manual-recovery blocker.
 */
export function lockDecision(
  existing: LockSnapshot | null,
  runId: string,
  nowMs: number,
): { decision: "acquired" | "renew" | "held" | "expired-manual"; holder: string } {
  if (!existing) return { decision: "acquired", holder: runId };
  if (existing.runId === runId) return { decision: "renew", holder: runId };
  return Date.parse(existing.leaseUntil) > nowMs
    ? { decision: "held", holder: existing.runId }
    : { decision: "expired-manual", holder: existing.runId };
}

export function reconcileUpdate(input: {
  currentHead: string;
  currentBase: string;
  prHead: string;
  prBase: string;
  remoteHead: string;
}): "consistent" | "github-lag" | "external-head" | "external-base" {
  if (input.prBase !== input.currentBase) return "external-base";
  if (input.prHead === input.currentHead) return "consistent";
  if (input.remoteHead === input.currentHead) return "github-lag";
  return "external-head";
}

export function deliveryOutcome(
  postState: ObservationState | null,
  validated: boolean,
): "merged-validated" | "merged-ci-failed" | "merged-unverified" {
  if (validated) return "merged-validated";
  return postState === "failing" ? "merged-ci-failed" : "merged-unverified";
}

export interface CleanupFacts {
  prMerged: boolean;
  prMergeShaMatches: boolean;
  worktreeOwned: boolean;
  worktreeClean: boolean;
  worktreeHead: string;
  deliveredHead: string;
  remoteHead: string | null;
  branchDeletionAuthorized: boolean;
}

export function cleanupBlockers(facts: CleanupFacts): string[] {
  const blockers: string[] = [];
  if (!facts.prMerged) blockers.push("pr-not-merged");
  if (!facts.prMergeShaMatches) blockers.push("merge-record-mismatch");
  if (!facts.worktreeOwned) blockers.push("worktree-not-owned");
  if (!facts.worktreeClean) blockers.push("worktree-dirty");
  if (facts.worktreeHead !== facts.deliveredHead) blockers.push("worktree-head-changed");
  if (facts.remoteHead !== null && facts.remoteHead !== facts.deliveredHead) {
    blockers.push("remote-branch-advanced");
  }
  if (facts.branchDeletionAuthorized && facts.remoteHead === null) {
    blockers.push("remote-branch-missing");
  }
  return blockers;
}

export function canRemoveWorktree(facts: CleanupFacts): boolean {
  return cleanupBlockers(facts).length === 0;
}
