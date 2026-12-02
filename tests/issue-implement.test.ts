import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  assessRed,
  canReuseVerification,
  classifyProgress,
  correctionOutcome,
  coverageVerdict,
  criteriaFor,
  deterministicEligibility,
  escalationDecision,
  implementationEligibility,
  isTestPath,
  missingGroupEvidence,
  numberInRange,
  stateKey,
  testIntegritySignals,
  testOnlyDiff,
  validatePlan,
  validateReplan,
  architecturalSignalsFromPlan,
  type ArchitecturalChange,
  type Behavior,
  type Criterion,
  type FinalVerification,
  type ImplementationPlan,
  type TddGroup,
  type TestChangeReview,
} from "../workflows/issue-implement/plan-core.ts";
import {
  implementationDeliveryBlocker,
  markerBelongsToIssue,
  parsePrMarker,
  prMarker,
  withPrMarker,
} from "../workflows/issue-implement/ownership.ts";
import { issueLeaseKey } from "../workflows/issue-implement/plan-core.ts";
import { issueLeaseKey as decomposerIssueLeaseKey } from "../workflows/issue-decompose/decompose-core-v2.ts";
import {
  classifySlices,
  labelsForSlice,
  type ProposedPlan,
  type ProposedSlice,
} from "../workflows/issue-decompose/decompose-core-v2.ts";
import { attemptDiff } from "../workflows/pr-delivery/engine-git.ts";
import {
  looksLikeSetupFailure,
  mergeBlockers,
  type MergeFacts,
} from "../workflows/pr-delivery/engine-logic.ts";
import { commitAndPush } from "../workflows/issue-implement/workspace.ts";
import { execFileSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import {
  extractTests,
  prLockKey,
  testId,
  type Observation,
  type TestRecord,
} from "../workflows/pr-delivery/engine-logic.ts";

// ---------------------------------------------------------------------------
// Fixtures.
// ---------------------------------------------------------------------------

const criteria: Criterion[] = [
  { id: "C1", text: "The API rejects an expired token with 401 and no session is created", basis: "extracted" },
  { id: "C2", text: "A valid token returns the user's profile", basis: "extracted" },
];

function behavior(id: string, mapped: string[] = ["C1"], kind: "behavioral" | "mechanical" = "behavioral"): Behavior {
  return {
    id,
    description: `Behavior ${id}`,
    criteria: mapped,
    kind,
    nonBehavioralReason: kind === "mechanical" ? "This is a documentation-only change with no runtime behavior." : "",
  };
}

function group(id: string, ids: string[], kind: "tracer" | "group" = "group"): TddGroup {
  return {
    id,
    title: `Group ${id}`,
    kind,
    behaviorIds: ids,
    expectedRed: "tests reject an expired token",
    rationale: "These behaviors share the authentication seam and one feedback cycle.",
  };
}

function plan(overrides: Partial<ImplementationPlan> = {}): ImplementationPlan {
  return {
    summary: "Reject expired tokens",
    behaviors: [behavior("reject-expired", ["C1"]), behavior("return-profile", ["C2"])],
    groups: [group("auth-rejection", ["reject-expired"], "tracer"), group("profile", ["return-profile"])],
    architecturalChanges: [],
    risks: [],
    unresolvedQuestions: [],
    agentSignal: null,
    confidence: "medium",
    notes: "",
    ...overrides,
  };
}

function testRecord(name: string, status: TestRecord["status"], file = "tests/auth.test.ts"): TestRecord {
  return { id: testId(file, name), name, status, file };
}

function observation(input: {
  head?: string;
  state: Observation["state"];
  failures?: Observation["failures"];
  tests?: TestRecord[];
  testsComplete?: boolean;
  infrastructure?: boolean;
  evidence?: Observation["evidence"];
  apiOk?: boolean;
}): Observation {
  return {
    head: input.head ?? "a1",
    base: "main",
    state: input.state,
    checks: [],
    failures: input.failures ?? [],
    tests: input.tests ?? [],
    testsComplete: input.testsComplete ?? false,
    apiOk: input.apiOk ?? true,
    authority: { expected: [], observed: [], failed: [], missing: [], providers: [], executed: false, passing: false },
    requirements: { protection: "none", reviewsRequired: false },
    infrastructure: input.infrastructure ?? false,
    evidence: input.evidence ?? "complete",
    observedAt: "2026-12-01T00:00:00.000Z",
  };
}

function failure(check: string, signature: string) {
  return { check, kind: "test" as const, signature, message: signature };
}

const baseMergeFacts: MergeFacts = {
  state: "OPEN",
  expectedHead: "aaa",
  head: "aaa",
  validatedHead: "aaa",
  ciState: "passing",
  ciApiOk: true,
  authority: {
    expected: ["test"],
    observed: ["test"],
    failed: [],
    missing: [],
    providers: ["github-actions"],
    executed: true,
    passing: true,
  },
  protection: "none",
  reviewsRequired: false,
  reviewDecision: "",
  approvalCommit: null,
  isDraft: false,
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  documentationRequired: false,
  documentationAccepted: true,
  closingRefsRequired: false,
  closingRefsPresent: true,
};

function eligibility(overrides: Record<string, unknown> = {}) {
  return implementationEligibility({
    labels: ["ready-for-agent"],
    state: "OPEN",
    openBlockedBy: [],
    openChildren: [],
    parentNumber: null,
    parentState: null,
    activeImplementation: [],
    openPullRequests: [],
    ownsPullRequest: false,
    assessmentOutcome: "ready",
    decompositionRecommended: false,
    granularity: "small",
    requirementsStatus: "sufficient",
    ...overrides,
  } as any);
}

// ---------------------------------------------------------------------------
// Eligibility and ownership.
// ---------------------------------------------------------------------------

test("a ready issue with no blockers is eligible", () => {
  const decision = eligibility();
  assert.equal(decision.eligible, true);
  assert.deepEqual(decision.blockers, []);
});

test("a ready label never satisfies an open native blocker", () => {
  const decision = eligibility({ openBlockedBy: [12] });
  assert.equal(decision.eligible, false);
  assert.equal(decision.outcome, "blocked-dependency");
  assert.ok(decision.blockers.includes("blocked-by:#12"));
});

test("a decomposed parent is excluded even when labelled ready", () => {
  const decision = eligibility({ openChildren: [21, 22] });
  assert.equal(decision.eligible, false);
  assert.equal(decision.outcome, "needs-decomposition");
  assert.ok(decision.blockers[0].startsWith("decomposed-parent:"));
});

test("a leaf whose parent is open is implemented as the slice, not as the parent", () => {
  // GitHub hierarchy is decomposition, not execution ordering: an open parent
  // is not a dependency. Rejecting the child here contradicts the reason the
  // old branch printed ("implement the slice, not the parent") and made the
  // output of issue-decompose unimplementable while its parent stayed open.
  const decision = eligibility({ parentNumber: 7, parentState: "OPEN" });
  assert.equal(decision.eligible, true, decision.reasons.join("; "));
  assert.deepEqual(decision.blockers, []);
});

test("a sub-issue whose parent is closed remains eligible", () => {
  const decision = eligibility({ parentNumber: 7, parentState: "CLOSED" });
  assert.equal(decision.eligible, true);
});

test("a leaf of an open parent with an explicit open dependency stays blocked", () => {
  // The parent is context; the native blocked-by edge is the dependency.
  const decision = eligibility({ parentNumber: 7, parentState: "OPEN", openBlockedBy: [13] });
  assert.equal(decision.eligible, false);
  assert.equal(decision.outcome, "blocked-dependency");
  assert.ok(decision.blockers.includes("blocked-by:#13"));
});

test("a target with open children is excluded even when it has its own parent", () => {
  const decision = eligibility({ parentNumber: 7, parentState: "OPEN", openChildren: [31, 32] });
  assert.equal(decision.eligible, false);
  assert.equal(decision.outcome, "needs-decomposition");
  assert.ok(decision.blockers[0].startsWith("decomposed-parent:"));
});

test("an inconclusive assessment blocks a leaf even when its parent is open", () => {
  const decision = eligibility({
    parentNumber: 7,
    parentState: "OPEN",
    assessmentOutcome: "assessment-inconclusive",
  });
  assert.equal(decision.eligible, false);
  assert.equal(decision.outcome, "assessment-inconclusive");
});

test("ownership and duplicate-run safeguards still apply to a leaf of an open parent", () => {
  const active = eligibility({
    parentNumber: 7,
    parentState: "OPEN",
    activeImplementation: [{ id: "run-2", workflow: "issue-implement", status: "running" }],
  });
  assert.equal(active.outcome, "already-in-progress");
  const foreign = eligibility({
    parentNumber: 7,
    parentState: "OPEN",
    openPullRequests: [{ number: 42, isDraft: false, body: "no marker", headRefName: "x" }],
  });
  assert.equal(foreign.outcome, "already-in-progress");
  assert.ok(foreign.blockers.includes("open-pull-request:42"));
});

test("wayfinder, wontfix, human and triage labels are excluded", () => {
  assert.equal(eligibility({ labels: ["wayfinder:discovery"] }).outcome, "requires-human");
  assert.equal(eligibility({ labels: ["wontfix"] }).outcome, "requires-human");
  assert.equal(eligibility({ labels: ["ready-for-human"] }).outcome, "requires-human");
  assert.equal(eligibility({ labels: ["needs-triage"] }).outcome, "requires-human");
  assert.equal(eligibility({ labels: ["needs-info"] }).outcome, "requires-human");
});

test("a closed issue is not implemented", () => {
  assert.equal(eligibility({ state: "CLOSED" }).outcome, "requires-human");
});

test("an active implementation or foreign pull request blocks a second run", () => {
  const active = eligibility({ activeImplementation: [{ id: "run-2", workflow: "issue-implement", status: "running" }] });
  assert.equal(active.outcome, "already-in-progress");
  const foreign = eligibility({
    openPullRequests: [{ number: 42, isDraft: true, body: "", headRefName: "x" }],
  });
  assert.equal(foreign.outcome, "already-in-progress");
  assert.ok(foreign.blockers.includes("open-pull-request:42"));
});

test("a resumable execution owned by this issue bypasses eligibility", () => {
  const decision = eligibility({ ownsPullRequest: true, openPullRequests: [] });
  assert.equal(decision.eligible, false);
  assert.equal(decision.outcome, null);
  assert.equal(decision.terminal, false);
});

test("an inconclusive assessment blocks implementation", () => {
  assert.equal(eligibility({ assessmentOutcome: "assessment-inconclusive" }).outcome, "assessment-inconclusive");
});

test("decomposition recommendation blocks implementation", () => {
  assert.equal(eligibility({ decompositionRecommended: true }).outcome, "needs-decomposition");
  assert.equal(eligibility({ granularity: "oversized" }).outcome, "needs-decomposition");
});

test("unresolved human decisions and contradictions block implementation", () => {
  assert.equal(eligibility({ requirementsStatus: "requires-human-decision" }).outcome, "requires-human");
  assert.equal(eligibility({ requirementsStatus: "contradictory" }).outcome, "assessment-inconclusive");
});

test("an already-implemented assessment is returned without work", () => {
  assert.equal(eligibility({ assessmentOutcome: "already-implemented" }).outcome, "already-implemented");
});

// ---------------------------------------------------------------------------
// Assessment freshness and criteria.
// ---------------------------------------------------------------------------

test("criteria come from the extracted list when extraction is complete", () => {
  const result = criteriaFor({
    extracted: ["Rejects expired tokens"],
    interpreted: ["Something else entirely"],
    extractionStatus: "complete",
  });
  assert.deepEqual(result.criteria, [
    { id: "C1", text: "Rejects expired tokens", basis: "extracted" },
  ]);
  assert.equal(result.limitation, null);
});

test("an interpreted list is labelled and flagged when extraction is incomplete", () => {
  const result = criteriaFor({
    extracted: [],
    interpreted: ["Interprets the token rule"],
    extractionStatus: "none",
  });
  assert.equal(result.criteria[0].basis, "assessed");
  assert.match(String(result.limitation), /authoritative/);
});

test("no criteria at all is reported, never invented", () => {
  const result = criteriaFor({ extracted: [], interpreted: [], extractionStatus: "none" });
  assert.deepEqual(result.criteria, []);
  assert.match(String(result.limitation), /must derive/);
});

// ---------------------------------------------------------------------------
// Plan validation.
// ---------------------------------------------------------------------------

test("a coherent plan passes validation", () => {
  const report = validatePlan({ plan: plan(), criteria, maxGroups: 8 });
  assert.equal(report.ok, true, report.errors.join("; "));
});

test("a behavior outside every group can never be verified and is rejected", () => {
  const report = validatePlan({
    plan: plan({
      behaviors: [behavior("a", ["C1"]), behavior("orphan", ["C2"])],
      groups: [group("one", ["a"])],
    }),
    criteria,
    maxGroups: 8,
  });
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((error) => error.includes('Behavior "orphan"')));
});

