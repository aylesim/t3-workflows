// Pure decision surface for `issue-triage`.
//
// The gate itself lives in `workflows/shared/triage-contract.ts` (triageDecision,
// actionFromAssessment, triageValidity, triageAuthorization). This module only
// composes that gate with two things the gate deliberately does not own:
//
//   1. the single read-only triage session's evidence, and
//   2. the publication plan (labels, residual sub-issue, blocked-by edges).
//
// It has no T3, Effect, filesystem or network access, so `node --test` proves the
// routing, residual, hierarchy and mutation-authorization rules directly. The
// definition imports these helpers; it never re-derives their rules.

import {
  DEFAULT_LABELS,
  type LabelMapping,
} from "../issue-assess/assess-v9.ts";
import {
  DELIVERY_STATES,
  REQUIREMENTS_STATES,
  triageValidity,
  type DeliveryState,
  type RequirementsState,
  type TriageAction,
  type TriageDecision,
  type TriageFacts,
  type TriageMode,
  type TriageRecord,
  type TriageResidual,
} from "../shared/triage-contract.ts";
import {
  assessmentFresh,
  normalizeRepository,
  normalizeTitle,
  publicationIntentId,
  publicationRecoveryDecision,
  type RecoveryDecision,
} from "../issue-decompose/decompose-core-v2.ts";

export type Confidence = "low" | "medium" | "high";

function numberInRange(value: unknown, fallback: number, min: number, max: number): number {
  const candidate = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(max, Math.max(min, candidate));
}

export { numberInRange };

