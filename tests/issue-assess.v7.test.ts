import assert from "node:assert/strict";
import { test } from "node:test";

import {
  deriveDimensions,
  effectiveCompletion,
  explorationExhausted,
  extractRequirements,
  outcomeFromDimensions,
  type AssessmentDimensions,
} from "../workflows/issue-assess/assess-v7.ts";

const routing = { kind: "ready-for-agent" as const, outcome: "ready" as const, reason: "ready", excluded: false };

function assessment(overrides: Record<string, any> = {}) {
  return {
    relevance: { status: "necessary", evidence: [], rationale: "still needed" },
    requirements: { sufficient: true, acceptanceCriteria: [], ambiguities: [], contradictions: [], missingDecisions: [] },
    dependencies: { confirmed: [], potentialConflicts: [], affectedAreas: [] },
    granularity: {
      size: "small",
      rationale: "one slice",
      behaviors: [],
      decompositionRecommended: false,
      boundaries: [],
      singleUnitJustification: "",
      slices: [],
    },
    completion: { criteria: [], overall: "unverified", authorizationEvidence: [] },
    verification: { feasible: "yes", remoteCi: "CircleCI", constraints: [] },
    evidence: { implementation: [], tests: [], docs: [] },
    sources: [],
    unresolvedQuestions: [],
    confidence: "high",
    recommendedOutcome: "ready",
    nextAction: "proceed",
    exploration: { toolCallsReported: 1, stoppedReason: "sufficient" },
    ...overrides,
  };
}

function dims(input: any = assessment(), options: Record<string, any> = {}): AssessmentDimensions {
  return deriveDimensions({
    routing,
    assessment: input,
    completionOverall: effectiveCompletion(input),
    openDependency: false,
    openPullRequest: false,
    activeRun: false,
    requirementsExtraction: "complete",
    ...options,
  });
}

test("Italian acceptance heading extracts criteria and preserves the original body", () => {
  const body = [
    "## Criteri di accettazione (invariati)",
    "- [ ] La Home riflette il run",
    "- Il pulsante avvia il run",
    "",
    "## Note",
    "- not a criterion",
  ].join("\n");
  const result = extractRequirements(body);
  assert.equal(result.status, "complete");
  assert.deepEqual(result.headingsFound, ["criteri di accettazione"]);
  assert.equal(result.acceptanceCriteria.length, 2);
  assert.equal(result.original, body.trim());
});

test("configurable non-English headings and no-heading limitation are explicit", () => {
  const custom = extractRequirements("## Criterios\n- uno\n- dos", ["criterios"]);
  assert.equal(custom.acceptanceCriteria.length, 2);
  const none = extractRequirements("Plain prose only.");
  assert.equal(none.status, "none");
  assert.match(none.limitation ?? "", /No configured acceptance-criteria heading/);
});

test("an oversized issue can be decomposed while its dependencies remain blocked", () => {
  const oversized = assessment({
    granularity: {
      size: "oversized",
      rationale: "four workstreams",
      behaviors: [],
      decompositionRecommended: true,
      boundaries: ["A", "B"],
      singleUnitJustification: "",
      slices: [
        {
          id: "A",
          title: "live measure",
          requirementsCovered: ["criterion 1"],
          dependencies: [],
          externalBlockers: ["legal"],
          humanAuthorization: ["operator secret"],
          independentlyImplementable: true,
        },
      ],
    },
  });
  const dimensions = dims(oversized, { openDependency: true });
  assert.equal(dimensions.granularity.status, "oversized");
  assert.equal(dimensions.decomposition.recommended, true);
  assert.equal(dimensions.decomposition.slices[0].externalBlockers[0], "legal");
  assert.equal(dimensions.dependencies.status, "blocked");
  assert.equal(dimensions.execution.eligibility, "blocked");
  assert.equal(outcomeFromDimensions(dimensions, routing, "unverified").outcome, "needs-decomposition");
});

test("a merged PR with partial completion is not already-implemented", () => {
  const partial = assessment({
    relevance: { status: "already-implemented", evidence: ["merged PR"], rationale: "delivered" },
    completion: { criteria: [], overall: "partial", authorizationEvidence: [] },
  });
  const dimensions = dims(partial);
  assert.equal(dimensions.relevance.status, "implemented");
  assert.equal(outcomeFromDimensions(dimensions, routing, "partial").outcome, "partially-implemented");
});

test("unauthorized narrowing remains partial even when docs say implemented", () => {
  const narrowed = assessment({
    relevance: { status: "already-implemented", evidence: ["docs changed"], rationale: "docs say done" },
    completion: {
      criteria: [
        {
          id: "c1",
          requirement: "fresh browser context",
          status: "partially-verified",
          evidence: ["server process proof only"],
          authorization: "missing",
          note: "claim narrowed",
        },
      ],
      overall: "partial",
      authorizationEvidence: [],
    },
  });
  const dimensions = dims(narrowed);
  assert.equal(dimensions.relevance.status, "implemented");
  assert.equal(dimensions.requirements.status, "ambiguous");
  assert.equal(outcomeFromDimensions(dimensions, routing, "partial").outcome, "partially-implemented");

  const claimedComplete = { ...narrowed, completion: { ...narrowed.completion, overall: "complete" } };
  assert.equal(effectiveCompletion(claimedComplete), "partial");
  assert.equal(
    outcomeFromDimensions(dims(claimedComplete), routing, effectiveCompletion(claimedComplete)).outcome,
    "partially-implemented",
  );
});