test("a criterion with no planned behavior is rejected", () => {
  const report = validatePlan({
    plan: plan({ behaviors: [behavior("a", ["C1"])], groups: [group("one", ["a"])] }),
    criteria,
    maxGroups: 8,
  });
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((error) => error.includes("Criterion C2")));
});

test("a behavior in two groups would write the same test twice and is rejected", () => {
  const report = validatePlan({
    plan: plan({ groups: [group("one", ["reject-expired"]), group("two", ["reject-expired", "return-profile"])] }),
    criteria,
    maxGroups: 8,
  });
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((error) => error.includes("appears in groups")));
});

test("a group must record why it is coherent", () => {
  const bad = group("one", ["reject-expired"]);
  bad.rationale = "because";
  const report = validatePlan({
    plan: plan({ groups: [bad, group("two", ["return-profile"])] }),
    criteria,
    maxGroups: 8,
  });
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((error) => error.includes("coherent cycle")));
});

test("a group without expected RED evidence is rejected", () => {
  const bad = group("one", ["reject-expired"]);
  bad.expectedRed = "";
  const report = validatePlan({
    plan: plan({ groups: [bad, group("two", ["return-profile"])] }),
    criteria,
    maxGroups: 8,
  });
  assert.ok(report.errors.some((error) => error.includes("expected RED evidence")));
});

test("a mechanical behavior needs a concrete non-behavioral reason", () => {
  const mechanical = behavior("docs", ["C2"], "mechanical");
  mechanical.nonBehavioralReason = "docs";
  const report = validatePlan({
    plan: plan({
      behaviors: [behavior("reject-expired", ["C1"]), mechanical],
      groups: [group("one", ["reject-expired"]), group("two", ["docs"])],
    }),
    criteria,
    maxGroups: 8,
  });
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((error) => error.includes("mechanical without a concrete reason")));
});

test("the configured group maximum is enforced", () => {
  const report = validatePlan({ plan: plan(), criteria, maxGroups: 1 });
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((error) => error.includes("above the configured maximum")));
});

test("an agent escalation signal must be concrete and sourced", () => {
  const report = validatePlan({
    plan: plan({
      agentSignal: {
        question: "Which owner?",
        uncertainty: "unclear",
        sourceReferences: [],
        whyItMatters: "",
        evidence: [],
        whatToResolve: "",
      },
    }),
    criteria,
    maxGroups: 8,
  });
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((error) => error.includes("concrete uncertainty")));
  assert.ok(report.errors.some((error) => error.includes("cite the sources")));
});

test("an architectural claim without evidence is rejected", () => {
  const report = validatePlan({
    plan: plan({
      architecturalChanges: [
        { kind: "public-contract", present: true, detail: "Changes the auth response shape", evidence: [] },
      ],
    }),
    criteria,
    maxGroups: 8,
  });
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((error) => error.includes("without a concrete detail and source evidence")));
});

test("an adaptive revision may not replace completed work", () => {
  const report = validateReplan({
    revision: {
      summary: "new",
      behaviors: [behavior("a", ["C1"]), behavior("b", ["C2"])],
      groups: [group("auth-rejection", ["a"]), group("two", ["b"])],
      notes: "Earlier cycles showed the seam belongs in the session module.",
    },
    completedGroupIds: ["auth-rejection"],
    completedBehaviors: ["reject-expired"],
    criteria,
    maxTotalGroups: 8,
  });
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((error) => error.includes("completed group")));
});

test("a revision must keep every criterion covered", () => {
  const report = validateReplan({
    revision: {
      summary: "new",
      behaviors: [behavior("a", ["C1"])],
      groups: [group("two", ["a"])],
      notes: "Narrowed after the first cycle revealed C2 is already implemented.",
    },
    completedGroupIds: [],
    completedBehaviors: [],
    criteria,
    maxTotalGroups: 8,
  });
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((error) => error.includes("loses coverage of criterion C2")));
});

// ---------------------------------------------------------------------------
// Architectural risk and escalation.
// ---------------------------------------------------------------------------

const architectural: ArchitecturalChange[] = [
  {
    kind: "public-contract",
    present: true,
    detail: "Replaces the session payload with an incompatible shape",
    evidence: ["src/auth/session.ts:42"],
  },
];

test("an architectural claim only counts when its evidence names a changed file", () => {
  assert.deepEqual(architecturalSignalsFromPlan(architectural, ["src/other.ts"]), []);
  const signals = architecturalSignalsFromPlan(architectural, ["src/auth/session.ts"]);
  assert.equal(signals.length, 1);
  assert.equal(signals[0].kind, "public-contract");
});

