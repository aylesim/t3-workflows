// The assessment's routing contract, including the evidence-only mode that lets
// triage escape circular routing without forging a ready label.
//
// Corresponds to `outcomeFromDimensions` in workflows/issue-assess/assess-v9.ts
// and to the deterministic gate in workflows/issue-assess/definition.ts.

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DEFAULT_LABELS,
  outcomeFromDimensions,
  routeLabels,
  type AssessmentDimensions,

} from "../workflows/issue-assess/assess-v9.ts";

function dimensions(overrides: Partial<AssessmentDimensions> = {}): AssessmentDimensions {
  return {
    relevance: { status: "necessary", rationale: "" },
    requirements: { status: "sufficient", rationale: "" },
    granularity: { status: "appropriate", rationale: "", singleUnitJustification: null },
    dependencies: { status: "satisfied", blockedBy: [], rationale: "" },
    decomposition: { recommended: false, rationale: "", slices: [] },
    execution: { eligibility: "actionable", blockers: [], rationale: "" },
    ...overrides,
  };
}

test("an unlabelled issue routes to needs-triage by default", () => {
  const routing = routeLabels([], DEFAULT_LABELS).routing;
  assert.equal(routing.kind, "unlabelled");
  const decision = outcomeFromDimensions(dimensions(), routing, "unverified", {
    allowUnverifiedNewFeature: true,
  });
  assert.equal(decision.outcome, "needs-triage");
});

test("evidence-only mode assesses an unlabelled issue instead of bouncing it", () => {
  const routing = routeLabels([], DEFAULT_LABELS).routing;
  const decision = outcomeFromDimensions(dimensions(), routing, "unverified", {
    allowUnverifiedNewFeature: true,
    labelIndependent: true,
  });
  // The requirement evidence is sufficient, so this is a genuine readiness
  // answer rather than a routing refusal.
  assert.equal(decision.outcome, "ready");
  assert.match(decision.rationale, /sufficient/i);
});

test("evidence-only mode still honours an explicit human statement", () => {
  const needsInfo = outcomeFromDimensions(
    dimensions(),
    routeLabels(["needs-info"], DEFAULT_LABELS).routing,
    "unverified",
    { labelIndependent: true },
  );
  assert.equal(needsInfo.outcome, "needs-info");

  const human = outcomeFromDimensions(
    dimensions(),
    routeLabels(["ready-for-human"], DEFAULT_LABELS).routing,
    "unverified",
    { labelIndependent: true },
  );
  assert.equal(human.outcome, "requires-human");
});

test("evidence-only mode keeps exclusion labels authoritative", () => {
  const wayfinder = outcomeFromDimensions(
    dimensions(),
    routeLabels(["wayfinder:epic"], DEFAULT_LABELS).routing,
    "unverified",
    { labelIndependent: true },
  );
  assert.equal(wayfinder.outcome, "not-implementation-issue");

  const wontfix = outcomeFromDimensions(
    dimensions(),
    routeLabels(["wontfix"], DEFAULT_LABELS).routing,
    "unverified",
    { labelIndependent: true },
  );
  assert.equal(wontfix.outcome, "not-implementation-issue");
});

test("evidence-only mode never manifests readiness from missing requirements", () => {
  const routing = routeLabels([], DEFAULT_LABELS).routing;
  const decision = outcomeFromDimensions(
    dimensions({ requirements: { status: "ambiguous", rationale: "unclear" } }),
    routing,
    "unverified",
    { allowUnverifiedNewFeature: true, labelIndependent: true },
  );
  assert.notEqual(decision.outcome, "ready");
});

test("evidence-only mode never approves contradicted requirements", () => {
  const routing = routeLabels([], DEFAULT_LABELS).routing;
  const decision = outcomeFromDimensions(
    dimensions({ requirements: { status: "contradictory", rationale: "conflict" } }),
    routing,
    "contradicted",
    { allowUnverifiedNewFeature: true, labelIndependent: true },
  );
  assert.equal(decision.outcome, "assessment-inconclusive");
});

test("a ready-for-agent label is not itself evidence of readiness", () => {
  const routing = routeLabels(["ready-for-agent"], DEFAULT_LABELS).routing;
  assert.equal(routing.kind, "ready-for-agent");
  const withoutEvidence = outcomeFromDimensions(
    dimensions({ requirements: { status: "ambiguous", rationale: "no criteria" } }),
    routing,
    "unverified",
    { allowUnverifiedNewFeature: true },
  );
  assert.notEqual(withoutEvidence.outcome, "ready");
});

test("an already-implemented issue stays implemented in evidence-only mode", () => {
  const routing = routeLabels([], DEFAULT_LABELS).routing;
  const decision = outcomeFromDimensions(
    dimensions({
      relevance: { status: "implemented", rationale: "present" },
    }),
    routing,
    "complete",
    { allowUnverifiedNewFeature: true, labelIndependent: true },
  );
  assert.equal(decision.outcome, "already-implemented");
});
