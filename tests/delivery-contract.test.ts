// Contract tests for the single-issue delivery lifecycle gates.

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  childTerminal,
  correctionDecision,
  deliveryKey,
  deliveryMode,
  implementationAccepted,
  mergeAuthorized,
  mergeGate,
  reconcileStage,
  reusableAssessment,
  resumeStage,
} from "../workflows/shared/delivery-contract.ts";
import { deliveryState, finding, reviewRecord } from "./fixtures/contracts.ts";

const base = "b".repeat(40);
const revision = "2026-11-30T10:00:00Z";

test("merge is authorized only by an explicit payload decision", () => {
  assert.equal(mergeAuthorized({}), false);
  assert.equal(mergeAuthorized({ merge: { authorize: true } }), false);
  assert.equal(mergeAuthorized({ merge: { authorize: true, mode: "review-only" } }), false);
  assert.equal(mergeAuthorized({ merge: { authorize: true, mode: "authorized" } }), true);
  assert.equal(deliveryMode({ merge: { authorize: true, mode: "authorized" } }), "merge");
  assert.equal(deliveryMode({}), "review-only");
});

test("a ready label is not merge authorization", () => {
  assert.equal(mergeAuthorized({ labels: { readyForAgent: ["ready-for-agent"] } }), false);
});

test("a fresh assessment is reusable", () => {
  const result = reusableAssessment({ outcome: "ready", baseSha: base, issueRevision: revision }, {
    baseSha: base,
    issueRevision: revision,
  });
  assert.equal(result.reusable, true);
});

test("a stale or inconclusive assessment is not reusable", () => {
  assert.equal(
    reusableAssessment({ outcome: "ready", baseSha: "c".repeat(40), issueRevision: revision }, {
      baseSha: base,
      issueRevision: revision,
    }).reusable,
    false,
  );
  const inconclusive = reusableAssessment(
    { outcome: "assessment-inconclusive", baseSha: base, issueRevision: revision },
    { baseSha: base, issueRevision: revision },
  );
  assert.equal(inconclusive.reusable, false);
  assert.ok(inconclusive.reasons.includes("assessment-not-actionable:assessment-inconclusive"));
});

test("the staleness reader accepts the assessment's own staleness block", () => {
  const result = reusableAssessment(
    { outcome: "ready", baseSha: base, staleness: { assessedIssueUpdatedAt: revision } },
    { baseSha: base, issueRevision: revision },
  );
  assert.equal(result.reusable, true);
});

test("a failed child never lets the lifecycle continue", () => {
  assert.deepEqual(childTerminal("failed", { outcome: "ready" }, () => true).reasons, ["child-failed"]);
  assert.deepEqual(childTerminal("cancelled", null, () => true).reasons, ["child-cancelled"]);
  const blocked = childTerminal("completed", { outcome: "blocked" }, (value) => value.outcome === "ready");
  assert.equal(blocked.canContinue, false);
  assert.ok(blocked.reasons[0].startsWith("child-not-actionable"));
});

test("a completed actionable child lets the lifecycle continue", () => {
  assert.equal(childTerminal("completed", { outcome: "ready" }, (value) => value.outcome === "ready").canContinue, true);
});

test("implementation needs a real pull request and a ready phase", () => {
  assert.equal(implementationAccepted({ outcome: "ready", readyForReview: true, pullRequest: { number: 1 } }).accepted, true);
  const noPr = implementationAccepted({ outcome: "ready", readyForReview: true });
  assert.equal(noPr.accepted, false);
  assert.ok(noPr.blockers.includes("implementation-no-pull-request"));
  const incomplete = implementationAccepted({ outcome: "implementation-incomplete", pullRequest: { number: 1 } });
  assert.ok(incomplete.blockers.includes("implementation-implementation-incomplete"));
});

test("blocking review findings produce a correction round", () => {
  const decision = correctionDecision({
    outcome: "changes-required",
    findings: [finding()],
    attempt: 0,
    maxAttempts: 2,
    previousBlockingIds: [],
  });
  assert.equal(decision.correct, true);
  assert.deepEqual(decision.blockingIds, ["F1"]);
});

test("a repeated unchanged finding is not corrected again", () => {
  const decision = correctionDecision({
    outcome: "changes-required",
    findings: [finding()],
    attempt: 1,
    maxAttempts: 2,
    previousBlockingIds: ["F1"],
  });
  assert.equal(decision.correct, false);
  assert.deepEqual(decision.reasons, ["no-progress-on-the-same-findings"]);
});

