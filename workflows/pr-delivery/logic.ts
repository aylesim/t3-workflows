// Pure decision logic for pr-delivery. No T3, Effect or I/O: every function here
// is deterministic and unit-tested in tests/pr-delivery.logic.test.ts.
//
// The workflow body uses these functions to compare independently observed CI
// results. An agent never controls the stagnation counter or the merge verdict.

import { createHash } from "node:crypto";

export type ObservationState = "passing" | "failing" | "pending" | "none" | "unknown";
export type CheckBucket = "pass" | "fail" | "pending" | "skip" | "cancel" | "unknown";
export type EvidenceQuality = "complete" | "partial" | "missing";
export type FailureKind =
  | "test"
  | "lint"
  | "typecheck"
  | "build"
  | "config"
  | "infra"
  | "unknown";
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

export interface Observation {
  head: string;
  base: string;
  state: ObservationState;
  checks: CheckResult[];
  failures: FailureEvidence[];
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
const ISO_TIME = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g;
const CLOCK = /\b\d+(?:\.\d+)?\s?(?:ms|s|m|sec|secs|seconds|minutes)\b/g;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g;
const LONG_HEX = /\b[0-9a-f]{8,}\b/g;
const POSITION = /(?::\d+){1,3}\b/g;
const ABS_PATH = /(?:\/Users|\/home|\/private|\/tmp|\/var)[^\s:]*/g;

/** Collapse volatile parts of a log line so the same failure keeps its identity. */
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

export function failureId(failure: Pick<FailureEvidence, "check" | "kind" | "signature">): string {
  const key = `${failure.check.toLowerCase()}\n${failure.kind}\n${normalizeText(failure.signature)}`;
  return createHash("sha1").update(key).digest("hex").slice(0, 16);
}

export function failureIds(observation: Observation): string[] {
  return [...new Set(observation.failures.map(failureId))].sort();
}

function byCheck(checks: CheckResult[]): Map<string, CheckBucket> {
  return new Map(checks.map((check) => [check.name, check.bucket]));
}

function requiredChecks(observation: Observation): CheckResult[] {
  return observation.checks.filter((check) => check.required);
}

/**
 * Compare a correction's verified result with the verified failure state that
 * preceded it. Missing, pending or skipped evidence is never progress.
 */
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
    return {
      outcome: "inconclusive",
      ...empty,
      reason: `no usable CI evidence (${current.state})`,
    };
  }
  if (current.state === "passing") {
    if (current.failures.length === 0) {
      return { outcome: "resolved", ...empty, reason: "every required check passed" };
    }
    return {
      outcome: "inconclusive",
      ...empty,
      reason: "the rollup is passing but failure evidence is present",
    };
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
        reason: "the expected red failure was observed",
      };
    }
  }
  if (previous === undefined) {
    return { outcome: "baseline", ...empty, reason: "first verified failure observation" };
  }
  if (previous.head === current.head) {
    return { outcome: "inconclusive", ...empty, reason: "the compared observations are the same commit" };
  }

  const previousChecks = byCheck(previous.checks);
  const currentChecks = byCheck(current.checks);
  const sharedChecks = [...previousChecks.keys()].filter((name) => currentChecks.has(name));
  if (sharedChecks.length === 0) {
    return {
      outcome: "inconclusive",
      ...empty,
      reason: "the two observations have no comparable checks",
    };
  }

  const previousById = new Map(previous.failures.map((failure) => [failureId(failure), failure]));
  const currentById = new Map(current.failures.map((failure) => [failureId(failure), failure]));

  const resolved: string[] = [];
  const persisted: string[] = [];
  const added: string[] = [];
  const regressions: string[] = [];
  let unverifiableResolution = false;

  for (const [id, failure] of previousById) {
    if (currentById.has(id)) {
      persisted.push(id);
      continue;
    }
    if (currentChecks.get(failure.check) === "pass") resolved.push(id);
    else unverifiableResolution = true;
  }
  for (const [id, failure] of currentById) {
    if (previousById.has(id)) continue;
    added.push(id);
    if (previousChecks.get(failure.check) === "pass") regressions.push(id);
  }

  resolved.sort();
  added.sort();
  regressions.sort();

  if (regressions.length > 0) {
    return {
      outcome: "regression",
      resolved,
      persisted,
      added,
      regressions,
      reason: `previously passing checks now fail: ${regressions.length}`,
    };
  }
  if (resolved.length > 0 && added.length === 0 && !unverifiableResolution) {
    return {
      outcome: "progress",
      resolved,
      persisted,
      added,
      regressions,
      reason: `resolved ${resolved.length} previously observed failure(s) without new failures`,
    };
  }
  if (resolved.length > 0 && (added.length > 0 || unverifiableResolution)) {
    return {
      outcome: "inconclusive",
      resolved,
      persisted,
      added,
      regressions,
      reason: "some failures disappeared while other evidence changed incomparably",
    };
  }
  if (resolved.length === 0 && persisted.length > 0 && !unverifiableResolution) {
    return {
      outcome: "no-observable-progress",
      resolved,
      persisted,
      added,
      regressions,
      reason: "the same failure identities persist after the correction",
    };
  }
  if (resolved.length === 0 && persisted.length === 0 && added.length > 0) {
    return {
      outcome: "inconclusive",
      resolved,
      persisted,
      added,
      regressions,
      reason: "a different, incomparable failure set was observed",
    };
  }
  return {
    outcome: "inconclusive",
    resolved,
    persisted,
    added,
    regressions,
    reason: "the available evidence cannot be compared reliably",
  };
}

export function isProgress(outcome: Classification): boolean {
  return outcome === "progress" || outcome === "resolved";
}

