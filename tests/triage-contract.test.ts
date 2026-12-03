// Contract tests for issue triage routing and its consumption by delivery.

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  actionFromAssessment,
  triageAuthorization,
  triageDecision,
  triageKey,
  triageValidity,
  type TriageFacts,
} from "../workflows/shared/triage-contract.ts";
import { triageRecord } from "./fixtures/contracts.ts";

function facts(overrides: Partial<TriageFacts> = {}): TriageFacts {
  return {
    labels: [],
    state: "OPEN",
    activeRuns: [],
    openPullRequests: [],
    openBlockedBy: [],
    openChildren: [],
    parentNumber: null,
    parentState: null,
    previousAction: null,
    ...overrides,
  };
}

test("an unclassified issue routes to assessment, not to implementation", () => {
  const decision = triageDecision(facts());
  assert.equal(decision.action, "assess");
  assert.equal(decision.implements, false);
  assert.equal(decision.requiresAssessment, true);
});

test("a ready label without evidence still routes to assessment", () => {
  const decision = triageDecision(facts({ labels: ["ready-for-agent"] }));
  assert.equal(decision.action, "assess");
  assert.equal(decision.implements, false);
  assert.match(decision.reasons.join(" "), /routing information, not authorization/);
});

test("wayfinder work is excluded from implementation", () => {
  assert.equal(triageDecision(facts({ labels: ["wayfinder:epic"] })).action, "not-implementation");
  assert.equal(triageDecision(facts({ labels: ["wontfix"] })).action, "obsolete");
});

test("ready-for-human requires a human decision", () => {
  const decision = triageDecision(facts({ labels: ["ready-for-human"] }));
  assert.equal(decision.action, "requires-human");
  assert.equal(decision.requiresHuman, true);
});

test("needs-info routing asks for the missing information", () => {
  assert.equal(triageDecision(facts({ labels: ["needs-info"] })).action, "needs-info");
});

test("an open native blocker blocks the issue", () => {
  const decision = triageDecision(facts({ labels: ["ready-for-agent"], openBlockedBy: [12] }));
  assert.equal(decision.action, "blocked");
  assert.ok(decision.blockers.includes("blocked-by:#12"));
});

test("a parent with open children is not dispatchable as a leaf", () => {
  const decision = triageDecision(facts({ labels: ["ready-for-agent"], openChildren: [5, 6] }));
  assert.equal(decision.action, "blocked");
  assert.deepEqual(decision.blockers, ["open-sub-issue:#5", "open-sub-issue:#6"]);
});

test("an active run or open pull request blocks duplicate work", () => {
  const decision = triageDecision(
    facts({
      labels: ["ready-for-agent"],
      activeRuns: [{ id: "run-1", workflow: "issue-implement", status: "running" }],
      openPullRequests: [{ number: 9 }],
    }),
  );
  assert.equal(decision.action, "blocked");
  assert.ok(decision.blockers.includes("active-run:issue-implement:run-1"));
  assert.ok(decision.blockers.includes("open-pull-request:#9"));
});

test("a closed issue is not new implementation work", () => {
  assert.equal(triageDecision(facts({ state: "CLOSED" })).action, "already-delivered");
});

test("a recorded triage action is reused without re-deriving from labels", () => {
  assert.equal(
    triageDecision(facts({ labels: ["ready-for-agent"], previousAction: "decompose" })).action,
    "decompose",
  );
  assert.equal(
    triageDecision(facts({ labels: ["ready-for-agent"], previousAction: "implement" })).action,
    "implement",
  );
});

test("a recorded partial delivery keeps the residual obligation visible", () => {
  const decision = triageDecision(
    facts({
      labels: ["ready-for-agent"],
      previousAction: "partially-delivered",
      openPullRequests: [{ number: 3 }],
    }),
  );
  assert.equal(decision.action, "partially-delivered");
});

test("assessment outcomes map onto triage actions without a second engine", () => {
  assert.equal(actionFromAssessment({ outcome: "ready", confidence: "high" }).action, "implement");
  assert.equal(actionFromAssessment({ outcome: "ready", confidence: "low" }).action, "inconclusive");
  assert.equal(actionFromAssessment({ outcome: "needs-decomposition" }).action, "decompose");
  assert.equal(actionFromAssessment({ outcome: "already-implemented" }).action, "already-delivered");
  assert.equal(actionFromAssessment({ outcome: "partially-implemented" }).action, "partially-delivered");
  assert.equal(actionFromAssessment({ outcome: "superseded" }).action, "obsolete");
  assert.equal(actionFromAssessment({ outcome: "blocked-dependency" }).action, "blocked");
  assert.equal(actionFromAssessment({ outcome: "needs-info" }).action, "needs-info");
  assert.equal(actionFromAssessment({ outcome: "requires-human" }).action, "requires-human");
  assert.equal(actionFromAssessment({ outcome: "needs-triage" }).action, "inconclusive");
  assert.equal(actionFromAssessment({ outcome: "assessment-inconclusive" }).action, "inconclusive");
  assert.equal(actionFromAssessment({ outcome: "already-in-progress" }).action, "blocked");
});

test("triage keys are namespaced and normalized", () => {
  assert.equal(triageKey("Owner/Repo.git", 7), "issue-triage/v1/owner/repo#7/state");
});

test("a triage record is fresh only for its own revision and base", () => {
  const record = triageRecord();
  const current = { baseSha: record.baseSha, issueRevision: record.issueRevision, state: "OPEN" };
  assert.equal(triageValidity(record, current).fresh, true);
  assert.deepEqual(triageValidity(record, { ...current, baseSha: "c".repeat(40) }).reasons, ["base-commit-changed"]);
  assert.deepEqual(triageValidity(record, { ...current, issueRevision: "new" }).reasons, ["issue-updated"]);
  assert.deepEqual(triageValidity(record, { ...current, state: "CLOSED" }).reasons, ["issue-state-changed"]);
});

test("only a fresh published implement decision authorizes implementation", () => {
  const record = triageRecord();
  const current = { baseSha: record.baseSha, issueRevision: record.issueRevision, state: "OPEN" };
  assert.equal(triageAuthorization(record, current).authorized, true);
  assert.equal(triageAuthorization(triageRecord({ mode: "preview" }), current).authorized, false);
  assert.deepEqual(triageAuthorization(triageRecord({ mode: "preview" }), current).blockers, ["triage-preview-only"]);
  assert.equal(triageAuthorization(triageRecord({ action: "assess" }), current).authorized, false);
  assert.equal(
    triageAuthorization(record, { ...current, issueRevision: "changed" }).authorized,
    false,
  );
});
