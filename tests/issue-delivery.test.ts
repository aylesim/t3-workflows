// Tests for `issue-delivery`: the pure decision surface (./core.ts) and a
// source-level guard that the definition really composes the children it claims.
//
// Composition itself is proved by a real T3 run. These tests prove the gates
// that make that composition safe, and that the definition file has not silently
// drifted away from its imports.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import {
  approvalFromRecord,
  approvalFromResult,
  assessmentEvidence,
  assessmentKey,
  assessmentPlan,
  blockingFindings,
  childRun,
  ciEvidence,
  correctionPlan,
  decompositionPlan,
  deliveryVerdict,
  implementationGate,
  mergePlan,
  requirementsFingerprint,
  resumePlan,
  reviewSnapshot,
  stageAtOrAfter,
  stageUpTo,
  storedTriageIntent,
  triageIntent,
  triageRequirement,
} from "../workflows/issue-delivery/core.ts";
import { childTerminal, implementationAccepted } from "../workflows/shared/delivery-contract.ts";
import { deliveryKey } from "../workflows/shared/delivery-contract.ts";
import { reviewKey, sourceFingerprint } from "../workflows/shared/review-contract.ts";
import { triageKey } from "../workflows/shared/triage-contract.ts";
import { deliveryState, finding, reviewRecord } from "./fixtures/contracts.ts";

const base = "b".repeat(40);
const head = "a".repeat(40);
const otherHead = "c".repeat(40);
const revision = "2026-11-30T10:00:00Z";
const issue = 7;

const current = { baseSha: base, issueRevision: revision };

/** A simulated `issue-assess` result. Named as simulated in every assertion. */
function simulatedAssessment(overrides: Record<string, unknown> = {}) {
  return {
    outcome: "ready",
    confidence: "high",
    baseSha: base,
    issueRevision: revision,
    staleness: { assessedBaseSha: base, assessedIssueUpdatedAt: revision, note: "" },
    dimensions: { decomposition: { recommended: false } },
    ...overrides,
  };
}

/** A simulated `pr-review` transport result for one exact head. */
function simulatedReview(overrides: Record<string, any> = {}) {
  return {
    repository: "owner/repo",
    pullRequest: 41,
    url: "https://github.com/owner/repo/pull/41",
    outcome: overrides.outcome ?? "approved",
    approved: (overrides.outcome ?? "approved") === "approved",
    completed: overrides.completed ?? true,
    snapshot: {
      repository: "owner/repo",
      pullRequest: 41,
      head: overrides.head ?? head,
      base,
      baseBranch: "main",
      issueRefs: [issue],
      issueRevision: `7@${revision}`,
      requirementsFingerprint: overrides.fingerprint ?? "fingerprint",
      reviewedAt: "2026-12-01T09:00:00Z",
    },
    findings: overrides.findings ?? [],
    verifiedRequirements:
      overrides.verifiedRequirements ??
      [{ id: "C1", requirement: "AC1", status: "verified", evidence: ["e"], note: "" }],
    unresolvedObligations: overrides.unresolvedObligations ?? [],
    ciPassing: overrides.ciPassing ?? true,
    summary: "simulated review",
    nextAction: "merge",
    models: [],
    limitations: [],
  };
}

function snapshotFor(overrides: Record<string, any> = {}) {
  return reviewSnapshot({
    repository: "owner/repo",
    pullRequest: 41,
    head: overrides.head ?? head,
    base,
    baseBranch: "main",
    issue,
    issueRevision: `7@${revision}`,
    requirementsFingerprint: overrides.fingerprint ?? "fingerprint",
  });
}

// ---------------------------------------------------------------------------
// Stages.
// ---------------------------------------------------------------------------

test("the lifecycle order decides whether a stage has run or still has to run", () => {
  assert.equal(stageAtOrAfter("merge", "review"), true);
  assert.equal(stageAtOrAfter("review", "merge"), false);
  assert.equal(stageAtOrAfter("unknown", "review"), false);
  assert.equal(stageUpTo("assess", "implement"), true);
  assert.equal(stageUpTo("merge", "implement"), false);
  assert.equal(stageUpTo("unknown", "implement"), false);
});

// ---------------------------------------------------------------------------
// Triage.
// ---------------------------------------------------------------------------

test("triage implement and residual proceed; everything uncertain does not", () => {
  assert.deepEqual(triageIntent("implement").step, "implement");
  assert.equal(triageIntent("implement").terminal, null);
  assert.equal(triageIntent("partially-delivered").residual, true);
  assert.equal(triageIntent("partially-delivered").terminal, null);
  assert.equal(triageIntent("assess").step, "assess");
  assert.equal(triageIntent("decompose").step, "decompose");
});

test("a terminal triage action maps to a typed delivery outcome and no implementation", () => {
  const cases: Array<[string, string]> = [
    ["needs-info", "needs-human"],
    ["requires-human", "needs-human"],
    ["blocked", "blocked"],
    ["duplicate", "already-delivered"],
    ["obsolete", "already-delivered"],
    ["already-delivered", "already-delivered"],
    ["not-implementation", "blocked"],
    ["inconclusive", "needs-human"],
  ];
  for (const [action, outcome] of cases) {
    const intent = triageIntent(action);
    assert.equal(intent.step, "done", `${action} must not open an implementation step`);
    assert.equal(intent.terminal, outcome, `simulated triage action ${action}`);
    assert.ok(intent.reasons.length > 0);
  }
  assert.equal(triageIntent("something-new").terminal, "needs-human");
});

test("triage runs again unless a fresh published record and a fresh assessment exist", () => {
  assert.equal(triageRequirement({ mode: "skip", triageAuthorized: false, assessmentSupplied: false }).required, false);
  assert.equal(triageRequirement({ mode: "auto", triageAuthorized: true, assessmentSupplied: true }).required, false);
  const missingTriage = triageRequirement({ mode: "auto", triageAuthorized: false, assessmentSupplied: true });
  assert.equal(missingTriage.required, true);
  assert.ok(missingTriage.reasons.includes("no-fresh-published-triage-record"));
  const missingAssessment = triageRequirement({ mode: "auto", triageAuthorized: true, assessmentSupplied: false });
  assert.equal(missingAssessment.required, true);
  assert.ok(missingAssessment.reasons.includes("no-fresh-supplied-assessment"));
  // A preview record is never authorization, so it never skips triage.
  assert.equal(triageRequirement({ mode: "auto", triageAuthorized: false, assessmentSupplied: false }).required, true);
});

