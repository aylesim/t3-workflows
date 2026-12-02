// Pinned local contract fixtures for the review, triage and delivery gates.
//
// These are hand-written objects, not captured runs. They exist so a test can
// assert the contract without a T3 runtime, and so an accidental change to a
// required field fails here first.

import type { ReviewFinding, ReviewRecord } from "../workflows/shared/review-contract.ts";
import type { TriageRecord } from "../workflows/shared/triage-contract.ts";
import type { DeliveryState } from "../workflows/shared/delivery-contract.ts";

export function finding(overrides: Partial<ReviewFinding> = {}): ReviewFinding {
  return {
    id: "F1",
    severity: "blocking",
    category: "tests",
    requirement: "Removing a string value rejects it instead of invoking a method on it.",
    file: "src/values.js",
    line: 42,
    evidence: ["src/values.js:42 does not exist at the reviewed head", "test/values.test.js::rejects non-string"],
    defect: "The new test asserts a helper that is never used by the implementation.",
    correction: "Route the public function through the guard and assert the observed rejection.",
    ...overrides,
  };
}

export function reviewRecord(overrides: Partial<ReviewRecord> = {}): ReviewRecord {
  return {
    repository: "owner/repo",
    pullRequest: 41,
    head: "a".repeat(40),
    base: "b".repeat(40),
    baseBranch: "main",
    issueRefs: [7],
    issueRevision: "7@2026-11-30T10:00:00Z",
    requirementsFingerprint: "f".repeat(32),
    reviewedAt: "2026-12-01T09:00:00Z",
    outcome: "approved",
    completed: true,
    findings: [],
    verifiedRequirements: [
      {
        id: "C1",
        requirement: "Reject non-string input.",
        status: "verified",
        evidence: ["test/values.test.js::rejects non-string"],
        note: "",
      },
    ],
    unresolvedObligations: [],
    ciPassing: true,
    summary: "Verified against the reviewed head.",
    ...overrides,
  };
}

export function triageRecord(overrides: Partial<TriageRecord> = {}): TriageRecord {
  return {
    action: "implement",
    requirements: "sufficient",
    delivery: "none",
    baseSha: "b".repeat(40),
    issueRevision: "2026-11-30T10:00:00Z",
    assessedAt: "2026-12-01T09:00:00Z",
    mode: "publish",
    residual: null,
    ...overrides,
  };
}

export function deliveryState(overrides: Partial<DeliveryState> = {}): DeliveryState {
  return {
    issue: 7,
    repository: "owner/repo",
    stage: "review",
    mode: "review-only",
    baseSha: "b".repeat(40),
    issueRevision: "2026-11-30T10:00:00Z",
    runId: "run-alpha",
    startedAt: "2026-12-01T09:00:00Z",
    updatedAt: "2026-12-01T09:10:00Z",
    triageRun: null,
    assessmentRun: null,
    decompositionRun: null,
    implementationRun: null,
    pullRequest: 41,
    reviewRun: null,
    reviewedHead: null,
    reviewOutcome: null,
    corrections: 0,
    prepareRun: null,
    mergeRun: null,
    blockers: [],
    ...overrides,
  };
}