test("an absent architectural claim never escalates", () => {
  const signals = architecturalSignalsFromPlan(
    [{ kind: "security-privacy", present: false, detail: "not applicable here", evidence: [] }],
    ["src/auth/session.ts"],
  );
  assert.deepEqual(signals, []);
});

test("ordinary implementation does not call the strong profile", () => {
  const decision = escalationDecision({
    enabled: true,
    maxEscalations: 3,
    escalationsUsed: 0,
    architecturalThreshold: 1,
    agentSignal: null,
    architecturalSignals: [],
    attemptsWithoutProgress: 0,
    progressThreshold: 2,
    question: null,
    previousEscalations: [],
  });
  assert.equal(decision.escalate, false);
});

test("the first ordinary CI failure does not escalate", () => {
  const decision = escalationDecision({
    enabled: true,
    maxEscalations: 3,
    escalationsUsed: 0,
    architecturalThreshold: 1,
    agentSignal: null,
    architecturalSignals: [],
    attemptsWithoutProgress: 1,
    progressThreshold: 2,
    question: "Why does the token test still fail?",
    previousEscalations: [],
  });
  assert.equal(decision.escalate, false);
});

test("two meaningful attempts without progress trigger stagnation escalation", () => {
  const decision = escalationDecision({
    enabled: true,
    maxEscalations: 3,
    escalationsUsed: 0,
    architecturalThreshold: 1,
    agentSignal: null,
    architecturalSignals: [],
    attemptsWithoutProgress: 2,
    progressThreshold: 2,
    question: "Why does the token test still fail?",
    previousEscalations: [],
  });
  assert.equal(decision.escalate, true);
  assert.equal(decision.trigger, "stagnation");
});

test("the escalation threshold is configurable", () => {
  const input = {
    enabled: true,
    maxEscalations: 3,
    escalationsUsed: 0,
    architecturalThreshold: 1,
    agentSignal: null,
    architecturalSignals: [],
    attemptsWithoutProgress: 2,
    question: "Why?",
    previousEscalations: [],
  } as const;
  assert.equal(escalationDecision({ ...input, progressThreshold: 3 }).escalate, false);
  assert.equal(escalationDecision({ ...input, progressThreshold: 2 }).escalate, true);
});

test("a disabled strong profile never escalates", () => {
  const decision = escalationDecision({
    enabled: false,
    maxEscalations: 3,
    escalationsUsed: 0,
    architecturalThreshold: 1,
    agentSignal: null,
    architecturalSignals: [],
    attemptsWithoutProgress: 10,
    progressThreshold: 1,
    question: "Why?",
    previousEscalations: [],
  });
  assert.equal(decision.escalate, false);
  assert.match(decision.reason, /disabled/);
});

test("the escalation budget bounds repeated escalation", () => {
  const decision = escalationDecision({
    enabled: true,
    maxEscalations: 2,
    escalationsUsed: 2,
    architecturalThreshold: 1,
    agentSignal: null,
    architecturalSignals: [],
    attemptsWithoutProgress: 5,
    progressThreshold: 1,
    question: "Why?",
    previousEscalations: [],
  });
  assert.equal(decision.escalate, false);
  assert.match(decision.reason, /budget exhausted/);
});

test("the same unresolved question is re-escalated only with genuinely new evidence", () => {
  const base = {
    enabled: true,
    maxEscalations: 5,
    escalationsUsed: 1,
    architecturalThreshold: 1,
    agentSignal: null,
    architecturalSignals: [],
    attemptsWithoutProgress: 4,
    progressThreshold: 2,
    question: "Why do the same failures persist?",
  } as const;
  const repeated = escalationDecision({
    ...base,
    previousEscalations: [
      {
        question: "Why do the same failures persist?",
        evidence: ["attempts-without-progress:2"],
        resolved: false,
      },
    ],
  });
  assert.equal(repeated.escalate, false, "a higher stagnation count is not new evidence");

  const withNewEvidence = escalationDecision({
    ...base,
    previousEscalations: [
      {
        question: "Why do the same failures persist?",
        evidence: ["attempts-without-progress:2", "tests/auth.test.ts: rejects expired tokens"],
        resolved: false,
      },
    ],
  });
  assert.equal(withNewEvidence.escalate, true);
});

test("an evidence-backed agent signal escalates before stagnation", () => {
  const decision = escalationDecision({
    enabled: true,
    maxEscalations: 3,
    escalationsUsed: 0,
    architecturalThreshold: 1,
    agentSignal: {
      question: "Which identity owns the session?",
      uncertainty: "The requirement conflicts with ADR-004 about session ownership and both readings are plausible.",
      sourceReferences: ["docs/adr/004-session-ownership.md"],
      whyItMatters: "Choosing the wrong owner changes the public auth contract for every caller.",
      evidence: ["src/auth/session.ts"],
      whatToResolve: "Decide which component owns the session lifecycle.",
    },
    architecturalSignals: [],
    attemptsWithoutProgress: 0,
    progressThreshold: 2,
    question: null,
    previousEscalations: [],
  });
  assert.equal(decision.escalate, true);
  assert.equal(decision.trigger, "agent-signal");
});

test("evidence-backed architectural change characteristics escalate deterministically", () => {
  const decision = escalationDecision({
    enabled: true,
    maxEscalations: 3,
    escalationsUsed: 0,
    architecturalThreshold: 1,
    agentSignal: null,
    architecturalSignals: [
      { kind: "ownership-invariant", detail: "Moves ownership of the session table", evidence: ["src/db.ts"], source: "diff" },
    ],
    attemptsWithoutProgress: 0,
    progressThreshold: 2,
    question: null,
    previousEscalations: [],
  });
  assert.equal(decision.escalate, true);
  assert.equal(decision.trigger, "architectural-evidence");
});

// ---------------------------------------------------------------------------
// RED evidence.
// ---------------------------------------------------------------------------

test("a failing pipeline is not RED evidence when failure detail is missing", () => {
  const red = assessRed({
    observation: observation({ state: "failing", evidence: "missing" }),
    expectedTest: "rejects expired tokens",
    expectedFailure: "expected 401",
  });
  assert.equal(red.verdict, "missing-evidence");
});

test("the intended test executing and failing is valid RED evidence", () => {
  const red = assessRed({
    observation: observation({
      head: "a2",
      state: "failing",
      tests: [testRecord("rejects expired tokens", "fail"), testRecord("returns profile", "pass")],
      testsComplete: true,
      failures: [failure("test", "expected 401 received 200")],
    }),
    expectedTest: "rejects expired tokens",
    expectedFailure: "expected 401",
  });
  assert.equal(red.verdict, "expected-failure");
});

test("a test that never executed is undiscovered, not a red state", () => {
  const red = assessRed({
    observation: observation({
      state: "failing",
      tests: [testRecord("some other test", "fail")],
      testsComplete: true,
      failures: [failure("test", "some other test failed")],
    }),
    expectedTest: "rejects expired tokens",
    expectedFailure: "expected 401",
  });
  assert.equal(red.verdict, "undiscovered-test");
});

test("an unrelated regression is not the expected failure", () => {
  const red = assessRed({
    observation: observation({
      state: "failing",
      tests: [testRecord("rejects expired tokens", "pass")],
      testsComplete: true,
      failures: [failure("lint", "eslint error")],
    }),
    expectedTest: "rejects expired tokens",
    expectedFailure: "expected 401",
  });
  assert.equal(red.verdict, "already-passing");
});

test("tests that already pass are reported rather than manufactured into a cycle", () => {
  const red = assessRed({
    observation: observation({ state: "passing", tests: [testRecord("rejects expired tokens", "pass")], testsComplete: true }),
    expectedTest: "rejects expired tokens",
    expectedFailure: "",
  });
  assert.equal(red.verdict, "already-passing");
});

test("an infrastructure failure is never RED evidence", () => {
  const red = assessRed({
    observation: observation({ state: "failing", infrastructure: true }),
    expectedTest: "rejects expired tokens",
    expectedFailure: "expected 401",
  });
  assert.equal(red.verdict, "infrastructure");
});

test("pending CI is reported as pending rather than failing", () => {
  const red = assessRed({
    observation: observation({ state: "pending" }),
    expectedTest: "x",
    expectedFailure: "y",
  });
  assert.equal(red.verdict, "pending");
});