test("a stored terminal triage action still ends the lifecycle when triage is skipped", () => {
  // triageAuthorization's own blockers are how staleness is communicated, so the
  // helper must ignore a stale record and honour a fresh terminal one.
  const record = {
    action: "requires-human",
    requirements: "sufficient",
    delivery: "none",
    baseSha: base,
    issueRevision: revision,
    assessedAt: "2026-12-01T09:00:00Z",
    mode: "publish",
    residual: null,
  };
  const freshTerminal = storedTriageIntent(record, { ...current, state: "OPEN" });
  assert.equal(freshTerminal?.terminal, "needs-human");

  const stale = storedTriageIntent(record, {
    baseSha: "e".repeat(40),
    issueRevision: revision,
    state: "OPEN",
  });
  assert.equal(stale, null, "a stale triage record must not end a new lifecycle");

  const actionable = storedTriageIntent({ ...record, action: "implement" }, { ...current, state: "OPEN" });
  assert.equal(actionable, null, "a non-terminal action does not end the lifecycle");

  const preview = storedTriageIntent(
    { ...record, action: "blocked", mode: "preview" },
    { ...current, state: "OPEN" },
  );
  assert.equal(preview?.terminal, "blocked", "a terminal action is terminal in either publication mode");
});

// ---------------------------------------------------------------------------
// Assessment evidence.
// ---------------------------------------------------------------------------

test("a supplied fresh assessment is reused instead of invoking another one", () => {
  const plan = assessmentPlan({ supplied: simulatedAssessment(), stored: null, current });
  assert.equal(plan.source, "supplied");
  assert.equal(plan.fresh, true);
});

test("a stored assessment is reused when the payload supplies none", () => {
  const plan = assessmentPlan({ supplied: null, stored: simulatedAssessment(), current });
  assert.equal(plan.source, "stored");
  assert.equal(plan.fresh, true);
});

test("a stale base or a changed issue revision re-derives the assessment", () => {
  const movedBase = assessmentPlan({
    supplied: simulatedAssessment({ baseSha: "e".repeat(40) }),
    stored: null,
    current,
  });
  assert.equal(movedBase.source, "invoke");
  assert.ok(movedBase.reasons.some((reason) => reason.includes("base-commit-changed")));

  const movedIssue = assessmentPlan({
    supplied: simulatedAssessment({ issueRevision: "2026-12-02T10:00:00Z" }),
    stored: null,
    current,
  });
  assert.equal(movedIssue.source, "invoke");
  assert.ok(movedIssue.reasons.some((reason) => reason.includes("issue-updated")));

  const none = assessmentPlan({ supplied: null, stored: null, current });
  assert.equal(none.source, "invoke");
});

test("assessment evidence separates staleness from an actionable outcome", () => {
  const fresh = assessmentEvidence(simulatedAssessment({ outcome: "needs-info" }), current);
  assert.equal(fresh.fresh, true, "freshness is about the snapshot, not the outcome");
  assert.equal(fresh.actionable, false, "needs-info is not implementation input");

  // A decomposition recommendation is still fresh evidence: the decompose stage,
  // not the implementation gate, is what consumes it.
  const decomposable = assessmentEvidence(simulatedAssessment({ outcome: "needs-decomposition" }), current);
  assert.equal(decomposable.fresh, true);
  assert.equal(decomposable.actionable, true);

  const stale = assessmentEvidence(simulatedAssessment({ baseSha: "e".repeat(40) }), current);
  assert.equal(stale.fresh, false);
  assert.equal(stale.actionable, false);
});

test("an inconclusive or low-confidence assessment never reaches implementation", () => {
  const inconclusive = implementationGate({
    assessment: simulatedAssessment({ outcome: "assessment-inconclusive", confidence: "high" }),
    current,
    partiallyDelivered: false,
    hasResidual: false,
  });
  assert.equal(inconclusive.allowed, false);
  assert.equal(inconclusive.outcome, "blocked");

  const lowConfidence = implementationGate({
    assessment: simulatedAssessment({ confidence: "low" }),
    current,
    partiallyDelivered: false,
    hasResidual: false,
  });
  assert.equal(lowConfidence.allowed, false);
  assert.ok(lowConfidence.blockers.some((blocker) => blocker.startsWith("assessment-inconclusive")));
});

test("only a fresh actionable assessment starts implementation", () => {
  const ready = implementationGate({
    assessment: simulatedAssessment(),
    current,
    partiallyDelivered: false,
    hasResidual: false,
  });
  assert.equal(ready.allowed, true);
  assert.equal(ready.outcome, "implement");

  const stale = implementationGate({
    assessment: simulatedAssessment({ baseSha: "e".repeat(40) }),
    current,
    partiallyDelivered: false,
    hasResidual: false,
  });
  assert.equal(stale.allowed, false);

  const decomposition = implementationGate({
    assessment: simulatedAssessment({ outcome: "needs-decomposition" }),
    current,
    partiallyDelivered: false,
    hasResidual: false,
  });
  assert.equal(decomposition.outcome, "needs-decomposition");

  const human = implementationGate({
    assessment: simulatedAssessment({ outcome: "needs-info" }),
    current,
    partiallyDelivered: false,
    hasResidual: false,
  });
  assert.equal(human.outcome, "needs-human");
});

test("a partial delivery implements only its residual, with fresh evidence", () => {
  const residual = implementationGate({
    assessment: simulatedAssessment({ outcome: "partially-implemented" }),
    current,
    partiallyDelivered: true,
    hasResidual: true,
  });
  assert.equal(residual.allowed, true);

  const withoutResidual = implementationGate({
    assessment: simulatedAssessment({ outcome: "partially-implemented" }),
    current,
    partiallyDelivered: true,
    hasResidual: false,
  });
  assert.equal(withoutResidual.allowed, false);

  const withoutTriage = implementationGate({
    assessment: simulatedAssessment({ outcome: "partially-implemented" }),
    current,
    partiallyDelivered: false,
    hasResidual: true,
  });
  assert.equal(withoutTriage.allowed, false);
});

