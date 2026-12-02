// Tests for `pr-review`.
//
// Two layers:
//   1. the pure decision surface in `workflows/pr-review/core.ts`, exercised
//      against the shared contract so an approval keeps the same meaning the
//      delivery gate revalidates;
//   2. a source-level guard that the definition actually resolves models in a
//      `models` step, starts the reviewer through `agentWithFallback`, derives
//      the outcome with `deriveReviewOutcome` and persists with `reviewKey`.
//      `node --test` never executes the definition, so without the guard a
//      broken wiring would only fail at runtime.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import {
  deriveReviewOutcome,
  recordApproval,
  reviewApprovalFromResult,
  reviewKey,
  reviewLatestKey,
  reviewValidity,
  sourceFingerprint,
  type ReviewFinding,
  type ReviewRequirement,
} from "../workflows/shared/review-contract.ts";
import { agentWithFallback } from "../workflows/models/agent.ts";
import {
  blockedForHeadChange,
  canPersist,
  doubtsFor,
  downgradeNotes,
  finalDecision,
  findingsFrom,
  inventedRequirementIds,
  issueRefsFrom,
  nextActionOf,
  requirementsFrom,
  requirementsFingerprintOf,
  summaryOf,
  suppliedCiUsable,
  toRecord,
  verdictsFrom,
} from "../workflows/pr-review/core.ts";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);

function snapshot(overrides: Record<string, unknown> = {}) {
  return {
    repository: "owner/repo",
    pullRequest: 41,
    head: HEAD,
    base: BASE,
    baseBranch: "main",
    issueRefs: [7],
    issueRevision: "7@2026-11-30T10:00:00Z",
    requirementsFingerprint: sourceFingerprint({ objective: "Reject non-string input.", acceptanceCriteria: [], issues: [7] }),
    reviewedAt: "2026-12-01T09:00:00Z",
    ...overrides,
  };
}

const verified: ReviewRequirement[] = [
  { id: "O1", requirement: "Reject non-string input.", status: "verified", evidence: ["tests/values.test.js::rejects non-string"], note: "" },
];

