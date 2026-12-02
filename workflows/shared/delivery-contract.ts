// Shared contract for the delivery lifecycle of one issue.
//
// issue-delivery composes existing workflows. It does not implement, assess,
// review or merge anything itself. This module holds only the decisions that
// make that composition safe and testable:
//
//   - which child may run next, and why;
//   - whether a supplied assessment, triage record, review or CI observation is
//     still evidence for the exact merge candidate;
//   - whether a merge may be authorized, and under which mode;
//   - how a mid-flight child outcome is reconciled.
//
// It is pure. `node --test` proves the gates without a T3 runtime.

import type { ReviewFinding } from "./review-contract.ts";

export const DELIVERY_MODES = ["review-only", "merge"] as const;

export type DeliveryMode = (typeof DELIVERY_MODES)[number];

export const DELIVERY_OUTCOMES = [
  "delivered",
  "reviewed",
  "needs-decomposition",
  "blocked",
  "needs-human",
  "already-delivered",
  "budget-exhausted",
] as const;

export type DeliveryOutcome = (typeof DELIVERY_OUTCOMES)[number];

export const DELIVERY_STAGES = [
  "triage",
  "assess",
  "decompose",
  "implement",
  "review",
  "correct",
  "prepare",
  "approve",
  "merge",
  "verify",
  "done",
] as const;

export type DeliveryStage = (typeof DELIVERY_STAGES)[number];

/** Merge is authorized only by an explicit payload field. A label never is. */
export function mergeAuthorized(payload: any): boolean {
  return payload?.merge?.authorize === true && payload?.merge?.mode === "authorized";
}

export function deliveryMode(payload: any): DeliveryMode {
  if (mergeAuthorized(payload)) return "merge";
  return "review-only";
}

/**
 * Whether an existing assessment is usable as implementation input. It must
 * match the repository revision the implementation will start from, and carry
 * evidence for this issue revision.
 */
export function reusableAssessment(
  assessment: any | null | undefined,
  current: { baseSha: string; issueRevision: string },
): { reusable: boolean; reasons: string[] } {
  if (!assessment) return { reusable: false, reasons: ["no-assessment"] };
  const reasons: string[] = [];
  if (String(assessment.baseSha ?? "") === "") reasons.push("assessment-base-missing");
  else if (String(assessment.baseSha) !== current.baseSha) reasons.push("base-commit-changed");
  const revision =
    String(assessment.issueRevision ?? "") ||
    String(assessment.staleness?.assessedIssueUpdatedAt ?? "");
  if (revision === "") reasons.push("assessment-issue-revision-missing");
  else if (revision !== current.issueRevision) reasons.push("issue-updated");
  const outcome = String(assessment.outcome ?? "");
  if (!["ready", "needs-decomposition"].includes(outcome)) {
    reasons.push(`assessment-not-actionable:${outcome || "none"}`);
  }
  return { reusable: reasons.length === 0, reasons };
}

/**
 * A child workflow's terminal outcome decides whether the lifecycle may go on.
 * A completed child whose typed value says "blocked" is not progress, and a
 * failed child is never reinterpreted as success.
 */
export function childTerminal(
  outcome: string,
  value: any,
  gate: (value: any) => boolean,
): { canContinue: boolean; reasons: string[] } {
  if (outcome !== "completed") return { canContinue: false, reasons: [`child-${outcome}`] };
  if (!value) return { canContinue: false, reasons: ["child-returned-no-value"] };
  if (!gate(value)) return { canContinue: false, reasons: [`child-not-actionable:${String(value.outcome ?? value.status ?? "unknown")}`] };
  return { canContinue: true, reasons: [] };
}

/** Implementation is accepted only with a real pull request and a ready phase. */
export function implementationAccepted(value: any): { accepted: boolean; blockers: string[] } {
  const blockers: string[] = [];
  if (String(value?.outcome ?? "") !== "ready") blockers.push(`implementation-${String(value?.outcome ?? "none")}`);
  if (!value?.pullRequest?.number) blockers.push("implementation-no-pull-request");
  if (value?.readyForReview !== true) blockers.push("implementation-not-ready-for-review");
  return { accepted: blockers.length === 0, blockers };
}

/**
 * The correction decision. Blocking findings, or an inconclusive review that is
 * not a CI defect, go back to a correction session with the concrete findings.
 * The loop is bounded and must show progress to continue.
 */
