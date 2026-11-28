import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DEFAULT_LABELS,
  assessmentFresh,
  buildIssueBody,
  classifySlices,
  decompositionGuard,
  dependencyOrder,
  labelsForSlice,
  leaseDecision,
  markerFor,
  parseMarker,
  planPublication,
  publicationOutcome,
  validateDecomposition,
  type ExistingChild,
  type ProposedPlan,
  type ProposedSlice,
} from "../workflows/issue-decompose/decompose-core.ts";

const criteria = [
  { id: "C1", text: "The capability row says reale and the fake caption is gone." },
  { id: "C2", text: "A CI-runnable proof shows persisted state across contexts." },
  { id: "C3", text: "No registration is opened and no local Docker is required." },
];

function slice(overrides: Partial<ProposedSlice> = {}): ProposedSlice {
  return {
    id: "slice-a",
    title: "Deliver the first vertical path",
    objective: "A user can complete one meaningful flow end to end.",
    scope: ["the flow"],
    exclusions: ["unrelated surfaces"],
    acceptanceCriteria: ["The flow works end to end."],
    requirementsCovered: ["C1"],
    constraints: ["Preserve ADR-0001."],
    verification: ["A new automated check fails before and passes after."],
    dependencies: [],
    existingBlockers: [],
    humanAuthorization: [],
    externalBlockers: [],
    affectedAreas: ["settings"],
    changesSharedInterface: false,
    specStatus: "ready",
    needsInfoReason: "",
    reuseIssue: null,
    ...overrides,
  };
}

function plan(overrides: Partial<ProposedPlan> = {}): ProposedPlan {
  return {
    summary: "Two vertical slices.",
    criteria,
    slices: [
      slice({ id: "slice-a", title: "First flow", requirementsCovered: ["C1"] }),
      slice({
        id: "slice-b",
        title: "Second flow",
        requirementsCovered: ["C2", "C3"],
        dependencies: ["slice-a"],
      }),
    ],
    unresolvedRequirements: [],
    confidence: "high",
    notes: "",
    ...overrides,
  };
}

function validate(candidate: ProposedPlan, extra: Record<string, any> = {}) {
  return validateDecomposition(candidate, {
    parent: 100,
    criteria,
    criteriaBasis: "extracted",
    existingChildren: [],
    knownIssues: [],
    maxSlices: 8,
    minSlices: 2,
    ...extra,
  });
}

// ---------------------------------------------------------------------------
// Requirement coverage.
// ---------------------------------------------------------------------------

test("every original criterion must be covered or explicitly unresolved", () => {
  const candidate = plan({
    slices: [slice({ requirementsCovered: ["C1"] })],
  });
  const report = validate(candidate);
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((error) => /Criterion C2 is neither covered/.test(error)));
  assert.ok(report.errors.some((error) => /Criterion C3 is neither covered/.test(error)));
  assert.deepEqual(report.uncovered.sort(), ["C2", "C3"]);

  const resolved = plan({
    slices: [
      slice({ id: "slice-a", title: "First flow", requirementsCovered: ["C1"] }),
      slice({ id: "slice-b", title: "Second flow", requirementsCovered: ["C1"] }),
    ],
    unresolvedRequirements: [
      { criterionId: "C2", reason: "the measurement needs a credential the team has not issued" },
      { criterionId: "C3", reason: "the product decision is open" },
    ],
  });
  assert.equal(validate(resolved).ok, true);
});

test("coverage is keyed by authoritative ids, not the plan's restatement", () => {
  // The plan may echo or reword criteria; only coverage ids are authoritative.
  const reworded = plan({
    criteria: [{ id: "C1", text: "A proof" }],
    slices: [
      slice({ id: "slice-a", title: "First flow", requirementsCovered: ["C1"] }),
      slice({ id: "slice-b", title: "Second flow", requirementsCovered: ["C2", "C3"] }),
    ],
  });
  assert.equal(validate(reworded).ok, true);

  const dropped = plan({
    slices: [
      slice({ id: "slice-a", title: "First flow", requirementsCovered: ["C1"] }),
      slice({ id: "slice-b", title: "Second flow", requirementsCovered: ["C2"] }),
    ],
  });
  assert.ok(validate(dropped).errors.some((error) => /Criterion C3 is neither covered/.test(error)));
});

