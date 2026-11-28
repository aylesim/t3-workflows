import assert from "node:assert/strict";
import { test } from "node:test";

import {
  classifyProgress,
  mergeBlockers,
  type CiAuthority,
  type MergeFacts,
} from "../workflows/pr-delivery/engine-logic.ts";
import { classifyProvider, normalizeChecks, retryCheck } from "../workflows/pr-delivery/engine-ci.ts";

const NOW = Date.parse("2026-11-28T12:00:00Z");

function authority(names: string[], providers: string[], failed: string[] = [], missing: string[] = []): CiAuthority {
  return {
    expected: names,
    observed: names.filter((name) => !missing.includes(name)),
    failed,
    missing,
    providers,
    executed: missing.length === 0 && failed.length === 0 && names.length > 0,
    passing: missing.length === 0 && failed.length === 0 && names.length > 0,
  };
}

const baseFacts: MergeFacts = {
  state: "OPEN",
  expectedHead: "aaa",
  head: "aaa",
  validatedHead: "aaa",
  ciState: "passing",
  ciApiOk: true,
  authority: authority(["ci/circleci: check"], ["circleci"]),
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

function normalize(input: Parameters<typeof normalizeChecks>[0]) {
  return normalizeChecks(input);
}

test("provider detection separates CircleCI, GitHub Actions and plain statuses", () => {
  assert.equal(classifyProvider("ci/circleci: check", "https://app.circleci.com/job/x", undefined), "circleci");
  assert.equal(
    classifyProvider("test", "https://github.com/o/r/actions/runs/1/job/2", "github-actions"),
    "github-actions",
  );
  assert.equal(classifyProvider("deploy", "https://example.test/deploy", undefined), "github-status");
});

test("CircleCI-only verification passes only when the configured check executed", () => {
  const result = normalize({
    headSha: "aaa",
    runs: [],
    statuses: [
      { context: "ci/circleci: check", state: "success", updated_at: "2026-11-28T11:59:00Z" },
    ],
    required: ["ci/circleci: check"],
    protectionContexts: null,
    committedAt: NOW,
  });
  assert.equal(result.state, "passing");
  assert.equal(result.authority.executed, true);
  assert.deepEqual(result.authority.providers, ["circleci"]);
});

test("GitHub Actions checks on the synthetic merge commit count for the PR head", () => {
  const result = normalize({
    headSha: "head",
    runs: [],
    statuses: [],
    merge: { sha: "merge", head: "head", base: "base", currentBase: "base" },
    mergeRuns: [
      {
        id: 1,
        name: "test",
        status: "completed",
        conclusion: "success",
        app: { slug: "github-actions" },
        details_url: "https://github.com/o/r/actions/runs/10/job/20",
        completed_at: "2026-11-28T11:59:00Z",
      },
    ],
    mergeStatuses: [],
    required: ["test"],
    protectionContexts: null,
    committedAt: NOW,
  });
  assert.equal(result.state, "passing");
  assert.equal(result.authority.executed, true);
  assert.deepEqual(result.authority.providers, ["github-actions"]);
  assert.equal(result.checks[0].viaMerge, true);
});

test("mixed CircleCI and GitHub Actions checks must both execute and pass", () => {
  const input = {
    headSha: "head",
    runs: [],
    statuses: [
      { context: "ci/circleci: check", state: "success", updated_at: "2026-11-28T11:59:00Z" },
    ],
    merge: { sha: "merge", head: "head", base: "base", currentBase: "base" },
    mergeRuns: [
      {
        name: "test",
        status: "completed",
        conclusion: "success",
        app: { slug: "github-actions" },
        details_url: "https://github.com/o/r/actions/runs/10/job/20",
        completed_at: "2026-11-28T11:59:00Z",
      } as any,
    ],
    required: ["ci/circleci: check", "test"],
    protectionContexts: null as string[] | null,
    committedAt: NOW,
  };
  const passing = normalize(input);
  assert.equal(passing.state, "passing");
  assert.deepEqual(passing.authority.providers, ["circleci", "github-actions"]);

  const failing = normalize({
    ...input,
    mergeRuns: [{ ...input.mergeRuns[0], conclusion: "failure" }],
  });
  assert.equal(failing.state, "failing");
  assert.ok(failing.authority.failed.includes("test"));
});

test("a missing required check from one provider blocks even when others pass", () => {
  const result = normalize({
    headSha: "head",
    runs: [],
    statuses: [
      { context: "ci/circleci: check", state: "success", updated_at: "2026-11-28T11:59:00Z" },
    ],
    required: ["ci/circleci: check", "test"],
    protectionContexts: null,
    committedAt: NOW,
  });
  assert.equal(result.state, "unknown");
  assert.deepEqual(result.authority.missing, ["test"]);
  assert.equal(result.authority.executed, false);
});

test("neutral and skipped checks are not execution success", () => {
  const neutral = normalize({
    headSha: "head",
    runs: [
      {
        name: "test",
        status: "completed",
        conclusion: "neutral",
        app: { slug: "github-actions" },
        completed_at: "2026-11-28T11:59:00Z",
      },
    ],
    statuses: [],
    required: ["test"],
    protectionContexts: null,
    committedAt: NOW,
  });
  assert.notEqual(neutral.state, "passing");
  assert.equal(neutral.authority.executed, false);

  const skipped = normalize({
    headSha: "head",
    runs: [
      {
        name: "test",
        status: "completed",
        conclusion: "skipped",
        app: { slug: "github-actions" },
        completed_at: "2026-11-28T11:59:00Z",
      },
    ],
    statuses: [],
    required: ["test"],
    protectionContexts: null,
    committedAt: NOW,
  });
  assert.equal(skipped.state, "unknown");
});

test("checks from a stale synthetic merge ref are not execution evidence", () => {
  const result = normalize({
    headSha: "head",
    runs: [],
    statuses: [],
    merge: { sha: "merge", head: "head", base: "old-base", currentBase: "new-base" },
    mergeRuns: [
      {
        name: "test",
        status: "completed",
        conclusion: "success",
        app: { slug: "github-actions" },
        completed_at: "2026-11-28T11:59:00Z",
      },
    ],
    required: ["test"],
    protectionContexts: null,
    committedAt: NOW,
  });
  assert.equal(result.state, "unknown");
  assert.equal(result.authority.executed, false);
  assert.equal(result.checks[0].bucket, "unknown");
});

test("a failed non-required CI check still blocks the merge", () => {
  const result = normalize({
    headSha: "head",
    runs: [
      {
        name: "optional-actions",
        status: "completed",
        conclusion: "failure",
        app: { slug: "github-actions" },
        completed_at: "2026-11-28T11:59:00Z",
      },
    ],
    statuses: [
      { context: "ci/circleci: check", state: "success", updated_at: "2026-11-28T11:59:00Z" },
    ],
    required: ["ci/circleci: check"],
    protectionContexts: null,
    committedAt: NOW,
  });
  assert.equal(result.state, "failing");
  assert.ok(result.authority.failed.includes("optional-actions"));
  const blockers = mergeBlockers({
    ...baseFacts,
    ciState: result.state,
    authority: result.authority,
  });
  assert.ok(blockers.includes("ci-failing"));
  assert.ok(blockers.includes("ci-failed:optional-actions"));
});

test("test-level progress remains independent of the CI provider", () => {
  const tests = (status: "pass" | "fail") => [
    { id: "file::one", name: "one", status, file: "file" },
    { id: "file::two", name: "two", status: "fail" as const, file: "file" },
  ];
  const before = {
    head: "a",
    base: "main",
    state: "failing" as const,
    checks: [{ name: "test", bucket: "fail" as const, required: true, provider: "github-actions" }],
    failures: [{ check: "test", kind: "test" as const, signature: "failing", message: "failing" }],
    tests: tests("fail"),
    testsComplete: true,
    apiOk: true,
    authority: authority(["test"], ["github-actions"], ["test"]),
    requirements: { protection: "none" as const, reviewsRequired: false as const },
    infrastructure: false,
    evidence: "complete" as const,
    observedAt: "",
  };
  const after = {
    ...before,
    head: "b",
    tests: [
      { id: "file::one", name: "one", status: "pass" as const, file: "file" },
      { id: "file::two", name: "two", status: "fail" as const, file: "file" },
    ],
  };
  assert.equal(classifyProgress(before, after).outcome, "progress");
});

test("an optional skipped check does not block configured checks", () => {
  const result = normalize({
    headSha: "head",
    runs: [
      {
        name: "optional-actions",
        status: "completed",
        conclusion: "skipped",
        app: { slug: "github-actions" },
        completed_at: "2026-11-28T11:59:00Z",
      },
    ],
    statuses: [
      { context: "ci/circleci: check", state: "success", updated_at: "2026-11-28T11:59:00Z" },
    ],
    required: ["ci/circleci: check"],
    protectionContexts: null,
    committedAt: NOW,
  });
  assert.equal(result.state, "passing");
  assert.equal(result.authority.executed, true);
  assert.deepEqual(result.authority.failed, []);
});

test("providers without retry support report a limitation", async () => {
  const result = await retryCheck(
    {
      name: "deploy",
      bucket: "fail",
      required: true,
      provider: "other",
      executionCommit: "aaa",
      viaMerge: false,
    },
    "owner/repo",
    new AbortController().signal,
  );
  assert.equal(result.ok, false);
  assert.match(result.detail, /does not expose a retry identifier/);
});
