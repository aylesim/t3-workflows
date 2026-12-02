// Deterministic decision surface for `pr-review`.
//
// Everything here is pure: no T3, Effect, filesystem or clock access. The
// workflow journals the evidence and calls these helpers between primitives, so
// `node --test` can prove the rules that decide whether a review may approve.
//
// The shared contract in `workflows/shared/review-contract.ts` is the authority
// for outcomes, freshness and keys. This module never re-implements those
// rules: it only builds their inputs from what a reviewer reported and refuses
// to let an incomplete or unsupported report become an approval.

import {
  REVIEW_CATEGORIES,
  REVIEW_SEVERITIES,
  sourceFingerprint,
  type ReviewCategory,
  type ReviewFinding,
  type ReviewOutcome,
  type ReviewRecord,
  type ReviewRequirement,
  type ReviewSeverity,
  type ReviewSnapshot,
  type ReviewValidity,
} from "../shared/review-contract.ts";

/** One requirement an approval must account for, derived from the payload. */
export interface CanonicalRequirement {
  id: string;
  requirement: string;
  origin: "objective" | "criteria" | "issue";
  issue: number | null;
}

function text(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function strings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => text(entry)).filter(Boolean);
}

function severityOf(value: unknown): ReviewSeverity {
  const severity = String(value ?? "");
  return REVIEW_SEVERITIES.includes(severity as ReviewSeverity) ? (severity as ReviewSeverity) : "inconclusive";
}

function categoryOf(value: unknown): ReviewCategory {
  const category = String(value ?? "");
  return REVIEW_CATEGORIES.includes(category as ReviewCategory) ? (category as ReviewCategory) : "requirements";
}