// ---------------------------------------------------------------------------
// Decomposition.
// ---------------------------------------------------------------------------

test("a decomposition is previewed without authorization and published with it", () => {
  const unrequired = decompositionPlan({
    triageAction: "implement",
    assessment: simulatedAssessment({ outcome: "ready" }),
    authorize: true,
  });
  assert.equal(unrequired.invoke, false);
  assert.equal(unrequired.preview, false);

  const preview = decompositionPlan({
    triageAction: "decompose",
    assessment: simulatedAssessment({ outcome: "needs-decomposition" }),
    authorize: false,
  });
  assert.equal(preview.invoke, false);
  assert.equal(preview.preview, true);

  const publish = decompositionPlan({
    triageAction: "decompose",
    assessment: simulatedAssessment({ outcome: "needs-decomposition" }),
    authorize: true,
  });
  assert.equal(publish.invoke, true);
  assert.equal(publish.preview, false);

  const fromAssessment = decompositionPlan({
    triageAction: "implement",
    assessment: simulatedAssessment({
      outcome: "ready",
      dimensions: { decomposition: { recommended: true } },
    }),
    authorize: true,
  });
  assert.equal(fromAssessment.invoke, true);
});

// ---------------------------------------------------------------------------
// CI evidence.
// ---------------------------------------------------------------------------

test("CI is evidence only for the exact head and only when complete", () => {
  assert.equal(ciEvidence({ state: "passing", head, evidence: "complete" }, head).passing, true);
  assert.equal(ciEvidence({ state: "passing", head: otherHead, evidence: "complete" }, head).passing, false);
  assert.equal(ciEvidence({ state: "pending", head, evidence: "complete" }, head).passing, false);
  assert.equal(ciEvidence({ state: "passing", head, evidence: "partial" }, head).passing, false);
  assert.equal(ciEvidence(null, head).passing, false);
  const facts = ciEvidence({ state: "passing", head: otherHead, evidence: "complete" }, head);
  assert.ok(facts.reasons.includes("ci-head-changed"));
});

// ---------------------------------------------------------------------------
// Review and approval.
// ---------------------------------------------------------------------------

test("the requirements digest is the shared source fingerprint", () => {
  const expected = sourceFingerprint({
    objective: "Do the thing",
    acceptanceCriteria: ["a", "b"],
    issues: [7],
  });
  assert.equal(
    requirementsFingerprint({ objective: "Do the thing", acceptanceCriteria: ["a", "b"], issues: [7] }),
    expected,
  );
});

test("a review approval is reused only for the identical merge candidate", () => {
  const record = reviewRecord({
    head,
    base,
    baseBranch: "main",
    issueRefs: [issue],
    issueRevision: `7@${revision}`,
    requirementsFingerprint: "fingerprint",
  });
  assert.equal(approvalFromRecord(record, snapshotFor()).approved, true);
  assert.equal(approvalFromRecord(record, snapshotFor({ head: otherHead })).approved, false);
  assert.equal(approvalFromRecord(record, snapshotFor({ fingerprint: "other" })).approved, false);
  assert.equal(approvalFromRecord(null, snapshotFor()).approved, false);
  assert.equal(approvalFromRecord({ ...record, completed: false }, snapshotFor()).approved, false);
});

test("a review transport result revalidates through the same staleness rule", () => {
  assert.equal(approvalFromResult(simulatedReview(), snapshotFor()).approved, true);
  assert.equal(approvalFromResult(simulatedReview({ head: otherHead }), snapshotFor()).approved, false);
  assert.equal(approvalFromResult(simulatedReview({ outcome: "changes-required" }), snapshotFor()).approved, false);
  assert.equal(approvalFromResult({}, snapshotFor()).approved, false);
  const blocking = approvalFromResult(
    simulatedReview({ findings: [finding({ id: "F1" })] }),
    snapshotFor(),
  );
  assert.equal(blocking.approved, false);
});

test("blocking findings are read defensively", () => {
  assert.deepEqual(blockingFindings([finding({ id: "F1" }), finding({ id: "F2", severity: "non-blocking" })]), ["F1"]);
  assert.deepEqual(blockingFindings(null), []);
  assert.deepEqual(blockingFindings([{ severity: "inconclusive", id: "F3" }]), []);
});

// ---------------------------------------------------------------------------
// Correction.
// ---------------------------------------------------------------------------

test("a blocking review runs a correction with its own findings and head", () => {
  const plan = correctionPlan({
    review: simulatedReview({ outcome: "changes-required", findings: [finding({ id: "F1" })] }),
    attempt: 0,
    maxAttempts: 2,
    previousBlockingIds: [],
  });
  assert.equal(plan.correct, true);
  assert.deepEqual(plan.blockingIds, ["F1"]);
  assert.equal(plan.prepareReview?.reviewedHead, head);
  assert.equal(plan.prepareReview?.outcome, "changes-required");
  assert.equal(plan.prepareReview?.blocking.length, 1);
  // CI is usually green: the findings alone are the correction input.
  assert.equal(plan.prepareReview?.blocking[0].category, "tests");
});

test("a repeated unchanged finding and an exhausted budget stop correction", () => {
  const repeated = correctionPlan({
    review: simulatedReview({ outcome: "changes-required", findings: [finding({ id: "F1" })] }),
    attempt: 1,
    maxAttempts: 2,
    previousBlockingIds: ["F1"],
  });
  assert.equal(repeated.correct, false);
  assert.deepEqual(repeated.reasons, ["no-progress-on-the-same-findings"]);

  const exhausted = correctionPlan({
    review: simulatedReview({ outcome: "changes-required", findings: [finding({ id: "F2" })] }),
    attempt: 2,
    maxAttempts: 2,
    previousBlockingIds: ["F1"],
  });
  assert.equal(exhausted.correct, false);
  assert.deepEqual(exhausted.reasons, ["correction-budget-exhausted"]);
});

