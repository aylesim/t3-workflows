import assert from "node:assert/strict";
import { test } from "node:test";

import {
  deriveDimensions,
  effectiveCompletion,
  explorationExhausted,
  extractRequirements,
  outcomeFromDimensions,
  pullRequestReferencesIssue,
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

test("only pull requests that name the issue cover it", () => {
  const unrelated = {
    title: "Add permalink generation for posts",
    body: "Implements #6.\n\nWorkflow: issue-implement run 60b72ed7f89aea80899cf21c5dda67fb",
    closingIssuesReferences: [],
  };
  assert.equal(pullRequestReferencesIssue(unrelated, 11), false);

  assert.equal(
    pullRequestReferencesIssue({ title: "Fix #11", body: "", closingIssuesReferences: [] }, 11),
    true,
  );
  assert.equal(
    pullRequestReferencesIssue({ title: "", body: "Closes #11.", closingIssuesReferences: [] }, 11),
    true,
  );
  assert.equal(
    pullRequestReferencesIssue({ title: "", body: "", closingIssuesReferences: [{ number: 11 }] }, 11),
    true,
  );
  assert.equal(
    pullRequestReferencesIssue({ title: "", body: "See #111 for context.", closingIssuesReferences: [] }, 11),
    false,
  );
});

// ---------------------------------------------------------------------------
// Readiness contract: implementation evidence and requirement sufficiency are
// independent. A new feature may be ready while its completion is honestly
// unverified; uncertainty about the existing behaviour may not.
// ---------------------------------------------------------------------------

const currentRules = { allowUnverifiedNewFeature: true } as const;

function currentOutcome(
  input: any = assessment(),
  options: { dims?: Record<string, any>; originalCriteriaCount?: number; explorationExhausted?: boolean } = {},
) {
  const dimensions = dims(input, options.dims);
  const completion = effectiveCompletion(input, options.originalCriteriaCount ?? 0);
  return {
    dimensions,
    completion,
    decided: outcomeFromDimensions(dimensions, routing, completion, {
      ...currentRules,
      explorationExhausted: options.explorationExhausted ?? false,
    }),
  };
}

test("a clear new feature is ready even though completion is unverified", () => {
  const clear = assessment({
    completion: { criteria: [], overall: "unverified", authorizationEvidence: [] },
    exploration: { toolCallsReported: 12, stoppedReason: "sufficient" },
  });

  // The legacy rule is the defect being fixed: absence of implementation
  // evidence is not evidence that the requirements are unclear.
  assert.equal(outcomeFromDimensions(dims(clear), routing, "unverified").outcome, "needs-info");

  const result = currentOutcome(clear);
  assert.equal(result.dimensions.relevance.status, "necessary");
  assert.equal(result.dimensions.requirements.status, "sufficient");
  assert.equal(result.completion, "unverified");
  assert.equal(result.decided.outcome, "ready");
});

test("version 7 keeps its original list and completion normalization", () => {
  const optional = assessment({
    requirements: {
      sufficient: true,
      acceptanceCriteria: [],
      ambiguities: ["Optional: a future barrel could re-export the helper."],
      contradictions: [],
      missingDecisions: ["None blocking. Only optional scope questions remain."],
    },
    completion: { criteria: [], overall: "unverified", authorizationEvidence: [] },
  });
  assert.equal(dims(optional, { legacyRequirementLists: true }).requirements.status, "requires-human-decision");
  const ambiguityOnly = assessment({
    requirements: {
      sufficient: true,
      acceptanceCriteria: [],
      ambiguities: ["Optional: a future barrel could re-export the helper."],
      contradictions: [],
      missingDecisions: [],
    },
    completion: { criteria: [], overall: "unverified", authorizationEvidence: [] },
  });
  assert.equal(dims(ambiguityOnly, { legacyRequirementLists: true }).requirements.status, "ambiguous");

  const partlyBuilt = assessment({
    completion: {
      criteria: [
        {
          id: "c1",
          requirement: "the new command exists",
          status: "partially-verified",
          evidence: ["a stub exists"],
          authorization: "not-needed",
          note: "stub only",
        },
      ],
      overall: "unverified",
      authorizationEvidence: [],
    },
  });
  assert.equal(effectiveCompletion(partlyBuilt, 1, { legacy: true }), "unverified");
  assert.equal(effectiveCompletion(partlyBuilt, 1), "partial");
});

test("optional unresolved questions never block a sufficiently specified new feature", () => {
  const clear = assessment({
    requirements: {
      sufficient: true,
      acceptanceCriteria: [],
      ambiguities: [],
      contradictions: [],
      missingDecisions: [],
    },
    unresolvedQuestions: [
      "Optional: should truncateText be re-exported from a shared entry point?",
      "Optional: should a future barrel expose every helper?",
    ],
    completion: { criteria: [], overall: "unverified", authorizationEvidence: [] },
  });
  const result = currentOutcome(clear);
  assert.equal(result.dimensions.requirements.status, "sufficient");
  assert.equal(result.decided.outcome, "ready");
});

test("a sufficient summary cannot silently override a genuine missing human decision", () => {
  const decision = assessment({
    requirements: {
      sufficient: true,
      acceptanceCriteria: [],
      ambiguities: [],
      contradictions: [],
      missingDecisions: ["Choose whether drafts are shared or private before implementing."],
    },
    completion: { criteria: [], overall: "unverified", authorizationEvidence: [] },
  });
  const result = currentOutcome(decision);
  assert.equal(result.dimensions.requirements.status, "requires-human-decision");
  assert.equal(result.decided.outcome, "needs-info");
  assert.match(result.dimensions.execution.blockers.join(","), /human-decision/);
});

test("a sufficient summary cannot silently override a genuine blocking ambiguity", () => {
  const blocking = assessment({
    requirements: {
      sufficient: true,
      acceptanceCriteria: [],
      ambiguities: ["Blocking: the issue does not state whether drafts are shared or private."],
      contradictions: [],
      missingDecisions: [],
    },
    completion: { criteria: [], overall: "unverified", authorizationEvidence: [] },
  });
  const result = currentOutcome(blocking);
  assert.equal(result.dimensions.requirements.status, "ambiguous");
  assert.equal(result.decided.outcome, "needs-info");
});

test("a sufficient summary with contradictory requirement evidence is not ready", () => {
  const contradictory = assessment({
    requirements: {
      sufficient: true,
      acceptanceCriteria: [],
      ambiguities: [],
      contradictions: ["The issue promises a signed measurement that never ran."],
      missingDecisions: [],
    },
    completion: { criteria: [], overall: "unverified", authorizationEvidence: [] },
  });
  const result = currentOutcome(contradictory);
  assert.equal(result.dimensions.requirements.status, "contradictory");
  assert.equal(result.decided.outcome, "assessment-inconclusive");
});

test("a missing sufficiency summary keeps listed ambiguities conservative", () => {
  const unclear = assessment({
    requirements: {
      sufficient: undefined,
      acceptanceCriteria: [],
      ambiguities: ["The issue does not say whether drafts are shared or private."],
      contradictions: [],
      missingDecisions: [],
    },
    completion: { criteria: [], overall: "unverified", authorizationEvidence: [] },
  });
  assert.equal(currentOutcome(unclear).decided.outcome, "needs-info");
});

test("genuine requirement ambiguity still needs information", () => {
  const ambiguous = assessment({
    requirements: {
      sufficient: false,
      acceptanceCriteria: [],
      ambiguities: ["The issue does not say whether drafts are shared or private."],
      contradictions: [],
      missingDecisions: [],
    },
    completion: { criteria: [], overall: "unverified", authorizationEvidence: [] },
  });
  const result = currentOutcome(ambiguous);
  assert.equal(result.dimensions.requirements.status, "ambiguous");
  assert.equal(result.decided.outcome, "needs-info");
});

test("unclear relevance is inconclusive instead of ready", () => {
  const unclear = assessment({
    relevance: { status: "unclear", evidence: ["no decisive source"], rationale: "cannot tell whether the feature exists" },
    completion: { criteria: [], overall: "unverified", authorizationEvidence: [] },
  });
  const result = currentOutcome(unclear);
  assert.equal(result.dimensions.relevance.status, "uncertain");
  assert.equal(result.decided.outcome, "assessment-inconclusive");
  assert.match(result.decided.rationale, /existing behaviour|existing behavior/i);
});

test("a claimed existing implementation without criterion evidence is not ready", () => {
  const claimed = assessment({
    relevance: { status: "already-implemented", evidence: ["looks present"], rationale: "probably implemented" },
    completion: { criteria: [], overall: "unverified", authorizationEvidence: [] },
  });
  const result = currentOutcome(claimed);
  assert.equal(result.dimensions.relevance.status, "implemented");
  assert.equal(result.decided.outcome, "assessment-inconclusive");
});

test("verified completion with an absent-feature relevance is inconclusive", () => {
  const inconsistent = assessment({
    relevance: { status: "necessary", evidence: [], rationale: "feature absent" },
    completion: {
      criteria: [
        {
          id: "c1",
          requirement: "the requested behaviour",
          status: "verified",
          evidence: ["src/a.ts:10"],
          authorization: "not-needed",
          note: "",
        },
      ],
      overall: "complete",
      authorizationEvidence: [],
    },
  });
  const result = currentOutcome(inconsistent, { originalCriteriaCount: 1 });
  assert.equal(result.completion, "complete");
  assert.equal(result.decided.outcome, "assessment-inconclusive");
});

test("exhausted exploration does not become ready", () => {
  const clear = assessment({
    completion: { criteria: [], overall: "unverified", authorizationEvidence: [] },
  });
  const result = currentOutcome(clear, { explorationExhausted: true });
  assert.equal(result.dimensions.requirements.status, "sufficient");
  assert.equal(result.decided.outcome, "assessment-inconclusive");
  assert.match(result.decided.rationale, /exploration/i);
});

test("missing requirement extraction is not sufficient merely because the feature is absent", () => {
  const clear = assessment({
    completion: { criteria: [], overall: "unverified", authorizationEvidence: [] },
  });
  const result = currentOutcome(clear, { dims: { requirementsExtraction: "none" } });
  assert.equal(result.dimensions.requirements.status, "ambiguous");
  assert.equal(result.decided.outcome, "needs-info");
});

test("an explicit open dependency still blocks a new feature", () => {
  const clear = assessment({
    completion: { criteria: [], overall: "unverified", authorizationEvidence: [] },
  });
  const result = currentOutcome(clear, { dims: { openDependency: true } });
  assert.equal(result.dimensions.dependencies.status, "blocked");
  assert.equal(result.decided.outcome, "blocked-dependency");
});

test("an active run or open pull request still wins over readiness", () => {
  const clear = assessment({
    completion: { criteria: [], overall: "unverified", authorizationEvidence: [] },
  });
  assert.equal(currentOutcome(clear, { dims: { activeRun: true } }).decided.outcome, "already-in-progress");
  assert.equal(currentOutcome(clear, { dims: { openPullRequest: true } }).decided.outcome, "already-in-progress");
});

test("contradicted requirements never become ready", () => {
  const contradicted = assessment({
    completion: { criteria: [], overall: "contradicted", authorizationEvidence: [] },
  });
  assert.equal(currentOutcome(contradicted).decided.outcome, "assessment-inconclusive");
});

test("genuine partial implementation keeps its distinct classification", () => {
  const partial = assessment({
    relevance: { status: "partially-implemented", evidence: ["some code"], rationale: "partly built" },
    completion: { criteria: [], overall: "partial", authorizationEvidence: [] },
  });
  assert.equal(currentOutcome(partial).decided.outcome, "partially-implemented");
});

test("partial criterion evidence lowers an honestly unverified completion", () => {
  const partlyBuilt = assessment({
    completion: {
      criteria: [
        {
          id: "c1",
          requirement: "the new command exists",
          status: "partially-verified",
          evidence: ["a stub exists"],
          authorization: "not-needed",
          note: "stub only",
        },
      ],
      overall: "unverified",
      authorizationEvidence: [],
    },
  });
  const result = currentOutcome(partlyBuilt, { originalCriteriaCount: 1 });
  assert.equal(result.completion, "partial");
  assert.equal(result.decided.outcome, "partially-implemented");
});

test("a verified criterion prevents an unverified overall claim from becoming ready", () => {
  const mixed = assessment({
    completion: {
      criteria: [
        {
          id: "c1",
          requirement: "first behaviour",
          status: "verified",
          evidence: ["src/a.ts:10"],
          authorization: "not-needed",
          note: "",
        },
        {
          id: "c2",
          requirement: "second behaviour",
          status: "unverified",
          evidence: [],
          authorization: "not-needed",
          note: "",
        },
      ],
      overall: "unverified",
      authorizationEvidence: [],
    },
  });
  const result = currentOutcome(mixed, { originalCriteriaCount: 2 });
  assert.equal(result.completion, "partial");
  assert.equal(result.decided.outcome, "partially-implemented");
});

test("an oversized new feature still routes to decomposition", () => {
  const oversized = assessment({
    granularity: {
      size: "oversized",
      rationale: "four independent behaviours",
      behaviors: [],
      decompositionRecommended: true,
      boundaries: [],
      singleUnitJustification: "",
      slices: [
        {
          id: "S1",
          title: "first slice",
          requirementsCovered: ["c1"],
          dependencies: [],
          externalBlockers: [],
          humanAuthorization: [],
          independentlyImplementable: true,
        },
      ],
    },
    completion: { criteria: [], overall: "unverified", authorizationEvidence: [] },
  });
  assert.equal(currentOutcome(oversized).decided.outcome, "needs-decomposition");
});

test("missing human decisions and authorization keep their protections", () => {
  const decision = assessment({
    requirements: {
      sufficient: false,
      acceptanceCriteria: [],
      ambiguities: [],
      contradictions: [],
      missingDecisions: ["Choose whether drafts are shared or private."],
    },
    completion: { criteria: [], overall: "unverified", authorizationEvidence: [] },
  });
  assert.equal(currentOutcome(decision).decided.outcome, "needs-info");

  const unauthorized = assessment({
    completion: {
      criteria: [
        {
          id: "c1",
          requirement: "the original behaviour",
          status: "partially-verified",
          evidence: ["a narrower behaviour"],
          authorization: "missing",
          note: "narrowed without approval",
        },
      ],
      overall: "complete",
      authorizationEvidence: [],
    },
  });
  const result = currentOutcome(unauthorized, { originalCriteriaCount: 1 });
  assert.equal(result.completion, "partial");
  assert.equal(result.decided.outcome, "partially-implemented");
});

test("fully verified existing functionality is still already-implemented", () => {
  const done = assessment({
    relevance: { status: "already-implemented", evidence: ["src/a.ts:10"], rationale: "delivered" },
    completion: {
      criteria: [
        {
          id: "c1",
          requirement: "the requested behaviour",
          status: "verified",
          evidence: ["src/a.ts:10", "tests/a.test.ts:20"],
          authorization: "not-needed",
          note: "",
        },
      ],
      overall: "complete",
      authorizationEvidence: [],
    },
  });
  const result = currentOutcome(done, { originalCriteriaCount: 1 });
  assert.equal(result.completion, "complete");
  assert.equal(result.decided.outcome, "already-implemented");
});

test("a complete claim without any criterion evidence is not verified completion", () => {
  const emptyClaim = assessment({
    relevance: { status: "already-implemented", evidence: ["merged PR"], rationale: "delivered" },
    completion: { criteria: [], overall: "complete", authorizationEvidence: [] },
  });
  const result = currentOutcome(emptyClaim);
  assert.notEqual(result.completion, "complete");
  assert.notEqual(result.decided.outcome, "already-implemented");
});

