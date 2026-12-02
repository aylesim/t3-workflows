// Shared contract for independent pull-request review evidence.
//
// Two workflows depend on this module and neither may re-implement it:
//
//   pr-review     produces the evidence and persists it in T3 store.
//   issue-delivery consumes it and must prove it matches the exact merge
//                 candidate before it may authorize a merge.
//
// It is pure: no T3, Effect or filesystem access, so `node --test` can prove
// the freshness and outcome rules without a workflow runtime.
//
// The persisted record is the only review evidence a downstream workflow may
// trust. A run result is a transport; the store record plus the revalidation
// below are the authority.

import { createHash } from "node:crypto";

export const REVIEW_OUTCOMES = [
  "approved",
  "changes-required",
  "inconclusive",
  "blocked",
] as const;

export type ReviewOutcome = (typeof REVIEW_OUTCOMES)[number];

/** Merge-blocking, worth recording, or an unsupported concern. */
export const REVIEW_SEVERITIES = ["blocking", "non-blocking", "inconclusive"] as const;

export type ReviewSeverity = (typeof REVIEW_SEVERITIES)[number];

export const REVIEW_CATEGORIES = [
  "requirements",
  "behaviour",
  "architecture",
  "regression",
  "security",
  "tests",
  "test-weakening",
  "scope",
  "documentation",
  "compatibility",
] as const;

export type ReviewCategory = (typeof REVIEW_CATEGORIES)[number];

export interface ReviewFinding {
  /** Stable within one review: `F1`, `F2`, ... in report order. */
  id: string;
  severity: ReviewSeverity;
  category: ReviewCategory;
  /** The requirement, invariant or guarantee the finding threatens, verbatim. */
  requirement: string;
  file: string;
  line: number | null;
  /** Concrete evidence: quoted path, test name, CI identity or command output. */
  evidence: string[];
  defect: string;
  correction: string;
}

export interface ReviewRequirement {
  id: string;
  requirement: string;
  status: "verified" | "partially-verified" | "unverified" | "contradicted";
  evidence: string[];
  note: string;
}

/** What a review is about. Every field participates in staleness. */
export interface ReviewSnapshot {
  repository: string;
  pullRequest: number;
  head: string;
  base: string;
  baseBranch: string;
  /** Original issue references this PR claims to satisfy. */
  issueRefs: number[];
  /** Issue revision per referenced issue: `<number>@<updatedAt>`. */
  issueRevision: string;
  /** Digest of the original objective and acceptance criteria. */
  requirementsFingerprint: string;
  reviewedAt: string;
}

/** The durable store record. `completed` is the reviewer's own completeness claim. */
export interface ReviewRecord extends ReviewSnapshot {
  outcome: ReviewOutcome;
  completed: boolean;
  findings: ReviewFinding[];
  verifiedRequirements: ReviewRequirement[];
  unresolvedObligations: string[];
  ciPassing: boolean;
  summary: string;
}

export function normalizeRepository(repository: string): string {
  return String(repository ?? "").trim().toLowerCase().replace(/\.git$/, "");
}

export function reviewKey(repository: string, pullRequest: number, head: string): string {
  return `pr-review/v1/${normalizeRepository(repository)}#${pullRequest}/reviews/${String(head ?? "").trim()}`;
}

/** Index of the most recent review for a pull request. Never the authority itself. */
export function reviewLatestKey(repository: string, pullRequest: number): string {
  return `pr-review/v1/${normalizeRepository(repository)}#${pullRequest}/latest`;
}

export function sourceFingerprint(input: {
  objective?: string | null;
  acceptanceCriteria?: string[] | null;
  issues?: number[] | null;
}): string {
  const payload = JSON.stringify({
    objective: String(input.objective ?? "").trim(),
    acceptanceCriteria: (input.acceptanceCriteria ?? []).map((item) => String(item).trim()),
    issues: [...(input.issues ?? [])].sort((a, b) => a - b),
  });
  return createHash("sha256").update(payload).digest("hex").slice(0, 32);
}