test("an approval and an inconclusive review never open a correction", () => {
  assert.equal(
    correctionPlan({
      review: simulatedReview({ outcome: "approved" }),
      attempt: 0,
      maxAttempts: 2,
      previousBlockingIds: [],
    }).correct,
    false,
  );
  const inconclusive = correctionPlan({
    review: simulatedReview({ outcome: "inconclusive", findings: [finding({ severity: "inconclusive" })] }),
    attempt: 0,
    maxAttempts: 2,
    previousBlockingIds: [],
  });
  assert.equal(inconclusive.correct, false);
  assert.deepEqual(inconclusive.reasons, ["review-inconclusive-needs-evidence"]);
});

// ---------------------------------------------------------------------------
// The merge gate.
// ---------------------------------------------------------------------------

test("the merge gate refuses an approval bound to a superseded head", () => {
  const plan = mergePlan({
    authorized: true,
    outcome: null,
    approval: { approved: true, outcome: "approved", snapshot: snapshotFor(), blockers: [] },
    currentHead: otherHead,
    ciPassing: true,
    implementationPhase: "ready",
    unresolvedFindings: [],
  });
  assert.equal(plan.allowed, false);
  assert.ok(plan.blockers.includes("approved-head-superseded"));
});

test("the merge gate requires authorization, an approval, green CI and a ready phase", () => {
  const allowed = mergePlan({
    authorized: true,
    outcome: null,
    approval: { approved: true, outcome: "approved", snapshot: snapshotFor(), blockers: [] },
    currentHead: head,
    ciPassing: true,
    implementationPhase: "ready",
    unresolvedFindings: [],
  });
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.approvedHead, head);

  const unauthorized = mergePlan({
    authorized: false,
    outcome: null,
    approval: { approved: true, outcome: "approved", snapshot: snapshotFor(), blockers: [] },
    currentHead: head,
    ciPassing: true,
    implementationPhase: "ready",
    unresolvedFindings: [],
  });
  assert.equal(unauthorized.allowed, false);
  assert.ok(unauthorized.blockers.includes("merge-not-authorized"));

  const noApproval = mergePlan({
    authorized: true,
    outcome: null,
    approval: { approved: false, outcome: "changes-required", snapshot: null, blockers: ["review-changes-required"] },
    currentHead: head,
    ciPassing: true,
    implementationPhase: "ready",
    unresolvedFindings: [],
  });
  assert.equal(noApproval.allowed, false);
  assert.equal(noApproval.approvedHead, null);
  assert.ok(noApproval.blockers.includes("no-approved-head"));

  const redCi = mergePlan({
    authorized: true,
    outcome: null,
    approval: { approved: true, outcome: "approved", snapshot: snapshotFor(), blockers: [] },
    currentHead: head,
    ciPassing: false,
    implementationPhase: "ready",
    unresolvedFindings: [],
  });
  assert.equal(redCi.allowed, false);
  assert.ok(redCi.blockers.includes("ci-not-passing-on-candidate"));
});

test("an unresolved blocking finding prevents delivery", () => {
  const plan = mergePlan({
    authorized: true,
    outcome: null,
    approval: { approved: true, outcome: "approved", snapshot: snapshotFor(), blockers: [] },
    currentHead: head,
    ciPassing: true,
    implementationPhase: "ready",
    unresolvedFindings: ["F1"],
  });
  assert.equal(plan.allowed, false);
  assert.ok(plan.blockers.includes("unresolved-review-findings"));
});

// ---------------------------------------------------------------------------
// Resume.
// ---------------------------------------------------------------------------

test("a resumed run reuses the recorded stage while the snapshot still matches", () => {
  const plan = resumePlan({
    state: deliveryState({ stage: "merge", pullRequest: 41 }),
    current,
    hasPullRequest: true,
    approvedHead: head,
    currentHead: head,
    ciPassing: true,
  });
  assert.equal(plan.restart, false);
  assert.equal(plan.startStage, "merge");

  const ciMissing = resumePlan({
    state: deliveryState({ stage: "merge", pullRequest: 41 }),
    current,
    hasPullRequest: true,
    approvedHead: head,
    currentHead: head,
    ciPassing: false,
  });
  assert.equal(ciMissing.startStage, "prepare");
});

test("a moved base or an unrecorded pull request restarts the lifecycle", () => {
  const moved = resumePlan({
    state: deliveryState({ pullRequest: 41 }),
    current: { baseSha: "e".repeat(40), issueRevision: revision },
    hasPullRequest: true,
    approvedHead: null,
    currentHead: head,
    ciPassing: true,
  });
  assert.equal(moved.restart, true);
  assert.equal(moved.startStage, "triage");
  assert.ok(moved.reasons.includes("base-commit-changed"));

  const unrecorded = resumePlan({
    state: deliveryState({ pullRequest: null }),
    current,
    hasPullRequest: true,
    approvedHead: null,
    currentHead: head,
    ciPassing: true,
  });
  assert.equal(unrecorded.restart, true);
  assert.ok(unrecorded.reasons.includes("pull-request-unrecorded"));

  const noState = resumePlan({
    state: null,
    current,
    hasPullRequest: false,
    approvedHead: null,
    currentHead: null,
    ciPassing: false,
  });
  assert.equal(noState.restart, true);
  assert.equal(noState.startStage, "triage");
});

// ---------------------------------------------------------------------------
// Final verdict.
// ---------------------------------------------------------------------------

test("a merge with unverified integrated CI is not a delivery", () => {
  const unverified = deliveryVerdict({
    mode: "merge",
    triageTerminal: null,
    decompositionRequired: false,
    humanDecisionRequired: false,
    budgetExhausted: false,
    implementationAccepted: true,
    reviewOutcome: "approved",
    approved: true,
    merged: true,
    staleApproval: false,
    mergeDelivery: "merged-unverified",
    integratedVerification: false,
    blockers: [],
  });
  assert.equal(unverified.outcome, "blocked");

  const delivered = deliveryVerdict({
    mode: "merge",
    triageTerminal: null,
    decompositionRequired: false,
    humanDecisionRequired: false,
    budgetExhausted: false,
    implementationAccepted: true,
    reviewOutcome: "approved",
    approved: true,
    merged: true,
    staleApproval: false,
    mergeDelivery: "merged-validated",
    integratedVerification: true,
    blockers: [],
  });
  assert.equal(delivered.outcome, "delivered");
});

