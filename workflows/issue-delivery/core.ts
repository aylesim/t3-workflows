// Pure decision surface for `issue-delivery`.
//
// `issue-delivery` composes existing workflows; it implements, assesses, reviews
// and merges nothing itself. This module holds only the decisions that make the
// composition safe, and each one is built on a shared contract:
//
//   - which triage action opens which lifecycle step, or ends it;
//   - whether a supplied or stored assessment is evidence for this base and
//     issue revision, and whether it may start implementation;
//   - whether a decomposition is required, and whether publication allows it;
//   - which correction round a review calls for, with the `pr-prepare` payload;
//   - whether CI is evidence for the exact head;
//   - where an interrupted run resumes;
//   - whether the merge gate allows the merge, for the exact approved head;
//   - the single typed outcome the run reports.
//
// No rule from `delivery-contract.ts`, `review-contract.ts` or
// `triage-contract.ts` is re-implemented here: this module composes their
// exported functions so `node --test` proves the composition without a T3
// runtime.

import {
  DELIVERY_STAGES,
  correctionDecision,
  mergeGate,
  reconcileStage,
  reusableAssessment,
  resumeStage,
  type DeliveryMode,
  type DeliveryOutcome,
  type DeliveryStage,
  type DeliveryState,
} from "../shared/delivery-contract.ts";
import { triageValidity, type TriageRecord } from "../shared/triage-contract.ts";
import {
  recordApproval,
  reviewApprovalFromResult,
  sourceFingerprint,
  type ReviewApproval,
  type ReviewFinding,
  type ReviewSnapshot,
} from "../shared/review-contract.ts";

// ---------------------------------------------------------------------------
// Stages.
// ---------------------------------------------------------------------------

/** Position of a stage in the lifecycle order; `-1` for an unknown stage. */
export function stageIndex(stage: string): number {
  return (DELIVERY_STAGES as readonly string[]).indexOf(String(stage ?? ""));
}

/** True when the recorded position has already reached `stage`. */
export function stageAtOrAfter(current: string, stage: DeliveryStage): boolean {
  const index = stageIndex(current);
  const target = stageIndex(stage);
  if (index < 0 || target < 0) return false;
  return index >= target;
}

/** True when `stage` has not been passed yet, so it still has to run. */
export function stageUpTo(current: string, stage: DeliveryStage): boolean {
  const index = stageIndex(current);
  const target = stageIndex(stage);
  if (index < 0 || target < 0) return false;
  return index <= target;
}

// ---------------------------------------------------------------------------
// Triage routing.
// ---------------------------------------------------------------------------

export interface TriageIntent {
  /** The lifecycle step this action opens; `done` for a terminal action. */
  step: "assess" | "decompose" | "implement" | "done";
  /** A typed terminal outcome; `null` when the lifecycle may continue. */
  terminal: DeliveryOutcome | null;
  /** True only for `partially-delivered`: implementation continues on the residual. */
  residual: boolean;
  reasons: string[];
}

const TERMINAL_TRIAGE: Record<string, { outcome: DeliveryOutcome; reason: string }> = {
  "needs-info": { outcome: "needs-human", reason: "triage requires more information from a person" },
  "requires-human": { outcome: "needs-human", reason: "triage routed the issue to a person" },
  blocked: { outcome: "blocked", reason: "triage found a dependency or in-flight work that blocks implementation" },
  duplicate: { outcome: "already-delivered", reason: "triage found the issue duplicate of existing work" },
  obsolete: { outcome: "already-delivered", reason: "triage found the issue obsolete or superseded" },
  "already-delivered": { outcome: "already-delivered", reason: "triage found the promise already delivered" },
  "not-implementation": { outcome: "blocked", reason: "triage routed the issue outside implementation work" },
  inconclusive: { outcome: "needs-human", reason: "triage was inconclusive; an inconclusive assessment never implements" },
};

/**
 * What the composing lifecycle does with a triage action. `triageDecision` and
 * `actionFromAssessment` decide the action; this function only maps it onto the
 * lifecycle, and never turns an uncertain action into implementation.
 */