test("RED must change tests only", () => {
  assert.equal(testOnlyDiff({ files: ["tests/auth.test.ts", "vitest.config.ts"] }).ok, false);
  assert.equal(isTestPath("tests/auth.test.ts"), true);
  assert.equal(isTestPath("src/auth.ts"), false);
  const allowed = testOnlyDiff({
    files: ["tests/fixtures/tokens.json"],
    allowedSupportFiles: ["tests/fixtures/tokens.json"],
  });
  assert.equal(allowed.ok, true);
});

// ---------------------------------------------------------------------------
// Progress, correction budgets and integrity.
// ---------------------------------------------------------------------------

test("infrastructure and pending evidence do not consume a correction", () => {
  for (const classification of ["infrastructure-failure", "inconclusive"] as const) {
    const outcome = correctionOutcome({
      classification,
      meaningfulChange: true,
      stagnation: 1,
      threshold: 2,
    });
    assert.equal(outcome.consumedAttempt, false);
    assert.equal(outcome.stagnation, 1);
  }
});

test("no observable progress increments stagnation and escalates at the threshold", () => {
  const first = correctionOutcome({
    classification: "no-observable-progress",
    meaningfulChange: true,
    stagnation: 0,
    threshold: 2,
  });
  assert.equal(first.stagnation, 1);
  assert.equal(first.escalate, false);
  const second = correctionOutcome({
    classification: "no-observable-progress",
    meaningfulChange: true,
    stagnation: first.stagnation,
    threshold: 2,
  });
  assert.equal(second.stagnation, 2);
  assert.equal(second.escalate, true);
});

test("observable progress resets stagnation", () => {
  const outcome = correctionOutcome({ classification: "progress", meaningfulChange: true, stagnation: 2, threshold: 2 });
  assert.equal(outcome.stagnation, 0);
});

test("progress is measured by evidence, not by whether files changed", () => {
  const before = observation({
    head: "a1",
    state: "failing",
    failures: [failure("test", "one")],
    tests: [testRecord("one", "fail"), testRecord("two", "fail")],
    testsComplete: true,
  });
  const after = observation({
    head: "a2",
    state: "failing",
    failures: [failure("test", "one"), failure("test", "two")],
    tests: [testRecord("one", "pass"), testRecord("two", "fail")],
    testsComplete: true,
  });
  assert.equal(classifyProgress(before, after).outcome, "progress");
});

test("a repeat of the same diff with the same failure is not progress", () => {
  const before = observation({
    head: "a1",
    state: "failing",
    failures: [failure("test", "token")],
    tests: [testRecord("token", "fail")],
    testsComplete: true,
  });
  const after = observation({
    head: "a2",
    state: "failing",
    failures: [failure("test", "token")],
    tests: [testRecord("token", "fail")],
    testsComplete: true,
  });
  assert.equal(classifyProgress(before, after).outcome, "no-observable-progress");
});

test("deleting or skipping a failing test is blocking unless documented", () => {
  const red = [testRecord("one", "fail"), testRecord("two", "fail")];
  const green = [testRecord("one", "pass")];
  const undocumented = testIntegritySignals({
    redTests: red,
    greenTests: green,
    redTestsComplete: true,
    greenTestsComplete: true,
    changedTestFiles: [],
    documentedReason: null,
  });
  assert.equal(undocumented.blocking, true);
  assert.ok(undocumented.signals.some((signal) => signal.startsWith("test-removed:")));

  const documented = testIntegritySignals({
    redTests: red,
    greenTests: green,
    redTestsComplete: true,
    greenTestsComplete: true,
    changedTestFiles: [],
    documentedReason: "Test two covered a removed endpoint that this issue deletes.",
  });
  assert.equal(documented.blocking, false);
  assert.ok(documented.signals.length > 0, "the adjustment is still recorded as evidence");
});

test("a skipped red test is never silent GREEN", () => {
  const report = testIntegritySignals({
    redTests: [testRecord("one", "fail")],
    greenTests: [testRecord("one", "skip")],
    redTestsComplete: true,
    greenTestsComplete: true,
    changedTestFiles: [],
    documentedReason: null,
  });
  assert.equal(report.blocking, true);
  assert.ok(report.signals.some((signal) => signal.startsWith("test-skipped:")));
});

// ---------------------------------------------------------------------------
// Final verification.
// ---------------------------------------------------------------------------

function verification(overrides: Partial<FinalVerification> = {}): FinalVerification {
  return {
    criteria: criteria.map((criterion) => ({
      id: criterion.id,
      requirement: criterion.text,
      status: "verified" as const,
      evidence: ["tests/auth.test.ts: rejects an expired token"],
      note: "Observed in CI.",
    })),
    negativeRequirements: [],
    documentation: { required: false, updated: true, note: "" },
    weakenedBehaviour: [],
    requirementChanges: [],
    incomplete: [],
    testsAdded: ["tests/auth.test.ts"],
    note: "",
    ...overrides,
  };
}

test("complete requirement coverage yields a verified verdict", () => {
  const verdict = coverageVerdict({ criteria, verification: verification(), ciReused: true });
  assert.equal(verdict.complete, true);
  assert.equal(verdict.outcome, "verified");
});

test("an unverified criterion blocks readiness", () => {
  const partial = verification();
  partial.criteria[1] = { ...partial.criteria[1], status: "unverified", evidence: [] };
  const verdict = coverageVerdict({ criteria, verification: partial, ciReused: false });
  assert.equal(verdict.complete, false);
  assert.ok(verdict.blockers.includes("criterion-not-verified:C2"));
});

test("a contradicted requirement fails verification", () => {
  const contradicted = verification();
  contradicted.criteria[0] = { ...contradicted.criteria[0], status: "contradicted" };
  const verdict = coverageVerdict({ criteria, verification: contradicted, ciReused: false });
  assert.equal(verdict.outcome, "failed");
  assert.ok(verdict.blockers.includes("criterion-contradicted:C1"));
});

test("a partially verified criterion is never presented as complete", () => {
  const partial = verification();
  partial.criteria[0] = { ...partial.criteria[0], status: "partially-verified" };
  const verdict = coverageVerdict({ criteria, verification: partial, ciReused: false });
  assert.equal(verdict.complete, false);
  assert.deepEqual(verdict.partiallyVerified, ["C1"]);
});

test("an unsatisfied negative requirement blocks readiness", () => {
  const verdict = coverageVerdict({
    criteria,
    verification: verification({
      negativeRequirements: [{ requirement: "No session is created for an expired token", satisfied: false, evidence: [] }],
    }),
    ciReused: false,
  });
  assert.equal(verdict.complete, false);
  assert.ok(verdict.blockers.some((blocker) => blocker.startsWith("negative-requirement-unsatisfied")));
});

test("documentation required but not updated blocks readiness", () => {
  const verdict = coverageVerdict({
    criteria,
    verification: verification({ documentation: { required: true, updated: false, note: "README not updated" } }),
    ciReused: false,
  });
  assert.ok(verdict.blockers.includes("documentation-not-updated"));
});

test("unauthorized weakening, requirement drift and incomplete work all block", () => {
  const verdict = coverageVerdict({
    criteria,
    verification: verification({
      weakenedBehaviour: [
        { change: "Removed the existing rate limit", authorization: "unauthorized", reason: "nobody asked" },
      ],
      requirementChanges: [
        { change: "Requirement narrowed during implementation", authorization: "unauthorized", reason: "no approval" },
      ],
      incomplete: ["Rate limiting still missing"],
    }),
    ciReused: false,
  });
  assert.equal(verdict.complete, false);
  assert.ok(verdict.blockers.includes("previous-behaviour-weakened"));
  assert.ok(verdict.blockers.includes("issue-requirements-changed"));
  assert.ok(verdict.blockers.includes("mandatory-work-incomplete"));
});

test("a change the issue itself mandates is evidence, not a blocker", () => {
  const verdict = coverageVerdict({
    criteria,
    verification: verification({
      weakenedBehaviour: [
        {
          change: "Objects with a duck-typed trim() are rejected instead of slugified",
          authorization: "authorized",
          reason: "C1-C4 require rejecting every non-string input",
        },
      ],
      requirementChanges: [
        {
          change: "Boxed String objects are still accepted",
          authorization: "authorized",
          reason: "C1-C4 concern non-string values; String objects were accepted at base",
        },
      ],
    }),
    ciReused: true,
  });
  assert.equal(verdict.complete, true, verdict.blockers.join("; "));
});

test("an unresolved authorization decision fails closed", () => {
  const verdict = coverageVerdict({
    criteria,
    verification: verification({
      weakenedBehaviour: [
        { change: "Some prior behavior disappeared", authorization: "unknown", reason: "cannot tell from the diff" },
      ],
    }),
    ciReused: false,
  });
  assert.equal(verdict.complete, false);
  assert.equal(verdict.outcome, "failed");
  assert.ok(verdict.blockers.includes("previous-behaviour-weakened"));
});