test("the verdict prefers a triage terminal and never calls a review-only run delivered", () => {
  const terminal = deliveryVerdict({
    mode: "merge",
    triageTerminal: "already-delivered",
    decompositionRequired: true,
    humanDecisionRequired: true,
    budgetExhausted: true,
    implementationAccepted: false,
    reviewOutcome: null,
    approved: false,
    merged: false,
    staleApproval: false,
    mergeDelivery: null,
    integratedVerification: false,
    blockers: [],
  });
  assert.equal(terminal.outcome, "already-delivered");

  const reviewed = deliveryVerdict({
    mode: "review-only",
    triageTerminal: null,
    decompositionRequired: false,
    humanDecisionRequired: false,
    budgetExhausted: false,
    implementationAccepted: true,
    reviewOutcome: "approved",
    approved: true,
    merged: false,
    staleApproval: false,
    mergeDelivery: null,
    integratedVerification: false,
    blockers: [],
  });
  assert.equal(reviewed.outcome, "reviewed");
});

test("a stale-approval merge is blocked, a decomposition needs no implementation, and a budget ends the run", () => {
  const stale = deliveryVerdict({
    mode: "merge",
    triageTerminal: null,
    decompositionRequired: false,
    humanDecisionRequired: false,
    budgetExhausted: false,
    implementationAccepted: true,
    reviewOutcome: "approved",
    approved: true,
    merged: false,
    staleApproval: true,
    mergeDelivery: "blocked",
    integratedVerification: false,
    blockers: [],
  });
  assert.equal(stale.outcome, "blocked");

  const decomposable = deliveryVerdict({
    mode: "review-only",
    triageTerminal: null,
    decompositionRequired: true,
    humanDecisionRequired: false,
    budgetExhausted: false,
    implementationAccepted: false,
    reviewOutcome: null,
    approved: false,
    merged: false,
    staleApproval: false,
    mergeDelivery: null,
    integratedVerification: false,
    blockers: [],
  });
  assert.equal(decomposable.outcome, "needs-decomposition");

  const budget = deliveryVerdict({
    mode: "merge",
    triageTerminal: null,
    decompositionRequired: false,
    humanDecisionRequired: false,
    budgetExhausted: true,
    implementationAccepted: true,
    reviewOutcome: "changes-required",
    approved: false,
    merged: false,
    staleApproval: false,
    mergeDelivery: null,
    integratedVerification: false,
    blockers: [],
  });
  assert.equal(budget.outcome, "budget-exhausted");
});

// ---------------------------------------------------------------------------
// Keys and records.
// ---------------------------------------------------------------------------

test("delivery keys and child records are structured, not prose", () => {
  assert.equal(deliveryKey("Owner/Repo.git", 7), "issue-delivery/v1/owner/repo#7/state");
  assert.equal(assessmentKey("Owner/Repo.git", 7), "issue-delivery/v1/owner/repo#7/assessment");
  assert.ok(triageKey("Owner/Repo.git", 7).startsWith("issue-triage/v1/owner/repo#7"));
  assert.ok(reviewKey("Owner/Repo.git", 41, head).endsWith(`/reviews/${head}`));
  assert.deepEqual(childRun("review", "pr-review", "run-1", "completed"), {
    stage: "review",
    workflow: "pr-review",
    run: "run-1",
    outcome: "completed",
  });
});

// ---------------------------------------------------------------------------
// Simulated composition: the lifecycle order expressed through the gates.
//
// Composition itself needs a real T3 run (and its siblings, `pr-review` and
// `issue-triage`, are registered by other workers). These tests walk the same
// order the definition takes, using only the pure decisions, so a change to a
// gate that would misroute the lifecycle fails here first. Every child value
// below is simulated.
// ---------------------------------------------------------------------------

/** The decision path a happy lifecycle takes, as data. */
function compose(input: {
  payload: any;
  assessment: any | null;
  storedAssessment: any | null;
  review: any | null;
  head: string;
  otherHead?: string;
  ciPassing: boolean;
  implementationPhase: string | null;
  maxCorrections?: number;
}) {
  const steps: string[] = [];
  const triage = triageRequirement({
    mode: input.payload?.triage?.mode ?? "auto",
    triageAuthorized: false,
    assessmentSupplied: Boolean(input.assessment),
  });
  steps.push(triage.required ? "triage" : "triage:skipped");

  const planned = assessmentPlan({
    supplied: input.assessment,
    stored: input.storedAssessment,
    current,
  });
  steps.push(planned.source === "invoke" ? "assess" : `assess:${planned.source}`);

  const decomposition = decompositionPlan({
    triageAction: "implement",
    assessment: planned.assessment,
    authorize: input.payload?.publication?.authorize === true,
  });
  if (decomposition.invoke || decomposition.preview) steps.push("decompose");

  const gate = implementationGate({
    assessment: planned.assessment,
    current,
    partiallyDelivered: false,
    hasResidual: false,
  });
  if (!gate.allowed) {
    steps.push(`implement:${gate.outcome}`);
    return { steps, outcome: gate.outcome === "needs-human" ? "needs-human" : gate.outcome };
  }
  steps.push("implement");

  const reviewApproval = input.review
    ? approvalFromResult(input.review, snapshotFor({ head: input.head }))
    : null;
  const ci = ciEvidence({ state: input.ciPassing ? "passing" : "failing", head: input.head, evidence: "complete" }, input.head);
  steps.push(reviewApproval?.approved ? "review:approved" : "review:not-approved");

  let review = input.review;
  let head = input.head;
  let attempt = 0;
  let previousBlockingIds: string[] = [];
  while (true) {
    const correction = correctionPlan({
      review,
      attempt,
      maxAttempts: input.maxCorrections ?? 2,
      previousBlockingIds,
    });
    if (!correction.correct) break;
    steps.push(`correct:${attempt + 1}`);
    // A correction prepares and moves the head, then a new review is required.
    head = input.otherHead ?? head;
    previousBlockingIds = correction.blockingIds;
    review = simulatedReview({ head, outcome: "approved" });
    steps.push(`review:after-correction-${attempt + 1}`);
    attempt += 1;
  }

  const approval = review ? approvalFromResult(review, snapshotFor({ head })) : null;
  const merge = mergePlan({
    authorized: input.payload?.merge?.authorize === true && input.payload?.merge?.mode === "authorized",
    outcome: null,
    approval: approval ?? { approved: false, outcome: null, snapshot: null, blockers: ["no-review-evidence"] },
    currentHead: head,
    ciPassing: ci.passing,
    implementationPhase: input.implementationPhase,
    unresolvedFindings: blockingFindings(review?.findings),
  });
  steps.push(merge.allowed ? "merge-allowed" : "merge-refused");

  const verdict = deliveryVerdict({
    mode: "review-only",
    triageTerminal: null,
    decompositionRequired: false,
    humanDecisionRequired: false,
    budgetExhausted: false,
    implementationAccepted: Boolean(gate.allowed),
    reviewOutcome: String(review?.outcome ?? ""),
    approved: Boolean(approval?.approved),
    merged: false,
    staleApproval: false,
    mergeDelivery: null,
    integratedVerification: false,
    blockers: merge.blockers,
  });
  return { steps, outcome: verdict.outcome };
}