test("agent-derived criteria become the coverage key when extraction is insufficient", () => {
  const derived = [
    { id: "C1", text: "One derived requirement." },
    { id: "C2", text: "Another derived requirement." },
  ];
  const candidate = plan({
    criteria: derived,
    slices: [
      slice({ id: "slice-a", title: "First flow", requirementsCovered: ["C1"] }),
      slice({ id: "slice-b", title: "Second flow", requirementsCovered: ["C2"] }),
    ],
  });
  const report = validateDecomposition(candidate, {
    parent: 100,
    criteria: derived,
    criteriaBasis: "agent",
    existingChildren: [],
    knownIssues: [],
    maxSlices: 8,
    minSlices: 2,
  });
  assert.equal(report.ok, true);
});

test("unknown criterion ids and fully unresolved plans are rejected", () => {
  const unknown = plan({
    slices: [slice({ requirementsCovered: ["C1", "C9"] })],
  });
  assert.ok(validate(unknown).errors.some((error) => /unknown criterion "C9"/.test(error)));

  const allUnresolved = plan({
    slices: [slice({ requirementsCovered: [] })],
    unresolvedRequirements: criteria.map((criterion) => ({ criterionId: criterion.id, reason: "open" })),
  });
  assert.ok(validate(allUnresolved).errors.some((error) => /Every original criterion is unresolved/.test(error)));
});

test("a criterion covered twice is a warning, not a failure", () => {
  const shared = plan({
    slices: [
      slice({ id: "slice-a", requirementsCovered: ["C1", "C2"] }),
      slice({ id: "slice-b", title: "Second", requirementsCovered: ["C2", "C3"] }),
    ],
  });
  const report = validate(shared);
  assert.equal(report.ok, true);
  assert.ok(report.warnings.some((warning) => /C2 is covered by 2 slices/.test(warning)));
});

test("a prefactor is allowed only when covered work depends on it", () => {
  const withPrefactor = plan({
    slices: [
      slice({ id: "prefactor", title: "Enable the vertical path", requirementsCovered: [] }),
      slice({
        id: "delivery",
        title: "Deliver the path",
        requirementsCovered: ["C1", "C2", "C3"],
        dependencies: ["prefactor"],
      }),
    ],
  });
  const report = validate(withPrefactor);
  assert.equal(report.ok, true);
  assert.ok(report.warnings.some((warning) => /enabling prefactor/.test(warning)));

  const orphan = plan({
    slices: [
      slice({ id: "prefactor", title: "Enable the vertical path", requirementsCovered: [] }),
      slice({ id: "delivery", title: "Deliver the path", requirementsCovered: ["C1", "C2", "C3"] }),
    ],
  });
  assert.ok(validate(orphan).errors.some((error) => /neither mapped/.test(error)));
});

// ---------------------------------------------------------------------------
// Dependency graph.
// ---------------------------------------------------------------------------

test("unknown, self and duplicate dependencies are rejected", () => {
  const unknown = plan({
    slices: [
      slice({ id: "slice-a", requirementsCovered: ["C1"], dependencies: ["missing"] }),
      slice({ id: "slice-b", requirementsCovered: ["C2", "C3"], dependencies: [] }),
    ],
  });
  assert.ok(validate(unknown).errors.some((error) => /unknown slice "missing"/.test(error)));

  const self = plan({
    slices: [
      slice({ id: "slice-a", requirementsCovered: ["C1", "C2"], dependencies: ["slice-a"] }),
      slice({ id: "slice-b", requirementsCovered: ["C3"], dependencies: [] }),
    ],
  });
  assert.ok(validate(self).errors.some((error) => /depends on itself/.test(error)));

  const repeated = plan({
    slices: [
      slice({ id: "slice-a", requirementsCovered: ["C1"], dependencies: ["slice-b", "slice-b"] }),
      slice({ id: "slice-b", requirementsCovered: ["C2", "C3"], dependencies: [] }),
    ],
  });
  assert.ok(validate(repeated).errors.some((error) => /repeats a dependency/.test(error)));
});

