import assert from "node:assert/strict";
import { test } from "node:test";

import {
  combineOutcome,
  DEFAULT_LABELS,
  extractRequirements,
  isAssessmentStale,
  routeLabels,
  selectRelevantPaths,
} from "../workflows/issue-assess/assess-core.ts";

test("ready labels route to agent assessment", () => {
  assert.equal(routeLabels(["ready"]).routing.kind, "ready-for-agent");
  assert.equal(routeLabels(["ready-for-agent"]).routing.outcome, "ready");
});

test("missing labels are needs-triage, not readiness", () => {
  const result = routeLabels([]);
  assert.equal(result.routing.kind, "unlabelled");
  assert.equal(result.routing.outcome, "needs-triage");
  assert.match(result.routing.reason, /not proof of readiness/);
});

test("triage, info, human and wontfix labels are explicit routing", () => {
  assert.equal(routeLabels(["needs-triage"]).routing.outcome, "needs-triage");
  assert.equal(routeLabels(["needs-info"]).routing.outcome, "needs-info");
  assert.equal(routeLabels(["ready-for-human"]).routing.outcome, "requires-human");
  assert.equal(routeLabels(["wontfix"]).routing.outcome, "not-implementation-issue");
});

test("Wayfinder labels are excluded before ordinary routing", () => {
  const result = routeLabels(["ready", "wayfinder:task"]);
  assert.equal(result.routing.kind, "wayfinder");
  assert.equal(result.routing.outcome, "not-implementation-issue");
  assert.equal(result.routing.excluded, true);
  assert.deepEqual(result.wayfinderLabels, ["wayfinder:task"]);
});

test("repository-specific label mappings are honored", () => {
  const mapping = {
    ...DEFAULT_LABELS,
    readyForAgent: ["pick-me"],
    wayfinderPrefix: "wf:",
  };
  assert.equal(routeLabels(["pick-me"], mapping).routing.kind, "ready-for-agent");
  assert.equal(routeLabels(["wf:map"], mapping).routing.kind, "wayfinder");
});

test("requirements extraction keeps acceptance criteria and explicit dependencies", () => {
  const body = [
    "This issue depends on #12 and is part of #32.",
    "",
    "## Acceptance criteria",
    "- [ ] A member can save a draft",
    "- The saved draft is visible after reload",
    "",
    "Spec: #44",
  ].join("\n");
  const result = extractRequirements(body);
  assert.deepEqual(result.explicitDependencies, [12]);
  assert.equal(result.explicitParent, 32);
  assert.equal(result.explicitSpec, 44);
  assert.equal(result.acceptanceCriteria.length, 2);
  assert.match(result.acceptanceCriteria[0], /save a draft/);
  assert.equal(result.original, body.trim());
});

test("open pull request or dependency takes precedence over a ready label", () => {
  const routing = { kind: "ready-for-agent" as const, outcome: "ready" as const, reason: "ready", excluded: false };
  assert.equal(
    combineOutcome({
      routing,
      agentOutcome: "ready",
      hasOpenPullRequest: true,
      hasMergedPullRequest: false,
      explicitOpenDependency: false,
      decompositionRecommended: false,
      confidence: "high",
      contradictions: [],
    }).outcome,
    "already-in-progress",
  );
  assert.equal(
    combineOutcome({
      routing,
      agentOutcome: "ready",
      hasOpenPullRequest: false,
      hasMergedPullRequest: false,
      explicitOpenDependency: true,
      decompositionRecommended: false,
      confidence: "high",
      contradictions: [],
    }).outcome,
    "blocked-dependency",
  );
});

test("a merged PR and ready assessment become already-implemented", () => {
  const result = combineOutcome({
    routing: { kind: "ready-for-agent", outcome: "ready", reason: "ready", excluded: false },
    agentOutcome: "ready",
    hasOpenPullRequest: false,
    hasMergedPullRequest: true,
    explicitOpenDependency: false,
    decompositionRecommended: false,
    confidence: "high",
    contradictions: [],
  });
  assert.equal(result.outcome, "already-implemented");
});