/** Observable stagnation only counts meaningful corrections with no progress. */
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

/** True when a previous failure's check now passes, even if the signature moved. */
export function sameCheckStillFailing(previous: Observation, current: Observation): boolean {
  const failing = new Set(
    current.failures.map((failure) => failure.check.toLowerCase()),
  );
  return previous.failures.some((failure) => failing.has(failure.check.toLowerCase()));
}

export interface MergeFacts {
  expectedHead: string;
  head: string;
  validatedHead: string;
  ciState: ObservationState;
  checks: CheckResult[];
  isDraft: boolean;
  mergeable: string;
  mergeStateStatus: string;
  reviewDecision: string;
  reviewsRequired: boolean;
  approvalCommit: string | null;
  documentationRequired: boolean;
  documentationSatisfied: boolean;
  closingRefsRequired: boolean;
  closingRefsPresent: boolean;
}

/** Deterministic merge gate. Any unknown value blocks; nothing here guesses. */
export function mergeBlockers(facts: MergeFacts): string[] {
  const blockers: string[] = [];
  if (!facts.expectedHead || facts.head !== facts.expectedHead) blockers.push("head-changed");
  if (facts.validatedHead !== facts.expectedHead) blockers.push("ci-head-mismatch");
  if (facts.ciState !== "passing") blockers.push(`ci-${facts.ciState}`);
  for (const check of facts.checks) {
    if (!check.required) continue;
    if (check.bucket === "fail" || check.bucket === "cancel") {
      blockers.push(`required-check-failed:${check.name}`);
    }
    if (check.bucket === "pending") blockers.push(`required-check-pending:${check.name}`);
    if (check.bucket === "skip") blockers.push(`required-check-skipped:${check.name}`);
    if (check.bucket === "unknown") blockers.push(`required-check-unknown:${check.name}`);
  }
  if (facts.isDraft) blockers.push("pull-request-is-draft");
  if (facts.mergeable === "CONFLICTING" || facts.mergeStateStatus === "DIRTY") {
    blockers.push("merge-conflicts");
  }
  if (facts.mergeStateStatus === "BEHIND") blockers.push("branch-behind-base");
  if (facts.mergeStateStatus === "BLOCKED") blockers.push("branch-protection-blocked");
  if (facts.reviewDecision === "CHANGES_REQUESTED") blockers.push("changes-requested");
  if (facts.reviewsRequired && facts.reviewDecision !== "APPROVED") {
    blockers.push("approval-required");
  }
  if (facts.reviewsRequired && facts.approvalCommit !== facts.expectedHead) {
    blockers.push("approvals-stale");
  }
  if (facts.documentationRequired && !facts.documentationSatisfied) {
    blockers.push("documentation-missing");
  }
  if (facts.closingRefsRequired && !facts.closingRefsPresent) {
    blockers.push("closing-reference-missing");
  }
  return blockers;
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

export function documentationSatisfied(
  required: boolean,
  changedFiles: string[],
): boolean {
  return !required || changedFiles.some(isDocumentationPath);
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
  /^\s*error\s+(?:TS\d+|\S+):\s*(.{3,180})$/i,
  /^\s*(\S+\.(?:ts|tsx|js|jsx|mjs|cjs|md|yml|yaml)):(\d+):\d+\s+-\s+(.{3,180})$/i,
];

/** Best-effort failure extraction; never invents a passing result. */
export function extractFailures(
  check: string,
  output: string,
  ids: CircleCiIds = {},
  limit = 8,
): FailureEvidence[] {
  const text = redactSecrets(output).replace(ANSI, "");
  const evidence: FailureEvidence[] = [];
  const seen = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    for (const pattern of CANDIDATE) {
      const match = line.match(pattern);
      if (!match) continue;
      const message = (match[3] ?? match[1] ?? "").trim();
      if (!message) continue;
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
      .slice(-40)
      .join(" ");
    if (tail) {
      const signature = normalizeText(tail, 300);
      evidence.push({
        check,
        kind: kindOf(check, tail),
        signature,
        message: redactSecrets(tail).slice(0, 400),
        ...ids,
      });
    }
  }
  return evidence;
}

export function uniqueFailures(failures: FailureEvidence[]): FailureEvidence[] {
  const byId = new Map<string, FailureEvidence>();
  for (const failure of failures) {
    const id = failureId(failure);
    if (!byId.has(id)) byId.set(id, failure);
  }
  return [...byId.values()];
}

/** Compact, bounded history for an agent brief; never a transcript. */
export function attemptBriefLine(attempt: {
  round: number;
  kind: string;
  classification: string | null;
  hypothesis: string | null;
  changes: string[];
  beforeFailures: string[];
  afterFailures: string[];
  headBefore: string;
  headAfter: string | null;
}): string {
  const before = attempt.beforeFailures.slice(0, 4).join(", ") || "none recorded";
  const after = attempt.afterFailures.slice(0, 4).join(", ") || "unverified";
  return [
    `Attempt ${attempt.round + 1} (${attempt.kind})`,
    `head ${attempt.headBefore.slice(0, 10)}${attempt.headAfter ? ` -> ${attempt.headAfter.slice(0, 10)}` : ""}`,
    `hypothesis: ${attempt.hypothesis ?? "(none recorded)"}`,
    `changes: ${attempt.changes.slice(0, 5).join("; ") || "(none)"}`,
    `failures before: ${before}`,
    `failures after: ${after}`,
    `outcome: ${attempt.classification ?? "pending"}`,
  ].join("\n");
}

export function isMeaningfulDiff(files: string[], patch: string): boolean {
  if (files.length === 0) return false;
  return patch.trim().length > 0;
}
