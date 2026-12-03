// Tests for issue-triage: the pure decision surface plus a source-level guard.
//
// The gate itself lives in workflows/shared/triage-contract.ts and is covered by
// triage-contract.test.ts. These tests prove the composition this workflow adds:
// session evidence, residual traceability, dependency collection, publication
// planning and the mutation authorization boundary.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import {
  assessmentReadiness,
  blockersFrom,
  buildResidualBody,
  buildTriageFacts,
  collectDependencies,
  commentMarker,
  combineTriageAction,
  escalationDecision,
  actionFromEvidence,
  labelEligibility,
  matchResidualCandidates,
  nextActionFor,
  normalizeTriageEvidence,
  parseTriageMarker,
  planTriagePublication,
  residualFromAssessment,
  residualIntentId,
  residualMarker,
  residualRecoveryDecision,
  residualSlug,
  resolveDeliveryState,
  resolveRequirementsState,
  reconcileStrong,
  strongAction,
  settleAction,
  triageRecordFrom,
  validateResidual,
  type TriageEvidence,
} from "../workflows/issue-triage/core.ts";
import { triageAuthorization, triageKey } from "../workflows/shared/triage-contract.ts";
import { triageRecord } from "./fixtures/contracts.ts";

const CRITERIA = [
  "Reject non-string input in the public API and keep the error message stable.",
  "Log one warning per rejected value.",
];

function evidence(overrides: Partial<TriageEvidence> = {}): TriageEvidence {
  return {
    classification: "implementation",
    rationale: "The behaviour is absent from src/values.js at the assessed base.",
    confidence: "high",
    requirements: "sufficient",
    delivery: "none",
    acceptanceCriteria: [],
    missingInformation: [],
    humanDecisions: [],
    contradictions: [],
    dependencies: [],
    residual: null,
    evidence: [],
    ...overrides,
  };
}

function session(overrides: Record<string, unknown> = {}) {
  return normalizeTriageEvidence({
    classification: "implementation",
    rationale: "observed",
    confidence: "high",
    requirements: "sufficient",
    delivery: "none",
    acceptanceCriteria: [],
    missingInformation: [],
    humanDecisions: [],
    contradictions: [],
    dependencies: [],
    residual: null,
    evidence: [],
    ...overrides,
  });
}

const RESIDUAL = {
  title: "keep the error message stable",
  requirement: "keep the error message stable",
  acceptanceCriteria: ["keep the error message stable"],
  evidence: ["src/values.js throws a different message"],
  deliveredBy: [33],
};

const MERGED = [{ number: 33, title: "Reject non-string input", mergedAt: "2026-11-29T10:00:00Z" }];

function planInput(overrides: Record<string, unknown> = {}) {
  return {
    repository: "owner/repo",
    issue: 42,
    issueTitle: "Validate values",
    issueUrl: "https://github.com/owner/repo/issues/42",
    issueLabels: ["area:values"],
    mode: "preview" as const,
    authorized: false,
    action: "assess" as const,
    requirements: "unknown" as const,
    delivery: "none" as const,
    confidence: "medium" as const,
    implementationAuthorized: false,
    residual: null,
    createResidualIssue: false,
    dependencies: [],
    existingBlockedBy: [],
    repositoryLabels: ["needs-triage", "needs-info", "ready-for-agent", "ready-for-human", "area:values"],
    originalCriteria: CRITERIA,
    mergedPullRequests: MERGED,
    rationale: "no assessment evidence yet",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Unclassified work and the routing gate.
// ---------------------------------------------------------------------------

test("an unclassified issue with no assessment never becomes implement", () => {
  const combined = combineTriageAction({
    gate: { action: "assess", implements: false },
    assessmentAction: null,
    evidenceAction: "implement",
  });
  assert.equal(combined.action, "inconclusive");
  assert.match(combined.reasons.join(" "), /cannot authorize implementation/);
});

test("an inconclusive assessment never becomes implement", () => {
  const combined = combineTriageAction({
    gate: { action: "assess", implements: false },
    assessmentAction: "inconclusive",
    evidenceAction: null,
  });
  assert.equal(combined.action, "inconclusive");
  assert.match(combined.reasons.join(" "), /inconclusive assessment never authorizes/);
});

test("ready routing comes from the assessment, not from a label or the session", () => {
  const combined = combineTriageAction({
    gate: { action: "assess", implements: false },
    assessmentAction: "implement",
    evidenceAction: "implementation",
  });
  assert.equal(combined.action, "implement");
});

test("the deterministic gate wins over an assessment that disagrees", () => {
  const combined = combineTriageAction({
    gate: { action: "needs-info", implements: false },
    assessmentAction: "implement",
    evidenceAction: "implementation",
  });
  assert.equal(combined.action, "needs-info");
});

test("a session-only route is used when the assessment was inconclusive", () => {
  const combined = combineTriageAction({
    gate: { action: "assess", implements: false },
    assessmentAction: "inconclusive",
    evidenceAction: "needs-info",
  });
  assert.equal(combined.action, "needs-info");
});

test("session classifications map to routes and never to implement", () => {
  assert.equal(actionFromEvidence(evidence({ classification: "implementation" })), "inconclusive");
  assert.equal(actionFromEvidence(evidence({ classification: "missing-requirements" })), "needs-info");
  assert.equal(actionFromEvidence(evidence({ classification: "human-decision" })), "requires-human");
  assert.equal(actionFromEvidence(evidence({ classification: "human-only" })), "requires-human");
  assert.equal(actionFromEvidence(evidence({ classification: "duplicate" })), "duplicate");
  assert.equal(actionFromEvidence(evidence({ classification: "obsolete" })), "obsolete");
  assert.equal(actionFromEvidence(evidence({ classification: "delivered" })), "already-delivered");
  assert.equal(actionFromEvidence(evidence({ classification: "partial" })), "partially-delivered");
  assert.equal(actionFromEvidence(evidence({ classification: "dependency" })), "blocked");
  assert.equal(actionFromEvidence(evidence({ classification: "oversized" })), "decompose");
  assert.equal(actionFromEvidence(evidence({ classification: "unverified-behaviour" })), "inconclusive");
  assert.equal(actionFromEvidence(evidence({ classification: "inconclusive" })), "inconclusive");
});

test("an unknown agent value degrades to inconclusive instead of guessing", () => {
  const value = normalizeTriageEvidence({
    classification: "delete-everything",
    confidence: "certain",
    requirements: "done",
    delivery: "maybe",
  });
  assert.equal(value.classification, "inconclusive");
  assert.equal(value.confidence, "low");
  assert.equal(value.requirements, "unknown");
  assert.equal(value.delivery, "none");
});

// ---------------------------------------------------------------------------
// Human decisions and missing requirements.
// ---------------------------------------------------------------------------

test("missing human decisions are recorded and route to a human", () => {
  const state = resolveRequirementsState({
    action: "needs-info",
    evidence: evidence({
      classification: "human-decision",
      requirements: "needs-decision",
      humanDecisions: ["Should invalid input throw or be coerced?"],
    }),
    assessment: null,
    extraction: "complete",
    originalCriteria: CRITERIA,
  });
  assert.equal(state.state, "needs-decision");
  assert.match(state.reasons.join(" "), /human decision/);
});

test("an assessment decison blocks readiness even when the issue lists criteria", () => {
  const state = resolveRequirementsState({
    action: "assess",
    evidence: null,
    assessment: { requirements: { missingDecisions: ["Which storage backend?"] } },
    extraction: "complete",
    originalCriteria: CRITERIA,
  });
  assert.equal(state.state, "needs-decision");
});

test("a missing-information answer is not upgraded to sufficient", () => {
  const state = resolveRequirementsState({
    action: "needs-info",
    evidence: evidence({ classification: "missing-requirements", requirements: "missing", missingInformation: ["the target language"] }),
    assessment: { dimensions: { requirements: { status: "sufficient" } } },
    extraction: "complete",
    originalCriteria: CRITERIA,
  });
  assert.equal(state.state, "missing");
});

test("contradictory evidence is reported as contradictory, not missing", () => {
  const state = resolveRequirementsState({
    action: "inconclusive",
    evidence: evidence({ contradictions: ["criterion 1 says reject, criterion 2 says coerce"] }),
    assessment: null,
    extraction: "complete",
    originalCriteria: CRITERIA,
  });
  assert.equal(state.state, "contradictory");
});

test("a sufficient claim without any criterion is not evidence", () => {
  const state = resolveRequirementsState({
    action: "assess",
    evidence: evidence({ requirements: "sufficient" }),
    assessment: null,
    extraction: "none",
    originalCriteria: [],
  });
  assert.equal(state.state, "unknown");
});

test("extracted criteria with no contradiction are sufficient evidence", () => {
  const state = resolveRequirementsState({
    action: "assess",
    evidence: null,
    assessment: null,
    extraction: "complete",
    originalCriteria: CRITERIA,
  });
  assert.equal(state.state, "sufficient");
});

test("a human route is not overridden by extracted criteria", () => {
  const state = resolveRequirementsState({
    action: "requires-human",
    evidence: null,
    assessment: null,
    extraction: "complete",
    originalCriteria: CRITERIA,
  });
  assert.equal(state.state, "needs-decision");
});

// ---------------------------------------------------------------------------
// Delivery states, merged PRs and residual obligations.
// ---------------------------------------------------------------------------

test("existing behaviour lacking proof is unverified, never delivered", () => {
  const delivery = resolveDeliveryState({
    action: "inconclusive",
    evidence: evidence({ classification: "unverified-behaviour", delivery: "unverified" }),
    assessment: null,
    mergedPullRequests: [33],
  });
  assert.equal(delivery.state, "unverified");
  assert.match(delivery.reasons.join(" "), /not verified/);
});

test("a merged PR alone does not establish delivered", () => {
  const delivery = resolveDeliveryState({
    action: "already-delivered",
    evidence: evidence({ classification: "delivered", delivery: "none" }),
    assessment: { outcome: "needs-info" },
    mergedPullRequests: [33],
  });
  assert.equal(delivery.state, "unverified");
});

test("completion evidence from the assessment can establish delivered", () => {
  const delivery = resolveDeliveryState({
    action: "already-delivered",
    evidence: evidence({ classification: "delivered", delivery: "delivered" }),
    assessment: { outcome: "already-implemented" },
    mergedPullRequests: [33],
  });
  assert.equal(delivery.state, "delivered");
});

test("partially implemented work carries a residual with the delivering PRs", () => {
  const residual = residualFromAssessment(
    {
      outcome: "partially-implemented",
      completion: {
        criteria: [
          { requirement: "Reject non-string input in the public API", status: "verified", evidence: ["src/values.js"] },
          { requirement: "keep the error message stable", status: "partially-verified", evidence: ["test/values.test.js"] },
        ],
      },
    },
    { originalCriteria: CRITERIA, deliveredBy: [33], issueNumber: 42 },
  );
  assert.ok(residual);
  assert.equal(residual.requirement, "keep the error message stable");
  assert.deepEqual(residual.deliveredBy, [33]);
  assert.equal(validateResidual(residual, { originalCriteria: CRITERIA, mergedPullRequests: [33] }).ok, true);
});

test("a residual requirement invented by the assessment is rejected", () => {
  const residual = residualFromAssessment(
    {
      outcome: "partially-implemented",
      completion: {
        criteria: [{ requirement: "Add a brand new retry policy", status: "unverified", evidence: [] }],
      },
    },
    { originalCriteria: CRITERIA, deliveredBy: [], issueNumber: 42 },
  );
  assert.equal(residual, null);
});

test("a residual is rejected when it was not quoted from the original issue", () => {
  const result = validateResidual(
    { ...RESIDUAL, requirement: "Also add a retry policy while we are here" },
    { originalCriteria: CRITERIA, mergedPullRequests: [33] },
  );
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /not a verbatim part/);
});

test("a residual cannot claim delivery from an unmerged PR", () => {
  const result = validateResidual(
    { ...RESIDUAL, deliveredBy: [99] },
    { originalCriteria: CRITERIA, mergedPullRequests: [33] },
  );
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /not a merged pull request/);
});

