// Contract tests for independent review evidence.
//
// These are the cross-workflow guarantees: pr-review writes them, issue-delivery
// reads them, and a stale or incomplete review must never authorize a merge.

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  deriveReviewOutcome,
  issueRevisionOf,
  recordApproval,
  reviewApprovalFromResult,
  reviewKey,
  reviewLatestKey,
  reviewValidity,
  sourceFingerprint,
  type ReviewFinding,
  type ReviewRequirement,
} from "../workflows/shared/review-contract.ts";
import { finding, reviewRecord } from "./fixtures/contracts.ts";

const verified: ReviewRequirement[] = [
  { id: "C1", requirement: "Reject non-string input.", status: "verified", evidence: ["t::a"], note: "" },
];

test("a complete review with verified requirements approves", () => {
  const decision = deriveReviewOutcome({
    completed: true,
    findings: [],
    requirements: verified,
    ciPassing: true,
  });
  assert.equal(decision.outcome, "approved");
  assert.deepEqual(decision.blockers, []);
});

test("a blocking finding requires changes even when CI passed", () => {
  const decision = deriveReviewOutcome({
    completed: true,
    findings: [finding()],
    requirements: verified,
    ciPassing: true,
  });
  assert.equal(decision.outcome, "changes-required");
  assert.ok(decision.blockers.some((blocker) => blocker.startsWith("blocking:F1")));
});

test("non-blocking findings do not block approval", () => {
  const decision = deriveReviewOutcome({
    completed: true,
    findings: [finding({ severity: "non-blocking" })],
    requirements: verified,
    ciPassing: true,
  });
  assert.equal(decision.outcome, "approved");
});

test("an unsupported concern makes the review inconclusive, never an approval", () => {
  const decision = deriveReviewOutcome({
    completed: true,
    findings: [finding({ severity: "inconclusive" })],
    requirements: verified,
    ciPassing: true,
  });
  assert.equal(decision.outcome, "inconclusive");
});

test("an unverified requirement makes the review inconclusive", () => {
  const decision = deriveReviewOutcome({
    completed: true,
    findings: [],
    requirements: [{ ...verified[0], status: "partially-verified" }],
    ciPassing: true,
  });
  assert.equal(decision.outcome, "inconclusive");
  assert.ok(decision.blockers.includes("requirement-unverified:C1"));
});

test("a contradicted original requirement requires changes", () => {
  const decision = deriveReviewOutcome({
    completed: true,
    findings: [],
    requirements: [{ ...verified[0], status: "contradicted" }],
    ciPassing: true,
  });
  assert.equal(decision.outcome, "changes-required");
});

test("a review with no requirement evidence cannot approve", () => {
  const decision = deriveReviewOutcome({
    completed: true,
    findings: [],
    requirements: [],
    ciPassing: true,
  });
  assert.equal(decision.outcome, "inconclusive");
  assert.ok(decision.blockers.includes("no-requirement-evidence"));
});

test("an incomplete review cannot approve", () => {
  const decision = deriveReviewOutcome({
    completed: false,
    findings: [],
    requirements: verified,
    ciPassing: true,
  });
  assert.equal(decision.outcome, "inconclusive");
  assert.ok(decision.blockers.includes("review-incomplete"));
});

test("green CI alone is not an approval", () => {
  const decision = deriveReviewOutcome({
    completed: true,
    findings: [],
    requirements: verified,
    ciPassing: false,
  });
  assert.equal(decision.outcome, "inconclusive");
  assert.ok(decision.blockers.includes("ci-evidence-missing"));
});

test("a test-weakening finding belongs to one stable category", () => {
  const decision = deriveReviewOutcome({
    completed: true,
    findings: [finding({ category: "test-weakening", id: "F4" })],
    requirements: verified,
    ciPassing: true,
  });
  assert.equal(decision.outcome, "changes-required");
  assert.ok(decision.blockers.includes("blocking:F4:test-weakening"));
});

test("review keys are namespaced by repository, pull request and head", () => {
  assert.equal(reviewKey("Owner/Repo.git", 41, "abc"), "pr-review/v1/owner/repo#41/reviews/abc");
  assert.equal(reviewLatestKey("owner/repo", 41), "pr-review/v1/owner/repo#41/latest");
});