test("cycles are detected and acyclic plans get a deterministic topological order", () => {
  const cycle = plan({
    slices: [
      slice({ id: "slice-a", requirementsCovered: ["C1"], dependencies: ["slice-b"] }),
      slice({ id: "slice-b", requirementsCovered: ["C2", "C3"], dependencies: ["slice-a"] }),
    ],
  });
  const cycleReport = validate(cycle);
  assert.equal(cycleReport.ok, false);
  assert.ok(cycleReport.errors.some((error) => /Dependency cycle/.test(error)));

  const { order, cycles } = dependencyOrder(plan().slices);
  assert.deepEqual(cycles, []);
  assert.deepEqual(order, ["slice-a", "slice-b"]);
});

test("independent slices cannot both change the same shared interface", () => {
  const conflicting = plan({
    slices: [
      slice({ id: "slice-a", title: "First flow", requirementsCovered: ["C1"], affectedAreas: ["session"], changesSharedInterface: true }),
      slice({ id: "slice-b", title: "Second flow", requirementsCovered: ["C2", "C3"], affectedAreas: ["session"], changesSharedInterface: true }),
    ],
  });
  assert.ok(validate(conflicting).errors.some((error) => /shared area session/.test(error)));

  const ordered = plan({
    slices: [
      slice({ id: "slice-a", title: "First flow", requirementsCovered: ["C1"], affectedAreas: ["session"], changesSharedInterface: true }),
      slice({
        id: "slice-b",
        title: "Second flow",
        requirementsCovered: ["C2", "C3"],
        affectedAreas: ["session"],
        changesSharedInterface: true,
        dependencies: ["slice-a"],
      }),
    ],
  });
  assert.equal(validate(ordered).ok, true);
});

// ---------------------------------------------------------------------------
// Existing sub-issues and duplicate prevention.
// ---------------------------------------------------------------------------

function child(overrides: Partial<ExistingChild> = {}): ExistingChild {
  return {
    number: 500,
    title: "First flow",
    state: "OPEN",
    url: "https://github.com/o/r/issues/500",
    marker: null,
    labels: [],
    ...overrides,
  };
}

