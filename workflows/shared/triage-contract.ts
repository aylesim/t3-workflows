// Shared contract for issue triage and for the delivery workflow that consumes it.
//
// issue-triage decides what kind of attention one issue needs. issue-delivery
// reads that decision and must not re-derive it from labels: a ready-for-agent
// label is routing information, never authorization to implement.
//
// This module is pure. It has no T3, Effect, filesystem or network access, so
// `node --test` proves the routing, freshness and eligibility rules directly.
//
// It reuses the issue-assess vocabulary (`Routing`, `Outcome`, `isAssessmentStale`)
// instead of defining a second assessment engine.

import {
  isAssessmentStale,
  normalizeLabels,
  routeLabels,
  type LabelMapping,
  type Routing,
} from "../issue-assess/assess-v9.ts";

/** What triage concluded the issue needs next. */
export const TRIAGE_ACTIONS = [
  "implement",
  "assess",
  "decompose",
  "needs-info",
  "requires-human",
  "already-delivered",
  "partially-delivered",
  "duplicate",
  "obsolete",
  "not-implementation",
  "blocked",
  "inconclusive",
] as const;

export type TriageAction = (typeof TRIAGE_ACTIONS)[number];

/** Requirement state, independent of routing. */
export const REQUIREMENTS_STATES = [
  "sufficient",
  "missing",
  "needs-decision",
  "contradictory",
  "unknown",
] as const;

export type RequirementsState = (typeof REQUIREMENTS_STATES)[number];

/** How much of the issue's original promise already exists. */
export const DELIVERY_STATES = [
  "none",
  "partial",
  "unverified",
  "delivered",
  "superseded",
] as const;

export type DeliveryState = (typeof DELIVERY_STATES)[number];

export interface TriageResidual {
  title: string;
  requirement: string;
  acceptanceCriteria: string[];
  evidence: string[];
  /** Existing PRs the residual builds on; never duplicate their work. */
  deliveredBy: number[];
}

export const TRIAGE_MODES = ["preview", "publish"] as const;

export type TriageMode = (typeof TRIAGE_MODES)[number];

export interface TriageFacts {
  labels: string[];
  state: string;
  activeRuns: Array<{ id: string; workflow: string; status: string }>;
  openPullRequests: Array<{ number: number }>;
  openBlockedBy: number[];
  openChildren: number[];
  parentNumber: number | null;
  parentState: string | null;
  /** Set when the issue already carries the workflow's own triage marker. */
  previousAction: TriageAction | null;
}

export interface TriageDecision {
  action: TriageAction;
  routing: Routing;
  /** True only when implementation may begin without a human or new evidence. */
  implements: boolean;
  requiresAssessment: boolean;
  requiresDecomposition: boolean;
  requiresHuman: boolean;
  blockers: string[];
  reasons: string[];
}

export const DEFAULT_TRIAGE_LABELS: LabelMapping = {
  needsTriage: ["needs-triage"],
  needsInfo: ["needs-info"],
  readyForAgent: ["ready-for-agent", "ready"],
  readyForHuman: ["ready-for-human"],
  wontfix: ["wontfix", "invalid"],
  wayfinderPrefix: "wayfinder:",
};

/**
 * The routing label is not eligibility. This is the deterministic triage gate:
 * it runs before any model call and decides which issues need no agent at all.
 *
 * Circular routing is resolved here rather than by forging a ready label: an
 * unclassified issue routes to `assess`, which is the real evidence-gathering
 * step. An assessment that concludes the requirements are sufficient makes the
 * issue eligible; a triage label is never used to bypass that gate.
 */
export function triageDecision(
  facts: TriageFacts,
  mapping: LabelMapping = DEFAULT_TRIAGE_LABELS,
): TriageDecision {
  const routing = routeLabels(facts.labels, mapping).routing;
  const labels = normalizeLabels(facts.labels);
  const blockers: string[] = [];
  const reasons: string[] = [];

  const closed = String(facts.state).toUpperCase() !== "OPEN";
  const human = labels.some((label) => mapping.readyForHuman.includes(label));
  const blocked = facts.openBlockedBy.length > 0;
  const inProgress = facts.activeRuns.length > 0 || facts.openPullRequests.length > 0;
  const hasChildren = facts.openChildren.length > 0;
  const mark = facts.previousAction;

  if (routing.excluded) {
    return decide(
      mark === "duplicate" ? "duplicate" : routing.kind === "wayfinder" ? "not-implementation" : "obsolete",
      routing,
      { blockers: [routing.reason], reasons: [routing.reason] },
    );
  }
  if (closed) {
    return decide("already-delivered", routing, {
      reasons: ["the issue is closed; completion still needs verification, not a new implementation"],
    });
  }
  if (mark === "duplicate" || mark === "obsolete" || mark === "already-delivered") {
    return decide(mark, routing, { reasons: [`a previous triage recorded ${mark}`] });
  }
  if (mark === "requires-human" || human) {
    return decide("requires-human", routing, {
      requiresHuman: true,
      reasons: [human ? "the issue is marked ready-for-human" : "a previous triage recorded requires-human"],
    });
  }
  if (mark === "needs-info" || routing.kind === "needs-info") {
    return decide("needs-info", routing, {
      reasons: [routing.kind === "needs-info" ? routing.reason : "a previous triage recorded needs-info"],
    });
  }
  if (blocked) {
    blockers.push(...facts.openBlockedBy.map((number) => `blocked-by:#${number}`));
    return decide("blocked", routing, {
      blockers,
      reasons: ["an open native blocked-by relationship orders this work after another issue"],
    });
  }
  if (inProgress) {
    if (mark === "partially-delivered") {
      return decide("partially-delivered", routing, {
        reasons: ["a previous triage found remaining obligations on top of an existing pull request"],
      });
    }
    if (mark === "already-delivered") {
      return decide("already-delivered", routing, { reasons: ["a previous triage found the requirements delivered"] });
    }
    blockers.push(
      ...facts.activeRuns.map((active) => `active-run:${active.workflow}:${active.id}`),
      ...facts.openPullRequests.map((pr) => `open-pull-request:#${pr.number}`),
    );
    return decide("blocked", routing, { blockers, reasons: ["work is already in progress for this issue"] });
  }
  if (hasChildren) {
    return decide("blocked", routing, {
      blockers: facts.openChildren.map((number) => `open-sub-issue:#${number}`),
      reasons: ["a parent with open sub-issues is not independently dispatchable as a leaf"],
    });
  }
  if (mark === "decompose") {
    return decide("decompose", routing, {
      requiresDecomposition: true,
      reasons: ["a previous triage recorded that the work must be decomposed"],
    });
  }
  if (mark === "implement") {
    return decide("implement", routing, {
      implements: true,
      reasons: ["a previous triage confirmed sufficient requirements and actionable scope"],
    });
  }
  // Unclassified, needs-triage, or a routing label without assessment evidence.
  // This is the legitimate path out of circular routing: gather evidence, do not
  // pretend the issue is ready.
  return decide("assess", routing, {
    requiresAssessment: true,
    reasons: [
      routing.kind === "ready-for-agent"
        ? "a ready label is routing information, not authorization; requirements still need evidence"
        : routing.reason,
    ],
  });
}