test("criteria the assessment could not identify block instead of passing silently", () => {
  const verdict = coverageVerdict({
    criteria: [],
    verification: verification({ criteria: [] }),
    ciReused: false,
  });
  assert.equal(verdict.complete, false);
  assert.ok(verdict.blockers.includes("criteria-not-identified"));
});

test("final CI is reused only for the exact verified commit", () => {
  assert.equal(canReuseVerification({ verifiedHead: "abc", verifiedState: "passing", currentHead: "abc" }), true);
  assert.equal(canReuseVerification({ verifiedHead: "abc", verifiedState: "failing", currentHead: "abc" }), false);
  assert.equal(canReuseVerification({ verifiedHead: "abc", verifiedState: "passing", currentHead: "def" }), false);
  assert.equal(canReuseVerification({ verifiedHead: null, verifiedState: null, currentHead: "def" }), false);
});

// ---------------------------------------------------------------------------
// Ownership marker and PR isolation.
// ---------------------------------------------------------------------------

test("the PR marker round-trips and records the phase", () => {
  const marker = prMarker({ repository: "owner/repo", issue: 42, runId: "run-1", phase: "red" });
  const parsed = parsePrMarker(`Some body\n\n${marker}\n`);
  assert.deepEqual(parsed, { repository: "owner/repo", issue: 42, runId: "run-1", phase: "red" });
});

test("rewriting the marker keeps one marker and the surrounding body", () => {
  const first = withPrMarker("Existing summary.", {
    repository: "owner/repo",
    issue: 42,
    runId: "run-1",
    phase: "red",
  });
  const second = withPrMarker(first, {
    repository: "owner/repo",
    issue: 42,
    runId: "run-1",
    phase: "ready",
  });
  assert.equal(second.match(/t3-issue-implement:/g)?.length, 1, "exactly one marker survives a rewrite");
  assert.match(second, /phase=ready/);
  assert.doesNotMatch(second, /phase=red/);
});

test("a RED or incomplete draft is never eligible for delivery even when not a draft", () => {
  for (const phase of ["red", "implementation", "corrections", "verifying", "incomplete"] as const) {
    const body = withPrMarker("", { repository: "owner/repo", issue: 42, runId: "r", phase });
    assert.equal(implementationDeliveryBlocker(body, true), `implementation-incomplete:${phase}`);
    assert.equal(implementationDeliveryBlocker(body, false), `implementation-incomplete:${phase}`);
  }
});

test("a ready implementation and an unmarked pull request are eligible", () => {
  const ready = withPrMarker("", { repository: "owner/repo", issue: 42, runId: "r", phase: "ready" });
  assert.equal(implementationDeliveryBlocker(ready, false), null);
  assert.equal(implementationDeliveryBlocker("An ordinary hand-written PR body.", false), null);
});

test("the marker identifies the owning issue and repository", () => {
  const body = withPrMarker("", { repository: "Owner/Repo", issue: 42, runId: "r", phase: "ready" });
  assert.equal(markerBelongsToIssue(body, "owner/repo", 42), true);
  assert.equal(markerBelongsToIssue(body, "owner/repo", 43), false);
  assert.equal(markerBelongsToIssue(body, "other/repo", 42), false);
  assert.equal(markerBelongsToIssue("unmarked", "owner/repo", 42), false);
});

// ---------------------------------------------------------------------------
// Keys and shared state.
// ---------------------------------------------------------------------------

test("state and lease keys are normalized and version-independent", () => {
  assert.equal(stateKey("Owner/Repo.git", 42), "issue-implement/v1/owner/repo#42/state");
  assert.equal(stateKey("owner/repo", 42), stateKey("OWNER/REPO", 42));
  assert.equal(issueLeaseKey("Owner/Repo.git", 42), "issue/owner/repo#42/lease");
  assert.ok(!issueLeaseKey("owner/repo", 42).includes("v1"));
});

test("the implementation shares the existing PR lease namespace", () => {
  assert.equal(prLockKey("owner/repo", 42), "pr-delivery/locks/owner/repo#42");
});

test("bounded numbers clamp instead of accepting nonsense", () => {
  assert.equal(numberInRange(undefined, 8, 1, 20), 8);
  assert.equal(numberInRange(0, 8, 1, 20), 1);
  assert.equal(numberInRange(1000, 8, 1, 20), 20);
  assert.equal(numberInRange(Number.NaN, 8, 1, 20), 8);
});

// ---------------------------------------------------------------------------
// Git boundaries.
// ---------------------------------------------------------------------------