test("an open sub-issue with the same title must be reused, not duplicated", () => {
  const candidate = plan();
  const report = validate(candidate, { existingChildren: [child({ title: "First flow", number: 500 })] });
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((error) => /duplicates open sub-issue #500/.test(error)));

  const reused = plan({
    slices: [
      slice({ id: "slice-a", title: "First flow", requirementsCovered: ["C1"], reuseIssue: 500 }),
      slice({ id: "slice-b", title: "Second flow", requirementsCovered: ["C2", "C3"], dependencies: ["slice-a"] }),
    ],
  });
  assert.equal(validate(reused, { existingChildren: [child({ title: "First flow", number: 500 })] }).ok, true);
});

test("closed work is never reused and unknown reuse targets are rejected", () => {
  const closed = plan({
    slices: [
      slice({ id: "slice-a", title: "First flow", requirementsCovered: ["C1"], reuseIssue: 500 }),
      slice({ id: "slice-b", title: "Second flow", requirementsCovered: ["C2", "C3"], dependencies: ["slice-a"] }),
    ],
  });
  const report = validate(closed, { existingChildren: [child({ number: 500, state: "CLOSED" })] });
  assert.ok(report.errors.some((error) => /reuses #500, which is CLOSED/.test(error)));

  const unknown = plan({
    slices: [
      slice({ id: "slice-a", requirementsCovered: ["C1"], reuseIssue: 999 }),
      slice({ id: "slice-b", title: "Second", requirementsCovered: ["C2", "C3"], dependencies: ["slice-a"] }),
    ],
  });
  assert.ok(validate(unknown).errors.some((error) => /not an existing sub-issue/.test(error)));
});

test("existing blockers must be known issues and not the parent", () => {
  const unknown = plan({
    slices: [
      slice({ id: "slice-a", requirementsCovered: ["C1"], existingBlockers: [777] }),
      slice({ id: "slice-b", requirementsCovered: ["C2", "C3"], dependencies: ["slice-a"] }),
    ],
  });
  assert.ok(validate(unknown).errors.some((error) => /#777, which is not a known/.test(error)));

  const parentBlocker = plan({
    slices: [
      slice({ id: "slice-a", requirementsCovered: ["C1"], existingBlockers: [100] }),
      slice({ id: "slice-b", requirementsCovered: ["C2", "C3"], dependencies: ["slice-a"] }),
    ],
  });
  assert.ok(validate(parentBlocker).errors.some((error) => /lists the parent #100/.test(error)));

  const known = plan({
    slices: [
      slice({ id: "slice-a", title: "First flow", requirementsCovered: ["C1"], existingBlockers: [28] }),
      slice({ id: "slice-b", title: "Second flow", requirementsCovered: ["C2", "C3"], dependencies: ["slice-a"] }),
    ],
  });
  assert.equal(validate(known, { knownIssues: [28] }).ok, true);
});

// ---------------------------------------------------------------------------
// Partially blocked decomposition.
// ---------------------------------------------------------------------------

test("partially blocked work stays visible instead of being presented as actionable", () => {
  const partiallyBlocked = plan({
    slices: [
      slice({ id: "slice-a", requirementsCovered: ["C1"] }),
      slice({
        id: "slice-b",
        title: "External branch",
        requirementsCovered: ["C2"],
        dependencies: ["slice-a"],
        existingBlockers: [28],
        externalBlockers: ["#28 legal review"],
      }),
      slice({
        id: "slice-c",
        title: "Operator measurement",
        requirementsCovered: ["C3"],
        specStatus: "human-only",
        humanAuthorization: ["owner approves live spend"],
      }),
    ],
  });
  const report = validate(partiallyBlocked, { knownIssues: [28] });
  assert.equal(report.ok, true);
  const classified = classifySlices(partiallyBlocked);
  assert.deepEqual(classified.actionable.map((entry) => entry.id), ["slice-a"]);
  assert.deepEqual(classified.blocked.map((entry) => entry.id), ["slice-b"]);
  assert.deepEqual(classified.humanOnly.map((entry) => entry.id), ["slice-c"]);
  assert.ok(classified.blocked[0].reasons.includes("blocked-by:#28"));
  assert.ok(classified.blocked[0].reasons.includes("blocked-by-slice:slice-a"));
});

// ---------------------------------------------------------------------------
// Label routing.
// ---------------------------------------------------------------------------

test("slice labels follow specification state, not dependency state", () => {
  assert.deepEqual(labelsForSlice(slice({ specStatus: "ready" })), ["ready-for-agent", "ready"]);
  assert.deepEqual(labelsForSlice(slice({ specStatus: "needs-info" })), ["needs-info"]);
  assert.deepEqual(labelsForSlice(slice({ specStatus: "human-only" })), ["ready-for-human"]);
  assert.deepEqual(
    labelsForSlice(slice({ specStatus: "ready" }), {
      ...DEFAULT_LABELS,
      readyForAgent: ["agent-ready"],
    }),
    ["agent-ready"],
  );
  // A ready slice blocked only by an earlier slice is still implementation-ready.
  assert.deepEqual(labelsForSlice(slice({ dependencies: ["slice-b"] })), ["ready-for-agent", "ready"]);
});

// ---------------------------------------------------------------------------
// Duplicate prevention and interrupted publication recovery.
// ---------------------------------------------------------------------------

test("publication plans only the missing slices and never duplicates markers", () => {
  const candidate = plan({
    slices: [
      slice({ id: "slice-a", requirementsCovered: ["C1"] }),
      slice({ id: "slice-b", title: "Second", requirementsCovered: ["C2"], dependencies: ["slice-a"] }),
      slice({ id: "slice-c", title: "Third", requirementsCovered: ["C3"], dependencies: ["slice-a"] }),
    ],
  });
  const existing = [
    child({ number: 501, title: "First flow", marker: markerFor(100, "slice-a") }),
    child({ number: 502, title: "Second", marker: markerFor(100, "slice-b") }),
  ];
  const planned = planPublication({
    parent: 100,
    plan: candidate,
    order: ["slice-a", "slice-b", "slice-c"],
    existingChildren: existing,
    capabilities: { subIssues: true, blockedBy: true },
  });
  assert.deepEqual(planned.errors, []);
  assert.equal(planned.creates, 1);
  assert.equal(planned.reuses, 2);
  assert.deepEqual(
    planned.operations.filter((operation) => operation.kind === "create").map((operation) => operation.sliceId),
    ["slice-c"],
  );
  assert.deepEqual(
    planned.operations.filter((operation) => operation.kind === "reuse").map((operation) => operation.sliceId).sort(),
    ["slice-a", "slice-b"],
  );
});

test("a completed publication replays without creating anything", () => {
  const candidate = plan();
  const existing = ["slice-a", "slice-b"].map((id, index) =>
    child({ number: 600 + index, marker: markerFor(100, id), title: id }),
  );
  const planned = planPublication({
    parent: 100,
    plan: candidate,
    order: ["slice-a", "slice-b"],
    existingChildren: existing,
    capabilities: { subIssues: true, blockedBy: true },
  });
  assert.equal(planned.creates, 0);
  assert.equal(planned.reuses, 2);
  assert.ok(planned.operations.every((operation) => operation.kind !== "create"));
});

test("publication refuses to reuse a closed marker and requires native sub-issues", () => {
  const candidate = plan();
  const closed = [
    child({ number: 700, marker: markerFor(100, "slice-a"), state: "CLOSED" }),
  ];
  const planned = planPublication({
    parent: 100,
    plan: candidate,
    order: ["slice-a", "slice-b"],
    existingChildren: closed,
    capabilities: { subIssues: true, blockedBy: true },
  });
  assert.ok(planned.errors.some((error) => /refusing to reuse closed work/.test(error)));

  const noSubIssues = planPublication({
    parent: 100,
    plan: candidate,
    order: ["slice-a", "slice-b"],
    existingChildren: [],
    capabilities: { subIssues: false, blockedBy: false },
  });
  assert.ok(noSubIssues.errors.some((error) => /native sub-issues are unavailable/.test(error)));
});

test("dependency edges are planned against slice ids and existing issues", () => {
  const candidate = plan({
    slices: [
      slice({ id: "slice-a", requirementsCovered: ["C1"], existingBlockers: [28] }),
      slice({ id: "slice-b", requirementsCovered: ["C2", "C3"], dependencies: ["slice-a"] }),
    ],
  });
  const planned = planPublication({
    parent: 100,
    plan: candidate,
    order: ["slice-a", "slice-b"],
    existingChildren: [],
    capabilities: { subIssues: true, blockedBy: true },
  });
  const blocks = planned.operations.filter((operation) => operation.kind === "block");
  assert.ok(blocks.some((operation: any) => operation.sliceId === "slice-a" && operation.blocker === "28"));
  assert.ok(blocks.some((operation: any) => operation.sliceId === "slice-b" && operation.blocker === "slice-a"));
});

// ---------------------------------------------------------------------------
// Freshness, guards and outcomes.
// ---------------------------------------------------------------------------

test("stale assessments are detected from the base SHA, issue revision and decisions", () => {
  const supplied = {
    baseSha: "abc123",
    issueRevision: "2026-01-01T00:00:00Z:ready",
    observed: { sources: [{ ref: "docs/adr/0001-x.md@abc123", kind: "adr", authority: "accepted" }] },
  };
  assert.equal(
    assessmentFresh(supplied, {
      baseSha: "abc123",
      issueRevision: "2026-01-01T00:00:00Z:ready",
      decisionPaths: ["docs/adr/0001-x.md"],
    }).fresh,
    true,
  );
  const staleBase = assessmentFresh(supplied, {
    baseSha: "def456",
    issueRevision: "2026-01-01T00:00:00Z:ready",
    decisionPaths: ["docs/adr/0001-x.md"],
  });
  assert.equal(staleBase.fresh, false);
  assert.match(staleBase.reasons.join(" "), /base SHA changed/);

  const staleRevision = assessmentFresh(supplied, {
    baseSha: "abc123",
    issueRevision: "2026-02-02T00:00:00Z:ready,blocked",
    decisionPaths: ["docs/adr/0001-x.md"],
  });
  assert.match(staleRevision.reasons.join(" "), /issue revision changed/);

  const missingDecision = assessmentFresh(supplied, {
    baseSha: "abc123",
    issueRevision: "2026-01-01T00:00:00Z:ready",
    decisionPaths: ["docs/adr/0002-y.md"],
  });
  assert.match(missingDecision.reasons.join(" "), /no longer exists/);

  assert.equal(assessmentFresh(null, { baseSha: "a", issueRevision: "b", decisionPaths: [] }).fresh, false);
});

test("wayfinder, rejected, closed, completed and non-recommended issues are not decomposed", () => {
  const base = {
    supplied: { outcome: "needs-decomposition", dimensions: { relevance: { status: "necessary" }, decomposition: { recommended: true } } },
    labels: ["ready"],
    state: "OPEN",
    decompositionRecommended: true,
  };
  assert.equal(decompositionGuard(base).allowed, true);
  assert.match(decompositionGuard({ ...base, labels: ["wayfinder:spec"] }).reason, /Wayfinder/);
  assert.match(decompositionGuard({ ...base, labels: ["wontfix"] }).reason, /Rejected/);
  assert.match(decompositionGuard({ ...base, state: "CLOSED" }).reason, /not open/);
  assert.match(decompositionGuard({ ...base, decompositionRecommended: false }).reason, /does not recommend/);
  assert.match(
    decompositionGuard({ ...base, supplied: { outcome: "already-implemented" } }).reason,
    /already implemented/,
  );
});

test("publication outcomes distinguish preview, success, partial and unnecessary decomposition", () => {
  assert.equal(
    publicationOutcome({ mode: "preview", hasPlan: true, validationOk: true, complete: false, created: 0, reused: 0 }),
    "preview",
  );
  assert.equal(
    publicationOutcome({ mode: "publish", hasPlan: true, validationOk: true, complete: true, created: 2, reused: 1 }),
    "decomposed",
  );
  assert.equal(
    publicationOutcome({ mode: "publish", hasPlan: true, validationOk: true, complete: true, created: 0, reused: 3 }),
    "already-decomposed",
  );
  assert.equal(
    publicationOutcome({ mode: "publish", hasPlan: true, validationOk: true, complete: false, created: 0, reused: 0 }),
    "inconclusive",
  );
  assert.equal(
    publicationOutcome({ mode: "publish", hasPlan: false, validationOk: false, complete: false, created: 0, reused: 0 }),
    "inconclusive",
  );
});

// ---------------------------------------------------------------------------
// Contract details.
// ---------------------------------------------------------------------------

test("the issue body keeps the marker, parent, criteria and blockers", () => {
  const body = buildIssueBody({
    parent: 143,
    parentTitle: "Search rubric",
    parentUrl: "https://github.com/o/r/issues/143",
    slice: slice({
      id: "slice-a",
      title: "First flow",
      requirementsCovered: ["C1", "C2"],
      existingBlockers: [28],
      externalBlockers: ["#28 TIA"],
    }),
    criteria,
    dependencies: [{ id: "slice-b", number: 501 }],
    existingBlockers: [28],
  });
  assert.equal(parseMarker(body)?.parent, 143);
  assert.equal(parseMarker(body)?.sliceId, "slice-a");
  assert.match(body, /#143 — Search rubric/);
  assert.match(body, /C1:/);
  assert.match(body, /C2:/);
  assert.match(body, /#501/);
  assert.match(body, /#28/);
  assert.match(body, /## Out of scope/);
  assert.doesNotMatch(body, /C3:/);
});

test("slice ids and titles are validated, and required fields cannot be empty", () => {
  const invalid = plan({
    slices: [
      slice({ id: "Slice A", requirementsCovered: ["C1"] }),
      slice({ id: "slice-b", title: " ", requirementsCovered: ["C2", "C3"], acceptanceCriteria: [], verification: [] }),
    ],
  });
  const report = validate(invalid);
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((error) => /not a lowercase slug/.test(error)));
  assert.ok(report.errors.some((error) => /has no title/.test(error)));
  assert.ok(report.errors.some((error) => /has no acceptance criteria/.test(error)));
  assert.ok(report.errors.some((error) => /has no expected verification/.test(error)));
});

test("the parent lease uses the shared issue key and expires into manual release", () => {
  assert.equal(leaseDecision(null, "run-1", 1000).decision, "acquired");
  assert.equal(leaseDecision({ runId: "run-1" } as any, "run-1", 1000).decision, "renew");
  assert.equal(
    leaseDecision(
      { runId: "run-2", leaseUntil: new Date(2000).toISOString() } as any,
      "run-1",
      1000,
    ).decision,
    "held",
  );
  assert.equal(
    leaseDecision(
      { runId: "run-2", leaseUntil: new Date(500).toISOString() } as any,
      "run-1",
      1000,
    ).decision,
    "expired-manual",
  );
});