test("the correction budget is bounded", () => {
  const decision = correctionDecision({
    outcome: "changes-required",
    findings: [finding({ id: "F9" })],
    attempt: 2,
    maxAttempts: 2,
    previousBlockingIds: ["F1"],
  });
  assert.equal(decision.correct, false);
  assert.deepEqual(decision.reasons, ["correction-budget-exhausted"]);
});

test("an approval needs no correction, and an unsupported concern needs evidence", () => {
  assert.equal(
    correctionDecision({ outcome: "approved", findings: [], attempt: 0, maxAttempts: 2, previousBlockingIds: [] }).correct,
    false,
  );
  const inconclusive = correctionDecision({
    outcome: "inconclusive",
    findings: [finding({ severity: "inconclusive" })],
    attempt: 0,
    maxAttempts: 2,
    previousBlockingIds: [],
  });
  assert.equal(inconclusive.correct, false);
  assert.deepEqual(inconclusive.reasons, ["review-inconclusive-needs-evidence"]);
});

test("the merge gate refuses an approval for a superseded head", () => {
  const gate = mergeGate({
    authorized: true,
    outcome: "reviewed",
    approvedHead: "a".repeat(40),
    currentHead: "c".repeat(40),
    reviewBlockers: [],
    ciPassing: true,
    implementationPhase: "ready",
    unresolvedFindings: [],
  });
  assert.equal(gate.allowed, false);
  assert.ok(gate.blockers.includes("approved-head-superseded"));
});

test("the merge gate requires authorization, CI, phase and an approval", () => {
  const allowed = mergeGate({
    authorized: true,
    outcome: "reviewed",
    approvedHead: "a".repeat(40),
    currentHead: "a".repeat(40),
    reviewBlockers: [],
    ciPassing: true,
    implementationPhase: "ready",
    unresolvedFindings: [],
  });
  assert.equal(allowed.allowed, true);
  assert.deepEqual(allowed.blockers, []);

  const blocked = mergeGate({
    authorized: false,
    outcome: "needs-human",
    approvedHead: null,
    currentHead: "a".repeat(40),
    reviewBlockers: ["review-head-changed"],
    ciPassing: false,
    implementationPhase: "incomplete",
    unresolvedFindings: ["F1"],
  });
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.blockers.includes("merge-not-authorized"));
  assert.ok(blocked.blockers.includes("no-approved-head"));
  assert.ok(blocked.blockers.includes("ci-not-passing-on-candidate"));
  assert.ok(blocked.blockers.includes("implementation-phase-incomplete"));
  assert.ok(blocked.blockers.includes("human-decision-required"));
});

test("delivery state keys are namespaced", () => {
  assert.equal(deliveryKey("Owner/Repo.git", 7), "issue-delivery/v1/owner/repo#7/state");
});

test("an interrupted run reconciles instead of duplicating work", () => {
  const state = deliveryState();
  const fresh = reconcileStage({ state, current: { baseSha: base, issueRevision: revision }, hasPullRequest: true });
  assert.equal(fresh.restart, false);
  assert.equal(fresh.stage, "review");

  const moved = reconcileStage({
    state,
    current: { baseSha: "c".repeat(40), issueRevision: revision },
    hasPullRequest: true,
  });
  assert.equal(moved.restart, true);
  assert.equal(moved.stage, "triage");
  assert.ok(moved.reasons.includes("base-commit-changed"));
});

test("an unrecorded pull request forces re-reconciliation", () => {
  const result = reconcileStage({
    state: deliveryState({ pullRequest: null }),
    current: { baseSha: base, issueRevision: revision },
    hasPullRequest: true,
  });
  assert.equal(result.restart, true);
  assert.ok(result.reasons.includes("pull-request-unrecorded"));
});

test("a resumed run reuses a valid approval only for the same head", () => {
  assert.equal(
    resumeStage({ stage: "merge", hasPullRequest: true, approvedHead: "a", currentHead: "a", ciPassing: true }),
    "merge",
  );
  assert.equal(
    resumeStage({ stage: "merge", hasPullRequest: true, approvedHead: "a", currentHead: "c", ciPassing: true }),
    "review",
  );
  assert.equal(
    resumeStage({ stage: "merge", hasPullRequest: true, approvedHead: "a", currentHead: "a", ciPassing: false }),
    "prepare",
  );
});

test("a review record for the merge candidate is the approval the gate needs", () => {
  const record = reviewRecord();
  const gate = mergeGate({
    authorized: true,
    outcome: "reviewed",
    approvedHead: record.head,
    currentHead: record.head,
    reviewBlockers: [],
    ciPassing: true,
    implementationPhase: "ready",
    unresolvedFindings: record.findings.filter((entry) => entry.severity === "blocking").map((entry) => entry.id),
  });
  assert.equal(gate.allowed, true);
});