test("large work needs a concrete single-unit justification", () => {
  const large = assessment({
    granularity: {
      size: "large",
      rationale: "eleven defects",
      behaviors: [],
      decompositionRecommended: false,
      boundaries: [],
      singleUnitJustification: "",
      slices: [],
    },
  });
  assert.equal(dims(large).granularity.status, "large");
  assert.equal(outcomeFromDimensions(dims(large), routing, "unverified").outcome, "needs-decomposition");

  const justified = assessment({
    completion: { criteria: [], overall: "complete", authorizationEvidence: [] },
    granularity: {
      ...large.granularity,
      singleUnitJustification: "One schema/read/action change must land together to keep the run state consistent.",
    },
  });
  assert.equal(outcomeFromDimensions(dims(justified), routing, "complete").outcome, "ready");
});

test("a contradiction blocks already-implemented even when completion claims complete", () => {
  const contradiction = assessment({
    relevance: { status: "already-implemented", evidence: ["merged PR"], rationale: "delivered" },
    requirements: {
      sufficient: true,
      acceptanceCriteria: [],
      ambiguities: [],
      contradictions: ["the promised behaviour was narrowed without authorization"],
      missingDecisions: [],
    },
    completion: { criteria: [], overall: "complete", authorizationEvidence: [] },
  });
  const dimensions = dims(contradiction);
  assert.equal(dimensions.requirements.status, "contradictory");
  assert.equal(
    outcomeFromDimensions(dimensions, routing, effectiveCompletion(contradiction)).outcome,
    "assessment-inconclusive",
  );
});

test("a partially implemented oversized issue still surfaces decomposition", () => {
  const partialOversized = assessment({
    relevance: { status: "partially-implemented", evidence: ["offline branch"], rationale: "partly built" },
    requirements: {
      sufficient: true,
      acceptanceCriteria: [],
      ambiguities: ["live measurement not run"],
      contradictions: ["the ticket promises a signed measurement that never ran"],
      missingDecisions: [],
    },
    granularity: {
      size: "oversized",
      rationale: "measurement plus external branch plus promotion",
      behaviors: [],
      decompositionRecommended: true,
      boundaries: [],
      singleUnitJustification: "",
      slices: [
        {
          id: "S1",
          title: "harness",
          requirementsCovered: ["AC1"],
          dependencies: [],
          externalBlockers: ["missing API key"],
          humanAuthorization: ["owner spend approval"],
          independentlyImplementable: true,
        },
      ],
    },
    completion: { criteria: [], overall: "partial", authorizationEvidence: [] },
  });
  const dimensions = dims(partialOversized);
  assert.equal(dimensions.decomposition.recommended, true);
  assert.equal(dimensions.decomposition.slices[0].externalBlockers[0], "missing API key");
  assert.equal(outcomeFromDimensions(dimensions, routing, "partial").outcome, "needs-decomposition");
});

test("missing criterion coverage lowers declared completion", () => {
  const partialCoverage = assessment({
    completion: {
      criteria: [
        { id: "c1", requirement: "one", status: "verified", evidence: ["e"], authorization: "not-needed", note: "" },
      ],
      overall: "complete",
      authorizationEvidence: [],
    },
  });
  assert.equal(effectiveCompletion(partialCoverage, 3), "partial");
  assert.equal(effectiveCompletion(partialCoverage, 1), "complete");
});

test("boundaries alone do not become fabricated slices", () => {
  const boundariesOnly = assessment({
    granularity: {
      size: "oversized",
      rationale: "split",
      behaviors: [],
      decompositionRecommended: true,
      boundaries: ["A", "B"],
      singleUnitJustification: "",
      slices: [],
    },
  });
  const dimensions = dims(boundariesOnly);
  assert.equal(dimensions.decomposition.recommended, true);
  assert.deepEqual(dimensions.decomposition.slices, []);
  assert.match(dimensions.decomposition.rationale, /slice metadata missing/);
});

test("exploration budget exhaustion is reported from available metrics", () => {
  assert.equal(
    explorationExhausted({ toolCallsReported: 40, advisoryToolCalls: 40, elapsedMs: 1000, timeoutMinutes: 8, stoppedReason: "sufficient" }),
    true,
  );
  assert.equal(
    explorationExhausted({ toolCallsReported: 5, advisoryToolCalls: 40, elapsedMs: 1000, timeoutMinutes: 8, stoppedReason: "budget-exhausted" }),
    true,
  );
  assert.equal(
    explorationExhausted({ toolCallsReported: 5, advisoryToolCalls: 40, elapsedMs: 1000, timeoutMinutes: 8, stoppedReason: "sufficient" }),
    false,
  );
});