function oneOf<T extends string>(values: readonly T[], value: unknown, fallback: T): T {
  return typeof value === "string" && (values as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

export function labelMappingFrom(overrides: any = {}): LabelMapping {
  return {
    needsTriage: overrides?.needsTriage ?? DEFAULT_LABELS.needsTriage,
    needsInfo: overrides?.needsInfo ?? DEFAULT_LABELS.needsInfo,
    readyForAgent: overrides?.readyForAgent ?? DEFAULT_LABELS.readyForAgent,
    readyForHuman: overrides?.readyForHuman ?? DEFAULT_LABELS.readyForHuman,
    wontfix: overrides?.wontfix ?? DEFAULT_LABELS.wontfix,
    wayfinderPrefix: overrides?.wayfinderPrefix ?? DEFAULT_LABELS.wayfinderPrefix,
  };
}

// ---------------------------------------------------------------------------
// Session evidence.
// ---------------------------------------------------------------------------

/**
 * What the single triage session may report. Every value is an observation it
 * made while reading; none of them grants implementation authorization.
 */
export const TRIAGE_CLASSIFICATIONS = [
  "implementation",
  "missing-requirements",
  "human-decision",
  "duplicate",
  "obsolete",
  "delivered",
  "partial",
  "unverified-behaviour",
  "dependency",
  "oversized",
  "human-only",
  "inconclusive",
] as const;

export type TriageClassification = (typeof TRIAGE_CLASSIFICATIONS)[number];

export const EVIDENCE_KINDS = ["pull-request", "test", "documentation", "commit", "assessment"] as const;

export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export interface TriageEvidence {
  classification: TriageClassification;
  rationale: string;
  confidence: Confidence;
  requirements: RequirementsState;
  delivery: DeliveryState;
  /** Only criteria that already exist in the issue text; never invented. */
  acceptanceCriteria: string[];
  missingInformation: string[];
  humanDecisions: string[];
  contradictions: string[];
  dependencies: Array<{ number: number; reason: string }>;
  residual: TriageResidual | null;
  evidence: Array<{ ref: string; kind: EvidenceKind; detail: string }>;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.map((entry) => String(entry ?? "").trim()).filter(Boolean).slice(0, 40)
    : [];
}

function residualOf(raw: any): TriageResidual | null {
  if (!raw || typeof raw !== "object") return null;
  const title = String(raw.title ?? "").trim();
  const requirement = String(raw.requirement ?? "").trim();
  if (!title || !requirement) return null;
  const deliveredBy = Array.isArray(raw.deliveredBy)
    ? raw.deliveredBy.map((value: unknown) => Number(value)).filter((value: number) => Number.isInteger(value) && value > 0)
    : [];
  return {
    title,
    requirement,
    acceptanceCriteria: stringArray(raw.acceptanceCriteria),
    evidence: stringArray(raw.evidence),
    deliveredBy: [...new Set(deliveredBy)],
  };
}

/** Tolerant normalization of the agent's structured result. */
export function normalizeTriageEvidence(raw: any): TriageEvidence {
  const dependencies = Array.isArray(raw?.dependencies)
    ? raw.dependencies
        .map((entry: any) => ({ number: Number(entry?.number), reason: String(entry?.reason ?? "").trim() }))
        .filter((entry: { number: number }) => Number.isInteger(entry.number) && entry.number > 0)
    : [];
  const evidence = Array.isArray(raw?.evidence)
    ? raw.evidence
        .map((entry: any) => ({
          ref: String(entry?.ref ?? "").trim(),
          kind: oneOf(EVIDENCE_KINDS, entry?.kind, "documentation"),
          detail: String(entry?.detail ?? "").trim(),
        }))
        .filter((entry: { ref: string }) => entry.ref !== "")
    : [];
  return {
    classification: oneOf(TRIAGE_CLASSIFICATIONS, raw?.classification, "inconclusive"),
    rationale: String(raw?.rationale ?? "").trim(),
    confidence: oneOf(["low", "medium", "high"] as const, raw?.confidence, "low"),
    requirements: oneOf(REQUIREMENTS_STATES, raw?.requirements, "unknown"),
    delivery: oneOf(DELIVERY_STATES, raw?.delivery, "none"),
    acceptanceCriteria: stringArray(raw?.acceptanceCriteria),
    missingInformation: stringArray(raw?.missingInformation),
    humanDecisions: stringArray(raw?.humanDecisions),
    contradictions: stringArray(raw?.contradictions),
    dependencies: [...new Map(dependencies.map((entry) => [entry.number, entry])).values()],
    residual: residualOf(raw?.residual),
    evidence,
  };
}

/** The route implied by the session's classification (never `implement`). */
export function actionFromEvidence(evidence: TriageEvidence): TriageAction {
  switch (evidence.classification) {
    case "missing-requirements":
      return "needs-info";
    case "human-decision":
    case "human-only":
      return "requires-human";
    case "duplicate":
      return "duplicate";
    case "obsolete":
      return "obsolete";
    case "delivered":
      return "already-delivered";
    case "partial":
      return "partially-delivered";
    case "dependency":
      return "blocked";
    case "oversized":
      return "decompose";
    // "implementation" is deliberately absent: the session may describe genuine
    // implementation work, but it may not mint implementation authorization. See
    // combineTriageAction.
    case "implementation":
    case "unverified-behaviour":
    case "inconclusive":
    default:
      return "inconclusive";
  }
}

// ---------------------------------------------------------------------------
// Composing gate, assessment and evidence.
// ---------------------------------------------------------------------------

export interface CombinedAction {
  action: TriageAction;
  reasons: string[];
}

/**
 * The single composition rule. The deterministic gate wins whenever it already
 * decided; otherwise the assessment decides; otherwise the session decides —
 * except that neither the session nor an inconclusive assessment may ever
 * produce `implement`. Implementation needs the assessment's own `ready`
 * outcome (or a fresh published triage record the gate already trusted).
 */
export function combineTriageAction(input: {
  gate: Pick<TriageDecision, "action" | "implements">;
  assessmentAction: TriageAction | null;
  evidenceAction: TriageAction | null;
}): CombinedAction {
  const reasons: string[] = [];
  if (input.gate.action !== "assess") {
    return {
      action: input.gate.action,
      reasons: [`the deterministic triage gate routed this issue to ${input.gate.action}`],
    };
  }
  if (input.assessmentAction === "implement") {
    return { action: "implement", reasons: ["the assessment reported ready requirements with usable confidence"] };
  }
  if (input.assessmentAction && input.assessmentAction !== "inconclusive") {
    return { action: input.assessmentAction, reasons: [`the assessment routed this issue to ${input.assessmentAction}`] };
  }
  if (input.assessmentAction === "inconclusive") {
    reasons.push("the assessment was inconclusive; an inconclusive assessment never authorizes implementation");
  } else if (input.assessmentAction === null) {
    reasons.push("no usable assessment exists; triage evidence alone cannot authorize implementation");
  }
  if (input.evidenceAction && input.evidenceAction !== "implement" && input.evidenceAction !== "inconclusive") {
    reasons.push(`the triage session routed this issue to ${input.evidenceAction}`);
    return { action: input.evidenceAction, reasons };
  }
  reasons.push("no reliable route was established");
  return { action: "inconclusive", reasons };
}

const CONSEQUENTIAL_ACTIONS: TriageAction[] = [
  "implement",
  "decompose",
  "partially-delivered",
  "already-delivered",
];

/**
 * The strong profile is exceptional. It is used only when the evidence itself
 * justifies a challenge: contradictions that move a consequential route, low
 * confidence on a consequential route, or a disagreement with the assessment.
 * Ordinary triage (needs-info, requires-human, duplicate, obsolete) never needs
 * it.
 */
export function escalationDecision(input: {
  evidence: TriageEvidence;
  action: TriageAction;
  assessmentAction: TriageAction | null;
}): { escalate: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const consequential = CONSEQUENTIAL_ACTIONS.includes(input.action);
  if (consequential && input.evidence.confidence === "low") {
    reasons.push("low confidence on a consequential routing change");
  }
  if (consequential && input.evidence.contradictions.length > 0) {
    reasons.push("contradictory evidence on a consequential routing change");
  }
  if (
    input.assessmentAction &&
    input.assessmentAction !== "inconclusive" &&
    input.assessmentAction !== input.action
  ) {
    reasons.push(`the assessment routed ${input.assessmentAction} while triage routed ${input.action}`);
  }
  return { escalate: reasons.length > 0, reasons };
}

/** A disagreement between the two sessions is inconclusive, never a guess. */
export function reconcileStrong(input: {
  first: TriageAction;
  second: TriageAction;
}): { agreed: boolean; action: TriageAction; reasons: string[] } {
  if (input.first === input.second) {
    return { agreed: true, action: input.second, reasons: ["both triage sessions agree"] };
  }
  return {
    agreed: false,
    action: "inconclusive",
    reasons: [`the first and stronger triage sessions disagree (${input.first} vs ${input.second})`],
  };
}

/**
 * The strong session's route. It may confirm `implement` when the assessment
 * already authorized it and the session also reports genuine implementation
 * work, but it can never mint `implement` on its own.
 */
export function strongAction(first: TriageAction, second: TriageEvidence): TriageAction {
  const mapped = actionFromEvidence(second);
  if (mapped === "inconclusive" && second.classification === "implementation" && first === "implement") {
    return "implement";
  }
  return mapped;
}

/**
 * Final deterministic guard on the route. `implement` is the only action that
 * grants implementation authorization, so it is re-checked against the evidence
 * that was actually collected: sufficient requirements, no earlier delivery, and
 * non-low confidence. When the evidence does not support it the route degrades to
 * the honest weaker action instead of applying a ready label to pass a gate.
 */
export function settleAction(input: {
  action: TriageAction;
  requirements: RequirementsState;
  delivery: DeliveryState;
  confidence: Confidence;
}): { action: TriageAction; reasons: string[] } {
  if (input.action !== "implement") return { action: input.action, reasons: [] };
  if (input.delivery === "delivered" || input.delivery === "superseded") {
    return {
      action: input.delivery === "superseded" ? "obsolete" : "already-delivered",
      reasons: [`implementation is not needed: delivery is ${input.delivery}`],
    };
  }
  if (input.delivery === "partial") {
    return {
      action: "partially-delivered",
      reasons: ["part of the work is already delivered; implementation would duplicate it"],
    };
  }
  if (input.requirements === "missing") {
    return { action: "needs-info", reasons: ["implementation needs requirements that are still missing"] };
  }
  if (input.requirements === "needs-decision") {
    return { action: "requires-human", reasons: ["a human decision is required before implementation"] };
  }
  if (input.requirements === "contradictory") {
    return { action: "inconclusive", reasons: ["the requirements contradict each other; implementation cannot start"] };
  }
  if (input.requirements !== "sufficient") {
    return { action: "inconclusive", reasons: ["requirement sufficiency was not established"] };
  }
  if (input.confidence === "low") {
    return { action: "inconclusive", reasons: ["low-confidence evidence does not authorize implementation"] };
  }
  return { action: "implement", reasons: ["requirements are sufficient and no delivery was observed"] };
}

// ---------------------------------------------------------------------------
// Assessment reuse.
// ---------------------------------------------------------------------------

/**
 * A supplied assessment is reused only for the exact revision it assessed. The
 * structural mismatch check is `assessmentFresh`, shared with issue-decompose;
 * this wrapper adds the presence checks triage needs before mapping it.
 */
export function assessmentReadiness(
  supplied: any,
  current: { baseSha: string; issueRevision: string; decisionPaths: string[] },
): { reuse: boolean; reasons: string[] } {
  if (!supplied) return { reuse: false, reasons: ["no-assessment-supplied"] };
  const reasons: string[] = [];
  if (String(supplied.outcome ?? "") === "") reasons.push("assessment-has-no-outcome");
  const freshness = assessmentFresh(supplied, current);
  reasons.push(...freshness.reasons);
  return { reuse: reasons.length === 0, reasons };
}

// ---------------------------------------------------------------------------
// Deterministic facts for the gate.
// ---------------------------------------------------------------------------

/**
 * Analysis workflows are not implementation work. Excluding them keeps the
 * gate's "work already in progress" check honest: a paused assessment or another
 * triage run is not an open PR.
 */
export const ANALYSIS_WORKFLOWS = ["issue-assess", "issue-decompose", "issue-triage"] as const;

export function buildTriageFacts(input: {
  labels: string[];
  state: string;
  activeRuns: Array<{ id: string; workflow: string; status: string }>;
  openPullRequests: number[];
  blockedBy: Array<{ number: number; state: string }>;
  openChildren: number[];
  parentNumber: number | null;
  parentState: string | null;
  record: TriageRecord | null;
  current: { baseSha: string; issueRevision: string; state: string };
}): {
  facts: TriageFacts;
  validity: { fresh: boolean; reasons: string[] };
  previousAction: TriageAction | null;
  ignoredRecord: string[];
} {
  const validity = triageValidity(input.record, input.current);
  const ignoredRecord: string[] = [];
  if (input.record && !validity.fresh) {
    ignoredRecord.push(...validity.reasons.map((reason) => `stale-record:${reason}`));
  }
  // A preview record is a proposal, not permission. It may inform routing for
  // non-implementation actions, but an `implement` action in a preview record is
  // ignored here so the gate re-derives from evidence; triageAuthorization also
  // refuses a preview record, so the two boundaries agree.
  let previousAction: TriageAction | null = null;
  if (input.record && validity.fresh) {
    if (input.record.mode === "publish") {
      previousAction = input.record.action;
    } else if (input.record.action !== "implement") {
      previousAction = input.record.action;
    } else {
      ignoredRecord.push("preview-record-cannot-authorize");
    }
  }
  return {
    facts: {
      labels: input.labels,
      state: input.state,
      activeRuns: input.activeRuns,
      openPullRequests: input.openPullRequests.map((number) => ({ number })),
      openBlockedBy: input.blockedBy
        .filter((entry) => String(entry.state).toUpperCase() === "OPEN")
        .map((entry) => entry.number),
      openChildren: input.openChildren,
      parentNumber: input.parentNumber,
      parentState: input.parentState,
      previousAction,
    },
    validity,
    previousAction,
    ignoredRecord,
  };
}

// ---------------------------------------------------------------------------
// Requirements, delivery and dependencies.
// ---------------------------------------------------------------------------

function assessmentRequirementStatus(assessment: any): string {
  return String(assessment?.dimensions?.requirements?.status ?? "");
}

/**
 * Requirement sufficiency is decided from evidence, not from a summary. The
 * session cannot upgrade a missing/ambiguous assessment, and "sufficient"
 * without any criteria is not evidence.
 */
export function resolveRequirementsState(input: {
  action: TriageAction;
  evidence: TriageEvidence | null;
  assessment: any | null;
  extraction: "complete" | "partial" | "none";
  originalCriteria: string[];
}): { state: RequirementsState; reasons: string[] } {
  const reasons: string[] = [];
  const contradictions = [
    ...(Array.isArray(input.assessment?.requirements?.contradictions) ? input.assessment.requirements.contradictions : []),
    ...(input.evidence?.contradictions ?? []),
  ].filter(Boolean);
  if (contradictions.length > 0) {
    reasons.push(`contradictory requirement evidence: ${contradictions.length} item(s)`);
    return { state: "contradictory", reasons };
  }
  const decisions = [
    ...(Array.isArray(input.assessment?.requirements?.missingDecisions) ? input.assessment.requirements.missingDecisions : []),
    ...(input.evidence?.humanDecisions ?? []),
  ].filter(Boolean);
  if (decisions.length > 0) {
    reasons.push(`a human decision is required: ${decisions.length} item(s)`);
    return { state: "needs-decision", reasons };
  }
  const interpreted = Array.isArray(input.assessment?.requirements?.interpretedAcceptanceCriteria)
    ? input.assessment.requirements.interpretedAcceptanceCriteria
    : [];
  const hasCriteria =
    input.originalCriteria.length > 0 ||
    interpreted.length > 0 ||
    (input.evidence?.acceptanceCriteria.length ?? 0) > 0;
  const claims = [input.evidence?.requirements, assessmentStatusState(assessmentRequirementStatus(input.assessment))];
  if (input.evidence?.missingInformation?.length) {
    reasons.push("the triage session listed missing information");
    return { state: "missing", reasons };
  }
  if (claims.includes("missing")) {
    reasons.push("requirement evidence is insufficient");
    return { state: "missing", reasons };
  }
  if (claims.includes("unknown")) {
    reasons.push("requirement sufficiency is unknown");
    return { state: "unknown", reasons };
  }
  if (claims.includes("sufficient")) {
    if (!hasCriteria) {
      reasons.push("a sufficient claim without any acceptance criterion is not evidence");
      return { state: "unknown", reasons };
    }
    reasons.push("requirements are supported by criteria and evidence");
    return { state: "sufficient", reasons };
  }
  // A gate that already decided the issue needs information (or a human) is not
  // overridden by structured criteria existing in the body.
  if (input.action === "needs-info") {
    reasons.push("triage concluded the issue needs information");
    return { state: "missing", reasons };
  }
  if (input.action === "requires-human") {
    reasons.push("triage concluded a human decision is required");
    return { state: "needs-decision", reasons };
  }
  if (input.extraction === "complete" && hasCriteria) {
    reasons.push("the issue states acceptance criteria and no contradiction was observed");
    return { state: "sufficient", reasons };
  }
  reasons.push("requirement sufficiency was not established");
  return { state: "unknown", reasons };
}

function assessmentStatusState(status: string): RequirementsState | null {
  if (status === "sufficient") return "sufficient";
  if (status === "ambiguous") return "missing";
  if (status === "contradictory") return "contradictory";
  if (status === "requires-human-decision") return "needs-decision";
  return null;
}

/**
 * A merged pull request proves what was delivered, not that the original
 * requirements are complete. Delivery therefore only reaches `delivered` with
 * explicit completion evidence.
 */
export function resolveDeliveryState(input: {
  action: TriageAction;
  evidence: TriageEvidence | null;
  assessment: any | null;
  mergedPullRequests: number[];
}): { state: DeliveryState; reasons: string[] } {
  const reasons: string[] = [];
  if (input.action === "duplicate" || input.action === "obsolete") {
    reasons.push("the issue is superseded by other work");
    return { state: "superseded", reasons };
  }
  if (input.action === "partially-delivered") {
    reasons.push("triage found delivered and remaining obligations");
    return { state: "partial", reasons };
  }
  if (input.action === "already-delivered") {
    const verified =
      input.assessment?.outcome === "already-implemented" || input.evidence?.delivery === "delivered";
    if (verified) {
      reasons.push("completion evidence verifies the original requirements");
      return { state: "delivered", reasons };
    }
    reasons.push("delivery is claimed but not verified against the original requirements");
    return { state: "unverified", reasons };
  }
  if (input.assessment?.outcome === "partially-implemented") {
    reasons.push("the assessment found partial completion");
    return { state: "partial", reasons };
  }
  if (input.evidence?.delivery && input.evidence.delivery !== "none") {
    const claimed = input.evidence.delivery;
    if (claimed === "delivered" && input.mergedPullRequests.length === 0) {
      reasons.push("a delivered claim has no merged pull request or completion evidence behind it");
      return { state: "unverified", reasons };
    }
    if (claimed === "unverified") {
      reasons.push("existing behaviour was observed, but the original requirements are not verified");
      return { state: "unverified", reasons };
    }
    reasons.push(`the triage session observed delivery state ${claimed}`);
    return { state: claimed, reasons };
  }
  if (input.mergedPullRequests.length > 0) {
    reasons.push("merged pull requests exist, but requirement completion was not verified");
    return { state: "unverified", reasons };
  }
  return { state: "none", reasons: ["no delivered work was observed"] };
}

export interface TriageDependency {
  number: number;
  state: string;
  relation: "blocked-by";
  reason: string;
  source: "native" | "explicit" | "evidence";
}

/**
 * Native blocked-by edges are execution dependencies. The requirements text and
 * the session may add explicit ones; a session-named dependency must already be
 * a known issue, so a hallucinated number cannot become a permanent edge.
 */
export function collectDependencies(input: {
  /** The issue being triaged; it can never block itself. */
  issue?: number;
  blockedBy: Array<{ number: number; state: string }>;
  explicit: number[];
  linked: Array<{ number: number; state: string }>;
  evidence: Array<{ number: number; reason: string }> | null;
  knownIssues: number[];
}): { dependencies: TriageDependency[]; unknown: number[] } {
  const byNumber = new Map<number, TriageDependency>();
  for (const entry of input.blockedBy) {
    if (entry.number === input.issue) continue;
    byNumber.set(entry.number, {
      number: entry.number,
      state: String(entry.state || "UNKNOWN").toUpperCase(),
      relation: "blocked-by",
      reason: "native blocked-by relationship",
      source: "native",
    });
  }
  const linked = new Map(input.linked.map((entry) => [entry.number, String(entry.state || "UNKNOWN").toUpperCase()]));
  for (const number of input.explicit) {
    if (number === input.issue || byNumber.has(number)) continue;
    byNumber.set(number, {
      number,
      state: linked.get(number) ?? "UNKNOWN",
      relation: "blocked-by",
      reason: "declared in the issue text",
      source: "explicit",
    });
  }
  const known = new Set(input.knownIssues);
  for (const dependency of input.evidence ?? []) {
    if (dependency.number === input.issue) continue;
    if (byNumber.has(dependency.number) || !known.has(dependency.number)) continue;
    byNumber.set(dependency.number, {
      number: dependency.number,
      state: linked.get(dependency.number) ?? "UNKNOWN",
      relation: "blocked-by",
      reason: dependency.reason || "named by the triage session",
      source: "evidence",
    });
  }
  const dependencies = [...byNumber.values()].sort((left, right) => left.number - right.number);
  return {
    dependencies,
    unknown: dependencies.filter((entry) => entry.state === "UNKNOWN").map((entry) => entry.number),
  };
}

// ---------------------------------------------------------------------------
// Evidence, human decisions and blockers.
// ---------------------------------------------------------------------------

export function collectEvidence(input: {
  assessment: any | null;
  pullRequests: Array<{ number: number; title: string; state: string; mergedAt: string | null }>;
  evidence: TriageEvidence | null;
}): Array<{ ref: string; kind: EvidenceKind; detail: string }> {
  const items: Array<{ ref: string; kind: EvidenceKind; detail: string }> = [];
  if (input.assessment) {
    items.push({
      ref: "issue-assess",
      kind: "assessment",
      detail: `${String(input.assessment.outcome ?? "unknown")} at ${String(input.assessment.confidence ?? "low")} confidence: ${String(input.assessment.rationale ?? "").slice(0, 400)}`,
    });
  }
  for (const pullRequest of input.pullRequests) {
    items.push({
      ref: `PR #${pullRequest.number}`,
      kind: "pull-request",
      detail: `${pullRequest.state}${pullRequest.mergedAt ? `, merged ${pullRequest.mergedAt}` : ""}: ${pullRequest.title}`.slice(0, 400),
    });
  }
  for (const entry of input.evidence?.evidence ?? []) {
    items.push({ ref: entry.ref.slice(0, 200), kind: entry.kind, detail: entry.detail.slice(0, 600) });
  }
  const seen = new Set<string>();
  return items
    .filter((item) => {
      const key = `${item.kind}|${item.ref}|${item.detail}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 24);
}

export function humanDecisionsFrom(input: {
  evidence: TriageEvidence | null;
  assessment: any | null;
  action: TriageAction;
}): string[] {
  const decisions = [
    ...(input.evidence?.humanDecisions ?? []),
    ...(Array.isArray(input.assessment?.requirements?.missingDecisions)
      ? input.assessment.requirements.missingDecisions.map((entry: unknown) => String(entry))
      : []),
  ].filter(Boolean);
  if (input.action === "requires-human" && decisions.length === 0) {
    decisions.push("triage routed this issue to a human; the deciding question must be recorded before implementation");
  }
  return [...new Set(decisions)].slice(0, 20);
}

export function blockersFrom(input: {
  gate: Pick<TriageDecision, "blockers">;
  assessment: any | null;
  evidence: TriageEvidence | null;
  action: TriageAction;
  dependencies: TriageDependency[];
  /** A residual obligation actually survived traceability and validation. */
  hasResidual: boolean;
}): string[] {
  const blockers = [...input.gate.blockers];
  for (const dependency of input.dependencies) {
    if (dependency.state === "OPEN") blockers.push(`open-dependency:#${dependency.number}`);
    else if (dependency.state === "UNKNOWN") blockers.push(`unverified-dependency:#${dependency.number}`);
  }
  if (Array.isArray(input.assessment?.dimensions?.execution?.blockers)) {
    blockers.push(...input.assessment.dimensions.execution.blockers.map((entry: unknown) => String(entry)));
  }
  if (input.action === "inconclusive") blockers.push("triage-inconclusive");
  // Partial delivery with no traceable residual means the remaining obligation
  // is unrecorded. That must block, not silently authorize implementation.
  if (input.action === "partially-delivered" && !input.hasResidual) {
    blockers.push("partial-delivery-without-residual");
  }
  if (input.evidence?.missingInformation?.length) {
    blockers.push(...input.evidence.missingInformation.map((item) => `missing-information: ${item}`));
  }
  return [...new Set(blockers)].slice(0, 30);
}

// ---------------------------------------------------------------------------
// Residual obligations.
// ---------------------------------------------------------------------------

export function normalizeRequirementText(value: string): string {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[\u201c\u201d\u201e\u00ab\u00bb]/g, '"')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\s+/g, " ")
    .replace(/[.;:,]+$/g, "")
    .trim();
}

/** True only when the text already exists in the issue's own acceptance criteria. */
export function traceableToOriginal(candidate: string, originalCriteria: string[]): boolean {
  const target = normalizeRequirementText(candidate);
  if (target.length < 12) return false;
  return originalCriteria.some((criterion) => normalizeRequirementText(criterion).includes(target));
}

/**
 * A residual is never a rewritten requirement. Its obligation and each of its
 * acceptance criteria must be quoted from the original issue, and the PRs it
 * builds on must be the merged PRs actually observed for this issue.
 */
export function validateResidual(
  residual: TriageResidual | null,
  input: { originalCriteria: string[]; mergedPullRequests: number[] },
): { ok: boolean; errors: string[] } {
  if (!residual) return { ok: false, errors: ["no residual obligation was supplied"] };
  const errors: string[] = [];
  if (!residual.title.trim()) errors.push("the residual has no title");
  if (!residual.requirement.trim()) errors.push("the residual has no requirement");
  if (!traceableToOriginal(residual.requirement, input.originalCriteria)) {
    errors.push("the residual requirement is not a verbatim part of an original acceptance criterion");
  }
  for (const criterion of residual.acceptanceCriteria) {
    if (!traceableToOriginal(criterion, input.originalCriteria)) {
      errors.push(`the residual acceptance criterion is not in the original issue: ${criterion.slice(0, 120)}`);
    }
  }
  if (residual.acceptanceCriteria.length === 0) {
    errors.push("the residual has no acceptance criterion taken from the original issue");
  }
  for (const number of residual.deliveredBy) {
    if (!input.mergedPullRequests.includes(number)) {
      errors.push(`the residual claims delivery by PR #${number}, which is not a merged pull request for this issue`);
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Derive a residual from the assessment's own criterion-level completion
 * evidence. It only ever quotes an original criterion verbatim; a criterion the
 * assessment invented is dropped rather than promoted into a new ticket.
 */
export function residualFromAssessment(
  assessment: any,
  input: { originalCriteria: string[]; deliveredBy: number[]; issueNumber: number },
): TriageResidual | null {
  if (!assessment || assessment.outcome !== "partially-implemented") return null;
  const criteria: any[] = Array.isArray(assessment?.completion?.criteria)
    ? assessment.completion.criteria
    : [];
  const remaining = criteria.find(
    (criterion) =>
      ["partially-verified", "unverified"].includes(String(criterion?.status ?? "")) &&
      traceableToOriginal(String(criterion?.requirement ?? ""), input.originalCriteria),
  );
  if (!remaining) return null;
  const requirement = String(remaining.requirement).trim();
  const title = requirement.length > 100 ? `${requirement.slice(0, 97)}...` : requirement;
  return {
    title,
    requirement,
    acceptanceCriteria: [requirement],
    evidence: Array.isArray(remaining.evidence) ? remaining.evidence.map((entry: unknown) => String(entry)) : [],
    deliveredBy: [...new Set(input.deliveredBy)],
  };
}

export function residualSlug(title: string): string {
  const raw = String(title ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  const slug = raw.length >= 2 ? raw : `residual${raw ? `-${raw}` : ""}`;
  return /^[a-z]/.test(slug) ? slug : `r${slug}`.slice(0, 40);
}

/**
 * Stable residual identity, independent of the run id and base SHA, so a
 * recovery run recognizes an issue an earlier attempt created. It reuses the
 * decomposition publication intent so both workflows hash identity the same way.
 */
export function residualIntentId(repository: string, parent: number, slug: string, title: string): string {
  return publicationIntentId(repository, parent, slug, title);
}

export function residualMarker(parent: number, slug: string, intentId: string): string {
  return `<!-- t3-issue-triage: parent=${parent} residual=${slug} intent=${intentId} -->`;
}

export function parseTriageMarker(
  body: string,
): { parent: number; residualSlug: string; intentId: string | null } | null {
  const match = String(body ?? "").match(
    /<!--\s*t3-issue-triage:\s*parent=(\d+)\s+residual=([a-z0-9-]+)(?:\s+intent=([a-zA-Z0-9_-]+))?\s*-->/,
  );
  return match
    ? { parent: Number(match[1]), residualSlug: match[2], intentId: match[3] ?? null }
    : null;
}

export interface ResidualCandidate {
  number: number;
  url: string;
  nodeId: string;
  title: string;
  state: string;
  body: string;
  parentNumber: number | null;
}

/**
 * Repository lookup result. More than one match is ambiguous and stops the
 * publication; it is never resolved by creating another issue.
 */
export function matchResidualCandidates(
  candidates: ResidualCandidate[],
  target: { parent: number; slug: string; intentId: string; title: string },
): { ok: boolean; found: ResidualCandidate | null; ambiguous: boolean; error?: string } {
  const matches = candidates.filter((candidate) => {
    const marker = parseTriageMarker(candidate.body);
    if (!marker || marker.parent !== target.parent || marker.residualSlug !== target.slug) return false;
    if (marker.intentId !== null && marker.intentId !== target.intentId) return false;
    if (marker.intentId === null && normalizeTitle(candidate.title) !== normalizeTitle(target.title)) return false;
    if (candidate.parentNumber !== null && candidate.parentNumber !== target.parent) return false;
    return true;
  });
  if (matches.length > 1) {
    return {
      ok: true,
      found: null,
      ambiguous: true,
      error: `multiple issues match residual intent ${target.intentId}: ${matches.map((match) => `#${match.number}`).join(", ")}`,
    };
  }
  return { ok: true, found: matches[0] ?? null, ambiguous: false };
}

/** Reuses the decomposition recovery rule; this workflow never invents its own. */
export function residualRecoveryDecision(input: {
  phase: "intent" | "created" | "unresolved" | null;
  remoteFound: boolean;
  nativeChildFound: boolean;
  ambiguous: boolean;
}): RecoveryDecision {
  return publicationRecoveryDecision(input);
}

export function residualRecordKey(repository: string, parent: number, slug: string): string {
  return `issue-triage/${normalizeRepository(repository)}#${parent}/residual/${slug}`;
}

export function assessInvokeKey(repository: string, issue: number, runId: string): string {
  return `issue-triage/${normalizeRepository(repository)}#${issue}/assess/${runId}`;
}

/**
 * The residual body preserves the original issue: it quotes the remaining
 * obligation verbatim, records what the merged PRs already delivered, and
 * restates the original acceptance criteria unchanged.
 */
export function buildResidualBody(input: {
  parent: number;
  parentTitle: string;
  parentUrl: string;
  residual: TriageResidual;
  marker: string;
  originalCriteria: string[];
  mergedPullRequests: Array<{ number: number; title: string; mergedAt: string | null }>;
}): string {
  const delivered = input.residual.deliveredBy
    .map((number) => {
      const pullRequest = input.mergedPullRequests.find((candidate) => candidate.number === number);
      return pullRequest
        ? `- PR #${pullRequest.number} (merged ${pullRequest.mergedAt ?? "unknown"}): ${pullRequest.title}`
        : `- PR #${number}`;
    })
    .join("\n");
  return [
    input.marker,
    "## Parent",
    `#${input.parent} — ${input.parentTitle}`,
    input.parentUrl,
    "",
    "## Remaining obligation",
    input.residual.requirement,
    "",
    "This issue records only the part of the parent that is still outstanding.",
    "The parent's body and acceptance criteria are not modified by this issue.",
    "",
    "## Already delivered",
    delivered || "- Nothing recorded.",
    "",
    "## Acceptance criteria (from the original issue, verbatim)",
    ...input.residual.acceptanceCriteria.map((criterion) => `- [ ] ${criterion}`),
    "",
    "## Original acceptance criteria (unchanged)",
    ...(input.originalCriteria.length > 0
      ? input.originalCriteria.map((criterion) => `- ${criterion}`)
      : ["- The original issue states no structured acceptance criteria."]),
    "",
    "## Evidence",
    ...(input.residual.evidence.length > 0 ? input.residual.evidence.map((item) => `- ${item}`) : ["- See the parent issue."]),
    "",
    "## Scope boundaries",
    "- Do not re-implement the work the merged pull requests above already delivered.",
    "- Do not widen or reword the original acceptance criteria; the parent stays authoritative.",
    "",
    `<!-- t3-issue-triage:end parent=${input.parent} residual=${residualSlug(input.residual.title)} -->`,
    "",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Publication planning.
// ---------------------------------------------------------------------------

export type ChangeKind = "label" | "sub-issue" | "blocked-by" | "comment";

export interface ProposedChange {
  kind: ChangeKind;
  detail: string;
  rationale: string;
  label?: string;
  issue?: number;
  parent?: number;
  title?: string;
  body?: string;
  slug?: string;
  intentId?: string;
}

const COMMENT_INTENT_MARKER = (repository: string, issue: number, action: TriageAction, requirements: RequirementsState, delivery: DeliveryState) =>
  `<!-- t3-issue-triage: comment=${publicationIntentId(repository, issue, "triage-comment", `${action}|${requirements}|${delivery}`)} -->`;

/**
 * The routing comment is proposed, never posted by this workflow. The marker is
 * deterministic so a later delivery step can post it exactly once; handing the
 * comment to `issue-delivery` keeps a comment mutation out of triage's own
 * write surface.
 */
export function commentMarker(
  repository: string,
  issue: number,
  action: TriageAction,
  requirements: RequirementsState,
  delivery: DeliveryState,
): string {
  return COMMENT_INTENT_MARKER(repository, issue, action, requirements, delivery);
}


export interface PublicationPlan {
  publish: boolean;
  mode: TriageMode;
  proposed: ProposedChange[];
  applicable: ProposedChange[];
  residualLabels: string[];
  skippedLabels: string[];
  blockers: string[];
  errors: string[];
}

/**
 * The routing label is not eligibility. A ready-for-agent label is proposed only
 * when the evidence authorizes implementation; it is never applied to pass an
 * eligibility gate. Other routing labels describe the outcome and are safe.
 */
export function labelEligibility(input: {
  action: TriageAction;
  requirements: RequirementsState;
  delivery: DeliveryState;
  confidence: Confidence;
  implementationAuthorized: boolean;
  repositoryLabels: string[];
  mapping?: LabelMapping;
}): { labels: string[]; skipped: string[]; blockers: string[] } {
  const mapping = input.mapping ?? DEFAULT_LABELS;
  let candidate: string[] = [];
  const blockers: string[] = [];
  if (input.action === "implement") {
    const eligible =
      input.implementationAuthorized &&
      input.requirements === "sufficient" &&
      input.delivery === "none" &&
      input.confidence !== "low";
    if (!eligible) {
      blockers.push("ready-label-not-authorized-by-evidence");
      return { labels: [], skipped: [], blockers };
    }
    candidate = [...mapping.readyForAgent];
  } else if (input.action === "needs-info") {
    candidate = [...mapping.needsInfo];
  } else if (input.action === "requires-human") {
    candidate = [...mapping.readyForHuman];
  } else if (input.action === "inconclusive") {
    candidate = [...mapping.needsTriage];
  }
  if (input.repositoryLabels.length === 0) return { labels: candidate, skipped: [], blockers };
  const available = new Set(input.repositoryLabels);
  return {
    labels: candidate.filter((label) => available.has(label)),
    skipped: candidate.filter((label) => !available.has(label)),
    blockers,
  };
}

function inheritedLabels(issueLabels: string[], mapping: LabelMapping, override?: string[]): string[] {
  if (override) return [...override];
  const blocked = new Set<string>([
    ...mapping.needsTriage,
    ...mapping.needsInfo,
    ...mapping.readyForAgent,
    ...mapping.readyForHuman,
    ...mapping.wontfix,
  ]);
  return issueLabels.filter(
    (label) =>
      !blocked.has(label.toLowerCase()) &&
      !label.toLowerCase().startsWith(mapping.wayfinderPrefix.toLowerCase()),
  );
}

/**
 * Plans every change, then separates the proposal from what may actually be
 * applied. A preview plan is complete and inert: `applicable` is empty and no
 * mutation can be reached.
 */
export function planTriagePublication(input: {
  repository: string;
  issue: number;
  issueTitle: string;
  issueUrl: string;
  issueLabels: string[];
  mode: TriageMode;
  authorized: boolean;
  action: TriageAction;
  requirements: RequirementsState;
  delivery: DeliveryState;
  confidence: Confidence;
  implementationAuthorized: boolean;
  residual: TriageResidual | null;
  createResidualIssue: boolean;
  dependencies: TriageDependency[];
  existingBlockedBy: number[];
  repositoryLabels: string[];
  originalCriteria: string[];
  mergedPullRequests: Array<{ number: number; title: string; mergedAt: string | null }>;
  inheritLabels?: string[];
  /** Native sub-issue mutations require the GitHub capability probe to pass. */
  nativeSubIssues?: boolean;
  rationale: string;
  mapping?: LabelMapping;
}): PublicationPlan {
  const mapping = input.mapping ?? DEFAULT_LABELS;
  const blockers: string[] = [];
  const errors: string[] = [];
  const proposed: ProposedChange[] = [];

  const publishRequested = input.mode === "publish";
  if (publishRequested && !input.authorized) {
    blockers.push("publication-not-authorized");
  }
  const publish = publishRequested && input.authorized;

  const labels = labelEligibility({
    action: input.action,
    requirements: input.requirements,
    delivery: input.delivery,
    confidence: input.confidence,
    implementationAuthorized: input.implementationAuthorized,
    repositoryLabels: input.repositoryLabels,
    mapping,
  });
  blockers.push(...labels.blockers);
  for (const label of labels.labels) {
    proposed.push({
      kind: "label",
      label,
      detail: label,
      rationale:
        input.action === "implement"
          ? "the evidence authorizes implementation for this exact revision"
          : `routing label for the ${input.action} outcome`,
    });
  }

  let residualLabels: string[] = [];
  if (input.residual && input.action === "partially-delivered") {
    const validation = validateResidual(input.residual, {
      originalCriteria: input.originalCriteria,
      mergedPullRequests: input.mergedPullRequests.map((pullRequest) => pullRequest.number),
    });
    if (!validation.ok) {
      errors.push(...validation.errors);
    } else {
      const slug = residualSlug(input.residual.title);
      const intentId = residualIntentId(input.repository, input.issue, slug, input.residual.title);
      const marker = residualMarker(input.issue, slug, intentId);
      const body = buildResidualBody({
        parent: input.issue,
        parentTitle: input.issueTitle,
        parentUrl: input.issueUrl,
        residual: input.residual,
        marker,
        originalCriteria: input.originalCriteria,
        mergedPullRequests: input.mergedPullRequests,
      });
      const available = new Set(input.repositoryLabels);
      const residualCandidates = [
        ...new Set([...mapping.needsTriage, ...inheritedLabels(input.issueLabels, mapping, input.inheritLabels)]),
      ];
      residualLabels =
        available.size === 0 ? residualCandidates : residualCandidates.filter((label) => available.has(label));
      proposed.push({
        kind: "sub-issue",
        parent: input.issue,
        title: input.residual.title,
        body,
        slug,
        intentId,
        detail: `native sub-issue of #${input.issue}: ${input.residual.title}`,
        rationale: `remaining obligation: ${input.residual.requirement}`,
      });
      if (input.nativeSubIssues === false && publishRequested) {
        blockers.push("native-sub-issues-unavailable");
      }
    }
  }

  for (const dependency of input.dependencies) {
    if (input.existingBlockedBy.includes(dependency.number)) continue;
    if (dependency.state !== "OPEN") continue;
    proposed.push({
      kind: "blocked-by",
      issue: dependency.number,
      detail: `#${input.issue} blocked-by #${dependency.number}`,
      rationale: `execution dependency: ${dependency.reason}`,
    });
  }

  proposed.push({
    kind: "comment",
    detail: `${commentMarker(input.repository, input.issue, input.action, input.requirements, input.delivery)} Triage routed #${input.issue} to ${input.action} (requirements: ${input.requirements}; delivery: ${input.delivery}).`,
    rationale: input.rationale,
  });

  const applicable = publish
    ? proposed.filter((change) => {
        if (change.kind === "comment") return false;
        if (change.kind === "sub-issue") {
          return input.createResidualIssue === true && input.nativeSubIssues !== false;
        }
        // An unreadable label set is not permission to guess labels: a mutation
        // would either fail or invent one.
        if (change.kind === "label") return input.repositoryLabels.length > 0;
        return true;
      })
    : [];
  if (labels.labels.length > 0 && input.repositoryLabels.length === 0 && publishRequested) {
    blockers.push("repository-labels-unavailable");
  }

  return {
    publish,
    mode: publish ? "publish" : "preview",
    proposed,
    applicable,
    residualLabels,
    skippedLabels: labels.skipped,
    blockers,
    errors,
  };
}

/** The record issue-delivery reads. Preview records never authorize. */
export function triageRecordFrom(input: {
  action: TriageAction;
  requirements: RequirementsState;
  delivery: DeliveryState;
  baseSha: string;
  issueRevision: string;
  assessedAt: string;
  mode: TriageMode;
  residual: TriageResidual | null;
}): TriageRecord {
  return {
    action: input.action,
    requirements: input.requirements,
    delivery: input.delivery,
    baseSha: input.baseSha,
    issueRevision: input.issueRevision,
    assessedAt: input.assessedAt,
    mode: input.mode,
    residual: input.residual,
  };
}

export function nextActionFor(action: TriageAction, mode: TriageMode, residual: boolean): string {
  if (mode === "preview") {
    return "Review the proposed changes; run again with mode=publish and publication.authorize=true to apply them.";
  }
  switch (action) {
    case "implement":
      return "Route the issue to issue-implement; the triage record authorizes implementation for this revision.";
    case "assess":
      return "Run issue-assess for this issue revision before any implementation.";
    case "decompose":
      return "Run issue-decompose with publication authorization; this issue is too large for one session.";
    case "needs-info":
      return "Ask the reporter for the listed missing information; do not implement from guesswork.";
    case "requires-human":
      return "A human must decide the listed questions before this issue can be implemented.";
    case "already-delivered":
      return "Verify the recorded completion evidence; do not implement the issue again.";
    case "partially-delivered":
      return residual
        ? "The remaining obligation is recorded as a native sub-issue; do not re-implement the delivered work."
        : "Part of the work is delivered; record the remaining obligation before implementing anything.";
    case "duplicate":
      return "Close this issue as a duplicate of the referenced work; no implementation is needed.";
    case "obsolete":
      return "Record why this issue no longer applies; no implementation is needed.";
    case "not-implementation":
      return "This is not implementation work; route it outside the delivery lifecycle.";
    case "blocked":
      return "Wait for the listed blockers to close; do not implement ahead of them.";
    default:
      return "Collect the missing evidence and triage the issue again.";
  }
}

export { triageValidity };