function decide(
  action: TriageAction,
  routing: Routing,
  extra: Partial<Omit<TriageDecision, "action" | "routing">> = {},
): TriageDecision {
  return {
    action,
    routing,
    implements: extra.implements ?? false,
    requiresAssessment: extra.requiresAssessment ?? false,
    requiresDecomposition: extra.requiresDecomposition ?? false,
    requiresHuman: extra.requiresHuman ?? false,
    blockers: extra.blockers ?? [],
    reasons: extra.reasons ?? [],
  };
}

/**
 * Map an issue-assess v9 result onto a triage action. This reuses the existing
 * assessment contract instead of creating a second issue-assessment engine.
 * An inconclusive or low-confidence assessment never yields `implement`.
 */
export function actionFromAssessment(assessment: any): { action: TriageAction; reasons: string[] } {
  const outcome = String(assessment?.outcome ?? "");
  const confidence = String(assessment?.confidence ?? "low");
  const reasons = [`issue-assess returned ${outcome || "no outcome"} at ${confidence} confidence`];
  if (outcome === "ready") {
    if (confidence === "low") return { action: "inconclusive", reasons };
    return { action: "implement", reasons };
  }
  if (outcome === "needs-decomposition") return { action: "decompose", reasons };
  if (outcome === "already-implemented") return { action: "already-delivered", reasons };
  if (outcome === "partially-implemented") return { action: "partially-delivered", reasons };
  if (outcome === "superseded") return { action: "obsolete", reasons };
  if (outcome === "blocked-dependency") return { action: "blocked", reasons };
  if (outcome === "needs-info") return { action: "needs-info", reasons };
  if (outcome === "needs-triage") return { action: "inconclusive", reasons };
  if (outcome === "requires-human") return { action: "requires-human", reasons };
  if (outcome === "not-implementation-issue") return { action: "not-implementation", reasons };
  if (outcome === "already-in-progress") return { action: "blocked", reasons };
  return { action: "inconclusive", reasons };
}

export interface TriageRecord {
  action: TriageAction;
  requirements: RequirementsState;
  delivery: DeliveryState;
  baseSha: string;
  issueRevision: string;
  assessedAt: string;
  mode: TriageMode;
  /** The remaining obligation when delivery is partial. */
  residual: TriageResidual | null;
}

export function triageKey(repository: string, issue: number): string {
  return `issue-triage/v1/${String(repository).trim().toLowerCase().replace(/\.git$/, "")}#${issue}/state`;
}

/**
 * A triage record is reused only when it is still about this issue revision and
 * base, and only when it was produced with the evidence the caller needs.
 */
export function triageValidity(
  record: Partial<TriageRecord> | null | undefined,
  current: { baseSha: string; issueRevision: string; state: string },
): { fresh: boolean; reasons: string[] } {
  if (!record) return { fresh: false, reasons: ["no-triage-evidence"] };
  const assessment = isAssessmentStale({
    assessedBaseSha: String(record.baseSha ?? ""),
    assessedIssueUpdatedAt: String(record.issueRevision ?? ""),
    assessedState: "OPEN",
    currentBaseSha: current.baseSha,
    currentIssueUpdatedAt: current.issueRevision,
    currentState: current.state,
  });
  return { fresh: !assessment.stale, reasons: assessment.reasons };
}

/** True only when a fresh triage record authorizes implementation. */
export function triageAuthorization(
  record: Partial<TriageRecord> | null | undefined,
  current: { baseSha: string; issueRevision: string; state: string },
): { authorized: boolean; blockers: string[]; reasons: string[] } {
  const validity = triageValidity(record, current);
  const blockers = validity.reasons.map((reason) => `triage-${reason}`);
  if (record && record.action !== "implement") blockers.push(`triage-${String(record.action)}`);
  if (record && record.mode !== "publish") blockers.push("triage-preview-only");
  return {
    authorized: blockers.length === 0,
    blockers,
    reasons: record ? [`triage recorded ${record.action}`] : ["no triage record"],
  };
}
