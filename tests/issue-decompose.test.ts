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
  publicationIntentId,
  publicationOutcome,
  publicationRecoveryDecision,
  validateDecomposition,
  type CoverageObligation,
  type ExistingChild,
  type ProposedPlan,
  type ProposedSlice,
} from "../workflows/issue-decompose/decompose-core-v2.ts";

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

function obligationParts(text: string): string[] {
  const parts = text
    .split(/;|\band\b|\s+e\s/i)
    .map((part) => part.trim())
    .filter((part) => part.split(/\s+/).length >= 2);
  return parts.length >= 2 ? parts : [text.trim()];
}

function obligationKind(text: string): CoverageObligation["kind"] {
  if (/\b(no|not|never|without|niente|non|senza)\b/i.test(text)) return "negative";
  if (/\b(proof|prove|evidence|verification|test|rubric|measure|signed|persistent)\b/i.test(text)) return "evidence";
  return "positive";
}

function defaultCoverage(
  slices: ProposedSlice[],
  source: Array<{ id: string; text: string }> = criteria,
): CoverageObligation[] {
  const rows: CoverageObligation[] = [];
  for (const criterion of source) {
    for (const target of slices.filter((candidate) => candidate.requirementsCovered.includes(criterion.id))) {
      for (const [index, obligation] of obligationParts(criterion.text).entries()) {
        rows.push({
          criterionId: criterion.id,
          obligationId: `${criterion.id}.${target.id}.${index + 1}`,
          obligation,
          kind: obligationKind(obligation),
          status: "assigned",
          sliceId: target.id,
          acceptanceCriterion: target.acceptanceCriteria[0] ?? "",
          evidence: [],
        });
      }
    }
  }
  return rows;
}