export function triageIntent(action: string | null | undefined): TriageIntent {
  const value = String(action ?? "");
  if (value === "implement") {
    return { step: "implement", terminal: null, residual: false, reasons: ["triage authorized implementation"] };
  }
  if (value === "partially-delivered") {
    return {
      step: "implement",
      terminal: null,
      residual: true,
      reasons: ["implementation continues on the residual obligation of an existing delivery"],
    };
  }
  if (value === "assess") {
    return { step: "assess", terminal: null, residual: false, reasons: ["requirements still need assessment evidence"] };
  }
  if (value === "decompose") {
    return {
      step: "decompose",
      terminal: null,
      residual: false,
      reasons: ["triage found the issue too large for one implementation"],
    };
  }
  const terminal = TERMINAL_TRIAGE[value];
  if (terminal) {
    return { step: "done", terminal: terminal.outcome, residual: false, reasons: [terminal.reason] };
  }
  return {
    step: "done",
    terminal: "needs-human",
    residual: false,
    reasons: [`unrecognised triage action "${value || "none"}"; a person must decide`],
  };
}

/** Whether triage must run at all. A preview record is never evidence. */
export function triageRequirement(input: {
  mode: string;
  triageAuthorized: boolean;
  assessmentSupplied: boolean;
}): { required: boolean; reasons: string[] } {
  if (input.mode === "skip") return { required: false, reasons: ["triage-mode-skip"] };
  if (input.triageAuthorized && input.assessmentSupplied) {
    return { required: false, reasons: ["fresh-published-triage-and-assessment"] };
  }
  const reasons = [
    ...(input.triageAuthorized ? [] : ["no-fresh-published-triage-record"]),
    ...(input.assessmentSupplied ? [] : ["no-fresh-supplied-assessment"]),
  ];
  return { required: true, reasons };
}

/**
 * A fresh stored triage record whose action ends the lifecycle still ends it
 * when triage itself is skipped: a terminal action is evidence that work must
 * not start, never an authorization to start it. `triageValidity` is the
 * freshness authority, so a superseded record is ignored here for the same
 * reason `triageAuthorization` ignores it.
 */
export function storedTriageIntent(
  record: Partial<TriageRecord> | null | undefined,
  current: { baseSha: string; issueRevision: string; state: string },
): TriageIntent | null {
  if (!record) return null;
  if (!triageValidity(record, current).fresh) return null;
  const intent = triageIntent(record.action);
  return intent.terminal ? intent : null;
}

// ---------------------------------------------------------------------------
// Assessment evidence.
// ---------------------------------------------------------------------------

/** Reasons `reusableAssessment` gives for the snapshot, not for the outcome. */
const STALENESS_REASONS = [
  "no-assessment",
  "assessment-base-missing",
  "base-commit-changed",
  "assessment-issue-revision-missing",
  "issue-updated",
];

export interface AssessmentEvidence {
  /** Base commit and issue revision still describe this merge candidate. */
  fresh: boolean;
  /** `reusableAssessment` accepts it as implementation input at all. */
  actionable: boolean;
  reasons: string[];
}

/**
 * One read of an assessment. `reusableAssessment` owns the comparison; this
 * function only separates its staleness reasons from its outcome reasons, so a
 * `needs-decomposition` record can be fresh and still need the decompose stage
 * instead of implementation.
 */
export function assessmentEvidence(
  assessment: any | null | undefined,
  current: { baseSha: string; issueRevision: string },
): AssessmentEvidence {
  const check = reusableAssessment(assessment, current);
  const staleness = check.reasons.filter((reason) => STALENESS_REASONS.includes(reason));
  return { fresh: staleness.length === 0, actionable: check.reusable, reasons: check.reasons };
}

export interface AssessmentPlan {
  /** `invoke` means no evidence for this base and revision exists yet. */
  source: "supplied" | "stored" | "invoke";
  assessment: any | null;
  fresh: boolean;
  reasons: string[];
}