function lineOf(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * Issue references this PR claims to satisfy: GitHub's closing references plus
 * the caller's explicit list. Sorted, deduplicated, positive integers only.
 */
export function issueRefsFrom(input: {
  closing?: Array<number | string> | null;
  explicit?: Array<number | string> | null;
}): number[] {
  const numbers = [...(input.closing ?? []), ...(input.explicit ?? [])]
    .map((value) => Math.floor(Number(value)))
    .filter((value) => Number.isFinite(value) && value > 0);
  return [...new Set(numbers)].sort((left, right) => left - right);
}

/**
 * The requirements a review must answer, in a stable order: the caller's
 * objective, the caller's acceptance criteria, then the acceptance criteria the
 * associated issues state. Duplicates collapse to one entry so the same promise
 * is never counted twice.
 */
export function requirementsFrom(input: {
  objective?: string | null;
  acceptanceCriteria?: unknown;
  issues?: Array<{ number: number; criteria?: unknown }> | null;
}): CanonicalRequirement[] {
  const entries: CanonicalRequirement[] = [];
  const seen = new Set<string>();
  let criteriaCount = 0;

  const push = (
    requirement: unknown,
    origin: CanonicalRequirement["origin"],
    issue: number | null,
    id: () => string,
  ) => {
    const value = text(requirement);
    if (value.length < 3) return;
    const key = value.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    entries.push({ id: id(), requirement: value, origin, issue });
  };

  const objective = text(input.objective);
  if (objective) push(objective, "objective", null, () => "O1");
  for (const criterion of strings(input.acceptanceCriteria)) {
    push(criterion, "criteria", null, () => `C${(criteriaCount += 1)}`);
  }
  for (const issue of input.issues ?? []) {
    const number = Math.floor(Number(issue?.number ?? 0));
    if (!Number.isFinite(number) || number <= 0) continue;
    for (const criterion of strings(issue?.criteria)) {
      push(criterion, "issue", number, () => `C${(criteriaCount += 1)}`);
    }
  }
  return entries;
}

/**
 * Findings exactly as the contract defines them, with ids assigned in report
 * order (`F1`, `F2`, ...) so the id is stable within one review and cannot be
 * spoofed by the model.
 *
 * A `blocking` claim without concrete evidence, a named requirement and a named
 * defect is downgraded to `inconclusive`: an unsupported concern must never
 * block delivery, and it must never approve either. `downgradeNotes` records it.
 */
export function findingsFrom(reported: ReadonlyArray<any> | null | undefined): ReviewFinding[] {
  return (reported ?? []).map((entry, index) => {
    const evidence = strings(entry?.evidence);
    const requirement = text(entry?.requirement);
    const defect = text(entry?.defect);
    const reportedSeverity = String(entry?.severity ?? "");
    let severity = severityOf(reportedSeverity);
    if (severity === "blocking" && (evidence.length === 0 || !requirement || !defect)) {
      severity = "inconclusive";
    }
    return {
      id: `F${index + 1}`,
      severity,
      category: categoryOf(entry?.category),
      requirement,
      file: text(entry?.file),
      line: lineOf(entry?.line),
      evidence,
      defect,
      correction: text(entry?.correction),
    };
  });
}

/** Human-readable notes for every blocking finding that had to be downgraded. */
export function downgradeNotes(
  reported: ReadonlyArray<any> | null | undefined,
  findings: ReviewFinding[],
): string[] {
  const notes: string[] = [];
  (reported ?? []).forEach((entry, index) => {
    const finding = findings[index];
    if (!finding) return;
    if (String(entry?.severity ?? "") === "blocking" && finding.severity === "inconclusive") {
      notes.push(
        `${finding.id} was reported blocking without a concrete evidence trail; it is recorded as inconclusive and cannot block or approve delivery.`,
      );
    }
  });
  return notes;
}

/**
 * The digest a downstream workflow must reproduce to reuse this review. It
 * covers exactly the caller-visible requirements inputs — the objective, the
 * supplied acceptance criteria and the sorted issue references — so
 * `issue-delivery` can recompute it from the same payload without reading the
 * issues' bodies. Issue-content changes are captured by the issue revision.
 */
export function requirementsFingerprintOf(input: {
  objective?: string | null;
  acceptanceCriteria?: unknown;
  issueRefs: number[];
}): string {
  return sourceFingerprint({
    objective: input.objective ?? "",
    acceptanceCriteria: strings(input.acceptanceCriteria),
    issues: input.issueRefs,
  });
}

/** True for reported verdicts that name a requirement the payload never stated. */
export function inventedRequirementIds(
  canonical: CanonicalRequirement[],
  reported: ReadonlyArray<any> | null | undefined,
): string[] {
  const known = new Set(canonical.map((entry) => entry.id));
  const invented = new Set<string>();
  for (const entry of reported ?? []) {
    const id = text(entry?.id);
    if (id && !known.has(id)) invented.add(id);
  }
  return [...invented].sort();
}

/**
 * One verdict per canonical requirement, in canonical order. The requirement
 * text is the payload's text, never the model's paraphrase. A requirement the
 * reviewer omitted, or answered with an unknown status, stays `unverified`, so
 * an incomplete report cannot approve. Extra ids are dropped.
 */
export function verdictsFrom(
  canonical: CanonicalRequirement[],
  reported: ReadonlyArray<any> | null | undefined,
): ReviewRequirement[] {
  const byId = new Map<string, any>();
  for (const entry of reported ?? []) {
    const id = text(entry?.id);
    if (id && !byId.has(id)) byId.set(id, entry);
  }
  return canonical.map((entry) => {
    const value = byId.get(entry.id);
    if (!value) {
      return {
        id: entry.id,
        requirement: entry.requirement,
        status: "unverified" as const,
        evidence: [],
        note: "The review returned no verdict for this original requirement.",
      };
    }
    const status = String(value?.status ?? "");
    const allowed = ["verified", "partially-verified", "unverified", "contradicted"];
    return {
      id: entry.id,
      requirement: entry.requirement,
      status: allowed.includes(status)
        ? (status as ReviewRequirement["status"])
        : ("unverified" as const),
      evidence: strings(value?.evidence),
      note: text(value?.note),
    };
  });
}

/**
 * Deterministic doubts that invalidate the reviewer's own completeness claim.
 * They are passed to `deriveReviewOutcome`, which turns each one into a blocker:
 * a doubt can never approve a review.
 */
export function doubtsFor(input: {
  head: string;
  ciHead: string;
  unreadableIssues?: number[];
  inventedRequirements?: string[];
  /** The reviewer's own list of required work the change does not contain. */
  unresolvedObligations?: string[];
}): string[] {
  const doubts: string[] = [];
  if (!input.ciHead) doubts.push("ci-evidence-missing-head");
  else if (input.ciHead !== input.head) doubts.push("ci-evidence-not-for-the-reviewed-head");
  for (const number of input.unreadableIssues ?? []) doubts.push(`issue-unreadable:${number}`);
  for (const id of input.inventedRequirements ?? []) doubts.push(`review-invented-requirement:${id}`);
  // An obligation the review itself recorded is work the requirements imply and
  // the change lacks. That is not an approval, whatever the reviewer's summary.
  if ((input.unresolvedObligations ?? []).filter(Boolean).length > 0) {
    doubts.push("review-unresolved-obligations");
  }
  return [...new Set(doubts)];
}

/**
 * Whether an explicit CI observation may be reused. It is reusable only when it
 * belongs to the exact reviewed head and carries a known state; otherwise the
 * workflow observes again instead of trusting stale evidence.
 */
export function suppliedCiUsable(input: {
  supplied: any | null | undefined;
  head: string;
}): { usable: boolean; reason: string } {
  if (!input.supplied) return { usable: false, reason: "not-supplied" };
  const head = String(input.supplied.head ?? "").trim();
  if (!head) return { usable: false, reason: "supplied-without-head" };
  if (head !== String(input.head ?? "").trim()) return { usable: false, reason: "supplied-head-mismatch" };
  const state = String(input.supplied.state ?? "");
  if (!["passing", "failing", "pending", "none", "unknown"].includes(state)) {
    return { usable: false, reason: "supplied-state-invalid" };
  }
  return { usable: true, reason: "supplied-for-the-reviewed-head" };
}

/**
 * A record may be persisted only after revalidation proved that it describes a
 * real commit: the snapshot is complete and the head did not move while the
 * review ran. A changed base or issue revision does not make the record
 * inaccurate — it makes it stale, which the delivery gate rejects — so it is
 * kept as history instead of being discarded.
 */
export function canPersist(input: {
  headMoved: boolean;
  snapshot: Partial<ReviewSnapshot>;
}): { persist: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (!input.snapshot?.head) reasons.push("reviewed-head-missing");
  if (!input.snapshot?.base) reasons.push("reviewed-base-missing");
  if (!input.snapshot?.baseBranch) reasons.push("reviewed-base-branch-missing");
  if (input.headMoved) reasons.push("head-changed-during-review");
  return { persist: reasons.length === 0, reasons };
}

/**
 * A head that moved while the review ran invalidates the evidence completely.
 * The result is `blocked`, never an approval: no evidence can be reused for a
 * commit nobody reviewed.
 */
export function blockedForHeadChange(input: {
  reviewedHead: string;
  currentHead: string;
  blockers?: string[];
}): { outcome: "blocked"; blockers: string[]; rationale: string } | null {
  const reviewed = String(input.reviewedHead ?? "").trim();
  const current = String(input.currentHead ?? "").trim();
  if (reviewed && current && reviewed === current) return null;
  const blockers = [
    "head-changed-during-review",
    ...(input.blockers ?? []),
    `reviewed-head:${reviewed.slice(0, 12) || "none"}`,
    `current-head:${current.slice(0, 12) || "unknown"}`,
  ];
  return {
    outcome: "blocked",
    blockers: [...new Set(blockers)],
    rationale: "The pull-request head changed while the review was running; the evidence does not describe the current commit.",
  };
}

/**
 * The last word before a record is written.
 *
 *   - a failed re-read is `blocked` and nothing is stored: there is no snapshot.
 *   - a moved head is `blocked`. Its record is accurate for the head that was
 *     reviewed, so it may be stored under that head, but the outcome is never an
 *     approval and the latest index is never advanced to a superseded commit.
 *   - a snapshot that is no longer exact for another reason (base, issue
 *     revision, requirement digest or issue set changed while the review ran)
 *     keeps concrete blocking defects as `changes-required`, and is otherwise
 *     `inconclusive`: the evidence is accurate for the commit that was reviewed
 *     but it does not describe the current merge candidate;
 *   - otherwise the contract's derived outcome stands.
 *
 * `index` says whether `reviewLatestKey` may move to this record. Only a record
 * that describes the current candidate may become the latest one.
 */
export function finalDecision(input: {
  derived: { outcome: ReviewOutcome; blockers: string[] };
  headChange: { outcome: "blocked"; blockers: string[]; rationale: string } | null;
  revalidated: boolean;
  validity: ReviewValidity;
  snapshot: Partial<ReviewSnapshot>;
}): { outcome: ReviewOutcome; blockers: string[]; persist: boolean; index: boolean; reasons: string[] } {
  if (!input.revalidated) {
    return {
      outcome: "blocked",
      blockers: ["revalidation-failed"],
      persist: false,
      index: false,
      reasons: ["revalidation-failed"],
    };
  }
  const identity = canPersist({ headMoved: false, snapshot: input.snapshot });
  if (input.headChange) {
    return {
      outcome: "blocked",
      blockers: input.headChange.blockers,
      // The record is accurate for the head that was actually reviewed, so it is
      // stored under that head. It is never indexed as the latest review and its
      // outcome is never `approved`, so no downstream gate can reuse it.
      persist: identity.persist,
      index: false,
      reasons: identity.reasons.length > 0 ? identity.reasons : ["head-changed-during-review"],
    };
  }
  if (!input.validity.valid) {
    const reasons = input.validity.reasons.length > 0 ? input.validity.reasons : ["snapshot-invalid"];
    const snapshotBlockers = reasons.map((reason) => `review-snapshot-${reason}`);
    const blocking = input.derived.outcome === "changes-required";
    return {
      outcome: blocking ? "changes-required" : "inconclusive",
      blockers: blocking ? [...input.derived.blockers, ...snapshotBlockers] : snapshotBlockers,
      persist: identity.persist,
      index: false,
      reasons,
    };
  }
  if (!identity.persist) {
    // A snapshot without a head, base or base branch is not an identifiable
    // commit. It cannot approve and cannot become a change request, because a
    // caller cannot correct a defect it cannot locate.
    return {
      outcome: "blocked",
      blockers: identity.reasons.map((reason) => `review-snapshot-${reason}`),
      persist: false,
      index: false,
      reasons: identity.reasons,
    };
  }
  return {
    outcome: input.derived.outcome,
    blockers: input.derived.blockers,
    persist: true,
    index: true,
    reasons: [],
  };
}

/** The durable record. Extra transport fields are never written here. */
export function toRecord(input: {
  snapshot: ReviewSnapshot;
  outcome: ReviewOutcome;
  completed: boolean;
  findings: ReviewFinding[];
  requirements: ReviewRequirement[];
  unresolvedObligations: string[];
  ciPassing: boolean;
  summary: string;
}): ReviewRecord {
  return {
    repository: input.snapshot.repository,
    pullRequest: input.snapshot.pullRequest,
    head: input.snapshot.head,
    base: input.snapshot.base,
    baseBranch: input.snapshot.baseBranch,
    issueRefs: [...input.snapshot.issueRefs],
    issueRevision: input.snapshot.issueRevision,
    requirementsFingerprint: input.snapshot.requirementsFingerprint,
    reviewedAt: input.snapshot.reviewedAt,
    outcome: input.outcome,
    completed: input.completed,
    findings: input.findings,
    verifiedRequirements: input.requirements,
    unresolvedObligations: input.unresolvedObligations,
    ciPassing: input.ciPassing,
    summary: input.summary,
  };
}

export function summaryOf(input: {
  repository: string;
  pullRequest: number;
  head: string;
  outcome: ReviewOutcome;
  findings: ReviewFinding[];
  requirements: ReviewRequirement[];
  ciState: string;
}): string {
  const blocking = input.findings.filter((finding) => finding.severity === "blocking").length;
  const verified = input.requirements.filter((entry) => entry.status === "verified").length;
  const head = String(input.head ?? "").slice(0, 10) || "unknown";
  return [
    `${input.repository}#${input.pullRequest} at ${head}: ${input.outcome}.`,
    `${verified}/${input.requirements.length} original requirement(s) verified, ${blocking} blocking finding(s),`,
    `CI ${input.ciState || "unknown"}.`,
  ].join(" ");
}

export function nextActionOf(outcome: ReviewOutcome): string {
  switch (outcome) {
    case "approved":
      return "Revalidate this record for the exact merge candidate before merging; a new head or base requires a new review.";
    case "changes-required":
      return "Correct the blocking findings on a new head, then review that head again.";
    case "inconclusive":
      return "Obtain the missing evidence (CI for this head, a verdict for every original requirement, or evidence for an unsupported concern) and review again.";
    case "blocked":
      return "The reviewed snapshot is no longer current; start a new review for the current head.";
    default:
      return "Review again with complete evidence.";
  }
}