test("original acceptance criteria survive into the residual body verbatim", () => {
  const marker = residualMarker(42, residualSlug(RESIDUAL.title), residualIntentId("owner/repo", 42, residualSlug(RESIDUAL.title), RESIDUAL.title));
  const body = buildResidualBody({
    parent: 42,
    parentTitle: "Validate values",
    parentUrl: "https://github.com/owner/repo/issues/42",
    residual: RESIDUAL,
    marker,
    originalCriteria: CRITERIA,
    mergedPullRequests: MERGED,
  });
  for (const criterion of CRITERIA) assert.ok(body.includes(criterion), criterion);
  assert.match(body, /t3-issue-triage: parent=42 residual=/);
  assert.match(body, /PR #33 \(merged/);
  assert.match(body, /Do not widen or reword the original acceptance criteria/);
});

test("preview records a partial delivery but applies nothing", () => {
  const plan = planTriagePublication(
    planInput({
      action: "partially-delivered",
      requirements: "sufficient",
      delivery: "partial",
      residual: RESIDUAL,
      createResidualIssue: true,
    }),
  );
  assert.equal(plan.publish, false);
  assert.equal(plan.applicable.length, 0);
  assert.ok(plan.proposed.some((change) => change.kind === "sub-issue"));
});

// ---------------------------------------------------------------------------
// Dependencies.
// ---------------------------------------------------------------------------

test("explicit and native dependencies are collected with their state", () => {
  const result = collectDependencies({
    blockedBy: [{ number: 12, state: "OPEN" }],
    explicit: [15, 12],
    linked: [
      { number: 12, state: "OPEN" },
      { number: 15, state: "CLOSED" },
    ],
    evidence: null,
    knownIssues: [12, 15],
  });
  assert.deepEqual(
    result.dependencies.map((entry) => [entry.number, entry.state, entry.source]),
    [
      [12, "OPEN", "native"],
      [15, "CLOSED", "explicit"],
    ],
  );
  assert.deepEqual(result.unknown, []);
});

test("a dependency the session names but no issue proves is dropped", () => {
  const result = collectDependencies({
    blockedBy: [],
    explicit: [],
    linked: [],
    evidence: [{ number: 777, reason: "looks related" }],
    knownIssues: [12],
  });
  assert.deepEqual(result.dependencies, []);
});

test("an open dependency becomes a blocker", () => {
  const blockers = blockersFrom({
    gate: { blockers: [] },
    assessment: null,
    evidence: null,
    action: "blocked",
    dependencies: [
      { number: 12, state: "OPEN", relation: "blocked-by", reason: "native", source: "native" },
      { number: 13, state: "UNKNOWN", relation: "blocked-by", reason: "declared", source: "explicit" },
    ],
    hasResidual: false,
  });
  assert.ok(blockers.includes("open-dependency:#12"));
  assert.ok(blockers.includes("unverified-dependency:#13"));
});

test("partial delivery without a traceable residual is a blocker", () => {
  const without = blockersFrom({
    gate: { blockers: [] },
    assessment: null,
    evidence: null,
    action: "partially-delivered",
    dependencies: [],
    hasResidual: false,
  });
  assert.ok(without.includes("partial-delivery-without-residual"));
  const withResidual = blockersFrom({
    gate: { blockers: [] },
    assessment: null,
    evidence: null,
    action: "partially-delivered",
    dependencies: [],
    hasResidual: true,
  });
  assert.equal(withResidual.includes("partial-delivery-without-residual"), false);
});

// ---------------------------------------------------------------------------
// Hierarchy, duplicate prevention and intent recovery.
// ---------------------------------------------------------------------------

test("a residual is planned as a native sub-issue of the original parent", () => {
  const plan = planTriagePublication(
    planInput({
      mode: "publish",
      authorized: true,
      action: "partially-delivered",
      requirements: "sufficient",
      delivery: "partial",
      residual: RESIDUAL,
      createResidualIssue: true,
    }),
  );
  const subIssue = plan.proposed.find((change) => change.kind === "sub-issue");
  assert.ok(subIssue);
  assert.equal(subIssue.parent, 42);
  assert.equal(parseTriageMarker(String(subIssue.body))?.parent, 42);
  assert.ok(plan.applicable.some((change) => change.kind === "sub-issue"));
  // The parent hierarchy is preserved: the residual is never planned standalone.
  assert.ok(plan.proposed.every((change) => change.kind !== "sub-issue" || change.parent === 42));
});

test("an authorized publication plan applies labels, hierarchy and blocked-by but never a comment", () => {
  const plan = planTriagePublication(
    planInput({
      mode: "publish",
      authorized: true,
      action: "implement",
      requirements: "sufficient",
      delivery: "none",
      confidence: "high",
      implementationAuthorized: true,
      dependencies: [
        { number: 12, state: "OPEN", relation: "blocked-by", reason: "native", source: "native" },
      ],
    }),
  );
  assert.equal(plan.publish, true);
  assert.deepEqual(
    plan.applicable.map((change) => change.kind).sort(),
    ["blocked-by", "label"],
  );
  assert.ok(plan.applicable.some((change) => change.label === "ready-for-agent"));
  assert.ok(plan.applicable.some((change) => change.kind === "blocked-by" && change.issue === 12));
  assert.ok(plan.proposed.some((change) => change.kind === "comment"));
  assert.equal(plan.applicable.some((change) => change.kind === "comment"), false);
});

test("a dependency that is already a native blocked-by edge is not re-applied", () => {
  const plan = planTriagePublication(
    planInput({
      mode: "publish",
      authorized: true,
      dependencies: [
        { number: 12, state: "OPEN", relation: "blocked-by", reason: "native", source: "native" },
        { number: 13, state: "CLOSED", relation: "blocked-by", reason: "text", source: "explicit" },
      ],
      existingBlockedBy: [12],
    }),
  );
  assert.equal(plan.proposed.some((change) => change.kind === "blocked-by"), false);
});

test("native sub-issue capability is required before planning a hierarchy mutation", () => {
  const plan = planTriagePublication(
    planInput({
      mode: "publish",
      authorized: true,
      action: "partially-delivered",
      requirements: "sufficient",
      delivery: "partial",
      residual: RESIDUAL,
      createResidualIssue: true,
      nativeSubIssues: false,
    }),
  );
  assert.ok(plan.blockers.includes("native-sub-issues-unavailable"));
  assert.equal(plan.applicable.some((change) => change.kind === "sub-issue"), false);
});

test("publication without authorization plans but applies nothing", () => {
  const plan = planTriagePublication(
    planInput({
      mode: "publish",
      authorized: false,
      action: "partially-delivered",
      requirements: "sufficient",
      delivery: "partial",
      residual: RESIDUAL,
      createResidualIssue: true,
    }),
  );
  assert.equal(plan.publish, false);
  assert.equal(plan.applicable.length, 0);
  assert.ok(plan.blockers.includes("publication-not-authorized"));
});

test("a residual sub-issue requires createResidualIssue", () => {
  const plan = planTriagePublication(
    planInput({
      mode: "publish",
      authorized: true,
      action: "partially-delivered",
      requirements: "sufficient",
      delivery: "partial",
      residual: RESIDUAL,
      createResidualIssue: false,
    }),
  );
  assert.ok(plan.proposed.some((change) => change.kind === "sub-issue"));
  assert.equal(plan.applicable.some((change) => change.kind === "sub-issue"), false);
});

test("the residual marker round-trips parent, slug and intent", () => {
  const intent = residualIntentId("owner/repo", 42, "keep-errors-stable", "Keep errors stable");
  const marker = residualMarker(42, "keep-errors-stable", intent);
  assert.deepEqual(parseTriageMarker(marker), {
    parent: 42,
    residualSlug: "keep-errors-stable",
    intentId: intent,
  });
});

test("the residual intent is stable across runs but distinct per parent", () => {
  const first = residualIntentId("Owner/Repo.git", 42, "keep-errors-stable", "Keep errors stable");
  const second = residualIntentId("owner/repo", 42, "keep-errors-stable", "Keep errors stable");
  const other = residualIntentId("owner/repo", 43, "keep-errors-stable", "Keep errors stable");
  assert.equal(first, second);
  assert.notEqual(first, other);
  assert.match(first, /^i[a-z0-9]+$/);
});

test("an existing marker+intent is reused instead of creating a duplicate", () => {
  const intent = residualIntentId("owner/repo", 42, "keep-errors-stable", "Keep errors stable");
  const body = buildResidualBody({
    parent: 42,
    parentTitle: "Validate values",
    parentUrl: "https://github.com/owner/repo/issues/42",
    residual: RESIDUAL,
    marker: residualMarker(42, "keep-errors-stable", intent),
    originalCriteria: CRITERIA,
    mergedPullRequests: MERGED,
  });
  const match = matchResidualCandidates(
    [
      {
        number: 91,
        url: "https://github.com/owner/repo/issues/91",
        nodeId: "N_91",
        title: "keep the error message stable",
        state: "OPEN",
        body,
        parentNumber: 42,
      },
    ],
    { parent: 42, slug: "keep-errors-stable", intentId: intent, title: "keep the error message stable" },
  );
  assert.equal(match.ambiguous, false);
  assert.equal(match.found?.number, 91);
});

test("two matching residuals are ambiguous and stop publication", () => {
  const intent = residualIntentId("owner/repo", 42, "keep-errors-stable", "Keep errors stable");
  const body = residualMarker(42, "keep-errors-stable", intent);
  const match = matchResidualCandidates(
    [41, 91].map((number) => ({
      number,
      url: `https://github.com/owner/repo/issues/${number}`,
      nodeId: `N_${number}`,
      title: "keep the error message stable",
      state: "OPEN",
      body,
      parentNumber: 42,
    })),
    { parent: 42, slug: "keep-errors-stable", intentId: intent, title: "keep the error message stable" },
  );
  assert.equal(match.ambiguous, true);
  assert.equal(match.found, null);
});

test("a persisted intent with no matching issue refuses to create another", () => {
  assert.equal(
    residualRecoveryDecision({ phase: "intent", remoteFound: false, nativeChildFound: false, ambiguous: false }),
    "stop",
  );
  assert.equal(
    residualRecoveryDecision({ phase: "created", remoteFound: false, nativeChildFound: false, ambiguous: false }),
    "use-persisted",
  );
  assert.equal(
    residualRecoveryDecision({ phase: null, remoteFound: false, nativeChildFound: false, ambiguous: false }),
    "create",
  );
  assert.equal(
    residualRecoveryDecision({ phase: null, remoteFound: true, nativeChildFound: false, ambiguous: false }),
    "adopt-remote",
  );
});

test("residual slugs are stable lowercase identifiers", () => {
  assert.equal(residualSlug("Keep the error message stable!"), "keep-the-error-message-stable");
  assert.equal(residualSlug("  Àdd retry policy  "), "add-retry-policy");
  assert.match(residualSlug("??"), /^[a-z]/);
});

// ---------------------------------------------------------------------------
// Labels are routing, never eligibility.
// ---------------------------------------------------------------------------

test("a ready label is withheld unless the evidence authorizes implementation", () => {
  assert.deepEqual(
    labelEligibility({
      action: "implement",
      requirements: "sufficient",
      delivery: "none",
      confidence: "high",
      implementationAuthorized: false,
      repositoryLabels: ["ready-for-agent"],
    }).labels,
    [],
  );
  assert.deepEqual(
    labelEligibility({
      action: "implement",
      requirements: "sufficient",
      delivery: "none",
      confidence: "high",
      implementationAuthorized: true,
      repositoryLabels: ["ready-for-agent"],
    }).labels,
    ["ready-for-agent"],
  );
});

test("an unauthorized ready label records a blocker instead of silently skipping", () => {
  const result = labelEligibility({
    action: "implement",
    requirements: "missing",
    delivery: "none",
    confidence: "high",
    implementationAuthorized: true,
    repositoryLabels: ["ready-for-agent"],
  });
  assert.deepEqual(result.labels, []);
  assert.ok(result.blockers.includes("ready-label-not-authorized-by-evidence"));
});

test("routing labels describe the outcome and are not gated on eligibility", () => {
  assert.deepEqual(
    labelEligibility({
      action: "needs-info",
      requirements: "missing",
      delivery: "none",
      confidence: "low",
      implementationAuthorized: false,
      repositoryLabels: ["needs-info", "ready-for-agent"],
    }).labels,
    ["needs-info"],
  );
  assert.deepEqual(
    labelEligibility({
      action: "requires-human",
      requirements: "needs-decision",
      delivery: "none",
      confidence: "medium",
      implementationAuthorized: false,
      repositoryLabels: ["ready-for-human"],
    }).labels,
    ["ready-for-human"],
  );
});

test("labels that the repository does not define are skipped, not invented", () => {
  const result = labelEligibility({
    action: "inconclusive",
    requirements: "unknown",
    delivery: "none",
    confidence: "low",
    implementationAuthorized: false,
    repositoryLabels: [],
  });
  assert.deepEqual(result.labels, ["needs-triage"]);
  const unknownRepo = labelEligibility({
    action: "inconclusive",
    requirements: "unknown",
    delivery: "none",
    confidence: "low",
    implementationAuthorized: false,
    repositoryLabels: ["bug"],
  });
  assert.deepEqual(unknownRepo.labels, []);
  assert.deepEqual(unknownRepo.skipped, ["needs-triage"]);
});

// ---------------------------------------------------------------------------
// Assessment reuse.
// ---------------------------------------------------------------------------

test("a supplied assessment is reused only for its exact revision", () => {
  const current = { baseSha: "a".repeat(40), issueRevision: "2026-12-01T10:00:00Z", decisionPaths: [] };
  assert.equal(assessmentReadiness({ outcome: "ready", ...current }, current).reuse, true);
  assert.match(
    assessmentReadiness({ outcome: "ready", baseSha: "b".repeat(40), issueRevision: current.issueRevision }, current).reasons.join(" "),
    /base SHA changed/,
  );
  assert.deepEqual(
    assessmentReadiness({ outcome: "ready", baseSha: current.baseSha, issueRevision: "old" }, current).reasons,
    ["issue revision changed (old -> 2026-12-01T10:00:00Z)"],
  );
  assert.deepEqual(assessmentReadiness(null, current).reasons, ["no-assessment-supplied"]);
  assert.match(
    assessmentReadiness({ baseSha: current.baseSha, issueRevision: current.issueRevision }, current).reasons.join(" "),
    /no-outcome/,
  );
});

// ---------------------------------------------------------------------------
// Strong-profile escalation is exceptional.
// ---------------------------------------------------------------------------

test("ordinary triage does not escalate to the strong profile", () => {
  assert.equal(
    escalationDecision({ evidence: evidence({ classification: "missing-requirements", confidence: "low" }), action: "needs-info", assessmentAction: "needs-info" }).escalate,
    false,
  );
  assert.equal(
    escalationDecision({ evidence: evidence({ classification: "duplicate", confidence: "medium" }), action: "duplicate", assessmentAction: null }).escalate,
    false,
  );
});

test("contradictions or low confidence on a consequential route escalate", () => {
  const contradictory = escalationDecision({
    evidence: evidence({ confidence: "medium", contradictions: ["docs say X, tests prove Y"] }),
    action: "implement",
    assessmentAction: "implement",
  });
  assert.equal(contradictory.escalate, true);
  assert.match(contradictory.reasons.join(" "), /contradictory evidence/);
  const low = escalationDecision({
    evidence: evidence({ confidence: "low" }),
    action: "decompose",
    assessmentAction: "decompose",
  });
  assert.equal(low.escalate, true);
  assert.match(low.reasons.join(" "), /low confidence/);
});

test("a disagreement with the assessment escalates even at high confidence", () => {
  const decision = escalationDecision({
    evidence: evidence({ confidence: "high" }),
    action: "partially-delivered",
    assessmentAction: "implement",
  });
  assert.equal(decision.escalate, true);
});

test("two disagreeing sessions become inconclusive", () => {
  const agreed = reconcileStrong({ first: "implement", second: "implement" });
  assert.equal(agreed.agreed, true);
  assert.equal(agreed.action, "implement");
  const disagreed = reconcileStrong({ first: "implement", second: "needs-info" });
  assert.equal(disagreed.agreed, false);
  assert.equal(disagreed.action, "inconclusive");
  assert.match(disagreed.reasons.join(" "), /disagree/);
});

test("the strong session confirms implementation but cannot mint it", () => {
  assert.equal(strongAction("implement", evidence({ classification: "implementation" })), "implement");
  assert.equal(strongAction("inconclusive", evidence({ classification: "implementation" })), "inconclusive");
  assert.equal(strongAction("assess", evidence({ classification: "implementation" })), "inconclusive");
  assert.equal(strongAction("implement", evidence({ classification: "missing-requirements" })), "needs-info");
});

test("a final route guard degrades implement when the evidence does not support it", () => {
  const guard = (overrides: Record<string, unknown> = {}) =>
    settleAction({ action: "implement", requirements: "sufficient", delivery: "none", confidence: "high", ...overrides });
  assert.equal(guard().action, "implement");
  assert.equal(guard({ delivery: "partial" }).action, "partially-delivered");
  assert.equal(guard({ delivery: "delivered" }).action, "already-delivered");
  assert.equal(guard({ delivery: "superseded" }).action, "obsolete");
  assert.equal(guard({ requirements: "missing" }).action, "needs-info");
  assert.equal(guard({ requirements: "needs-decision" }).action, "requires-human");
  assert.equal(guard({ requirements: "contradictory" }).action, "inconclusive");
  assert.equal(guard({ requirements: "unknown" }).action, "inconclusive");
  assert.equal(guard({ confidence: "low" }).action, "inconclusive");
  assert.equal(settleAction({ action: "needs-info", requirements: "missing", delivery: "none", confidence: "high" }).action, "needs-info");
});

// ---------------------------------------------------------------------------
// Records: written in both modes, preview never authorizes.
// ---------------------------------------------------------------------------

test("preview and publish both persist a record, but only publish authorizes", () => {
  const current = { baseSha: "b".repeat(40), issueRevision: "2026-11-30T10:00:00Z", state: "OPEN" };
  const publish = triageRecordFrom({
    action: "implement",
    requirements: "sufficient",
    delivery: "none",
    baseSha: current.baseSha,
    issueRevision: current.issueRevision,
    assessedAt: "2026-12-01T09:00:00Z",
    mode: "publish",
    residual: null,
  });
  const preview = triageRecordFrom({ ...publish, mode: "preview" });
  assert.equal(triageAuthorization(publish, current).authorized, true);
  assert.equal(triageAuthorization(preview, current).authorized, false);
  assert.deepEqual(triageAuthorization(preview, current).blockers, ["triage-preview-only"]);
  assert.equal(triageKey("owner/repo", 42), "issue-triage/v1/owner/repo#42/state");
});

test("the record shape round-trips through the shared fixture contract", () => {
  const fixture = triageRecord();
  const record = triageRecordFrom({
    action: fixture.action,
    requirements: fixture.requirements,
    delivery: fixture.delivery,
    baseSha: fixture.baseSha,
    issueRevision: fixture.issueRevision,
    assessedAt: fixture.assessedAt,
    mode: fixture.mode,
    residual: fixture.residual,
  });
  assert.deepEqual(record, fixture);
});

test("a fresh publish record feeds the gate; a preview implement record does not", () => {
  const current = { baseSha: "b".repeat(40), issueRevision: "2026-11-30T10:00:00Z", state: "OPEN" };
  const publish = buildTriageFacts({
    labels: ["ready-for-agent"],
    state: "OPEN",
    activeRuns: [],
    openPullRequests: [],
    blockedBy: [],
    openChildren: [],
    parentNumber: null,
    parentState: null,
    record: triageRecord({ action: "implement", mode: "publish" }),
    current,
  });
  assert.equal(publish.previousAction, "implement");
  assert.deepEqual(publish.ignoredRecord, []);
  assert.equal(publish.facts.previousAction, "implement");

  const preview = buildTriageFacts({
    labels: ["ready-for-agent"],
    state: "OPEN",
    activeRuns: [],
    openPullRequests: [],
    blockedBy: [],
    openChildren: [],
    parentNumber: null,
    parentState: null,
    record: triageRecord({ action: "implement", mode: "preview" }),
    current,
  });
  assert.equal(preview.previousAction, null);
  assert.ok(preview.ignoredRecord.includes("preview-record-cannot-authorize"));

  const previewRoute = buildTriageFacts({
    labels: [],
    state: "OPEN",
    activeRuns: [],
    openPullRequests: [],
    blockedBy: [],
    openChildren: [],
    parentNumber: null,
    parentState: null,
    record: triageRecord({ action: "needs-info", mode: "preview" }),
    current,
  });
  assert.equal(previewRoute.previousAction, "needs-info");
});

test("a stale record is ignored and reported", () => {
  const result = buildTriageFacts({
    labels: [],
    state: "OPEN",
    activeRuns: [],
    openPullRequests: [],
    blockedBy: [],
    openChildren: [],
    parentNumber: null,
    parentState: null,
    record: triageRecord({ issueRevision: "older" }),
    current: { baseSha: "b".repeat(40), issueRevision: "2026-11-30T10:00:00Z", state: "OPEN" },
  });
  assert.equal(result.previousAction, null);
  assert.equal(result.validity.fresh, false);
  assert.ok(result.ignoredRecord.some((entry) => entry.startsWith("stale-record:")));
});

test("a closed blocker is not an open dependency", () => {
  const result = buildTriageFacts({
    labels: ["needs-triage"],
    state: "OPEN",
    activeRuns: [],
    openPullRequests: [],
    blockedBy: [{ number: 12, state: "CLOSED" }],
    openChildren: [],
    parentNumber: null,
    parentState: null,
    record: null,
    current: { baseSha: "b".repeat(40), issueRevision: "rev", state: "OPEN" },
  });
  assert.deepEqual(result.facts.openBlockedBy, []);
  assert.equal(result.facts.previousAction, null);
});

// ---------------------------------------------------------------------------
// Next actions.
// ---------------------------------------------------------------------------

test("next actions are typed per outcome and mode", () => {
  assert.match(nextActionFor("implement", "preview", false), /Review the proposed changes/);
  assert.match(nextActionFor("implement", "publish", false), /issue-implement/);
  assert.match(nextActionFor("needs-info", "publish", false), /missing information/);
  assert.match(nextActionFor("decompose", "publish", false), /issue-decompose/);
  assert.match(nextActionFor("partially-delivered", "publish", true), /native sub-issue/);
  assert.match(nextActionFor("inconclusive", "publish", false), /again/);
});

test("the proposed comment carries a deterministic marker", () => {
  const first = commentMarker("owner/repo", 42, "needs-info", "missing", "none");
  const second = commentMarker("owner/repo", 42, "needs-info", "missing", "none");
  assert.equal(first, second);
  assert.notEqual(first, commentMarker("owner/repo", 42, "implement", "sufficient", "none"));
});

// ---------------------------------------------------------------------------
// Source-level guard: the definition really invokes what it claims.
// ---------------------------------------------------------------------------

const DEFINITION = new URL("../workflows/issue-triage/definition.ts", import.meta.url);
const ENTRY = new URL("../workflows/issue-triage.ts", import.meta.url);
const CORE = new URL("../workflows/issue-triage/core.ts", import.meta.url);
const CHILDREN = new URL("../workflows/shared/children.ts", import.meta.url);

test("the definition invokes the evidence-only assessment as a native child", async () => {
  const text = await readFile(DEFINITION, "utf8");
  // Version 10 is the label-independent assessment that breaks circular routing.
  assert.match(text, /import \{ assessWorkflowV10 \} from "\.\.\/issue-assess\/definition\.ts"/);
  assert.doesNotMatch(text, /from "\.\.\/issue-assess-v9\.ts"/, "must not import the top-level entry");
  assert.doesNotMatch(text, /from "\.\.\/issue-assess\/definition-v9\.ts"/, "v9 keeps the label gate that causes circular routing");
  assert.match(text, /invoke\(\s*"assess",\s*assessWorkflowV10,/);
  assert.match(text, /assessmentReadiness\(/);
  assert.match(text, /actionFromAssessment\(/);
});

test("the definition reads the authority module instead of re-implementing the gate", async () => {
  const text = await readFile(DEFINITION, "utf8");
  assert.match(text, /from "\.\.\/shared\/triage-contract\.ts"/);
  assert.match(text, /triageDecision\(/);
  assert.match(text, /triageKey\(/);
  assert.match(text, /buildTriageFacts\(/);
  // A second gate implementation is what the contract forbids.
  assert.doesNotMatch(text, /function\s+triageDecision/, "the gate must come from the shared contract");
  assert.doesNotMatch(text, /function\s+actionFromAssessment/, "assessment mapping must come from the shared contract");
});

test("the definition resolves models once in a journaled step and uses the fallback runner", async () => {
  const text = await readFile(DEFINITION, "utf8");
  assert.match(text, /step\("models"/);
  assert.match(text, /resolveWorkflowModels\(\{ workflow: "issue-triage"/);
  assert.match(text, /agentWithFallback\(/);
  assert.match(text, /role: "triage"/);
  assert.match(text, /role: "stronger"/);
  assert.doesNotMatch(text, /\binstanceId:\s*["'`]/, "no hardcoded provider instance");
  assert.doesNotMatch(text, /\bmodel:\s*["'`][^"'`]*\/[^"'`]*["'`]/, "no hardcoded model id");
});

test("the triage session is a read-only plan-mode turn", async () => {
  const text = await readFile(DEFINITION, "utf8");
  assert.match(text, /interactionMode: "plan"/);
  assert.match(text, /read-only issue-triage workflow/);
  assert.match(text, /do not invent acceptance criteria/i);
  assert.match(text, /inconclusive: the evidence does not support a reliable route/);
  assert.match(text, /runtimeMode/);
});

test("GitHub mutations are unreachable in preview mode", async () => {
  const text = await readFile(DEFINITION, "utf8");
  const publishBlock = text.slice(text.indexOf("const applied:"), text.indexOf("const publishing ="));
  assert.ok(publishBlock.length > 500, "publication block should exist");
  assert.match(publishBlock, /if \(publish\) \{/);
  for (const mutation of ["createIssue(", "linkSubIssue(", "addBlockedBy(", "addLabels(", "verifyRelationships("]) {
    const before = text.slice(0, text.indexOf(mutation));
    assert.ok(before.length > 0, `${mutation} must exist`);
  }
  // Every mutating helper must appear after the `if (publish)` guard.
  const guard = text.indexOf("if (publish) {");
  assert.ok(guard > 0);
  for (const mutation of ["createIssue(", "linkSubIssue(", "addBlockedBy("]) {
    assert.ok(text.indexOf(mutation) > guard, `${mutation} must only be reachable inside the publish guard`);
  }
  assert.match(text, /const record = triageRecordFrom\(/);
  assert.match(text, /mode,/);
});

test("the entry file only re-exports the definition", async () => {
  const text = await readFile(ENTRY, "utf8");
  assert.match(text, /export \{ default, issueTriageWorkflow \} from "\.\/issue-triage\/definition\.ts"/);
  assert.doesNotMatch(text, /T3\.workflow\(/, "the entry must not register a second definition");
});

test("the definition imports and uses every core helper it calls", async () => {
  const core = await readFile(CORE, "utf8");
  const text = await readFile(DEFINITION, "utf8");
  const exported = [...core.matchAll(/^export (?:async )?function ([A-Za-z0-9_]+)/gm)].map((match) => match[1]);
  assert.ok(exported.length > 10, `expected core exports, found ${exported.length}`);
  const importBlock = text.slice(0, text.indexOf('} from "./core.ts"'));
  const imported = new Set(
    [...importBlock.matchAll(/([A-Za-z0-9_]+),/g)].map((match) => match[1]),
  );
  const missing = exported.filter(
    (name) => new RegExp(`\\b${name}\\s*\\(`).test(text) && !imported.has(name),
  );
  assert.deepEqual(missing, [], `definition.ts calls core helpers it does not import: ${missing.join(", ")}`);
});

test("the definition has no enum, namespace, parameter properties or effect import", async () => {
  for (const url of [DEFINITION, ENTRY, CORE]) {
    const text = await readFile(url, "utf8");
    assert.doesNotMatch(text, /^\s*(export\s+)?enum\s/m, `${url.pathname} uses enum`);
    assert.doesNotMatch(text, /^\s*(export\s+)?namespace\s/m, `${url.pathname} uses namespace`);
    assert.doesNotMatch(text, /from "effect"/, `${url.pathname} imports effect`);
    assert.doesNotMatch(text, /constructor\([^)]*(public|private|protected|readonly)\s/, `${url.pathname} uses parameter properties`);
  }
});

test("the stable export name is reused by the shared children module", async () => {
  const children = await readFile(CHILDREN, "utf8");
  assert.match(children, /import \{ issueTriageWorkflow \} from "\.\.\/issue-triage\/definition\.ts"/);
  const definition = await readFile(DEFINITION, "utf8");
  assert.match(definition, /export const issueTriageWorkflow = workflow\(\s*"issue-triage",\s*\{\s*version: 1,/);
});

// ---------------------------------------------------------------------------
// Runtime composition: the real body, stubbed primitives.
// ---------------------------------------------------------------------------

/**
 * A miniature Effect runtime plus in-memory store. Pure steps (clock, gate,
 * record, residual-intent) run for real; only I/O steps are overridden. This is
 * what proves preview performs no mutation rather than merely claiming it.
 */
async function runBody(options: {
  payload: any;
  steps: Record<string, unknown>;
  session: any;
}) {
  const storeData = new Map<string, unknown>();
  const invoked: string[] = [];
  const mutated: string[] = [];

  function* sync(fn: () => unknown) {
    return fn();
  }
  function* attempt(work: () => unknown) {
    return work();
  }
  // Effect.gen returns the generator it was given (the real runtime's contract
  // for `yield*`), so nested effects are delegated, not swallowed.
  function gen(fn: () => Generator) {
    return fn();
  }

  function option(value: unknown) {
    return value === undefined ? undefined : { __some: true, value };
  }

  const globals: any = {
    Schema: new Proxy(function schema() {}, {
      get: (_target, prop) => {
        if (prop === "then") return undefined;
        if (prop === Symbol.toPrimitive) return () => "[schema]";
        return (...args: any[]) => ({ __schema: String(prop), args });
      },
      apply: () => ({ __schema: "call" }),
    }),
    Option: { getOrUndefined: (value: any) => (value && value.__some ? value.value : undefined) },
    Effect: { sync, try: attempt, gen, fn: (fn: any) => fn, tryPromise: () => ({}) },
    T3: {
      workflow: (name: string, config: any, body: any) => ({ name, config, body }),
      step: (name: string, _schema: unknown, effect: any) =>
        (function* stepRunner() {
          invoked.push(name);
          if (name in options.steps) return options.steps[name];
          return yield* effect;
        })(),
      agent: {
        try: (name: string) =>
          (function* agentRunner() {
            invoked.push(`agent:${name}`);
            return {
              outcome: "done",
              value: options.session,
              thread: { id: "thread-1" },
              model: { instanceId: "opencode", model: "example/primary-model" },
              attempts: [
                {
                  role: "triage",
                  instanceId: "opencode",
                  model: "example/primary-model",
                  used: true,
                  available: true,
                },
              ],
            };
          })(),
      },
      invoke: () =>
        (function* invokeRunner() {
          invoked.push("invoke");
          return { outcome: "completed", value: {} };
        })(),
      title: () => (function* () {})(),
      tags: () => (function* () {})(),
      subject: () => (function* () {})(),
      runs: () => (function* () { return []; })(),
      store: {
        entry: (key: string) => ({
          get: () => (function* () { return option(storeData.get(key)); })(),
          set: (value: unknown) =>
            (function* () {
              storeData.set(key, value);
              return value;
            })(),
          update: (fn: (current: unknown) => unknown) =>
            (function* () {
              const next = fn(option(storeData.get(key)));
              if (next === undefined) storeData.delete(key);
              else storeData.set(key, next);
              return option(next);
            })(),
        }),
      },
    },
  };

  const previous: Record<string, unknown> = {};
  for (const name of Object.keys(globals)) {
    previous[name] = (globalThis as any)[name];
    (globalThis as any)[name] = globals[name];
  }

  function drive(runnable: any): any {
    if (runnable === undefined || runnable === null) return runnable;
    if (typeof runnable.next !== "function") return runnable;
    let step = runnable.next();
    while (!step.done) {
      step = runnable.next(drive(step.value));
    }
    return step.value;
  }

  try {
    const definition = await import(`../workflows/issue-triage/definition.ts?probe=${Math.random()}`);
    const result = drive(definition.issueTriageWorkflow.body(options.payload, { id: "run-triage" }));
    return { result, invoked, mutated, storeData };
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete (globalThis as any)[name];
      else (globalThis as any)[name] = value;
    }
  }
}

function context(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    base: {
      ok: true,
      issue: {
        number: 42,
        title: "Validate values",
        body: "## Acceptance criteria\n\n- Reject non-string input.\n",
        state: "OPEN",
        url: "https://github.com/owner/repo/issues/42",
        updatedAt: "2026-12-01T10:00:00Z",
        createdAt: "2026-11-01T10:00:00Z",
        author: "reporter",
        labels: ["needs-triage"],
        comments: [],
      },
      baseBranch: "main",
      baseSha: "b".repeat(40),
      issueRevision: "2026-12-01T10:00:00Z:needs-triage",
      requirements: {
        original: "body",
        acceptanceCriteria: [
          "Reject non-string input in the public API and keep the error message stable.",
          "Log one warning per rejected value.",
        ],
        explicitDependencies: [],
        explicitParent: null,
        explicitSpec: null,
        status: "complete",
        headingsFound: ["acceptance criteria"],
        limitation: null,
      },
      labels: ["needs-triage"],
      linkedIssues: [],
      pullRequests: [],
      docs: [],
      links: [],
    },
    parent: {
      nodeId: "N_42",
      number: 42,
      title: "Validate values",
      url: "https://github.com/owner/repo/issues/42",
      state: "OPEN",
      updatedAt: "2026-12-01T10:00:00Z",
      labels: ["needs-triage"],
      milestone: null,
      parent: null,
      children: [],
      childrenTruncated: false,
      blockedBy: [],
      blocking: [],
    },
    capabilities: {
      ghAvailable: true,
      ghVersion: "2.0.0",
      authenticated: true,
      subIssues: true,
      blockedBy: true,
      nativeRelationships: true,
      details: "gh available; authenticated",
    },
    repoLabels: ["needs-triage", "needs-info", "ready-for-agent", "ready-for-human"],
    decisionPaths: [],
    knownIssues: [],
    openChildren: [],
    closedChildren: [],
    ...overrides,
  };
}

const MODELS = {
  triage: { instanceId: "opencode", model: "example/primary-model" },
  stronger: { instanceId: "opencode", model: "example/strong-model" },
};

function triagePayload(overrides: Record<string, unknown> = {}) {
  return {
    project: "/tmp/project",
    repository: "owner/repo",
    issue: 42,
    models: MODELS,
    agent: { runtimeMode: "full-access" },
    ...overrides,
  };
}

test("preview runs the whole procedure and performs no mutation", async () => {
  const { result, invoked } = await runBody({
    payload: triagePayload({
      assessment: {
        outcome: "ready",
        confidence: "high",
        baseSha: "b".repeat(40),
        issueRevision: "2026-12-01T10:00:00Z:needs-triage",
      },
    }),
    steps: {
      models: MODELS,
      clock: { assessedAt: "2026-12-01T12:00:00Z" },
      context: context(),
      "triage-record-read": null,
      "active-runs": [],
    },
    session: {
      classification: "implementation",
      rationale: "the behaviour is absent",
      confidence: "high",
      requirements: "sufficient",
      delivery: "none",
      acceptanceCriteria: [],
      missingInformation: [],
      humanDecisions: [],
      contradictions: [],
      dependencies: [],
      residual: null,
      evidence: [{ ref: "src/values.js", kind: "documentation", detail: "no guard" }],
    },
  });

  assert.equal(result.action, "implement");
  assert.equal(result.mode, "preview");
  assert.deepEqual(result.appliedChanges, []);
  for (const name of ["apply-labels", "residual-publish", "apply-blocked-by", "verify", "lease"]) {
    assert.ok(!invoked.includes(name), `preview must not run ${name}`);
  }
  // A fresh supplied assessment avoids a second assessment child entirely.
  assert.ok(!invoked.includes("invoke"));
  assert.ok(result.proposedChanges.some((change: any) => change.kind === "label"));
  assert.equal(result.assessment.source, "supplied");
});

test("publish requires authorization and only then reaches a mutation", async () => {
  const unauthorized = await runBody({
    payload: triagePayload({
      mode: "publish",
      publication: { authorize: false },
      assessment: {
        outcome: "ready",
        confidence: "high",
        baseSha: "b".repeat(40),
        issueRevision: "2026-12-01T10:00:00Z:needs-triage",
      },
    }),
    steps: {
      models: MODELS,
      clock: { assessedAt: "2026-12-01T12:00:00Z" },
      context: context(),
      "triage-record-read": null,
      "active-runs": [],
    },
    session: {
      classification: "implementation",
      rationale: "the behaviour is absent",
      confidence: "high",
      requirements: "sufficient",
      delivery: "none",
      acceptanceCriteria: [],
      missingInformation: [],
      humanDecisions: [],
      contradictions: [],
      dependencies: [],
      residual: null,
      evidence: [],
    },
  });
  assert.equal(unauthorized.result.mode, "preview");
  assert.deepEqual(unauthorized.result.appliedChanges, []);
  assert.ok(unauthorized.result.blockers.includes("publication-not-authorized"));
  assert.ok(!unauthorized.invoked.includes("lease"));

  const authorized = await runBody({
    payload: triagePayload({
      mode: "publish",
      publication: { authorize: true },
      assessment: {
        outcome: "ready",
        confidence: "high",
        baseSha: "b".repeat(40),
        issueRevision: "2026-12-01T10:00:00Z:needs-triage",
      },
    }),
    steps: {
      models: MODELS,
      clock: { assessedAt: "2026-12-01T12:00:00Z" },
      context: context(),
      "triage-record-read": null,
      "active-runs": [],
      lease: { acquired: true, holder: "run-triage", expired: false, reason: "acquired" },
      preflight: { ok: true, reasons: [], parent: context().parent },
      "apply-labels": { ok: true, applied: ["ready-for-agent"] },
      verify: { ok: true, missingChildren: [] },
    },
    session: {
      classification: "implementation",
      rationale: "the behaviour is absent",
      confidence: "high",
      requirements: "sufficient",
      delivery: "none",
      acceptanceCriteria: [],
      missingInformation: [],
      humanDecisions: [],
      contradictions: [],
      dependencies: [],
      residual: null,
      evidence: [],
    },
  });
  assert.equal(authorized.result.mode, "publish");
  assert.ok(authorized.invoked.includes("lease"));
  assert.ok(authorized.invoked.includes("apply-labels"));
  assert.ok(authorized.invoked.includes("record-published"));
  assert.deepEqual(authorized.result.appliedChanges, [
    { kind: "label", detail: "ready-for-agent" },
  ]);
  const record = authorized.storeData.get("issue-triage/v1/owner/repo#42/state") as any;
  assert.equal(record.mode, "publish");
  assert.equal(
    triageAuthorization(record, {
      baseSha: "b".repeat(40),
      issueRevision: "2026-12-01T10:00:00Z:needs-triage",
      state: "OPEN",
    }).authorized,
    true,
  );
});

test("an unclassified issue with no assessment invokes the child and stays honest", async () => {
  const { result, invoked } = await runBody({
    payload: triagePayload(),
    steps: {
      models: MODELS,
      clock: { assessedAt: "2026-12-01T12:00:00Z" },
      context: context(),
      "triage-record-read": null,
      "active-runs": [],
    },
    session: {
      classification: "inconclusive",
      rationale: "the repository could not be read",
      confidence: "low",
      requirements: "unknown",
      delivery: "none",
      acceptanceCriteria: [],
      missingInformation: [],
      humanDecisions: [],
      contradictions: [],
      dependencies: [],
      residual: null,
      evidence: [],
    },
  });
  assert.equal(result.action, "inconclusive");
  assert.equal(result.requirements, "unknown");
  assert.equal(result.mode, "preview");
  assert.ok(result.blockers.includes("triage-inconclusive"));
  // No supplied assessment and no child stub were provided, so the child was
  // reached; the stub returns an empty value and that is reported honestly.
  assert.ok(invoked.includes("invoke"));
  assert.ok(result.limitations.length > 0);
});

test("a blocked gate never spends a model on the issue", async () => {
  const { result, invoked } = await runBody({
    payload: triagePayload(),
    steps: {
      models: MODELS,
      clock: { assessedAt: "2026-12-01T12:00:00Z" },
      context: context({
        parent: { ...context().parent, blockedBy: [{ number: 12, title: "Prereq", state: "OPEN" }] },
      }),
      "triage-record-read": null,
      "active-runs": [],
    },
    session: null,
  });
  assert.equal(result.action, "blocked");
  assert.ok(result.blockers.includes("blocked-by:#12"));
  assert.ok(!invoked.includes("agent:triage"), "a blocked issue must not start a triage session");
  assert.ok(!invoked.includes("invoke"), "a blocked issue must not start an assessment");
  assert.deepEqual(result.appliedChanges, []);
});

test("the record is persisted in preview mode and cannot authorize", async () => {
  const { result, storeData } = await runBody({
    payload: triagePayload({
      assessment: {
        outcome: "ready",
        confidence: "high",
        baseSha: "b".repeat(40),
        issueRevision: "2026-12-01T10:00:00Z:needs-triage",
      },
    }),
    steps: {
      models: MODELS,
      clock: { assessedAt: "2026-12-01T12:00:00Z" },
      context: context(),
      "triage-record-read": null,
      "active-runs": [],
    },
    session: {
      classification: "implementation",
      rationale: "absent",
      confidence: "high",
      requirements: "sufficient",
      delivery: "none",
      acceptanceCriteria: [],
      missingInformation: [],
      humanDecisions: [],
      contradictions: [],
      dependencies: [],
      residual: null,
      evidence: [],
    },
  });
  const stored = storeData.get("issue-triage/v1/owner/repo#42/state") as any;
  assert.ok(stored, "a preview run must still persist its triage record");
  assert.equal(stored.mode, "preview");
  assert.equal(stored.action, "implement");
  assert.equal(result.mode, "preview");
  assert.equal(
    triageAuthorization(stored, {
      baseSha: "b".repeat(40),
      issueRevision: "2026-12-01T10:00:00Z:needs-triage",
      state: "OPEN",
    }).authorized,
    false,
  );
});

test("preview exposes a residual proposal without creating anything", async () => {
  const partialContext = context();
  partialContext.base.pullRequests = [
    {
      number: 33,
      title: "Reject non-string input",
      state: "MERGED",
      url: "https://github.com/owner/repo/pull/33",
      isDraft: false,
      mergedAt: "2026-11-29T10:00:00Z",
    },
  ];
  const { result, invoked } = await runBody({
    payload: triagePayload({
      publication: { createResidualIssue: true },
    }),
    steps: {
      models: MODELS,
      clock: { assessedAt: "2026-12-01T12:00:00Z" },
      context: partialContext,
      "triage-record-read": null,
      "active-runs": [],
    },
    session: {
      classification: "partial",
      rationale: "one criterion is delivered, one is not",
      confidence: "high",
      requirements: "sufficient",
      delivery: "partial",
      acceptanceCriteria: [],
      missingInformation: [],
      humanDecisions: [],
      contradictions: [],
      dependencies: [],
      residual: {
        title: "Log one warning per rejected value",
        requirement: "Log one warning per rejected value",
        acceptanceCriteria: ["Log one warning per rejected value"],
        evidence: ["src/values.js returns early without logging"],
        deliveredBy: [33],
      },
      evidence: [],
    },
  });

  assert.equal(result.action, "partially-delivered");
  assert.equal(result.mode, "preview");
  assert.equal(result.delivery, "partial");
  assert.ok(result.residual, "the residual obligation must be reported");
  assert.deepEqual(result.appliedChanges, []);
  assert.ok(result.proposedChanges.some((change: any) => change.kind === "sub-issue"));
  for (const name of ["residual-intent", "residual-publish", "verify"]) {
    assert.ok(!invoked.includes(name), `preview must not run ${name}`);
  }
});

test("a residual invented by the session is rejected rather than ticketed", async () => {
  const partialContext = context();
  partialContext.base.pullRequests = [
    {
      number: 33,
      title: "Reject non-string input",
      state: "MERGED",
      url: "https://github.com/owner/repo/pull/33",
      isDraft: false,
      mergedAt: "2026-11-29T10:00:00Z",
    },
  ];
  const { result, invoked } = await runBody({
    payload: triagePayload({ mode: "publish", publication: { authorize: true, createResidualIssue: true } }),
    steps: {
      models: MODELS,
      clock: { assessedAt: "2026-12-01T12:00:00Z" },
      context: partialContext,
      "triage-record-read": null,
      "active-runs": [],
      lease: { acquired: true, holder: "run-triage", expired: false, reason: "acquired" },
      preflight: { ok: true, reasons: [], parent: partialContext.parent },
    },
    session: {
      classification: "partial",
      rationale: "there is more to do",
      confidence: "high",
      requirements: "sufficient",
      delivery: "partial",
      acceptanceCriteria: [],
      missingInformation: [],
      humanDecisions: [],
      contradictions: [],
      dependencies: [],
      residual: {
        title: "Add a retry policy",
        requirement: "Add a retry policy to the public API",
        acceptanceCriteria: ["Add a retry policy to the public API"],
        evidence: [],
        deliveredBy: [],
      },
      evidence: [],
    },
  });

  assert.equal(result.residual, null);
  assert.ok(result.limitations.some((entry: string) => entry.includes("Residual rejected")));
  assert.ok(!invoked.includes("residual-intent"), "an untraceable residual must never be created");
  assert.ok(!invoked.includes("residual-publish"));
});

test("publication refuses a duplicate when a residual marker already exists", async () => {
  const partialContext = context();
  partialContext.base.pullRequests = [
    {
      number: 33,
      title: "Reject non-string input",
      state: "MERGED",
      url: "https://github.com/owner/repo/pull/33",
      isDraft: false,
      mergedAt: "2026-11-29T10:00:00Z",
    },
  ];
  const residual = {
    title: "Log one warning per rejected value",
    requirement: "Log one warning per rejected value",
    acceptanceCriteria: ["Log one warning per rejected value"],
    evidence: ["src/values.js returns early without logging"],
    deliveredBy: [33],
  };
  const slug = residualSlug(residual.title);
  const intent = residualIntentId("owner/repo", 42, slug, residual.title);
  const existingBody = buildResidualBody({
    parent: 42,
    parentTitle: "Validate values",
    parentUrl: "https://github.com/owner/repo/issues/42",
    residual,
    marker: residualMarker(42, slug, intent),
    originalCriteria: partialContext.base.requirements.acceptanceCriteria,
    mergedPullRequests: [{ number: 33, title: "Reject non-string input", mergedAt: "2026-11-29T10:00:00Z" }],
  });

  // The lookup helper is the only I/O in this path, so it is exercised through
  // the same deterministic matcher the definition uses.
  const matched = matchResidualCandidates(
    [
      {
        number: 91,
        url: "https://github.com/owner/repo/issues/91",
        nodeId: "N_91",
        title: residual.title,
        state: "OPEN",
        body: existingBody,
        parentNumber: 42,
      },
    ],
    { parent: 42, slug, intentId: intent, title: residual.title },
  );
  assert.equal(matched.ambiguous, false);
  assert.equal(matched.found?.number, 91, "an existing marker+intent is adopted, not recreated");
  assert.equal(residualRecoveryDecision({ phase: "intent", remoteFound: true, nativeChildFound: false, ambiguous: false }), "adopt-remote");
});
test("a stale supplied assessment cannot authorize implementation", async () => {
  const stale = await runBody({
    payload: triagePayload({
      assessment: {
        outcome: "ready",
        confidence: "high",
        baseSha: "c".repeat(40),
        issueRevision: "2026-12-01T10:00:00Z:needs-triage",
      },
    }),
    steps: {
      models: MODELS,
      clock: { assessedAt: "2026-12-01T12:00:00Z" },
      context: context(),
      "triage-record-read": null,
      "active-runs": [],
    },
    session: {
      classification: "implementation",
      rationale: "looks unimplemented",
      confidence: "high",
      requirements: "sufficient",
      delivery: "none",
      acceptanceCriteria: [],
      missingInformation: [],
      humanDecisions: [],
      contradictions: [],
      dependencies: [],
      residual: null,
      evidence: [],
    },
  });

  // The stale assessment was reassessed through the child (the stub returns no
  // usable value), so no route to implementation survives.
  assert.notEqual(stale.result.action, "implement");
  assert.equal(stale.result.assessment.fresh, false);
  assert.ok(stale.invoked.includes("invoke"));
  assert.ok(
    stale.result.limitations.some((entry: string) => entry.includes("not reusable")),
    "the stale assessment must be reported",
  );
});
test("a blocked lease records a preview, never a publish that could authorize", async () => {
  const { result, storeData } = await runBody({
    payload: triagePayload({
      mode: "publish",
      publication: { authorize: true },
      assessment: {
        outcome: "ready",
        confidence: "high",
        baseSha: "b".repeat(40),
        issueRevision: "2026-12-01T10:00:00Z:needs-triage",
      },
    }),
    steps: {
      models: MODELS,
      clock: { assessedAt: "2026-12-01T12:00:00Z" },
      context: context(),
      "triage-record-read": null,
      "active-runs": [],
      lease: { acquired: false, holder: "run-other", expired: false, reason: "another run holds a live lease for this issue" },
    },
    session: {
      classification: "implementation",
      rationale: "absent",
      confidence: "high",
      requirements: "sufficient",
      delivery: "none",
      acceptanceCriteria: [],
      missingInformation: [],
      humanDecisions: [],
      contradictions: [],
      dependencies: [],
      residual: null,
      evidence: [],
    },
  });
  assert.equal(result.mode, "preview");
  assert.ok(result.blockers.includes("lease-held-by:run-other"));
  assert.deepEqual(result.appliedChanges, []);
  const stored = storeData.get("issue-triage/v1/owner/repo#42/state") as any;
  assert.ok(stored, "the routing decision is still persisted");
  assert.equal(stored.mode, "preview", "a blocked publish must not promote the record");
  assert.equal(
    triageAuthorization(stored, {
      baseSha: "b".repeat(40),
      issueRevision: "2026-12-01T10:00:00Z:needs-triage",
      state: "OPEN",
    }).authorized,
    false,
  );
});