/** Reuse the first fresh evidence, else ask `issue-assess` for a new one. */
export function assessmentPlan(input: {
  supplied: any | null | undefined;
  stored: any | null | undefined;
  current: { baseSha: string; issueRevision: string };
}): AssessmentPlan {
  const reasons: string[] = [];
  for (const [source, candidate] of [
    ["supplied", input.supplied],
    ["stored", input.stored],
  ] as const) {
    if (!candidate) {
      reasons.push(`no-${source}-assessment`);
      continue;
    }
    const evidence = assessmentEvidence(candidate, input.current);
    if (evidence.fresh) return { source, assessment: candidate, fresh: true, reasons };
    reasons.push(...evidence.reasons.map((reason) => `${source}-${reason}`));
  }
  return { source: "invoke", assessment: null, fresh: false, reasons };
}

/** The durable key of the assessment this workflow may reuse. */
export function assessmentKey(repository: string, issue: number): string {
  return `issue-delivery/v1/${String(repository).trim().toLowerCase().replace(/\.git$/, "")}#${issue}/assessment`;
}

// ---------------------------------------------------------------------------
// Implementation gate.
// ---------------------------------------------------------------------------

export interface ImplementationGate {
  allowed: boolean;
  /** `implement` when allowed, otherwise the typed reason class. */
  outcome: "implement" | "needs-human" | "blocked" | "needs-decomposition";
  blockers: string[];
  reasons: string[];
}

/** Outcomes that may start implementation at more than low confidence. */
const IMPLEMENTING_OUTCOMES = ["ready"];
/** Outcomes a residual delivery may implement from, with triage authorization. */
const RESIDUAL_OUTCOMES = ["partially-implemented"];

/**
 * The gate before `issue-implement`. An inconclusive, low-confidence or stale
 * assessment never reaches implementation; a decomposition outcome belongs to
 * the decomposition stage. `partially-delivered` may implement only its
 * residual, and only with fresh evidence and a real residual obligation.
 */
export function implementationGate(input: {
  assessment: any | null | undefined;
  current: { baseSha: string; issueRevision: string };
  partiallyDelivered: boolean;
  hasResidual: boolean;
}): ImplementationGate {
  const evidence = assessmentEvidence(input.assessment, input.current);
  const outcome = String(input.assessment?.outcome ?? "none");
  const confidence = String(input.assessment?.confidence ?? "low");
  const reasons = [...evidence.reasons];
  const blockers: string[] = [];

  if (!evidence.fresh) {
    blockers.push(`assessment-not-fresh:${evidence.reasons.join(",")}`);
    return { allowed: false, outcome: "blocked", blockers, reasons };
  }
  if (outcome === "needs-decomposition") {
    blockers.push("assessment-needs-decomposition");
    return {
      allowed: false,
      outcome: "needs-decomposition",
      blockers,
      reasons: [...reasons, "the issue must be decomposed before implementation"],
    };
  }
  if (["needs-info", "requires-human", "needs-triage"].includes(outcome)) {
    blockers.push(`assessment-${outcome}`);
    return {
      allowed: false,
      outcome: "needs-human",
      blockers,
      reasons: [...reasons, "a person must decide before implementing"],
    };
  }
  if (outcome === "assessment-inconclusive" || confidence === "low") {
    blockers.push(`assessment-inconclusive:${outcome}@${confidence}`);
    return {
      allowed: false,
      outcome: "blocked",
      blockers,
      reasons: [...reasons, "an inconclusive or low-confidence assessment never reaches implementation"],
    };
  }
  if (IMPLEMENTING_OUTCOMES.includes(outcome)) {
    return { allowed: true, outcome: "implement", blockers, reasons };
  }
  if (input.partiallyDelivered && input.hasResidual && RESIDUAL_OUTCOMES.includes(outcome)) {
    return {
      allowed: true,
      outcome: "implement",
      blockers,
      reasons: [...reasons, "implementing the residual obligation only"],
    };
  }
  blockers.push(`assessment-not-actionable:${outcome}`);
  return { allowed: false, outcome: "blocked", blockers, reasons };
}

// ---------------------------------------------------------------------------
// Decomposition.
// ---------------------------------------------------------------------------

export interface DecompositionPlan {
  /** True only when the lifecycle invokes `issue-decompose`. */
  invoke: boolean;
  /** True when decomposition is required but publication is not authorized. */
  preview: boolean;
  reasons: string[];
}