test("simulated children carry a fresh assessment, an approved review and a preparation to a reviewed delivery", () => {
  const run = compose({
    payload: { triage: { mode: "skip" }, merge: { authorize: true, mode: "authorized" } },
    assessment: simulatedAssessment(),
    storedAssessment: null,
    review: simulatedReview(),
    head,
    ciPassing: true,
    implementationPhase: "ready",
  });
  assert.equal(run.outcome, "reviewed");
  assert.deepEqual(run.steps, ["triage:skipped", "assess:supplied", "implement", "review:approved", "merge-allowed"]);

  // Without the explicit merge decision the same evidence stops at a refusal.
  const reviewOnly = compose({
    payload: {},
    assessment: simulatedAssessment(),
    storedAssessment: null,
    review: simulatedReview(),
    head,
    ciPassing: true,
    implementationPhase: "ready",
  });
  assert.ok(reviewOnly.steps.includes("merge-refused"));
  assert.equal(reviewOnly.outcome, "reviewed");
});

test("simulated fresh assessment evidence skips a second assessment", () => {
  const supplied = compose({
    payload: {},
    assessment: simulatedAssessment(),
    storedAssessment: simulatedAssessment({ baseSha: "e".repeat(40) }),
    review: simulatedReview(),
    head,
    ciPassing: true,
    implementationPhase: "ready",
  });
  assert.ok(supplied.steps.includes("assess:supplied"));

  const stored = compose({
    payload: {},
    assessment: null,
    storedAssessment: simulatedAssessment(),
    review: simulatedReview(),
    head,
    ciPassing: true,
    implementationPhase: "ready",
  });
  assert.ok(stored.steps.includes("assess:stored"));

  const stale = compose({
    payload: {},
    assessment: simulatedAssessment({ baseSha: "e".repeat(40) }),
    storedAssessment: simulatedAssessment({ issueRevision: "2026-12-02T10:00:00Z" }),
    review: simulatedReview(),
    head,
    ciPassing: true,
    implementationPhase: "ready",
  });
  assert.ok(stale.steps.includes("assess"), "stale evidence must re-derive the assessment");
});

test("simulated CI that is green on the reviewed head is reused as merge evidence", () => {
  const green = compose({
    payload: { merge: { authorize: true, mode: "authorized" } },
    assessment: simulatedAssessment(),
    storedAssessment: null,
    review: simulatedReview(),
    head,
    ciPassing: true,
    implementationPhase: "ready",
  });
  assert.ok(green.steps.includes("merge-allowed"));

  const staleEvidence = ciEvidence(
    { state: "passing", head: otherHead, evidence: "complete" },
    head,
  );
  assert.equal(staleEvidence.passing, false, "CI for another head is not evidence for this one");
});

test("simulated stale review evidence is rejected instead of reused", () => {
  const forAnotherHead = compose({
    payload: {},
    assessment: simulatedAssessment(),
    storedAssessment: null,
    review: simulatedReview({ head: otherHead }),
    head,
    ciPassing: true,
    implementationPhase: "ready",
  });
  assert.ok(forAnotherHead.steps.includes("review:not-approved"));
});

test("simulated blocking review findings are corrected even though CI is already green", () => {
  const run = compose({
    payload: {},
    assessment: simulatedAssessment(),
    storedAssessment: null,
    review: simulatedReview({ outcome: "changes-required", findings: [finding({ id: "F1" })] }),
    head,
    otherHead,
    ciPassing: true,
    implementationPhase: "ready",
  });
  assert.ok(run.steps.includes("correct:1"), "green CI does not answer a blocking review finding");
  assert.ok(run.steps.includes("review:after-correction-1"), "a correction needs a new independent review");
  assert.equal(run.outcome, "reviewed");
});

test("simulated preparation that moves the head invalidates the earlier approval", () => {
  const before = mergePlan({
    authorized: true,
    outcome: null,
    approval: approvalFromResult(simulatedReview(), snapshotFor({ head })),
    currentHead: otherHead,
    ciPassing: true,
    implementationPhase: "ready",
    unresolvedFindings: [],
  });
  assert.equal(before.allowed, false);
  assert.ok(before.blockers.includes("approved-head-superseded"));

  const after = mergePlan({
    authorized: true,
    outcome: null,
    approval: approvalFromResult(simulatedReview({ head: otherHead }), snapshotFor({ head: otherHead })),
    currentHead: otherHead,
    ciPassing: true,
    implementationPhase: "ready",
    unresolvedFindings: [],
  });
  assert.equal(after.allowed, true);
});

test("simulated child failure, blocked implementation and rejection never deliver", () => {
  const failed = compose({
    payload: {},
    assessment: simulatedAssessment({ outcome: "assessment-inconclusive", confidence: "low" }),
    storedAssessment: null,
    review: null,
    head,
    ciPassing: true,
    implementationPhase: null,
  });
  assert.equal(failed.outcome, "blocked");
  assert.ok(failed.steps.includes("implement:blocked"));

  const changesRequired = compose({
    payload: {},
    assessment: simulatedAssessment(),
    storedAssessment: null,
    review: simulatedReview({ outcome: "changes-required", findings: [finding({ id: "F1" })] }),
    head,
    otherHead,
    ciPassing: true,
    implementationPhase: null,
    maxCorrections: 0,
  });
  assert.equal(changesRequired.outcome, "blocked");
  assert.ok(changesRequired.steps.includes("review:not-approved"));
});