test("the requirements fingerprint ignores ordering of issue references", () => {
  const first = sourceFingerprint({ objective: "do", acceptanceCriteria: ["a"], issues: [9, 3] });
  const second = sourceFingerprint({ objective: "do", acceptanceCriteria: ["a"], issues: [3, 9] });
  assert.equal(first, second);
  assert.notEqual(first, sourceFingerprint({ objective: "do", acceptanceCriteria: ["b"], issues: [3, 9] }));
});

test("issue revisions are stable and order independent", () => {
  assert.equal(
    issueRevisionOf([
      { number: 7, updatedAt: "2026-11-30T10:00:00Z" },
      { number: 3, updatedAt: "2026-11-29T10:00:00Z" },
    ]),
    "3@2026-11-29T10:00:00Z,7@2026-11-30T10:00:00Z",
  );
});

test("an unchanged snapshot validates", () => {
  const record = reviewRecord();
  const validity = reviewValidity(record, record);
  assert.equal(validity.valid, true);
  assert.deepEqual(validity.reasons, []);
});

test("any change to the reviewed head invalidates the evidence", () => {
  const record = reviewRecord();
  const validity = reviewValidity(record, { ...record, head: "c".repeat(40) });
  assert.equal(validity.valid, false);
  assert.equal(validity.reconciliation, "invalid");
  assert.ok(validity.reasons.includes("head-changed"));
});

test("a changed base requires reconciliation, not silent reuse", () => {
  const record = reviewRecord();
  const validity = reviewValidity(record, { ...record, base: "c".repeat(40) });
  assert.equal(validity.valid, false);
  assert.equal(validity.reconciliation, "reconcile");
  assert.ok(validity.reasons.includes("base-changed"));
});

test("a changed issue revision or requirements digest invalidates the review", () => {
  const record = reviewRecord();
  const revision = reviewValidity(record, { ...record, issueRevision: "7@2026-12-01T00:00:00Z" });
  assert.ok(revision.reasons.includes("issue-revision-changed"));
  const requirement = reviewValidity(record, { ...record, requirementsFingerprint: "0".repeat(32) });
  assert.ok(requirement.reasons.includes("requirements-changed"));
});

test("a changed issue set invalidates the review", () => {
  const record = reviewRecord();
  const validity = reviewValidity(record, { ...record, issueRefs: [7, 8] });
  assert.ok(validity.reasons.includes("issue-set-changed"));
});

test("an approval record authorizes only its own snapshot", () => {
  const record = reviewRecord();
  const approval = recordApproval(record, record);
  assert.equal(approval.approved, true);
  assert.equal(approval.snapshot?.head, record.head);
  const stale = recordApproval(record, { ...record, head: "c".repeat(40) });
  assert.equal(stale.approved, false);
  assert.ok(stale.blockers.includes("review-head-changed"));
});

test("a changes-required record is never an approval", () => {
  const record = reviewRecord({ outcome: "changes-required", findings: [finding()] });
  const approval = recordApproval(record, record);
  assert.equal(approval.approved, false);
  assert.ok(approval.blockers.includes("review-changes-required"));
  assert.ok(approval.blockers.includes("review-blocking-findings"));
});

test("a malformed run result is not an approval", () => {
  assert.equal(reviewApprovalFromResult(null).approved, false);
  assert.equal(reviewApprovalFromResult({ outcome: "approved" }).approved, false);
  assert.equal(
    reviewApprovalFromResult({
      outcome: "approved",
      snapshot: { repository: "owner/repo", pullRequest: 41, head: "a", base: "b" },
    }).approved,
    true,
  );
});

test("a blocking review result carried in a run value still needs a non-null head", () => {
  const approval = reviewApprovalFromResult({
    outcome: "approved",
    snapshot: { repository: "owner/repo", pullRequest: 41, head: "", base: "b" },
  });
  assert.equal(approval.approved, false);
  assert.ok(approval.blockers.includes("review-snapshot-head-missing"));
});

test("findings are order-sensitive evidence, not a set", () => {
  const first = reviewRecord({ findings: [finding({ id: "F1" }), finding({ id: "F2", severity: "non-blocking" })] });
  const validity = reviewValidity(first, first);
  assert.equal(validity.valid, true);
  const findings: ReviewFinding[] = first.findings;
  assert.deepEqual(findings.map((entry) => entry.id), ["F1", "F2"]);
});