export function decompositionPlan(input: {
  triageAction: string | null | undefined;
  assessment: any | null | undefined;
  authorize: boolean;
}): DecompositionPlan {
  const outcome = String(input.assessment?.outcome ?? "");
  const required =
    input.triageAction === "decompose" ||
    outcome === "needs-decomposition" ||
    input.assessment?.dimensions?.decomposition?.recommended === true;
  if (!required) return { invoke: false, preview: false, reasons: ["decomposition-not-required"] };
  if (!input.authorize) {
    return { invoke: false, preview: true, reasons: ["decomposition-required", "publication-not-authorized"] };
  }
  return { invoke: true, preview: false, reasons: ["decomposition-required", "publication-authorized"] };
}

// ---------------------------------------------------------------------------
// Review evidence.
// ---------------------------------------------------------------------------

/**
 * The requirements digest. `pr-review` derives the same record field from the
 * same inputs; one function per side so the fingerprints cannot drift.
 */
export function requirementsFingerprint(input: {
  objective: string;
  acceptanceCriteria: string[];
  issues: number[];
}): string {
  return sourceFingerprint({
    objective: input.objective,
    acceptanceCriteria: input.acceptanceCriteria,
    issues: input.issues,
  });
}

/** The snapshot a review or an approval must match to be evidence. */
export function reviewSnapshot(input: {
  repository: string;
  pullRequest: number;
  head: string;
  base: string;
  baseBranch: string;
  issue: number;
  issueRevision: string;
  requirementsFingerprint: string;
  reviewedAt?: string;
}): ReviewSnapshot {
  return {
    repository: String(input.repository ?? ""),
    pullRequest: Number(input.pullRequest ?? 0),
    head: String(input.head ?? ""),
    base: String(input.base ?? ""),
    baseBranch: String(input.baseBranch ?? ""),
    issueRefs: [Number(input.issue ?? 0)],
    issueRevision: String(input.issueRevision ?? ""),
    requirementsFingerprint: String(input.requirementsFingerprint ?? ""),
    reviewedAt: String(input.reviewedAt ?? ""),
  };
}

/**
 * Defensive read of a `pr-review` run result as an approval. The result is
 * transported into the durable record shape and judged by `recordApproval`, so
 * one staleness rule decides both reads.
 */
export function approvalFromResult(value: any, current: Partial<ReviewSnapshot>): ReviewApproval {
  const read = reviewApprovalFromResult(value);
  if (!read.snapshot) return read;
  return recordApproval(
    {
      ...read.snapshot,
      outcome: read.outcome as any,
      completed: value?.completed === true,
      findings: Array.isArray(value?.findings) ? value.findings : [],
      verifiedRequirements: Array.isArray(value?.verifiedRequirements) ? value.verifiedRequirements : [],
      unresolvedObligations: Array.isArray(value?.unresolvedObligations) ? value.unresolvedObligations : [],
      ciPassing: value?.ciPassing === true,
      summary: String(value?.summary ?? ""),
    },
    current,
  );
}

/** The durable review record for the exact head is the only merge evidence. */
export function approvalFromRecord(
  record: any | null | undefined,
  current: Partial<ReviewSnapshot>,
): ReviewApproval {
  return recordApproval(record ?? null, current);
}

export interface CorrectionPlan {
  correct: boolean;
  reasons: string[];
  blockingIds: string[];
  /** The `payload.review` a `pr-prepare` correction runs with. */
  prepareReview: {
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
  } | null;
}

/**
 * Which correction round, if any, the review calls for. `correctionDecision`
 * owns the budget and the no-progress rule; this function only turns that
 * verdict into the payload that addresses the findings themselves, because CI is
 * usually already green when an independent review objects.
 */