test("a failed, cancelled or non-actionable child can never reach delivery", () => {
  // `childTerminal` is the shared authority the definition branches on: a child
  // that did not complete, or whose typed value is not actionable, stops the
  // lifecycle regardless of what its payload happens to contain.
  const gate = (value: any) => value?.outcome === "ready" && value?.readyForReview === true;
  const ready = { outcome: "ready", readyForReview: true, pullRequest: { number: 41 }, headSha: head };
  assert.equal(childTerminal("completed", ready, gate).canContinue, true);

  for (const outcome of ["failed", "cancelled", "stopped", "skipped"]) {
    assert.equal(
      childTerminal(outcome, ready, gate).canContinue,
      false,
      `a ${outcome} child is not progress`,
    );
  }
  assert.equal(childTerminal("completed", { outcome: "implementation-incomplete" }, gate).canContinue, false);
  assert.equal(childTerminal("completed", null, gate).canContinue, false);

  // A child that failed leaves no accepted implementation, and an unaccepted
  // implementation is a blocked lifecycle, not a delivery.
  const verdict = deliveryVerdict({
    mode: "merge",
    triageTerminal: null,
    decompositionRequired: false,
    humanDecisionRequired: false,
    budgetExhausted: false,
    implementationAccepted: implementationAccepted({ outcome: "implementation-incomplete" }).accepted,
    reviewOutcome: null,
    approved: false,
    merged: false,
    staleApproval: false,
    mergeDelivery: null,
    integratedVerification: false,
    blockers: [],
  });
  assert.equal(verdict.outcome, "blocked");
});

test("an existing implementation pull request is reconciled, never duplicated", () => {
  // The recorded pull request is what stops a second implementation: the resume
  // plan keeps the lifecycle on the review stage for that same pull request.
  const resumed = resumePlan({
    state: deliveryState({ stage: "implement", pullRequest: 41, implementationRun: "run-implement" }),
    current,
    hasPullRequest: true,
    approvedHead: null,
    currentHead: head,
    ciPassing: false,
  });
  assert.equal(resumed.restart, false);
  assert.equal(resumed.startStage, "review", "a recorded PR resumes at review, not implement");

  // Without the record it would restart, which is exactly the duplicate work the
  // recorded stage prevents.
  const unrecorded = resumePlan({
    state: deliveryState({ stage: "implement", pullRequest: null }),
    current,
    hasPullRequest: true,
    approvedHead: null,
    currentHead: head,
    ciPassing: false,
  });
  assert.equal(unrecorded.restart, true);
  assert.ok(unrecorded.reasons.includes("pull-request-unrecorded"));
});

test("an approval and green CI for the unchanged head are reused together", () => {
  const record = reviewRecord({
    head,
    base,
    baseBranch: "main",
    issueRefs: [issue],
    issueRevision: `7@${revision}`,
    requirementsFingerprint: "fingerprint",
  });
  const approval = approvalFromRecord(record, snapshotFor());
  const ci = ciEvidence({ state: "passing", head, evidence: "complete" }, approval.snapshot?.head ?? "");
  assert.equal(approval.approved, true);
  assert.equal(ci.passing, true);

  const gate = mergePlan({
    authorized: true,
    outcome: null,
    approval,
    currentHead: approval.snapshot?.head ?? "",
    ciPassing: ci.passing,
    implementationPhase: "ready",
    unresolvedFindings: [],
  });
  assert.equal(gate.allowed, true, "reused evidence is sufficient only when it matches the head");
});

test("unauthorized merge is refused even with a perfect approval and green CI", () => {
  const plan = mergePlan({
    authorized: false,
    outcome: null,
    approval: approvalFromResult(simulatedReview(), snapshotFor()),
    currentHead: head,
    ciPassing: true,
    implementationPhase: "ready",
    unresolvedFindings: [],
  });
  assert.equal(plan.allowed, false);
  assert.deepEqual(plan.blockers, ["merge-not-authorized"]);
});

test("interrupted execution resumes at the recorded stage instead of starting over", () => {
  const plan = resumePlan({
    state: deliveryState({ stage: "approve", pullRequest: 41, reviewedHead: null, corrections: 1 }),
    current,
    hasPullRequest: true,
    approvedHead: null,
    currentHead: head,
    ciPassing: true,
  });
  assert.equal(plan.restart, false);
  assert.equal(plan.startStage, "review", "an unapproved head goes back to review, not to implementation");

  const approved = resumePlan({
    state: deliveryState({ stage: "approve", pullRequest: 41 }),
    current,
    hasPullRequest: true,
    approvedHead: head,
    currentHead: head,
    ciPassing: true,
  });
  assert.equal(approved.startStage, "merge");
});

// ---------------------------------------------------------------------------
// Source-level guard: the definition must really compose what it claims.
// ---------------------------------------------------------------------------

const DEFINITION = fileURLToPath(new URL("../workflows/issue-delivery/definition.ts", import.meta.url));
const ENTRY = fileURLToPath(new URL("../workflows/zz-issue-delivery.ts", import.meta.url));
const CORE = fileURLToPath(new URL("../workflows/issue-delivery/core.ts", import.meta.url));

async function source(path: string) {
  return readFile(path, "utf8");
}

