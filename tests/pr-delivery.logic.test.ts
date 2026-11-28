import assert from "node:assert/strict";
import { test } from "node:test";

import {
  applyStagnation,
  attemptBriefLine,
  classifyProgress,
  documentationSatisfied,
  extractFailures,
  failureId,
  isDocumentationPath,
  isMeaningfulDiff,
  looksInfrastructure,
  mergeBlockers,
  normalizeText,
  parseCircleCiIds,
  redactSecrets,
  sameCheckStillFailing,
  shouldRequestDiagnosis,
  type CheckResult,
  type FailureEvidence,
  type MergeFacts,
  type Observation,
} from "../workflows/pr-delivery/logic.ts";

function check(name: string, bucket: CheckResult["bucket"], required = true): CheckResult {
  return { name, bucket, required };
}

function failure(checkName: string, signature: string): FailureEvidence {
  return {
    check: checkName,
    kind: "test",
    signature: normalizeText(signature),
    message: signature,
  };
}

function observation(
  head: string,
  state: Observation["state"],
  checks: CheckResult[],
  failures: FailureEvidence[] = [],
  extra: Partial<Observation> = {},
): Observation {
  return {
    head,
    base: "main",
    state,
    checks,
    failures,
    infrastructure: false,
    evidence: "complete",
    observedAt: "2026-11-28T00:00:00.000Z",
    ...extra,
  };
}

const baseFacts: MergeFacts = {
  expectedHead: "aaa",
  head: "aaa",
  validatedHead: "aaa",
  ciState: "passing",
  checks: [check("ci/circleci: check", "pass")],
  isDraft: false,
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  reviewDecision: "APPROVED",
  reviewsRequired: true,
  approvalCommit: "aaa",
  documentationRequired: false,
  documentationSatisfied: true,
  closingRefsRequired: false,
  closingRefsPresent: true,
};

test("successful CI on initial inspection is resolved", () => {
  const current = observation("a1", "passing", [check("ci/circleci: check", "pass")]);
  assert.equal(classifyProgress(undefined, current).outcome, "resolved");
});

test("pending checks are never success or progress", () => {
  const current = observation("a1", "pending", [check("ci/circleci: check", "pending")]);
  assert.equal(classifyProgress(undefined, current).outcome, "inconclusive");
});

test("missing and unknown evidence is inconclusive, never success", () => {
  assert.equal(
    classifyProgress(undefined, observation("a1", "none", [])).outcome,
    "inconclusive",
  );
  assert.equal(
    classifyProgress(undefined, observation("a1", "unknown", [check("external", "unknown")]))
      .outcome,
    "inconclusive",
  );
  const failing = observation("a2", "failing", [check("ci", "fail")], [failure("ci", "boom")], {
    evidence: "missing",
  });
  assert.equal(classifyProgress(undefined, failing).outcome, "inconclusive");
});

test("progressive resolution removes failures without adding new ones", () => {
  const before = observation(
    "a1",
    "failing",
    [check("lint", "fail"), check("test", "fail"), check("typecheck", "pass")],
    [failure("lint", "unexpected token"), failure("test", "adds two numbers")],
  );
  const after = observation(
    "a2",
    "failing",
    [check("lint", "pass"), check("test", "fail"), check("typecheck", "pass")],
    [failure("test", "adds two numbers")],
  );
  const result = classifyProgress(before, after);
  assert.equal(result.outcome, "progress");
  assert.equal(result.resolved.length, 1);
  assert.equal(result.persisted.length, 1);
  assert.equal(result.added.length, 0);
});

test("two equivalent failures are no observable progress and stagnate", () => {
  const before = observation("a1", "failing", [check("test", "fail")], [
    failure("test", "expected 2 received 3"),
  ]);
  const after = observation("a2", "failing", [check("test", "fail")], [
    failure("test", "expected 2 received 3"),
  ]);
  const first = classifyProgress(before, after);
  assert.equal(first.outcome, "no-observable-progress");
  const one = applyStagnation(0, first.outcome, true);
  const two = applyStagnation(one, first.outcome, true);
  assert.equal(two, 2);
  assert.equal(applyStagnation(two, "progress", true), 0);
});