export function correctionDecision(input: {
  outcome: string;
  findings: ReviewFinding[];
  attempt: number;
  maxAttempts: number;
  previousBlockingIds: string[];
}): { correct: boolean; reasons: string[]; blockingIds: string[] } {
  const blockingIds = input.findings
    .filter((finding) => finding.severity === "blocking")
    .map((finding) => finding.id);
  const reasons: string[] = [];
  if (input.outcome === "approved") return { correct: false, reasons: ["approved"], blockingIds };
  if (input.attempt >= input.maxAttempts) {
    return {
      correct: false,
      reasons: ["correction-budget-exhausted"],
      blockingIds,
    };
  }
  if (input.outcome === "changes-required") {
    if (blockingIds.length === 0) {
      return { correct: false, reasons: ["changes-required-without-findings"], blockingIds };
    }
    const unchanged =
      blockingIds.length === input.previousBlockingIds.length &&
      blockingIds.every((id, index) => input.previousBlockingIds[index] === id);
    if (unchanged && input.attempt > 0) {
      return { correct: false, reasons: ["no-progress-on-the-same-findings"], blockingIds };
    }
    return { correct: true, reasons: ["blocking-findings"], blockingIds };
  }
  const unsupported = input.findings.filter((finding) => finding.severity === "inconclusive");
  if (unsupported.length > 0) {
    return { correct: false, reasons: ["review-inconclusive-needs-evidence"], blockingIds };
  }
  return { correct: false, reasons: [`review-${input.outcome}`], blockingIds };
}

/** The merge gate. Every element belongs to the same merge candidate. */
export function mergeGate(input: {
  authorized: boolean;
  outcome: DeliveryOutcome | null;
  approvedHead: string | null;
  currentHead: string;
  reviewBlockers: string[];
  ciPassing: boolean;
  implementationPhase: string | null;
  unresolvedFindings: string[];
}): { allowed: boolean; blockers: string[] } {
  const blockers: string[] = [];
  if (!input.authorized) blockers.push("merge-not-authorized");
  if (!input.approvedHead) blockers.push("no-approved-head");
  else if (input.approvedHead !== input.currentHead) blockers.push("approved-head-superseded");
  if (input.unresolvedFindings.length > 0) blockers.push("unresolved-review-findings");
  if (!input.ciPassing) blockers.push("ci-not-passing-on-candidate");
  if (input.implementationPhase && input.implementationPhase !== "ready") {
    blockers.push(`implementation-phase-${input.implementationPhase}`);
  }
  if (input.outcome === "needs-human") blockers.push("human-decision-required");
  if (input.outcome === "budget-exhausted") blockers.push("budget-exhausted");
  return { allowed: blockers.length === 0, blockers };
}

/** Survives a restart: the lifecycle's own resume position, not a scheduler. */
export interface DeliveryState {
  issue: number;
  repository: string;
  stage: DeliveryStage;
  mode: DeliveryMode;
  baseSha: string;
  issueRevision: string;
  runId: string;
  startedAt: string;
  updatedAt: string;
  triageRun: string | null;
  assessmentRun: string | null;
  decompositionRun: string | null;
  implementationRun: string | null;
  pullRequest: number | null;
  reviewRun: string | null;
  reviewedHead: string | null;
  reviewOutcome: string | null;
  corrections: number;
  prepareRun: string | null;
  mergeRun: string | null;
  blockers: string[];
}

export function deliveryKey(repository: string, issue: number): string {
  return `issue-delivery/v1/${String(repository).trim().toLowerCase().replace(/\.git$/, "")}#${issue}/state`;
}

/**
 * Reconcile an interrupted run. A recorded stage is trusted only while the
 * working facts still match it; otherwise the lifecycle restarts from the
 * earliest stage whose evidence is gone.
 */
export function reconcileStage(input: {
  state: Partial<DeliveryState> | null;
  current: { baseSha: string; issueRevision: string };
  hasPullRequest: boolean;
}): { stage: DeliveryStage; reasons: string[]; restart: boolean } {
  if (!input.state) return { stage: "triage", reasons: ["no-durable-state"], restart: true };
  const reasons: string[] = [];
  if (String(input.state.baseSha ?? "") !== input.current.baseSha) reasons.push("base-commit-changed");
  if (String(input.state.issueRevision ?? "") !== input.current.issueRevision) reasons.push("issue-updated");
  if (input.hasPullRequest && !input.state.pullRequest) reasons.push("pull-request-unrecorded");
  if (reasons.length > 0) {
    // Requirements or the base moved: assessment, triage and review evidence are
    // for a superseded snapshot. The implementation keeps its PR only when the
    // recorded base is unchanged and the PR is the one it recorded.
    return { stage: "triage", reasons, restart: true };
  }
  const stage = (input.state.stage ?? "triage") as DeliveryStage;
  return { stage: DELIVERY_STAGES.includes(stage) ? stage : "triage", reasons: [], restart: false };
}

/** The stage to resume at, given a recorded pull request and review evidence. */
export function resumeStage(input: {
  stage: DeliveryStage;
  hasPullRequest: boolean;
  approvedHead: string | null;
  currentHead: string | null;
  ciPassing: boolean;
}): DeliveryStage {
  if (!input.hasPullRequest) {
    return input.stage === "triage" || input.stage === "assess" || input.stage === "decompose"
      ? input.stage
      : "triage";
  }
  if (input.approvedHead && input.approvedHead === input.currentHead) {
    return input.ciPassing ? "merge" : "prepare";
  }
  return "review";
}