export function issueRevisionOf(entries: Array<{ number: number; updatedAt: string }>): string {
  return [...entries]
    .map((entry) => `${Number(entry.number)}@${String(entry.updatedAt ?? "")}`)
    .sort()
    .join(",");
}

export interface ReviewValidity {
  valid: boolean;
  /** `invalid` means the head moved: no evidence can be reused. */
  reconciliation: "none" | "invalid" | "reconcile";
  reasons: string[];
}

function sameSet(left: number[] | undefined, right: number[] | undefined): boolean {
  const a = [...(left ?? [])].sort((x, y) => x - y);
  const b = [...(right ?? [])].sort((x, y) => x - y);
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * Exact-snapshot validity. Approval binds to repository, pull request, head,
 * base, issue revision and requirements digest. A changed head is never
 * reconcilable. A changed base, issue revision or requirements digest needs a
 * new review; the previous evidence is kept for history, not reused.
 */
export function reviewValidity(
  record: Partial<ReviewSnapshot> | null | undefined,
  current: Partial<ReviewSnapshot>,
): ReviewValidity {
  if (!record) {
    return { valid: false, reconciliation: "invalid", reasons: ["no-review-evidence"] };
  }
  const reasons: string[] = [];
  if (normalizeRepository(String(record.repository ?? "")) !== normalizeRepository(String(current.repository ?? ""))) {
    reasons.push("repository-changed");
  }
  if (Number(record.pullRequest ?? 0) !== Number(current.pullRequest ?? 0)) {
    reasons.push("pull-request-changed");
  }
  const headMoved = String(record.head ?? "") !== String(current.head ?? "");
  if (headMoved) reasons.push("head-changed");
  if (!headMoved && String(record.base ?? "") !== String(current.base ?? "")) reasons.push("base-changed");
  if (!headMoved && String(record.baseBranch ?? "") !== String(current.baseBranch ?? "")) {
    reasons.push("base-branch-changed");
  }
  if (!headMoved && String(record.issueRevision ?? "") !== String(current.issueRevision ?? "")) {
    reasons.push("issue-revision-changed");
  }
  if (!headMoved && String(record.requirementsFingerprint ?? "") !== String(current.requirementsFingerprint ?? "")) {
    reasons.push("requirements-changed");
  }
  if (!headMoved && !sameSet(record.issueRefs, current.issueRefs)) reasons.push("issue-set-changed");
  if (reasons.length === 0) return { valid: true, reconciliation: "none", reasons };
  return {
    valid: false,
    reconciliation: reasons.includes("head-changed") ? "invalid" : "reconcile",
    reasons,
  };
}

/**
 * The review decision. CI passing is necessary evidence, never sufficient:
 * an approval needs a completed review, no blocking finding, every original
 * requirement verified, no unsupported concern and green evidence for the head.
 */
export function deriveReviewOutcome(input: {
  completed: boolean;
  findings: ReviewFinding[];
  requirements: ReviewRequirement[];
  ciPassing: boolean;
  /** Deterministic claims that invalidate the reviewer's completeness. */
  doubts?: string[];
}): { outcome: ReviewOutcome; blockers: string[]; rationale: string } {
  const blockers: string[] = [];
  const doubts = input.doubts ?? [];
  if (!input.completed) blockers.push("review-incomplete");
  blockers.push(...doubts.map((doubt) => `review-doubt:${doubt}`));
  for (const finding of input.findings) {
    if (finding.severity === "blocking") blockers.push(`blocking:${finding.id}:${finding.category}`);
  }
  const contradicted = input.requirements.filter((entry) => entry.status === "contradicted");
  for (const entry of contradicted) blockers.push(`requirement-contradicted:${entry.id}`);
  const unverified = input.requirements.filter(
    (entry) => entry.status === "unverified" || entry.status === "partially-verified",
  );
  if (input.requirements.length === 0) blockers.push("no-requirement-evidence");
  for (const entry of unverified) blockers.push(`requirement-unverified:${entry.id}`);
  for (const finding of input.findings) {
    if (finding.severity === "inconclusive") blockers.push(`unsupported:${finding.id}:${finding.category}`);
  }
  if (!input.ciPassing) blockers.push("ci-evidence-missing");

  const blocking = blockers.some((entry) => entry.startsWith("blocking:") || entry.startsWith("requirement-contradicted:"));
  if (blocking) {
    return { outcome: "changes-required", blockers, rationale: "Merge-blocking defects were found." };
  }
  if (blockers.length > 0) {
    return {
      outcome: "inconclusive",
      blockers,
      rationale: "The review does not support an approval: an obligation is unverified or a concern is unsupported.",
    };
  }
  return { outcome: "approved", blockers, rationale: "Every requirement is verified and no blocking defect was found." };
}

export interface ReviewApproval {
  approved: boolean;
  outcome: ReviewOutcome | null;
  snapshot: ReviewSnapshot | null;
  blockers: string[];
}

/**
 * Defensive reader for a pr-review run result. A malformed, partial or blocked
 * result is never an approval. `issue-delivery` calls this on the child value
 * and again on the persisted record before it may authorize a merge.
 */
export function reviewApprovalFromResult(value: any): ReviewApproval {
  const outcome = String(value?.outcome ?? "");
  if (!REVIEW_OUTCOMES.includes(outcome as ReviewOutcome)) {
    return { approved: false, outcome: null, snapshot: null, blockers: [`review-outcome-invalid:${outcome || "none"}`] };
  }
  const snapshotInput = value?.snapshot ?? {};
  const snapshot: ReviewSnapshot = {
    repository: String(snapshotInput.repository ?? value?.repository ?? ""),
    pullRequest: Number(snapshotInput.pullRequest ?? value?.pullRequest ?? 0),
    head: String(snapshotInput.head ?? ""),
    base: String(snapshotInput.base ?? ""),
    baseBranch: String(snapshotInput.baseBranch ?? ""),
    issueRefs: Array.isArray(snapshotInput.issueRefs) ? snapshotInput.issueRefs.map(Number) : [],
    issueRevision: String(snapshotInput.issueRevision ?? ""),
    requirementsFingerprint: String(snapshotInput.requirementsFingerprint ?? ""),
    reviewedAt: String(snapshotInput.reviewedAt ?? ""),
  };
  const blockers: string[] = [];
  if (!snapshot.head) blockers.push("review-snapshot-head-missing");
  if (!snapshot.base) blockers.push("review-snapshot-base-missing");
  if (outcome !== "approved") blockers.push(`review-${outcome}`);
  if (value?.approved === false) blockers.push("review-not-approved");
  return {
    approved: outcome === "approved" && blockers.length === 0,
    outcome: outcome as ReviewOutcome,
    snapshot,
    blockers,
  };
}

/** True only when a persisted record is a complete approval for this snapshot. */
export function recordApproval(
  record: Partial<ReviewRecord> | null | undefined,
  current: Partial<ReviewSnapshot>,
): ReviewApproval {
  if (!record) return { approved: false, outcome: null, snapshot: null, blockers: ["no-review-evidence"] };
  const validity = reviewValidity(record, current);
  const blockers = [...validity.reasons.map((reason) => `review-${reason}`)];
  if (record.outcome !== "approved") blockers.push(`review-${String(record.outcome ?? "unknown")}`);
  if (record.completed !== true) blockers.push("review-incomplete");
  if ((record.findings ?? []).some((finding) => finding.severity === "blocking")) {
    blockers.push("review-blocking-findings");
  }
  return {
    approved: blockers.length === 0,
    outcome: (record.outcome as ReviewOutcome) ?? null,
    snapshot: validity.valid
      ? {
          repository: String(record.repository ?? ""),
          pullRequest: Number(record.pullRequest ?? 0),
          head: String(record.head ?? ""),
          base: String(record.base ?? ""),
          baseBranch: String(record.baseBranch ?? ""),
          issueRefs: record.issueRefs ?? [],
          issueRevision: String(record.issueRevision ?? ""),
          requirementsFingerprint: String(record.requirementsFingerprint ?? ""),
          reviewedAt: String(record.reviewedAt ?? ""),
        }
      : null,
    blockers,
  };
}