test("volatile log details do not change failure identity", () => {
  const a = failure("test", "✖ sends in 143ms at /Users/x/repo/test.ts:12:3");
  const b = failure("test", "✖ sends in 998ms at /Users/y/repo/test.ts:99:1");
  assert.equal(failureId(a), failureId(b));
});

test("incomparable failure sets are inconclusive, not progress or stagnation", () => {
  const before = observation("a1", "failing", [check("test", "fail")], [
    failure("test", "first"),
  ]);
  const after = observation("a2", "failing", [check("test", "fail")], [
    failure("test", "entirely different"),
  ]);
  const result = classifyProgress(before, after);
  assert.equal(result.outcome, "inconclusive");
  assert.equal(applyStagnation(1, result.outcome, true), 1);
});

test("disjoint check sets are incomparable", () => {
  const before = observation("a1", "failing", [check("old", "fail")], [failure("old", "boom")]);
  const after = observation("a2", "failing", [check("new", "fail")], [failure("new", "boom")]);
  assert.equal(classifyProgress(before, after).outcome, "inconclusive");
});

test("a previously passing check that now fails is a regression", () => {
  const before = observation(
    "a1",
    "failing",
    [check("lint", "pass"), check("test", "fail")],
    [failure("test", "old")],
  );
  const after = observation(
    "a2",
    "failing",
    [check("lint", "fail"), check("test", "pass")],
    [failure("lint", "new lint error")],
  );
  assert.equal(classifyProgress(before, after).outcome, "regression");
});

test("skipped checks do not resolve a previous failure", () => {
  const before = observation("a1", "failing", [check("test", "fail")], [failure("test", "boom")]);
  const after = observation("a2", "failing", [check("test", "skip")], []);
  assert.equal(classifyProgress(before, after).outcome, "inconclusive");
});

test("same observation commit is inconclusive", () => {
  const before = observation("a1", "failing", [check("test", "fail")], [failure("test", "boom")]);
  assert.equal(classifyProgress(before, before).outcome, "inconclusive");
});

test("infrastructure failures do not increment stagnation", () => {
  const infra = observation("a2", "failing", [check("ci", "fail")], [failure("ci", "machine-agent timeout")], {
    infrastructure: true,
  });
  const result = classifyProgress(undefined, infra);
  assert.equal(result.outcome, "infrastructure-failure");
  assert.equal(applyStagnation(1, result.outcome, true), 1);
});

test("an intentional TDD red is recognized and does not stagnate", () => {
  const red = observation("a2", "failing", [check("test", "fail")], [
    failure("test", "regression: rejects expired token expected 401"),
  ]);
  const result = classifyProgress(undefined, red, {
    expectedRedSignature: "rejects expired token",
  });
  assert.equal(result.outcome, "red-observed");
  assert.equal(applyStagnation(0, result.outcome, true), 0);
});

test("stagnation triggers one diagnosis per episode", () => {
  assert.equal(shouldRequestDiagnosis(2, 2, false), true);
  assert.equal(shouldRequestDiagnosis(2, 2, true), false);
  assert.equal(shouldRequestDiagnosis(1, 2, false), false);
});

test("a no-change attempt is recorded but does not stagnate", () => {
  assert.equal(applyStagnation(1, "no-observable-progress", false), 1);
  assert.equal(isMeaningfulDiff([], ""), false);
  assert.equal(isMeaningfulDiff(["src/a.ts"], "diff"), true);
});

test("merge eligibility blocks drafts, conflicts, stale approvals and unverified heads", () => {
  assert.deepEqual(mergeBlockers(baseFacts), []);
  assert.ok(
    mergeBlockers({ ...baseFacts, isDraft: true }).includes("pull-request-is-draft"),
  );
  assert.ok(
    mergeBlockers({ ...baseFacts, mergeable: "CONFLICTING" }).includes("merge-conflicts"),
  );
  assert.ok(
    mergeBlockers({ ...baseFacts, approvalCommit: "old" }).includes("approvals-stale"),
  );
  assert.ok(mergeBlockers({ ...baseFacts, head: "bbb" }).includes("head-changed"));
  assert.ok(mergeBlockers({ ...baseFacts, ciState: "failing" }).includes("ci-failing"));
  assert.ok(
    mergeBlockers({ ...baseFacts, checks: [check("ci", "skip")] }).includes(
      "required-check-skipped:ci",
    ),
  );
});