test("oversized ready work becomes needs-decomposition", () => {
  assert.equal(
    combineOutcome({
      routing: { kind: "ready-for-agent", outcome: "ready", reason: "ready", excluded: false },
      agentOutcome: "ready",
      hasOpenPullRequest: false,
      hasMergedPullRequest: false,
      explicitOpenDependency: false,
      decompositionRecommended: true,
      confidence: "high",
      contradictions: [],
    }).outcome,
    "needs-decomposition",
  );
});

test("low confidence or contradictions are inconclusive", () => {
  const result = combineOutcome({
    routing: { kind: "ready-for-agent", outcome: "ready", reason: "ready", excluded: false },
    agentOutcome: "ready",
    hasOpenPullRequest: false,
    hasMergedPullRequest: false,
    explicitOpenDependency: false,
    decompositionRecommended: false,
    confidence: "low",
    contradictions: [],
  });
  assert.equal(result.outcome, "assessment-inconclusive");
});

test("stronger-model disagreement is not silently resolved", () => {
  const result = combineOutcome({
    routing: { kind: "ready-for-agent", outcome: "ready", reason: "ready", excluded: false },
    agentOutcome: "ready",
    hasOpenPullRequest: false,
    hasMergedPullRequest: false,
    explicitOpenDependency: false,
    decompositionRecommended: false,
    confidence: "high",
    contradictions: [],
    strongerOutcome: "needs-decomposition",
  });
  assert.equal(result.outcome, "assessment-inconclusive");
  assert.match(result.rationale, /disagree/);
});

test("a STALE assessment is detected from commit, issue revision or state", () => {
  const base = {
    assessedBaseSha: "aaa",
    assessedIssueUpdatedAt: "2026-01-01T00:00:00Z",
    assessedState: "OPEN",
    currentBaseSha: "aaa",
    currentIssueUpdatedAt: "2026-01-01T00:00:00Z",
    currentState: "OPEN",
  };
  assert.equal(isAssessmentStale(base).stale, false);
  assert.deepEqual(isAssessmentStale({ ...base, currentBaseSha: "bbb" }).reasons, ["base-commit-changed"]);
  assert.deepEqual(isAssessmentStale({ ...base, currentIssueUpdatedAt: "2026-01-02T00:00:00Z" }).reasons, ["issue-updated"]);
  assert.deepEqual(isAssessmentStale({ ...base, currentState: "CLOSED" }).reasons, ["issue-state-changed"]);
});

test("document selection is bounded and repository-relative", () => {
  const paths = selectRelevantPaths({
    paths: [
      "AGENTS.md",
      "README.md",
      "GLOSSARY.md",
      "docs/adr/0001-auth.md",
      "docs/other.md",
      "src/auth/login.ts",
      "unrelated.txt",
    ],
    title: "Authentication login",
    body: "Update the login flow",
    limit: 4,
  });
  assert.ok(paths.includes("AGENTS.md"));
  assert.ok(paths.includes("GLOSSARY.md"));
  assert.ok(paths.every((path) => /\.(md|mdx|txt)$/.test(path)));
  assert.equal(paths.length, 4);
});

test("high confidence with documented contradictions is not forced to inconclusive", () => {
  const result = combineOutcome({
    routing: { kind: "ready-for-agent", outcome: "ready", reason: "ready", excluded: false },
    agentOutcome: "already-implemented",
    hasOpenPullRequest: false,
    hasMergedPullRequest: true,
    explicitOpenDependency: false,
    decompositionRecommended: false,
    confidence: "high",
    contradictions: ["The issue body names a stale .spec.ts path; resolved by the merged PR."],
  });
  assert.equal(result.outcome, "already-implemented");
});