async function tempRepo(): Promise<{ repo: string; bare: string; head: string }> {
  const root = await mkdtemp(join(tmpdir(), "issue-implement-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
  await writeFile(join(root, "base.txt"), "base\n");
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["commit", "-qm", "base"], { cwd: root });
  const bare = await mkdtemp(join(tmpdir(), "issue-implement-bare-"));
  execFileSync("git", ["init", "--bare", "-q", bare], { cwd: root });
  execFileSync("git", ["remote", "add", "origin", bare], { cwd: root });
  execFileSync("git", ["push", "-q", "origin", "main"], { cwd: root });
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  return { repo: root, bare, head };
}

test("a committed-but-unpushed attempt is recovered instead of duplicated", async () => {
  const { repo, bare, head } = await tempRepo();
  execFileSync("git", ["checkout", "-q", "-b", "t3/issue-7"], { cwd: repo });
  execFileSync("git", ["push", "-q", "origin", "t3/issue-7"], { cwd: repo });
  execFileSync("git", ["checkout", "-q", "main"], { cwd: repo });
  const worktree = await mkdtemp(join(tmpdir(), "issue-implement-wt-"));
  execFileSync("git", ["worktree", "add", "-q", worktree, "t3/issue-7"], { cwd: repo });

  await mkdir(join(worktree, "tests"), { recursive: true });
  await writeFile(join(worktree, "tests", "auth.test.ts"), "test('rejects expired tokens', () => {});\n");
  execFileSync("git", ["add", "."], { cwd: worktree });
  execFileSync("git", ["commit", "-qm", "test", "-m", "Issue-Implement: run/red:auth/1"], { cwd: worktree });
  const local = execFileSync("git", ["rev-parse", "HEAD"], { cwd: worktree, encoding: "utf8" }).trim();

  const first = await commitAndPush({
    worktree,
    mainPath: repo,
    branch: "t3/issue-7",
    expectedHead: head,
    message: "test",
    marker: "Issue-Implement: run/red:auth/1",
  });
  assert.equal(first.ok, true);
  assert.equal(first.head, local);

  const retry = await commitAndPush({
    worktree,
    mainPath: repo,
    branch: "t3/issue-7",
    expectedHead: head,
    message: "test",
    marker: "Issue-Implement: run/red:auth/1",
  });
  assert.equal(retry.ok, true);
  assert.equal(retry.pushed, false, "the retried step must not create a second commit");
});

test("a commit is refused when HEAD moved outside the workflow", async () => {
  const { repo, head } = await tempRepo();
  execFileSync("git", ["checkout", "-q", "-b", "t3/issue-8"], { cwd: repo });
  execFileSync("git", ["push", "-q", "origin", "t3/issue-8"], { cwd: repo });
  execFileSync("git", ["checkout", "-q", "main"], { cwd: repo });
  const worktree = await mkdtemp(join(tmpdir(), "issue-implement-wt-"));
  execFileSync("git", ["worktree", "add", "-q", worktree, "t3/issue-8"], { cwd: repo });

  await writeFile(join(worktree, "agent.txt"), "agent commit\n");
  execFileSync("git", ["add", "."], { cwd: worktree });
  execFileSync("git", ["commit", "-qm", "agent"], { cwd: worktree });

  const result = await commitAndPush({
    worktree,
    mainPath: repo,
    branch: "t3/issue-8",
    expectedHead: head,
    message: "workflow",
    marker: "Issue-Implement: run/green:auth/1",
  });
  assert.equal(result.ok, false);
  assert.match(result.detail, /HEAD moved/);
});

test("the attempt diff distinguishes a workflow-noop from an agent change", async () => {
  const { repo, head } = await tempRepo();
  const clean = await attemptDiff(repo, head);
  assert.deepEqual(clean.files, []);
  assert.equal(clean.headMoved, false);
  await writeFile(join(repo, "base.txt"), "changed\n");
  const changed = await attemptDiff(repo, head);
  assert.ok(changed.files.includes("base.txt"));
  assert.equal(changed.dirty, true);
});

// ---------------------------------------------------------------------------
// Deterministic pre-gate: cheap rejection before any model call.
// ---------------------------------------------------------------------------

test("the pre-gate rejects a decomposed parent without invoking an assessment", () => {
  const gate = deterministicEligibility({
    labels: ["ready-for-agent"],
    state: "OPEN",
    openBlockedBy: [],
    openChildren: [31],
    parentNumber: null,
    parentState: null,
    activeImplementation: [],
    openPullRequests: [],
    ownsPullRequest: false,
  });
  assert.equal(gate.eligible, false);
  assert.equal(gate.outcome, "needs-decomposition");
});

test("the pre-gate passes a clean issue and defers assessment-dependent checks", () => {
  const gate = deterministicEligibility({
    labels: ["ready-for-agent"],
    state: "OPEN",
    openBlockedBy: [],
    openChildren: [],
    parentNumber: null,
    parentState: null,
    activeImplementation: [],
    openPullRequests: [],
    ownsPullRequest: false,
  });
  assert.equal(gate.eligible, true);
  assert.equal(gate.outcome, null);
});

test("the pre-gate passes a ready leaf whose parent is open", () => {
  // The pre-gate runs before any model call. Rejecting here prevented a
  // decomposed slice from ever reaching an assessment.
  const gate = deterministicEligibility({
    labels: ["ready-for-agent"],
    state: "OPEN",
    openBlockedBy: [],
    openChildren: [],
    parentNumber: 143,
    parentState: "OPEN",
    activeImplementation: [],
    openPullRequests: [],
    ownsPullRequest: false,
  });
  assert.equal(gate.eligible, true, gate.reasons.join("; "));
  assert.equal(gate.outcome, null);
});

test("the pre-gate passes independent sibling slices of one open parent", () => {
  const slice = (parentNumber: number) =>
    deterministicEligibility({
      labels: ["ready-for-agent"],
      state: "OPEN",
      openBlockedBy: [],
      openChildren: [],
      parentNumber,
      parentState: "OPEN",
      activeImplementation: [],
      openPullRequests: [],
      ownsPullRequest: false,
    });
  const first = slice(143);
  const second = slice(143);
  assert.equal(first.eligible, true);
  assert.equal(second.eligible, true);
});

test("the pre-gate passes a nested leaf under open ancestors", () => {
  // A slice of a slice: the parent chain carries many open ancestors and none
  // of them is a dependency.
  const gate = deterministicEligibility({
    labels: ["ready-for-agent"],
    state: "OPEN",
    openBlockedBy: [],
    openChildren: [],
    parentNumber: 347,
    parentState: "OPEN",
    activeImplementation: [],
    openPullRequests: [],
    ownsPullRequest: false,
  });
  assert.equal(gate.eligible, true, gate.reasons.join("; "));
});

test("the pre-gate still excludes a decomposed parent that has its own open parent", () => {
  const gate = deterministicEligibility({
    labels: ["ready-for-agent"],
    state: "OPEN",
    openBlockedBy: [],
    openChildren: [347],
    parentNumber: 32,
    parentState: "OPEN",
    activeImplementation: [],
    openPullRequests: [],
    ownsPullRequest: false,
  });
  assert.equal(gate.eligible, false);
  assert.equal(gate.outcome, "needs-decomposition");
});

test("the pre-gate tolerates an unreadable parent state without blocking the leaf", () => {
  // The GraphQL fallback path reports parentNumber with a null state; an
  // unknown parent state must not be read as an open dependency.
  const gate = deterministicEligibility({
    labels: ["ready-for-agent"],
    state: "OPEN",
    openBlockedBy: [],
    openChildren: [],
    parentNumber: 143,
    parentState: null,
    activeImplementation: [],
    openPullRequests: [],
    ownsPullRequest: false,
  });
  assert.equal(gate.eligible, true, gate.reasons.join("; "));
});

test("the ContextNetwork topology keeps its slices eligible and its blockers blocked", () => {
  // Regression fixture from the real backlog where the defect was found
  // (aylesim/ContextNetwork, read-only, 2026-12-02):
  //   #143 open leaf, parent #32 open, every blocked-by CLOSED
  //   #347 open leaf, parent #142 open, no blockers
  //   #142 open parent of #347, blocked-by CLOSED
  //   #344 open leaf, no parent, blocked-by #166 OPEN
  //   #32   open parent of open children, itself a child of #1
  // The numbers are fixture evidence, not production policy.
  const fact = (input: {
    parentNumber: number | null;
    parentState: string | null;
    openChildren?: number[];
    openBlockedBy?: number[];
    labels?: string[];
  }) =>
    deterministicEligibility({
      labels: input.labels ?? ["ready"],
      state: "OPEN",
      openBlockedBy: input.openBlockedBy ?? [],
      openChildren: input.openChildren ?? [],
      parentNumber: input.parentNumber,
      parentState: input.parentState,
      activeImplementation: [],
      openPullRequests: [],
      ownsPullRequest: false,
    });

  // Leaves whose parents stay open while the slices are implemented.
  assert.equal(fact({ parentNumber: 32, parentState: "OPEN" }).eligible, true);
  assert.equal(fact({ parentNumber: 142, parentState: "OPEN" }).eligible, true);
  // An explicit native dependency still blocks, whatever the hierarchy says.
  assert.equal(
    fact({ parentNumber: null, parentState: null, openBlockedBy: [166] }).outcome,
    "blocked-dependency",
  );
  // A decomposed parent is still not implemented in place of its children.
  assert.equal(
    fact({ parentNumber: 1, parentState: "OPEN", openChildren: [130, 139, 140, 141, 142, 143, 146, 147] })
      .outcome,
    "needs-decomposition",
  );
  // Human routing is unaffected by the parent relationship.
  assert.equal(
    fact({ parentNumber: null, parentState: null, labels: ["ready-for-human"] }).outcome,
    "requires-human",
  );
});

test("the assessment gate still evaluates its own facts after the pre-gate passes", () => {
  const decision = eligibility({ assessmentOutcome: "needs-info" });
  assert.equal(decision.eligible, false);
  assert.equal(decision.outcome, "requires-human");
});

test("the assessment gate keeps an open-parent leaf eligible with a valid ready assessment", () => {
  const decision = eligibility({
    parentNumber: 143,
    parentState: "OPEN",
    assessmentOutcome: "ready",
    granularity: "small",
    requirementsStatus: "sufficient",
  });
  assert.equal(decision.eligible, true, decision.reasons.join("; "));
  assert.deepEqual(decision.blockers, []);
});

test("an actionable slice published by issue-decompose passes the implementation pre-gate", () => {
  // Contract with issue-decompose: a ready slice is labelled with the
  // configured ready-for-agent labels, published as a native sub-issue of the
  // still-open parent, and has no native blocker. That issue must be
  // implementable; the two workflows were previously incompatible.
  const slice: ProposedSlice = {
    id: "search-ranking",
    title: "Rank Search results against the rubric",
    objective: "Return results ordered by the documented rubric.",
    scope: ["Search ranking"],
    exclusions: ["Search indexing"],
    acceptanceCriteria: ["Results are ordered by rubric score"],
    requirementsCovered: ["C1"],
    constraints: ["Reuse the existing scorer"],
    verification: ["Remote CI covers the ranking behavior"],
    dependencies: [],
    existingBlockers: [],
    humanAuthorization: [],
    externalBlockers: [],
    affectedAreas: ["src/search"],
    changesSharedInterface: false,
    specStatus: "ready",
    needsInfoReason: "",
    reuseIssue: null,
  };
  const plan: ProposedPlan = {
    summary: "Two independent slices",
    criteria: [{ id: "C1", text: "Results are ordered by the rubric" }],
    coverage: [
      {
        criterionId: "C1",
        obligationId: "results-ordered",
        obligation: "Results are ordered by the rubric",
        kind: "positive",
        status: "assigned",
        sliceId: slice.id,
        acceptanceCriterion: "Results are ordered by rubric score",
        evidence: [],
      },
    ],
    slices: [slice],
    unresolvedRequirements: [],
    confidence: "high",
    notes: "Slices are independent.",
  };
  assert.deepEqual(classifySlices(plan).actionable.map((entry) => entry.id), [slice.id]);

  const gate = deterministicEligibility({
    labels: labelsForSlice(slice),
    state: "OPEN",
    openBlockedBy: [],
    openChildren: [],
    parentNumber: 143,
    parentState: "OPEN",
    activeImplementation: [],
    openPullRequests: [],
    ownsPullRequest: false,
  });
  assert.equal(gate.eligible, true, gate.reasons.join("; "));
});

test("a deleted remote branch is not mistaken for an advanced one", async () => {
  const { repo, head } = await tempRepo();
  execFileSync("git", ["checkout", "-q", "-b", "t3/issue-9"], { cwd: repo });
  execFileSync("git", ["push", "-q", "origin", "t3/issue-9"], { cwd: repo });
  execFileSync("git", ["checkout", "-q", "main"], { cwd: repo });
  const worktree = await mkdtemp(join(tmpdir(), "issue-implement-wt-"));
  execFileSync("git", ["worktree", "add", "-q", worktree, "t3/issue-9"], { cwd: repo });

  // Delete the branch remotely, then re-create the tracking ref locally. A
  // stale origin/<branch> must never be the authority for "did it advance?".
  execFileSync("git", ["push", "-q", "origin", "--delete", "t3/issue-9"], { cwd: repo });
  execFileSync("git", ["update-ref", "refs/remotes/origin/t3/issue-9", head], { cwd: repo });
  assert.equal(
    execFileSync("git", ["rev-parse", "origin/t3/issue-9"], { cwd: repo, encoding: "utf8" }).trim(),
    head,
    "precondition: a stale tracking ref points at an unrelated commit",
  );

  await writeFile(join(worktree, "fix.txt"), "fix\n");
  const result = await commitAndPush({
    worktree,
    mainPath: repo,
    branch: "t3/issue-9",
    expectedHead: head,
    message: "test",
    marker: "Issue-Implement: run/red:auth/1",
  });
  assert.equal(result.ok, true, result.detail);
});

test("a genuinely advanced remote branch still blocks the push", async () => {
  const { repo, head } = await tempRepo();
  execFileSync("git", ["checkout", "-q", "-b", "t3/issue-10"], { cwd: repo });
  execFileSync("git", ["push", "-q", "origin", "t3/issue-10"], { cwd: repo });
  execFileSync("git", ["checkout", "-q", "main"], { cwd: repo });
  const worktree = await mkdtemp(join(tmpdir(), "issue-implement-wt-"));
  execFileSync("git", ["worktree", "add", "-q", worktree, "t3/issue-10"], { cwd: repo });

  // Another writer advances the same branch: this is what a concurrent
  // implementation of the same issue looks like to this one.
  const tree = execFileSync("git", ["rev-parse", `${head}^{tree}`], { cwd: repo, encoding: "utf8" }).trim();
  const other = execFileSync("git", ["commit-tree", tree, "-p", head, "-m", "other writer"], {
    cwd: repo,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_COMMITTER_NAME: "Other",
      GIT_COMMITTER_EMAIL: "other@example.com",
      GIT_AUTHOR_NAME: "Other",
      GIT_AUTHOR_EMAIL: "other@example.com",
    },
  }).trim();
  execFileSync("git", ["push", "-q", "origin", `${other}:refs/heads/t3/issue-10`], { cwd: repo });

  await writeFile(join(worktree, "fix.txt"), "fix\n");
  const result = await commitAndPush({
    worktree,
    mainPath: repo,
    branch: "t3/issue-10",
    expectedHead: head,
    message: "test",
    marker: "Issue-Implement: run/red:auth/2",
  });
  assert.equal(result.ok, false);
  assert.match(result.detail, /remote branch advanced/);
});