test("merge eligibility requires documentation and closing references when asked", () => {
  assert.ok(
    mergeBlockers({
      ...baseFacts,
      documentationRequired: true,
      documentationSatisfied: false,
    }).includes("documentation-missing"),
  );
  assert.ok(
    mergeBlockers({
      ...baseFacts,
      closingRefsRequired: true,
      closingRefsPresent: false,
    }).includes("closing-reference-missing"),
  );
  assert.equal(documentationSatisfied(false, []), true);
  assert.equal(documentationSatisfied(true, ["src/a.ts"]), false);
  assert.equal(documentationSatisfied(true, ["docs/capabilities.md"]), true);
  assert.equal(isDocumentationPath("GLOSSARY.md"), true);
  assert.equal(isDocumentationPath("src/index.ts"), false);
});

test("merge is blocked while a branch is behind or protection is unresolved", () => {
  assert.ok(
    mergeBlockers({ ...baseFacts, mergeStateStatus: "BEHIND" }).includes("branch-behind-base"),
  );
  assert.ok(
    mergeBlockers({ ...baseFacts, mergeStateStatus: "BLOCKED" }).includes(
      "branch-protection-blocked",
    ),
  );
  assert.ok(
    mergeBlockers({ ...baseFacts, reviewDecision: "CHANGES_REQUESTED" }).includes(
      "changes-requested",
    ),
  );
});

test("CircleCI identifiers come from the check URL and description", () => {
  const ids = parseCircleCiIds(
    "https://app.circleci.com/workflow/0c1fb217-31e9-47c2-a6d0-513053372a39/job/3e2d0e17-74f2-42a3-b9be-b35a833c23d8",
    "Job failed. To see why, run the CircleCI CLI: circleci run get 9229473b-5c18-4fff-8139-7f9174a27e4b --failure-report",
  );
  assert.deepEqual(ids, {
    workflowId: "0c1fb217-31e9-47c2-a6d0-513053372a39",
    jobId: "3e2d0e17-74f2-42a3-b9be-b35a833c23d8",
    runId: "9229473b-5c18-4fff-8139-7f9174a27e4b",
  });
});

test("infrastructure text is recognized without swallowing code failures", () => {
  assert.equal(looksInfrastructure("machine-agent version 1.0 failed"), true);
  assert.equal(looksInfrastructure("could not resolve host: registry.npmjs.org"), true);
  assert.equal(looksInfrastructure("AssertionError: expected 2 to equal 3"), false);
});

test("failure extraction finds test and type errors and redacts secrets", () => {
  const output = [
    "✖ rejects an expired token (12ms)",
    "error TS2322: Type string is not assignable to type number",
    "token: ghp_abcdefghijklmnopqrstuvwxyz012345",
  ].join("\n");
  const failures = extractFailures("ci/circleci: check", output);
  assert.ok(failures.length >= 2);
  assert.ok(failures.some((item) => item.signature.includes("expired token")));
  assert.ok(failures.some((item) => item.kind === "typecheck"));
  assert.ok(failures.every((item) => !item.message.includes("ghp_")));
  assert.equal(redactSecrets("ghp_abcdefghijklmnopqrstuvwxyz012345"), "<redacted>");
});

test("an unparseable log still yields a bounded fingerprint", () => {
  const failures = extractFailures("ci", "something went wrong\nwithout a known pattern");
  assert.equal(failures.length, 1);
  assert.ok(failures[0].signature.length <= 300);
});

test("the same check is detected as still failing when signatures move", () => {
  const before = observation("a1", "failing", [check("test", "fail")], [failure("test", "a")]);
  const after = observation("a2", "failing", [check("test", "fail")], [failure("test", "b")]);
  assert.equal(sameCheckStillFailing(before, after), true);
});

test("the agent brief stays bounded", () => {
  const line = attemptBriefLine({
    round: 1,
    kind: "correction",
    classification: "no-observable-progress",
    hypothesis: "the cache key ignores the tenant",
    changes: ["src/cache.ts"],
    beforeFailures: ["abc"],
    afterFailures: ["abc"],
    headBefore: "1234567890abcdef",
    headAfter: "abcdef1234567890",
  });
  assert.ok(line.includes("Attempt 2"));
  assert.ok(line.length < 800);
});