function plan(overrides: Partial<ProposedPlan> = {}): ProposedPlan {
  const sourceCriteria = overrides.criteria ?? criteria;
  const slices =
    overrides.slices ??
    [
      slice({ id: "slice-a", title: "First flow", requirementsCovered: ["C1"] }),
      slice({
        id: "slice-b",
        title: "Second flow",
        requirementsCovered: ["C2", "C3"],
        dependencies: ["slice-a"],
      }),
    ];
  const unresolved = overrides.unresolvedRequirements ?? [];
  const coverage = overrides.coverage ?? [
    ...defaultCoverage(slices, sourceCriteria),
    ...unresolved.flatMap((entry) => {
      const criterion = sourceCriteria.find((candidate) => candidate.id === entry.criterionId);
      if (!criterion) return [];
      return obligationParts(criterion.text).map((obligation, index) => ({
        criterionId: criterion.id,
        obligationId: `${criterion.id}.unresolved.${index + 1}`,
        obligation,
        kind: obligationKind(obligation),
        status: "unresolved" as const,
        sliceId: null,
        acceptanceCriterion: "",
        evidence: [],
      }));
    }),
  ];
  return {
    summary: "Two vertical slices.",
    criteria: sourceCriteria,
    coverage,
    slices,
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
  assert.ok(report.errors.some((error) => /Criterion C2 is neither assigned/.test(error)));
  assert.ok(report.errors.some((error) => /Criterion C3 is neither assigned/.test(error)));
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
  // The plan may omit or reword the criteria echo; only coverage ids are authoritative.
  const reworded = plan({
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
  assert.ok(validate(dropped).errors.some((error) => /Criterion C3 is neither assigned/.test(error)));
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
    coverage: defaultCoverage([slice({ id: "slice-a", title: "First flow", requirementsCovered: ["C1", "C2"] })], criteria),
    intentId: "i-test",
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

// ---------------------------------------------------------------------------
// Semantic coverage audit.
// ---------------------------------------------------------------------------

test("coverage obligations must be verbatim parts of the original requirement", () => {
  const candidate = plan();
  candidate.coverage[0] = {
    ...candidate.coverage[0],
    obligation: "The capability row is real",
  };
  const report = validate(candidate);
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((error) => /is not a verbatim part of C1/.test(error)));
});

test("compound criteria require separate constituent obligations", () => {
  const candidate = plan();
  candidate.coverage = candidate.coverage.filter(
    (row) => !(row.criterionId === "C1" && row.obligationId !== candidate.coverage.find((item) => item.criterionId === "C1")?.obligationId),
  );
  const report = validate(candidate);
  assert.ok(report.errors.some((error) => /C1 is compound; split it into at least two/.test(error)));
});

test("negative, security, privacy and proof cues need the matching obligation kind", () => {
  const candidate = plan();
  for (const row of candidate.coverage) {
    if (row.criterionId === "C2") row.kind = "positive";
  }
  const report = validate(candidate);
  assert.ok(report.errors.some((error) => /C2 requires proof or measurement/.test(error)));

  const negative = plan();
  for (const row of negative.coverage) {
    if (row.criterionId === "C3") row.kind = "positive";
  }
  assert.ok(validate(negative).errors.some((error) => /C3 contains a negative obligation/.test(error)));

  const securityCriteria = [{ id: "C1", text: "The consent gate must authorize every write." }, { id: "C2", text: "A test proves it." }];
  const security = plan({
    criteria: securityCriteria,
    slices: [
      slice({ id: "slice-a", title: "Gate", requirementsCovered: ["C1"] }),
      slice({ id: "slice-b", title: "Proof", requirementsCovered: ["C2"] }),
    ],
  });
  for (const row of security.coverage) if (row.criterionId === "C1") row.kind = "positive";
  assert.ok(
    validate(security, { criteria: securityCriteria }).errors.some((error) =>
      /C1 contains a security\/authorization obligation/.test(error),
    ),
  );
});

test("assigned obligations need a concrete acceptance criterion in the slice", () => {
  const candidate = plan();
  candidate.coverage[0] = { ...candidate.coverage[0], acceptanceCriterion: "Covers C1" };
  const report = validate(candidate);
  assert.ok(report.errors.some((error) => /not in slice|placeholder acceptance criterion/.test(error)));

  const other = plan();
  other.coverage[0] = { ...other.coverage[0], acceptanceCriterion: "A criterion that does not exist" };
  assert.ok(validate(other).errors.some((error) => /not in slice/.test(error)));
});

test("already-verified obligations need evidence and are not ticketed again", () => {
  const coverage = [
    ...defaultCoverage(
      [
        slice({ id: "slice-a", title: "First flow", requirementsCovered: ["C1"] }),
        slice({ id: "slice-b", title: "Third flow", requirementsCovered: ["C3"] }),
      ],
      criteria,
    ).filter((row) => row.criterionId !== "C2"),
    {
      criterionId: "C2",
      obligationId: "C2.verified",
      obligation: "A CI-runnable proof shows persisted state across contexts.",
      kind: "evidence" as const,
      status: "already-verified" as const,
      sliceId: null,
      acceptanceCriterion: "",
      evidence: ["tests/e2e/persistence.test.ts"],
    },
  ];
  const accepted = plan({
    slices: [
      slice({ id: "slice-a", title: "First flow", requirementsCovered: ["C1"] }),
      slice({ id: "slice-b", title: "Third flow", requirementsCovered: ["C3"] }),
    ],
    coverage,
  });
  assert.equal(validate(accepted).ok, true);

  const withoutEvidence = plan({ coverage: coverage.map((row) => (row.criterionId === "C2" ? { ...row, evidence: [] } : row)) });
  assert.ok(validate(withoutEvidence).errors.some((error) => /already verified without concrete evidence/.test(error)));
});

test("an unresolved obligation needs an explicit unresolved requirement", () => {
  const candidate = plan();
  candidate.coverage = candidate.coverage.map((row) =>
    row.criterionId === "C1"
      ? { ...row, status: "unresolved" as const, sliceId: null, evidence: [] }
      : row,
  );
  const report = validate(candidate);
  assert.ok(report.errors.some((error) => /is unresolved but C1 has no unresolvedRequirements/.test(error)));
});

test("a slice cannot claim a criterion without a mapped obligation", () => {
  const candidate = plan();
  candidate.coverage = candidate.coverage.filter(
    (row) => !(row.sliceId === "slice-b" && row.criterionId === "C3"),
  );
  const report = validate(candidate);
  assert.ok(report.errors.some((error) => /Slice "slice-b" lists C3 without a mapped semantic obligation/.test(error)));
});

// ---------------------------------------------------------------------------
// Publication identity and recovery.
// ---------------------------------------------------------------------------

test("publication intents are stable across runs and change with the slice identity", () => {
  const first = publicationIntentId("Owner/Repo", 143, "slice-a", "First flow");
  assert.equal(publicationIntentId("owner/repo", 143, "slice-a", "First flow"), first);
  assert.notEqual(publicationIntentId("owner/repo", 143, "slice-b", "First flow"), first);
  assert.notEqual(publicationIntentId("owner/repo", 143, "slice-a", "Second flow"), first);

  const withIntent = markerFor(143, "slice-a", first);
  assert.deepEqual(parseMarker(withIntent), { parent: 143, sliceId: "slice-a", intentId: first });
  assert.deepEqual(parseMarker(markerFor(143, "slice-a")), {
    parent: 143,
    sliceId: "slice-a",
    intentId: null,
  });
});

test("recovery decisions stop when a previous create may have succeeded", () => {
  const decision = (input: Partial<Parameters<typeof publicationRecoveryDecision>[0]>) =>
    publicationRecoveryDecision({ phase: null, remoteFound: false, nativeChildFound: false, ambiguous: false, ...input });
  assert.equal(decision({}), "create");
  assert.equal(decision({ phase: "intent", remoteFound: true }), "adopt-remote");
  assert.equal(decision({ phase: "intent", remoteFound: false }), "stop");
  assert.equal(decision({ phase: "unresolved", nativeChildFound: true }), "adopt-remote");
  assert.equal(decision({ phase: "created" }), "use-persisted");
  assert.equal(decision({ ambiguous: true, remoteFound: true }), "stop");
});

test("publication reuses a native child identified by an intent marker", () => {
  const candidate = plan();
  const existing = [
    child({ number: 801, title: "First flow", marker: markerFor(100, "slice-a", "iabc") }),
  ];
  const planned = planPublication({
    parent: 100,
    plan: candidate,
    order: ["slice-a", "slice-b"],
    existingChildren: existing,
    capabilities: { subIssues: true, blockedBy: true },
  });
  assert.ok(planned.operations.some((operation: any) => operation.kind === "reuse" && operation.number === 801));
  assert.equal(planned.creates, 1);
});