test("the entry re-exports the subfolder definition and registers it once", async () => {
  const entry = await source(ENTRY);
  assert.match(entry, /export \{ default, issueDeliveryWorkflow \} from "\.\/issue-delivery\/definition\.ts"/);
  assert.doesNotMatch(entry, /T3\.workflow|\bworkflow\(/, "the entry must not define a workflow itself");

  const definition = await source(DEFINITION);
  assert.match(definition, /export const issueDeliveryWorkflow = workflow\(\s*"issue-delivery"/);
  assert.match(definition, /version: 1\b/);
  assert.match(definition, /export default issueDeliveryWorkflow/);
});

test("the definition imports every child from the shared children module and invokes each one", async () => {
  const definition = await source(DEFINITION);
  assert.match(definition, /from "\.\.\/shared\/children\.ts"/);
  for (const symbol of [
    "assessWorkflowV9",
    "decomposeWorkflow",
    "implementationWorkflow",
    "issueTriageWorkflow",
    "mergeWorkflow",
    "prepareWorkflow",
    "prReviewWorkflow",
  ]) {
    assert.match(
      definition,
      new RegExp(`\\b${symbol}\\b`),
      `the definition must use ${symbol}`,
    );
    assert.match(
      definition,
      new RegExp(`invoke\\([^)]*\\b${symbol}\\b`),
      `the definition must invoke ${symbol} as a definition object`,
    );
  }
  // Never by name: `invoke` takes the definition object.
  assert.doesNotMatch(definition, /invoke\(\s*"[^"]+"\s*,\s*"/, "invoke takes a definition object, not a name");
});

test("the definition takes no lease of its own and never polls", async () => {
  const definition = await source(DEFINITION);
  const core = await source(CORE);
  for (const text of [definition, core]) {
    assert.doesNotMatch(text, /issueLeaseKey|prLockKey\s*\([^)]*\)\s*,/, "issue-delivery must not acquire a lease");
    assert.doesNotMatch(text, /\bwithin\s*\(/, "issue-delivery must not serialize work in a pool");
    assert.doesNotMatch(text, /\bsleep\s*\(/, "issue-delivery must not sleep: the children own durable waits");
    assert.doesNotMatch(text, /while\s*\(\s*(?:true|Date\.now|clock)/, "issue-delivery must not poll");
  }
  // The only store ownership it takes is its own DeliveryState, written in a step.
  const writes = definition.match(/store\.entry\([^)]*\)\.(?:set|update)/g) ?? [];
  for (const write of writes) {
    assert.match(
      write,
      /deliveryKey|assessmentKey/,
      `unexpected durable write ${write}: delivery owns DeliveryState and its assessment record`,
    );
  }
});

test("ownership stays with the children: no lock step, no lease release on end", async () => {
  const definition = await source(DEFINITION);
  // `onEnd` exists to release a lease the definition owns. It owns none, so it
  // must not register one, or a child's lease would be released underneath it.
  assert.doesNotMatch(definition, /\bonEnd\s*:/, "issue-delivery must not release a lease on end");
  assert.doesNotMatch(definition, /step\(\s*"lock"|step\(\s*"lease"/, "the children own the locks");
  assert.doesNotMatch(definition, /acquireLease|releaseLease|leaseUntil/, "no local lease implementation");
  // A durable wait belongs to the child; the parent only waits on `invoke`.
  assert.doesNotMatch(definition, /\bwait\s*\(\s*"|pullRequests\.wait|Schedule\./, "no polling primitive in delivery");
  assert.match(definition, /const \{ workflow, step, invoke, title, tags, subject, runs, store \} = T3;/);
});

test("an existing implementation pull request is resumed, never duplicated", async () => {
  const definition = await source(DEFINITION);
  // A recorded or discovered PR short-circuits implementation: the guard must
  // name the recorded implementation record and the PR marker ownership check.
  assert.match(definition, /records\.implementation\?\.pullRequest/);
  assert.match(definition, /markerBelongsToIssue/);
  assert.match(definition, /if \(!hasPullRequest && stageUpTo\(plan\.startStage, "implement"\)\)/);
});

test("the definition carries the review findings to pr-prepare and the exact head to pr-merge", async () => {
  const definition = await source(DEFINITION);
  const core = await source(CORE);
  // A correction is informed by the findings themselves, because CI is already
  // green in the normal case: `blocking` is passed, not re-derived.
  assert.match(definition, /review:\s*decision\.prepareReview/);
  assert.match(core, /^\s+blocking,$/m);
  assert.match(core, /unresolved:\s*Array\.isArray\(input\.review\?\.unresolvedObligations\)/);
  // The merge is bound to the revalidated head, not to a remembered one.
  assert.match(definition, /expectedHead:\s*revalidated\.head/);
  // The approval must be re-read from the store for that head.
  assert.match(definition, /reviewKey\(payload\.repository, deliveryPr\.number, head\)/);
  assert.match(definition, /approvalFromRecord\(record, currentSnapshot\)/);
});

test("the definition enforces the merge boundary with the shared contracts", async () => {
  const definition = await source(DEFINITION);
  // The correction payload, the exact-head revalidation and the gate must all
  // be named in the body, not assumed.
  assert.match(definition, /\brecordApproval\b|\bapprovalFromRecord\b/);
  assert.match(definition, /\bmergePlan\b/);
  assert.match(definition, /\bcorrectionPlan\b/);
  assert.match(definition, /\bfingerprint\b/);
  assert.match(definition, /\bexpectedHead: revalidated\.head\b/);
  assert.match(definition, /\breview: decision\.prepareReview\b/);
  assert.match(definition, /\breviewKey\(/);
  // It must not re-implement those rules locally.
  assert.doesNotMatch(definition, /function mergeGate|function recordApproval|function correctionDecision/);
  assert.doesNotMatch(definition, /function deriveReviewOutcome|function triageDecision/);
});

test("the definition resolves its state in journaled steps, not between primitives", async () => {
  const definition = await source(DEFINITION);
  // Every store, GitHub, clock and subprocess read is a named step factory
  // called from the body; none may be read directly between primitives.
  const factories = definition.match(/function \w+Step\([^)]*\)\s*\{/g) ?? [];
  assert.ok(factories.length >= 4, `expected at least 4 step factories, found ${factories.length}`);
  assert.doesNotMatch(
    definition,
    /^\s{4}yield\* store\.entry\(/m,
    "the body must read the store through a step, never directly",
  );
  // The body itself (after the workflow call) must not await I/O; the step
  // factories above it may.
  const body = definition.slice(definition.indexOf('workflow(\n  "issue-delivery"'));
  assert.doesNotMatch(body, /^\s+(?:const|let) \w+ = await /m, "the body must not await I/O directly");
  // Every `yield* store.` in the body must sit inside an Effect.gen nested in a
  // step: the body's own top level is the two-space indentation.
  const topLevelStore = body.match(/^\s{2,6}yield\* store\./gm) ?? [];
  assert.deepEqual(topLevelStore, [], "the body must persist through a journaled step, never directly");
});