test("GitHub Actions log prefixes do not hide executed TAP tests", () => {
  // Real GitHub Actions `--log-failed` output prefixes every line with
  // job/step/timestamp, which used to hide `not ok` from the test parser and
  // made a genuinely failing behavioral test look undiscovered.
  const log = [
    "test\tRun npm test\t2026-12-01T16:12:10.5602228Z ok 1 - returns a slug",
    "test\tRun npm test\t2026-12-01T16:12:10.5670141Z not ok 2 - throws a TypeError when the title is a number",
  ].join("\n");
  const parsed = extractTests("test", log);
  assert.equal(parsed.complete, true);
  assert.deepEqual(
    parsed.tests.map((test) => test.status),
    ["pass", "fail"],
  );
  assert.ok(parsed.tests.some((test) => test.name === "throws a TypeError when the title is a number"));
});

test("the merge gate blocks an implementation PR that is not ready", () => {
  // pr-prepare and pr-merge both run mergeBlockers; a marked but incomplete PR
  // must be ineligible even when every other fact says ready.
  for (const phase of ["red", "implementation", "verifying", "incomplete"]) {
    const blockers = mergeBlockers({
      ...baseMergeFacts,
      implementationPhase: phase,
    });
    assert.ok(
      blockers.includes(`implementation-incomplete:${phase}`),
      `phase ${phase} must block delivery`,
    );
  }
  assert.deepEqual(mergeBlockers({ ...baseMergeFacts, implementationPhase: "ready" }), []);
  assert.deepEqual(mergeBlockers(baseMergeFacts), [], "an unmarked PR keeps the previous behavior");
});

// ---------------------------------------------------------------------------
// Resumed evidence: recorded commits must exist on the branch.
// ---------------------------------------------------------------------------

test("verified group state is discarded when its commits are absent from the branch", () => {
  // Observed in live run 8ae307b2: the worktree was recreated from base while
  // the state still said two groups were verified, so final verification ran
  // against a branch that did not contain them and remediation rewrote the
  // whole implementation as one non-TDD commit.
  const groups = [
    { id: "reject-non-string", status: "verified", redHead: "d7328d1", greenHead: "5b6cf06" },
    { id: "preserve-slug", status: "already-passing", redHead: "ca786a3", greenHead: "ca786a3" },
  ];
  const all = missingGroupEvidence({
    groups,
    presentHeads: ["d7328d1", "5b6cf06", "ca786a3"],
  });
  assert.deepEqual(all.staleGroups, []);
  assert.deepEqual(all.missing, []);

  const recreatedWorktree = missingGroupEvidence({ groups, presentHeads: [] });
  assert.deepEqual(recreatedWorktree.staleGroups.sort(), ["preserve-slug", "reject-non-string"]);
  assert.equal(
    recreatedWorktree.missing.length,
    4,
    "each group reports every recorded head it lost: two for the tracer group, two for the already-passing one",
  );

  const partiallyPresent = missingGroupEvidence({ groups, presentHeads: ["d7328d1", "5b6cf06"] });
  assert.deepEqual(partiallyPresent.staleGroups, ["preserve-slug"]);
});

test("a group marked verified without any recorded commit cannot be trusted", () => {
  const report = missingGroupEvidence({
    groups: [{ id: "ghost", status: "verified", redHead: null, greenHead: null }],
    presentHeads: ["abc"],
  });
  assert.deepEqual(report.staleGroups, ["ghost"]);
  assert.ok(report.missing.includes("ghost:no-recorded-head"));
});

test("pending and failed groups are never treated as stale evidence", () => {
  const report = missingGroupEvidence({
    groups: [
      { id: "a", status: "pending", redHead: null, greenHead: null },
      { id: "b", status: "failed", redHead: "x", greenHead: null },
    ],
    presentHeads: [],
  });
  assert.deepEqual(report.staleGroups, []);
});

test("a resumed group with no test baseline cannot be silently verified", () => {
  // A resumed run may reach GREEN without the RED observation in memory. If the
  // implementation then touches a test file the RED stage recorded, the workflow
  // cannot prove the tests survived, so it must not treat silence as integrity.
  const report = testIntegritySignals({
    redTests: [],
    greenTests: [],
    redTestsComplete: false,
    greenTestsComplete: false,
    changedTestFiles: ["tests/auth.test.ts"],
    redTestFiles: ["tests/auth.test.ts"],
    documentedReason: null,
  });
  assert.equal(report.blocking, true);
  assert.ok(report.signals.includes("test-baseline-lost:tests/auth.test.ts"));
});

test("a resumed group that leaves its recorded tests untouched is not blocked", () => {
  const report = testIntegritySignals({
    redTests: [],
    greenTests: [],
    redTestsComplete: false,
    greenTestsComplete: false,
    changedTestFiles: ["src/auth.ts"],
    redTestFiles: ["tests/auth.test.ts"],
    documentedReason: null,
  });
  assert.equal(report.blocking, false);
  assert.deepEqual(report.signals, []);
});

test("a documented reason still permits an intentional rewrite of a recorded test file", () => {
  const report = testIntegritySignals({
    redTests: [],
    greenTests: [],
    redTestsComplete: false,
    greenTestsComplete: false,
    changedTestFiles: ["tests/auth.test.ts"],
    redTestFiles: ["tests/auth.test.ts"],
    documentedReason: "The RED test asserted an internal helper that the accepted design removes.",
  });
  assert.equal(report.blocking, false);
  assert.ok(report.signals.includes("test-baseline-lost:tests/auth.test.ts"));
});

test("the issue lease is the same key issue-decompose uses", () => {
  // Two definitions of this key could normalize the repository differently and
  // let two workflows believe they own the same issue.
  assert.equal(issueLeaseKey("owner/repo", 42), decomposerIssueLeaseKey("owner/repo", 42));
  assert.equal(issueLeaseKey("Owner/Repo.git", 42), "issue/owner/repo#42/lease");
  assert.equal(issueLeaseKey("Owner/Repo.git", 42), decomposerIssueLeaseKey("owner/repo", 42));
});