function reportedFinding(overrides: Record<string, unknown> = {}) {
  return {
    severity: "blocking",
    category: "behaviour",
    requirement: "Reject non-string input.",
    file: "src/values.js",
    line: 42,
    evidence: ["src/values.js:42 calls value.trim() before the type check"],
    defect: "A number reaches trim(), so the rejection is a TypeError instead of a validation error.",
    correction: "Check the type before touching the value and throw the documented validation error.",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Requirement derivation.
// ---------------------------------------------------------------------------

test("issue references merge closing references with the caller's list", () => {
  assert.deepEqual(issueRefsFrom({ closing: [7, 3], explicit: [3, 9] }), [3, 7, 9]);
  assert.deepEqual(issueRefsFrom({ closing: null, explicit: null }), []);
  assert.deepEqual(issueRefsFrom({ closing: ["7", 0, -2], explicit: [] }), [7]);
});

test("requirements are canonical, ordered and deduplicated", () => {
  const requirements = requirementsFrom({
    objective: "Support a permalink endpoint",
    acceptanceCriteria: ["Reject non-string input.", "  reject non-string input.  "],
    issues: [{ number: 7, criteria: ["Log the rejection", "Reject non-string input."] }],
  });
  assert.deepEqual(requirements.map((entry) => entry.id), ["O1", "C1", "C2"]);
  assert.deepEqual(requirements.map((entry) => entry.requirement), [
    "Support a permalink endpoint",
    "Reject non-string input.",
    "Log the rejection",
  ]);
  assert.equal(requirements[2].issue, 7);
});

test("a review with no stated requirement has no canonical requirement", () => {
  assert.deepEqual(requirementsFrom({}), []);
});

test("the requirements fingerprint is exactly what downstream can recompute", () => {
  const input = {
    objective: "Support a permalink endpoint",
    acceptanceCriteria: ["Reject non-string input.", "Log the rejection"],
    issueRefs: [7, 9],
  };
  assert.equal(
    requirementsFingerprintOf(input),
    sourceFingerprint({
      objective: input.objective,
      acceptanceCriteria: input.acceptanceCriteria,
      issues: input.issueRefs,
    }),
  );
  assert.equal(requirementsFingerprintOf({ ...input, issueRefs: [9, 7] }), requirementsFingerprintOf(input));
  assert.match(requirementsFingerprintOf(input), /^[0-9a-f]{32}$/);
  assert.notEqual(
    requirementsFingerprintOf({ ...input, acceptanceCriteria: ["Log the rejection"] }),
    requirementsFingerprintOf(input),
  );
  assert.notEqual(requirementsFingerprintOf({ ...input, issueRefs: [7, 9, 11] }), requirementsFingerprintOf(input));
});

// ---------------------------------------------------------------------------
// Findings and verdicts.
// ---------------------------------------------------------------------------

test("findings receive stable contract ids in report order", () => {
  const findings = findingsFrom([
    reportedFinding(),
    reportedFinding({ severity: "non-blocking", category: "documentation" }),
  ]);
  assert.deepEqual(findings.map((entry) => entry.id), ["F1", "F2"]);
  assert.equal(findings[0].severity, "blocking");
  assert.equal(findings[1].category, "documentation");
});

test("a blocking claim without an evidence trail is downgraded to inconclusive", () => {
  const reported = [reportedFinding({ evidence: [] })];
  const findings = findingsFrom(reported);
  assert.equal(findings[0].severity, "inconclusive");
  const notes = downgradeNotes(reported, findings);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /recorded as inconclusive/);

  const decision = deriveReviewOutcome({
    completed: true,
    findings,
    requirements: verified,
    ciPassing: true,
  });
  assert.equal(decision.outcome, "inconclusive", "an unsupported blocking claim must not block");
});

test("an unknown severity or category is not trusted", () => {
  const findings = findingsFrom([reportedFinding({ severity: "critical", category: "style" })]);
  assert.equal(findings[0].severity, "inconclusive");
  assert.equal(findings[0].category, "requirements");
});

test("a verdict for an id the payload never stated is reported, not accepted", () => {
  const canonical = requirementsFrom({ acceptanceCriteria: ["Reject non-string input."] });
  const invented = inventedRequirementIds(canonical, [
    { id: "C1", status: "verified" },
    { id: "C9", status: "verified" },
  ]);
  assert.deepEqual(invented, ["C9"]);
});

test("every canonical requirement gets a verdict and the payload text wins", () => {
  const canonical = requirementsFrom({ acceptanceCriteria: ["Reject non-string input.", "Log the rejection"] });
  const verdicts = verdictsFrom(canonical, [
    { id: "C1", status: "verified", evidence: ["tests/values.test.js"], note: "paraphrased" },
  ]);
  assert.equal(verdicts.length, 2);
  assert.equal(verdicts[0].requirement, "Reject non-string input.");
  assert.equal(verdicts[0].status, "verified");
  assert.equal(verdicts[1].status, "unverified");
  assert.match(verdicts[1].note, /no verdict/);
});

// ---------------------------------------------------------------------------
// Outcomes, with the shared contract deciding.
// ---------------------------------------------------------------------------

test("a complete review with verified requirements and green CI approves", () => {
  const decision = deriveReviewOutcome({
    completed: true,
    findings: findingsFrom([]),
    requirements: verdictsFrom(requirementsFrom({ objective: "Reject non-string input." }), [
      { id: "O1", status: "verified", evidence: ["tests/values.test.js::rejects non-string"], note: "" },
    ]),
    ciPassing: true,
    doubts: [],
  });
  assert.equal(decision.outcome, "approved");
  assert.deepEqual(decision.blockers, []);
});

test("a concrete blocking finding requires changes even though CI is green", () => {
  const findings = findingsFrom([reportedFinding()]);
  const decision = deriveReviewOutcome({ completed: true, findings, requirements: verified, ciPassing: true });
  assert.equal(decision.outcome, "changes-required");
  assert.ok(decision.blockers.includes("blocking:F1:behaviour"));
});

test("a non-blocking finding is recorded without blocking delivery", () => {
  const findings = findingsFrom([reportedFinding({ severity: "non-blocking", category: "documentation" })]);
  const decision = deriveReviewOutcome({ completed: true, findings, requirements: verified, ciPassing: true });
  assert.equal(decision.outcome, "approved");
});

test("an inconclusive concern never becomes an approval", () => {
  const findings = findingsFrom([reportedFinding({ severity: "inconclusive" })]);
  const decision = deriveReviewOutcome({ completed: true, findings, requirements: verified, ciPassing: true });
  assert.equal(decision.outcome, "inconclusive");
});

test("an incomplete review is never an approval", () => {
  const decision = deriveReviewOutcome({
    completed: false,
    findings: [],
    requirements: verified,
    ciPassing: true,
  });
  assert.equal(decision.outcome, "inconclusive");
  assert.ok(decision.blockers.includes("review-incomplete"));
});

test("an original requirement violation requires changes", () => {
  const requirements = verdictsFrom(requirementsFrom({ acceptanceCriteria: ["Reject non-string input."] }), [
    { id: "C1", status: "contradicted", evidence: ["tests/values.test.js::rejects non-string"], note: "" },
  ]);
  const decision = deriveReviewOutcome({ completed: true, findings: [], requirements, ciPassing: true });
  assert.equal(decision.outcome, "changes-required");
  assert.ok(decision.blockers.includes("requirement-contradicted:C1"));
});

test("a test-weakening finding is blocking and keeps its own category", () => {
  const findings = findingsFrom([
    reportedFinding({
      category: "test-weakening",
      file: "tests/values.test.js",
      requirement: "Reject non-string input.",
      evidence: ["tests/values.test.js::rejects non-string no longer asserts the error type"],
      defect: "The assertion was replaced by assert.ok(result), which passes for any outcome.",
    }),
  ]);
  assert.equal(findings[0].category, "test-weakening");
  const decision = deriveReviewOutcome({ completed: true, findings, requirements: verified, ciPassing: true });
  assert.equal(decision.outcome, "changes-required");
  assert.ok(decision.blockers.includes("blocking:F1:test-weakening"));
});

test("CI for a different head is a doubt and cannot approve", () => {
  const doubts = doubtsFor({ head: HEAD, ciHead: "c".repeat(40), ciPassing: true });
  assert.deepEqual(doubts, ["ci-evidence-not-for-the-reviewed-head"]);
  const decision = deriveReviewOutcome({
    completed: true,
    findings: [],
    requirements: verified,
    ciPassing: true,
    doubts,
  });
  assert.equal(decision.outcome, "inconclusive");
});

test("an obligation the review itself recorded prevents an approval", () => {
  const doubts = doubtsFor({
    head: HEAD,
    ciHead: HEAD,
    unresolvedObligations: ["no migration for the new column"],
  });
  assert.ok(doubts.includes("review-unresolved-obligations"));
  const decision = deriveReviewOutcome({
    completed: true,
    findings: [],
    requirements: verified,
    ciPassing: true,
    doubts,
  });
  assert.equal(decision.outcome, "inconclusive");
});

test("an unreadable issue or an invented requirement is a doubt", () => {
  const doubts = doubtsFor({
    head: HEAD,
    ciHead: HEAD,
    ciPassing: true,
    unreadableIssues: [7],
    inventedRequirements: ["C9"],
  });
  assert.deepEqual(doubts, ["issue-unreadable:7", "review-invented-requirement:C9"]);
});

// ---------------------------------------------------------------------------
// Exact-head validity, stale approval and the persisted record.
// ---------------------------------------------------------------------------

test("an unchanged snapshot is valid and reusable", () => {
  const record = toRecord({
    snapshot: snapshot(),
    outcome: "approved",
    completed: true,
    findings: [],
    requirements: verified,
    unresolvedObligations: [],
    ciPassing: true,
    summary: "ok",
  });
  assert.equal(reviewValidity(record, snapshot()).valid, true);
});

test("a head that moved during the review is blocked and never persisted", () => {
  const moved = blockedForHeadChange({ reviewedHead: HEAD, currentHead: "c".repeat(40) });
  assert.ok(moved);
  assert.equal(moved!.outcome, "blocked");
  assert.ok(moved!.blockers.includes("head-changed-during-review"));

  const persist = canPersist({ headMoved: true, snapshot: snapshot() });
  assert.equal(persist.persist, false);
  assert.ok(persist.reasons.includes("head-changed-during-review"));
});

test("an identical head is not a head change", () => {
  assert.equal(blockedForHeadChange({ reviewedHead: HEAD, currentHead: HEAD }), null);
});

test("a changed base or issue revision is inconclusive, never an approval", () => {
  const derived = { outcome: "approved" as const, blockers: [] };
  const baseChanged = finalDecision({
    derived,
    headChange: null,
    revalidated: true,
    validity: reviewValidity(snapshot(), snapshot({ base: "c".repeat(40) })),
    snapshot: snapshot(),
  });
  assert.equal(baseChanged.outcome, "inconclusive");
  assert.ok(baseChanged.blockers.includes("review-snapshot-base-changed"));
  // The record still describes the reviewed commit, so it is kept for history;
  // recordApproval refuses it for the changed base.
  assert.equal(baseChanged.persist, true);

  const revision = finalDecision({
    derived,
    headChange: null,
    revalidated: true,
    validity: reviewValidity(snapshot(), snapshot({ issueRevision: "7@2026-12-01T00:00:00Z" })),
    snapshot: snapshot(),
  });
  assert.equal(revision.outcome, "inconclusive");
  assert.ok(revision.blockers.includes("review-snapshot-issue-revision-changed"));
});

test("a stale snapshot keeps concrete blocking findings as changes-required", () => {
  const decision = finalDecision({
    derived: { outcome: "changes-required", blockers: ["blocking:F1:behaviour"] },
    headChange: null,
    revalidated: true,
    validity: reviewValidity(snapshot(), snapshot({ base: "c".repeat(40) })),
    snapshot: snapshot(),
  });
  assert.equal(decision.outcome, "changes-required");
  assert.ok(decision.blockers.includes("blocking:F1:behaviour"));
  assert.ok(decision.blockers.includes("review-snapshot-base-changed"));
});

test("a superseded snapshot keeps the evidence but never advances the index", () => {
  const decision = finalDecision({
    derived: { outcome: "approved", blockers: [] },
    headChange: null,
    revalidated: true,
    validity: reviewValidity(snapshot(), snapshot({ issueRefs: [7, 8] })),
    snapshot: snapshot(),
  });
  assert.equal(decision.outcome, "inconclusive");
  assert.equal(decision.persist, true);
  assert.equal(decision.index, false);
});

test("a failed revalidation blocks without persisting", () => {
  const decision = finalDecision({
    derived: { outcome: "approved", blockers: [] },
    headChange: null,
    revalidated: false,
    validity: { valid: false, reconciliation: "invalid", reasons: ["revalidation-failed:x"] },
    snapshot: snapshot(),
  });
  assert.equal(decision.outcome, "blocked");
  assert.equal(decision.persist, false);
  assert.deepEqual(decision.blockers, ["revalidation-failed"]);
});

test("an incomplete snapshot cannot approve", () => {
  const decision = finalDecision({
    derived: { outcome: "approved", blockers: [] },
    headChange: null,
    revalidated: true,
    validity: reviewValidity(snapshot({ base: "" }), snapshot({ base: "" })),
    snapshot: snapshot({ base: "", head: "" }),
  });
  assert.equal(decision.outcome, "blocked");
  assert.equal(decision.persist, false);
  assert.ok(decision.blockers.includes("review-snapshot-reviewed-head-missing"));
  assert.ok(decision.blockers.includes("review-snapshot-reviewed-base-missing"));
});

test("an exact snapshot keeps the derived outcome and may persist", () => {
  const decision = finalDecision({
    derived: { outcome: "changes-required", blockers: ["blocking:F1:behaviour"] },
    headChange: null,
    revalidated: true,
    validity: reviewValidity(snapshot(), snapshot()),
    snapshot: snapshot(),
  });
  assert.equal(decision.outcome, "changes-required");
  assert.equal(decision.persist, true);
  assert.equal(decision.index, true);
  assert.deepEqual(decision.blockers, ["blocking:F1:behaviour"]);
});

test("a moved head blocks even when the filter would have approved", () => {
  const decision = finalDecision({
    derived: { outcome: "approved", blockers: [] },
    headChange: blockedForHeadChange({ reviewedHead: HEAD, currentHead: "c".repeat(40) }),
    revalidated: true,
    validity: reviewValidity(snapshot(), snapshot()),
    snapshot: snapshot(),
  });
  assert.equal(decision.outcome, "blocked");
  // The record is stored under the reviewed head only: the index never moves to
  // it and the result can never be read as an approval.
  assert.equal(decision.persist, true);
  assert.equal(decision.index, false);
  assert.ok(decision.blockers.includes("head-changed-during-review"));
  assert.equal(reviewApprovalFromResult({ outcome: decision.outcome, snapshot: snapshot() }).approved, false);
});

test("a persisted approval validates only against its own snapshot", () => {
  const record = toRecord({
    snapshot: snapshot(),
    outcome: "approved",
    completed: true,
    findings: [],
    requirements: verified,
    unresolvedObligations: [],
    ciPassing: true,
    summary: "ok",
  });
  const fresh = recordApproval(record, snapshot());
  assert.equal(fresh.approved, true);

  const stale = recordApproval(record, snapshot({ head: "c".repeat(40) }));
  assert.equal(stale.approved, false);
  assert.ok(stale.blockers.includes("review-head-changed"));
});

test("a changed base, issue revision or issue set rejects the stale approval", () => {
  const record = toRecord({
    snapshot: snapshot(),
    outcome: "approved",
    completed: true,
    findings: [],
    requirements: verified,
    unresolvedObligations: [],
    ciPassing: true,
    summary: "ok",
  });
  const baseChanged = reviewValidity(record, snapshot({ base: "c".repeat(40) }));
  assert.equal(baseChanged.valid, false);
  assert.ok(baseChanged.reasons.includes("base-changed"));
  assert.equal(recordApproval(record, snapshot({ base: "c".repeat(40) })).approved, false);

  const revision = reviewValidity(record, snapshot({ issueRevision: "7@2026-12-01T00:00:00Z" }));
  assert.ok(revision.reasons.includes("issue-revision-changed"));
  assert.equal(recordApproval(record, snapshot({ issueRevision: "7@2026-12-01T00:00:00Z" })).approved, false);

  const refs = reviewValidity(record, snapshot({ issueRefs: [7, 8] }));
  assert.ok(refs.reasons.includes("issue-set-changed"));
});

test("the persisted record carries the full snapshot the delivery gate reads", () => {
  const record = toRecord({
    snapshot: snapshot(),
    outcome: "approved",
    completed: true,
    findings: [],
    requirements: verified,
    unresolvedObligations: [],
    ciPassing: true,
    summary: "ok",
  });
  assert.deepEqual(Object.keys(record).sort(), [
    "base",
    "baseBranch",
    "ciPassing",
    "completed",
    "findings",
    "head",
    "issueRefs",
    "issueRevision",
    "outcome",
    "pullRequest",
    "repository",
    "requirementsFingerprint",
    "reviewedAt",
    "summary",
    "unresolvedObligations",
    "verifiedRequirements",
  ]);
  assert.equal(record.findings.length, 0);

  const transport = {
    ...record,
    snapshot: record,
    approved: record.outcome === "approved",
    url: "https://github.com/owner/repo/pull/41",
    nextAction: nextActionOf(record.outcome),
  };
  const approval = reviewApprovalFromResult(transport);
  assert.equal(approval.approved, true);
  assert.equal(approval.snapshot?.head, HEAD);

  // The record alone is not a transport: the delivery gate needs the snapshot.
  assert.equal(reviewApprovalFromResult(record).approved, false);
});

test("a blocked result cannot be read back as an approval", () => {
  const approval = reviewApprovalFromResult({
    outcome: "blocked",
    approved: false,
    snapshot: snapshot(),
  });
  assert.equal(approval.approved, false);
  assert.ok(approval.blockers.includes("review-blocked"));
});

test("review keys and the latest index are the shared ones", () => {
  assert.equal(reviewKey("Owner/Repo.git", 41, HEAD), `pr-review/v1/owner/repo#41/reviews/${HEAD}`);
  assert.equal(reviewLatestKey("owner/repo", 41), "pr-review/v1/owner/repo#41/latest");
});

test("a supplied CI observation is reused only for the exact head", () => {
  assert.deepEqual(suppliedCiUsable({ supplied: null, head: HEAD }), { usable: false, reason: "not-supplied" });
  assert.equal(suppliedCiUsable({ supplied: { state: "passing", head: HEAD }, head: HEAD }).usable, true);
  assert.deepEqual(suppliedCiUsable({ supplied: { state: "passing", head: "c".repeat(40) }, head: HEAD }), {
    usable: false,
    reason: "supplied-head-mismatch",
  });
  assert.equal(suppliedCiUsable({ supplied: { state: "passing" }, head: HEAD }).usable, false);
  assert.equal(suppliedCiUsable({ supplied: { state: "green", head: HEAD }, head: HEAD }).usable, false);
});

test("a summary names the outcome, requirement coverage and CI state", () => {
  const summary = summaryOf({
    repository: "owner/repo",
    pullRequest: 41,
    head: HEAD,
    outcome: "approved",
    findings: [],
    requirements: verified,
    ciState: "passing",
  });
  assert.match(summary, /owner\/repo#41/);
  assert.match(summary, /approved/);
  assert.match(summary, /1\/1 original requirement/);
  assert.match(summary, /CI passing/);
});

test("every outcome names a concrete next action", () => {
  for (const outcome of ["approved", "changes-required", "inconclusive", "blocked"] as const) {
    assert.ok(nextActionOf(outcome).length > 20, outcome);
  }
});

// ---------------------------------------------------------------------------
// Availability fallback, without a live model.
// ---------------------------------------------------------------------------

function effect(value: unknown) {
  return { [Symbol.iterator]: function* () { return value; } };
}

function runAgentEffect(makeEffect: () => any) {
  const previous = (globalThis as any).Effect;
  (globalThis as any).Effect = { gen: (fn: any) => fn() };
  try {
    const input = makeEffect();
    let step = input.next();
    while (!step.done) step = input.next(step.value);
    return step.value;
  } finally {
    (globalThis as any).Effect = previous;
  }
}

const PRIMARY = { instanceId: "opencode", model: "example/primary-model" };

function harness(results: Array<{ outcome: "done" | "failed"; reason?: string; value?: unknown }>) {
  const calls: string[] = [];
  const agent = {
    try: (name: string) => {
      calls.push(name);
      return effect(results.shift());
    },
  };
  const input = {
    agent,
    name: "review",
    role: "review",
    model: { ...PRIMARY, fallbacks: [{ instanceId: "opencode", model: "example/fallback-model" }] },
    options: { project: "/tmp" },
  };
  return { calls, run: () => runAgentEffect(() => agentWithFallback(input)) };
}

test("an unavailable review model falls back once and records both attempts", () => {
  const probe = harness([
    { outcome: "failed", reason: "the agent's turn was cut short: failed" },
    { outcome: "done", value: { completed: true } },
  ]);
  const result = probe.run();
  assert.deepEqual(probe.calls, ["review", "review-fallback-1"]);
  assert.deepEqual(result.attempts.map((attempt: any) => attempt.used), [false, true]);
  assert.equal(result.model.model, "example/fallback-model");
});

test("an output-shape failure does not fall back", () => {
  const probe = harness([{ outcome: "failed", reason: "the agent's result did not fit: expected string" }]);
  const result = probe.run();
  assert.deepEqual(probe.calls, ["review"]);
  assert.equal(result.outcome, "failed");
});

test("an exhausted review model reports failure as data instead of throwing", () => {
  const probe = harness([
    { outcome: "failed", reason: "429 rate limit" },
    { outcome: "failed", reason: "429 rate limit" },
  ]);
  const result = probe.run();
  assert.equal(result.outcome, "failed");
  assert.equal(result.attempts.length, 2);
  // The workflow turns this into doubts, and doubtful evidence never approves.
  const decision = deriveReviewOutcome({
    completed: false,
    findings: [],
    requirements: verified,
    ciPassing: true,
    doubts: ["review-agent-failed"],
  });
  assert.notEqual(decision.outcome, "approved");
});

// ---------------------------------------------------------------------------
// Source-level guard.
// ---------------------------------------------------------------------------

const DEFINITION = new URL("../workflows/pr-review/definition.ts", import.meta.url);

test("the definition wires models, the fallback runner, the contract and the store", async () => {
  const source = await readFile(DEFINITION, "utf8");

  assert.match(source, /export const prReviewWorkflow = workflow\(/, "must export prReviewWorkflow");
  assert.match(source, /version:\s*1\b/, "must declare version 1");
  assert.match(source, /step\("models"/, "must resolve models in a journaled `models` step");
  assert.match(source, /resolveWorkflowModels\(\{\s*workflow:\s*"pr-review"/, "must resolve the pr-review roles");
  assert.match(source, /role:\s*"review"/, "must use the review role");
  assert.match(source, /agentWithFallback\(\{/, "must start the reviewer through the fallback runner");
  assert.match(source, /deriveReviewOutcome\(/, "must decide the outcome with the shared contract");
  assert.match(source, /reviewKey\(/, "must persist with the shared review key");
  assert.match(source, /reviewLatestKey\(/, "must write the latest index");
  assert.match(source, /reviewValidity\(/, "must revalidate the exact snapshot");
  assert.match(source, /requirementsFingerprintOf\(/, "must fingerprint the original requirements");
  assert.match(source, /issueRevisionOf\(/, "must record the issue revision");
  assert.match(source, /prDiff\(/, "must reuse the pr-delivery diff");
  assert.match(source, /extractRequirements\(/, "must reuse the issue-assess extraction");
  assert.match(source, /selectRelevantPaths\(/, "must reuse documentation selection");
  assert.match(source, /observe\(/, "must reuse the pr-delivery CI observation");
  assert.match(source, /interactionMode:\s*"plan"/, "the reviewer must run in plan mode");
  assert.match(source, /WORK READ-ONLY/, "the brief must state the read-only contract");
  assert.match(source, /store\.entry\(/, "must persist through the T3 store");
  assert.match(source, /return false|completed:\s*!agentFailed/, "an agent failure must not be complete");
});

test("the definition never hardcodes a provider or model and never mutates", async () => {
  const source = await readFile(DEFINITION, "utf8");
  assert.doesNotMatch(source, /\bmodel:\s*["'`][^"'`]*\/[^"'`]*["'`]/);
  assert.doesNotMatch(source, /\binstanceId:\s*["'`]/);
  assert.doesNotMatch(source, /gh\(\[\s*"(?:pr|issue)\s*",\s*"(?:merge|close|edit|review|comment|label)/);
  assert.doesNotMatch(source, /"(?:merge|squash|rebase)"\s*,\s*"--match-head-commit"/);
  assert.doesNotMatch(source, /from\s+["']effect["']/);
  assert.doesNotMatch(source, /\benum\s+[A-Z]/);
});

test("the definition uses each imported core helper", async () => {
  const source = await readFile(DEFINITION, "utf8");
  const core = await readFile(new URL("../workflows/pr-review/core.ts", import.meta.url), "utf8");
  const exported = [...core.matchAll(/^export function ([A-Za-z0-9_]+)/gm)].map((match) => match[1]);
  assert.ok(exported.length >= 12, `expected core exports, found ${exported.length}`);
  const missing = exported.filter(
    (name) => new RegExp(`\\b${name}\\s*\\(`).test(source) && !new RegExp(`^\\s+${name},$`, "m").test(source),
  );
  assert.deepEqual(missing, [], `definition.ts calls core helpers it does not import: ${missing.join(", ")}`);
});

test("exactly one definition object is registered from the definition module", async () => {
  const definition = await readFile(DEFINITION, "utf8");
  const entry = await readFile(new URL("../workflows/pr-review.ts", import.meta.url), "utf8");
  assert.equal((definition.match(/[^.\w]workflow\(/g) ?? []).length, 1);
  assert.doesNotMatch(entry, /workflow\(/, "the entry file only re-exports");
  assert.match(entry, /export \{ default, prReviewWorkflow \} from "\.\/pr-review\/definition\.ts"/);
});