export function correctionPlan(input: {
  review: any | null | undefined;
  attempt: number;
  maxAttempts: number;
  previousBlockingIds: string[];
}): CorrectionPlan {
  const findings: ReviewFinding[] = Array.isArray(input.review?.findings) ? input.review.findings : [];
  const decision = correctionDecision({
    outcome: String(input.review?.outcome ?? ""),
    findings,
    attempt: input.attempt,
    maxAttempts: input.maxAttempts,
    previousBlockingIds: input.previousBlockingIds,
  });
  if (!decision.correct) {
    return { correct: false, reasons: decision.reasons, blockingIds: decision.blockingIds, prepareReview: null };
  }
  const blocking = findings
    .filter((finding) => finding.severity === "blocking")
    .map((finding) => ({
      id: String(finding.id),
      category: String(finding.category),
      requirement: String(finding.requirement ?? ""),
      file: String(finding.file ?? ""),
      line: typeof finding.line === "number" ? finding.line : null,
      defect: String(finding.defect ?? ""),
      correction: String(finding.correction ?? ""),
      evidence: Array.isArray(finding.evidence) ? finding.evidence.map(String) : [],
    }));
  return {
    correct: true,
    reasons: decision.reasons,
    blockingIds: decision.blockingIds,
    prepareReview: {
      reviewedHead: String(input.review?.snapshot?.head ?? ""),
      outcome: String(input.review?.outcome ?? ""),
      requirementsFingerprint: String(input.review?.snapshot?.requirementsFingerprint ?? ""),
      blocking,
      unresolved: Array.isArray(input.review?.unresolvedObligations)
        ? input.review.unresolvedObligations.map(String)
        : [],
    },
  };
}

/** Blocking finding ids recorded by a review. */
export function blockingFindings(findings: any): string[] {
  if (!Array.isArray(findings)) return [];
  return findings
    .filter((finding) => String(finding?.severity ?? "") === "blocking")
    .map((finding) => String(finding?.id ?? ""));
}

// ---------------------------------------------------------------------------
// CI evidence.
// ---------------------------------------------------------------------------

export interface CiFacts {
  passing: boolean;
  state: string;
  head: string;
  evidence: string;
  reasons: string[];
}

/** CI is evidence only for the exact head, and only when it is complete. */
export function ciEvidence(ci: any | null | undefined, head: string): CiFacts {
  const state = String(ci?.state ?? "unknown");
  const observed = String(ci?.head ?? "");
  const evidence = String(ci?.evidence ?? "missing");
  const reasons: string[] = [];
  if (state !== "passing") reasons.push(`ci-${state}`);
  if (!observed) reasons.push("ci-head-missing");
  else if (observed !== String(head ?? "")) reasons.push("ci-head-changed");
  if (evidence !== "complete") reasons.push(`ci-evidence-${evidence}`);
  return { passing: reasons.length === 0, state, head: observed, evidence, reasons };
}

// ---------------------------------------------------------------------------
// Merge gate.
// ---------------------------------------------------------------------------

export interface MergePlan {
  allowed: boolean;
  blockers: string[];
  approvedHead: string | null;
}

/**
 * The merge boundary. `approval` comes from the review record for the exact
 * prepared head; `mergeGate` additionally requires authorization, green CI on
 * that candidate, a ready implementation phase and no unresolved finding.
 */
export function mergePlan(input: {
  authorized: boolean;
  outcome: DeliveryOutcome | null;
  approval: ReviewApproval;
  currentHead: string;
  ciPassing: boolean;
  implementationPhase: string | null;
  unresolvedFindings: string[];
}): MergePlan {
  const approvedHead = input.approval.approved ? (input.approval.snapshot?.head ?? null) : null;
  const gate = mergeGate({
    authorized: input.authorized,
    outcome: input.outcome,
    approvedHead,
    currentHead: input.currentHead,
    reviewBlockers: input.approval.blockers,
    ciPassing: input.ciPassing,
    implementationPhase: input.implementationPhase,
    unresolvedFindings: input.unresolvedFindings,
  });
  const blockers = [...gate.blockers];
  if (!input.approval.approved) {
    for (const blocker of input.approval.blockers) {
      if (!blockers.includes(blocker)) blockers.push(blocker);
    }
    if (!blockers.includes("no-approved-head")) blockers.push("no-approved-head");
  }
  return { allowed: blockers.length === 0, blockers, approvedHead };
}

// ---------------------------------------------------------------------------
// Resume and final verdict.
// ---------------------------------------------------------------------------

export interface ResumePlan {
  startStage: DeliveryStage;
  restart: boolean;
  reasons: string[];
}