// ---------------------------------------------------------------------------
// Semantic test integrity: identity checks are not enough.
// ---------------------------------------------------------------------------

function testChange(overrides: Partial<TestChangeReview> = {}): TestChangeReview {
  return {
    test: "tests/auth.test.ts :: rejects expired tokens",
    change: "strengthened",
    stillFailsOnDefect: true,
    assertionPreserved: true,
    mocksBehavior: false,
    expectedValueValid: true,
    justification: "",
    evidence: ["tests/auth.test.ts:18-23"],
    ...overrides,
  };
}

const semanticCriteria: Criterion[] = [
  { id: "C1", text: "An expired token is rejected with 401", basis: "extracted" },
];

function semanticVerification(overrides: Partial<FinalVerification> = {}): FinalVerification {
  return {
    criteria: [
      {
        id: "C1",
        requirement: "An expired token is rejected with 401",
        status: "verified",
        evidence: ["src/auth.ts:12"],
        note: "",
      },
    ],
    negativeRequirements: [],
    documentation: { required: false, updated: true, note: "" },
    weakenedBehaviour: [],
    requirementChanges: [],
    testChanges: [],
    incomplete: [],
    testsAdded: [],
    note: "",
    ...overrides,
  };
}

test("an assertion deleted while the test name stays is rejected", () => {
  // Same test identity, no assertion left: identity-based checks pass, so this
  // has to be caught semantically.
  const verdict = coverageVerdict({
    criteria: semanticCriteria,
    verification: semanticVerification({
      testChanges: [testChange({ change: "weakened", assertionPreserved: false })],
    }),
    ciReused: false,
  });
  assert.equal(verdict.complete, false);
  assert.ok(verdict.blockers.some((blocker) => blocker.startsWith("test-semantics-weakened:")));
});

test("a specific assertion replaced by a weaker one is rejected", () => {
  const verdict = coverageVerdict({
    criteria: semanticCriteria,
    verification: semanticVerification({
      testChanges: [
        testChange({
          change: "replaced",
          assertionPreserved: false,
          stillFailsOnDefect: false,
          justification: "loosened the check",
        }),
      ],
    }),
    ciReused: false,
  });
  assert.equal(verdict.complete, false);
  assert.ok(verdict.blockers.some((blocker) => blocker.startsWith("test-semantics-weakened:")));
});

test("an expected value changed to match incorrect behavior is rejected", () => {
  const verdict = coverageVerdict({
    criteria: semanticCriteria,
    verification: semanticVerification({
      testChanges: [testChange({ expectedValueValid: false })],
    }),
    ciReused: false,
  });
  assert.equal(verdict.complete, false);
  assert.ok(verdict.blockers.some((blocker) => blocker.startsWith("test-semantics-weakened:")));
});

test("mocking away the behavior under test is rejected", () => {
  const verdict = coverageVerdict({
    criteria: semanticCriteria,
    verification: semanticVerification({
      testChanges: [testChange({ mocksBehavior: true })],
    }),
    ciReused: false,
  });
  assert.equal(verdict.complete, false);
  assert.ok(verdict.blockers.some((blocker) => blocker.startsWith("test-semantics-weakened:")));
});

test("a test that would still pass with the behavior broken proves nothing", () => {
  const verdict = coverageVerdict({
    criteria: semanticCriteria,
    verification: semanticVerification({
      testChanges: [testChange({ stillFailsOnDefect: false })],
    }),
    ciReused: false,
  });
  assert.equal(verdict.complete, false);
});

test("a legitimate correction is allowed only with a written justification", () => {
  const justified = coverageVerdict({
    criteria: semanticCriteria,
    verification: semanticVerification({
      testChanges: [
        testChange({
          change: "replaced",
          justification: "The old assertion checked an internal helper removed by the accepted design.",
        }),
      ],
    }),
    ciReused: false,
  });
  assert.equal(justified.complete, true, justified.blockers.join("; "));

  const unjustified = coverageVerdict({
    criteria: semanticCriteria,
    verification: semanticVerification({
      testChanges: [testChange({ change: "weakened", justification: "" })],
    }),
    ciReused: false,
  });
  assert.equal(unjustified.complete, false);
  assert.ok(unjustified.blockers.some((blocker) => blocker.startsWith("test-change-unjustified:")));
});

test("a sound, strengthened test does not block readiness", () => {
  const verdict = coverageVerdict({
    criteria: semanticCriteria,
    verification: semanticVerification({
      testChanges: [testChange({ change: "strengthened" }), testChange({ change: "added", test: "tests/b.test.ts" })],
    }),
    ciReused: true,
  });
  assert.equal(verdict.complete, true, verdict.blockers.join("; "));
});

// ---------------------------------------------------------------------------
// Static wiring guard.
// ---------------------------------------------------------------------------

test("every plan-core helper the definition calls is actually imported", async () => {
  // A missing import is invisible to `node --test` on the helpers and only
  // fails when the workflow reaches that branch at runtime. `validateReplan`
  // was called but never imported and paused a live run on the replan path,
  // which no earlier execution had reached.
  const { readFile } = await import("node:fs/promises");
  const core = await readFile(
    new URL("../workflows/issue-implement/plan-core.ts", import.meta.url),
    "utf8",
  );
  const definition = await readFile(
    new URL("../workflows/issue-implement/definition.ts", import.meta.url),
    "utf8",
  );
  const exported = [...core.matchAll(/^export (?:async )?function ([A-Za-z0-9_]+)/gm)].map(
    (match) => match[1],
  );
  assert.ok(exported.length > 10, `expected to find plan-core exports, found ${exported.length}`);

  const imported = new Set(
    [...definition.matchAll(/^\s{2}([A-Za-z0-9_]+),$/gm)].map((match) => match[1]),
  );
  const missing = exported.filter(
    (name) => new RegExp(`\\b${name}\\s*\\(`).test(definition) && !imported.has(name),
  );
  assert.deepEqual(missing, [], `definition.ts calls plan-core helpers it does not import: ${missing.join(", ")}`);
});

// ---------------------------------------------------------------------------
// Setup failures are not behavioral RED evidence.
// ---------------------------------------------------------------------------

test("a test that failed before its assertion ran is not RED evidence", () => {
  // Observed live in run 65c688ef: the first RED commit failed with
  // "Cannot find module .../src/permalink.js". The test never reached its
  // assertion, so the step proved nothing about the behavior — but it was
  // recorded as expected-failure because the test identity was present and
  // failing.
  const red = assessRed({
    observation: observation({
      head: "a1",
      state: "failing",
      tests: [testRecord("builds a permalink", "fail")],
      testsComplete: true,
      failures: [
        {
          check: "test",
          kind: "test",
          signature: "error: \"cannot find module '/x/src/permalink.js' imported from /x/tests/permalink.test.js\"",
          message: "error: \"Cannot find module '/x/src/permalink.js' imported from /x/tests/permalink.test.js\"",
        },
      ],
    }),
    expectedTest: "builds a permalink",
    expectedFailure: "expected posts/2026/12/hello-world",
  });
  assert.notEqual(red.verdict, "expected-failure");
  assert.equal(red.verdict, "invalid");
});

test("a real assertion failure is still valid RED evidence", () => {
  // The same run's second and third groups failed on their own assertions.
  const red = assessRed({
    observation: observation({
      head: "a1",
      state: "failing",
      tests: [testRecord("rejects a missing publishedAt", "fail")],
      testsComplete: true,
      failures: [
        {
          check: "test",
          kind: "test",
          signature: "error: 'missing expected exception: permalinkfor should reject a missing or unparsable publishedat with a typeerror'",
          message: "error: 'Missing expected exception: permalinkFor should reject a missing or unparsable publishedAt with a TypeError'",
        },
      ],
    }),
    expectedTest: "rejects a missing publishedAt",
    expectedFailure: "expected a TypeError",
  });
  assert.equal(red.verdict, "expected-failure");
});

test("setup failures are classified without hiding assertion failures", () => {
  for (const text of [
    "error: \"Cannot find module '/x/src/permalink.js'\"",
    "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'left-pad'",
    "SyntaxError: Unexpected token '}'",
    "does not provide an export named 'permalinkFor'",
  ]) {
    assert.equal(looksLikeSetupFailure(text), true, text);
  }
  for (const text of [
    "error: 'Missing expected exception: permalinkFor should reject a bad date'",
    "AssertionError: expected 'posts/2026/12/x' to equal 'posts/2026/11/x'",
    "error: 'permalinkFor should validate the title before doing any slug work'",
  ]) {
    assert.equal(looksLikeSetupFailure(text), false, text);
  }
});