/**
 * Where a new or interrupted run resumes. `reconcileStage` invalidates the
 * recorded position when the base or the issue moved; `resumeStage` then keeps
 * the lifecycle honest about the pull request, the approval and CI.
 */
export function resumePlan(input: {
  state: Partial<DeliveryState> | null | undefined;
  current: { baseSha: string; issueRevision: string };
  hasPullRequest: boolean;
  approvedHead: string | null;
  currentHead: string | null;
  ciPassing: boolean;
}): ResumePlan {
  const reconciled = reconcileStage({
    state: input.state ?? null,
    current: input.current,
    hasPullRequest: input.hasPullRequest,
  });
  const startStage = reconciled.restart
    ? "triage"
    : resumeStage({
        stage: reconciled.stage,
        hasPullRequest: input.hasPullRequest,
        approvedHead: input.approvedHead,
        currentHead: input.currentHead,
        ciPassing: input.ciPassing,
      });
  return { startStage, restart: reconciled.restart, reasons: reconciled.reasons };
}

export interface DeliveryVerdict {
  outcome: DeliveryOutcome;
  stage: DeliveryStage;
  reasons: string[];
}

/**
 * The single typed outcome the run reports. Order matters: a triage terminal
 * outranks everything, and a merge whose integrated verification failed is not a
 * delivery.
 */
export function deliveryVerdict(input: {
  mode: DeliveryMode;
  triageTerminal: DeliveryOutcome | null;
  decompositionRequired: boolean;
  humanDecisionRequired: boolean;
  budgetExhausted: boolean;
  implementationAccepted: boolean;
  reviewOutcome: string | null;
  approved: boolean;
  merged: boolean;
  staleApproval: boolean;
  mergeDelivery: string | null;
  integratedVerification: boolean;
  blockers: string[];
}): DeliveryVerdict {
  const reasons: string[] = [];
  if (input.triageTerminal) {
    reasons.push(`triage-terminal:${input.triageTerminal}`);
    return { outcome: input.triageTerminal, stage: "done", reasons };
  }
  if (input.decompositionRequired) {
    reasons.push("decomposition-required", "no-implementation-in-this-run");
    return { outcome: "needs-decomposition", stage: "done", reasons };
  }
  if (input.humanDecisionRequired) {
    reasons.push("human-decision-required");
    return { outcome: "needs-human", stage: "done", reasons };
  }
  if (input.budgetExhausted) {
    reasons.push("correction-budget-exhausted");
    return { outcome: "budget-exhausted", stage: "done", reasons };
  }
  if (!input.implementationAccepted) {
    reasons.push("implementation-not-accepted");
    return { outcome: "blocked", stage: "done", reasons };
  }
  if (input.staleApproval) {
    reasons.push("merge-rejected-a-stale-approval", "nothing-was-merged");
    return { outcome: "blocked", stage: "merge", reasons };
  }
  if (input.merged) {
    if (input.mergeDelivery === "merged-validated" && input.integratedVerification) {
      reasons.push("merged-and-integrated-verification-passed");
      return { outcome: "delivered", stage: "verify", reasons };
    }
    reasons.push(
      `merged-without-integrated-verification:${input.mergeDelivery ?? "unknown"}`,
      "a-merge-is-not-a-delivery-without-green-integrated-ci",
    );
    return { outcome: "blocked", stage: "verify", reasons };
  }
  if (input.mode === "review-only") {
    if (input.approved) {
      reasons.push("reviewed-and-approved-for-the-exact-head", "merge-not-authorized");
      return { outcome: "reviewed", stage: "done", reasons };
    }
    reasons.push(`review-${input.reviewOutcome ?? "missing"}`, "merge-not-authorized");
    return { outcome: "blocked", stage: "done", reasons };
  }
  reasons.push("merge-not-reached", ...input.blockers.slice(0, 5));
  return { outcome: "blocked", stage: "done", reasons };
}

/** One journaled child record; a future orchestrator consumes it, never prose. */
export function childRun(
  stage: string,
  workflow: string,
  run: string,
  outcome: string,
): { stage: string; workflow: string; run: string; outcome: string } {
  return { stage, workflow, run, outcome };
}
