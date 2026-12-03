import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  applyStagnation,
  canRemoveWorktree,
  classifyProgress,
  cleanupBlockers,
  deliveryOutcome,
  extractTests,
  lockDecision,
  prLockKey,
  mergeBlockers,
  reconcileUpdate,
  shouldRequestDiagnosis,
  testId,
  type CheckResult,
  type FailureEvidence,
  type MergeFacts,
  type Observation,
  type TestRecord,
} from "../workflows/pr-delivery/engine-logic.ts";
import { attemptDiff, commitAndPush, execAsync, inspectWorktree, prDiff } from "../workflows/pr-delivery/engine-git.ts";

function check(name: string, bucket: CheckResult["bucket"], required = true): CheckResult {
  return { name, bucket, required };
}

function failure(checkName: string, signature: string): FailureEvidence {
  return { check: checkName, kind: "test", signature, message: signature };
}

function authority(names: string[], failed: string[] = [], missing: string[] = []) {
  return {
    expected: names,
    observed: names.filter((name) => !missing.includes(name)),
    failed,
    missing,
    executed: missing.length === 0 && failed.length === 0 && names.length > 0,
    passing: missing.length === 0 && failed.length === 0 && names.length > 0,
  };
}

function observation(input: {
  head?: string;
  state: Observation["state"];
  checks: CheckResult[];
  failures?: FailureEvidence[];
  tests?: TestRecord[];
  testsComplete?: boolean;
  authority?: ReturnType<typeof authority>;
  infrastructure?: boolean;
}): Observation {
  return {
    head: input.head ?? "a1",
    base: "main",
    state: input.state,
    checks: input.checks,
    failures: input.failures ?? [],
    tests: input.tests ?? [],
    testsComplete: input.testsComplete ?? false,
    apiOk: true,
    authority: input.authority ?? authority(["ci/circleci: check"], input.state === "failing" ? ["ci/circleci: check"] : []),
    requirements: { protection: "none", reviewsRequired: false },
    infrastructure: input.infrastructure ?? false,
    evidence: "complete",
    observedAt: "2026-11-28T00:00:00.000Z",
  };
}

const baseFacts: MergeFacts = {
  state: "OPEN",
  expectedHead: "aaa",
  head: "aaa",
  validatedHead: "aaa",
  ciState: "passing",
  ciApiOk: true,
  authority: authority(["ci/circleci: check"]),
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

test("a failed CircleCI check cannot be ignored as non-required", () => {
  const blockers = mergeBlockers({
    ...baseFacts,
    ciState: "failing",
    authority: authority(["ci/circleci: check"], ["ci/circleci: check"]),
  });
  assert.ok(blockers.includes("ci-failing"));
  assert.ok(blockers.includes("ci-failed:ci/circleci: check"));
});

test("an unrelated passing check cannot satisfy CircleCI authority", () => {
  const facts: MergeFacts = {
    ...baseFacts,
    authority: { expected: ["ci/circleci: check"], observed: [], failed: [], missing: ["ci/circleci: check"], executed: false, passing: false },
    ciState: "passing",
  };
  const blockers = mergeBlockers(facts);
  assert.ok(blockers.includes("ci-not-executed"));
  assert.ok(blockers.includes("ci-expected-missing:ci/circleci: check"));
});

test("neutral, skipped or cancelled checks are not executed success", () => {
  for (const bucket of ["skip", "cancel", "unknown", "pending"] as const) {
    const blockers = mergeBlockers({
      ...baseFacts,
      ciState: "unknown",
      authority: { ...authority(["ci/circleci: check"], ["ci/circleci: check"]), executed: false, passing: false },
      checks: [check("ci/circleci: check", bucket)],
    });
    assert.ok(blockers.some((blocker) => blocker.startsWith("ci-")));
  }
});

test("unknown branch protection and review requirements are explicit blockers", () => {
  assert.ok(
    mergeBlockers({ ...baseFacts, protection: "unknown" }).includes("branch-protection-unknown"),
  );
  assert.ok(
    mergeBlockers({ ...baseFacts, reviewsRequired: "unknown", protection: "unknown" }).includes(
      "review-requirements-unknown",
    ),
  );
  assert.deepEqual(
    mergeBlockers({ ...baseFacts, protection: "unknown", reviewsRequired: false }),
    ["branch-protection-unknown"],
  );
});

test("unknown mergeability, draft, changes requested and closed PRs block", () => {
  assert.ok(
    mergeBlockers({ ...baseFacts, mergeable: "UNKNOWN" }).includes("mergeability-unknown"),
  );
  assert.ok(
    mergeBlockers({ ...baseFacts, mergeStateStatus: "UNKNOWN" }).includes("merge-state-unknown"),
  );
  assert.ok(mergeBlockers({ ...baseFacts, isDraft: true }).includes("pull-request-is-draft"));
  assert.ok(
    mergeBlockers({ ...baseFacts, reviewDecision: "CHANGES_REQUESTED" }).includes(
      "changes-requested",
    ),
  );
  assert.ok(
    mergeBlockers({ ...baseFacts, state: "CLOSED" }).includes("pull-request-not-open:CLOSED"),
  );
});

test("stale approvals for an earlier commit are rejected", () => {
  assert.ok(
    mergeBlockers({ ...baseFacts, reviewsRequired: true, reviewDecision: "APPROVED", approvalCommit: "old" }).includes(
      "approvals-stale",
    ),
  );
  assert.deepEqual(
    mergeBlockers({ ...baseFacts, reviewsRequired: true, reviewDecision: "APPROVED", approvalCommit: "aaa" }),
    [],
  );
});

test("partial test resolution counts as progress", () => {
  const beforeTests: TestRecord[] = [
    { id: testId("tests/a.test.ts", "one"), name: "one", status: "fail", file: "tests/a.test.ts" },
    { id: testId("tests/a.test.ts", "two"), name: "two", status: "fail", file: "tests/a.test.ts" },
    { id: testId("tests/a.test.ts", "three"), name: "three", status: "fail", file: "tests/a.test.ts" },
    { id: testId("tests/a.test.ts", "four"), name: "four", status: "fail", file: "tests/a.test.ts" },
    { id: testId("tests/a.test.ts", "five"), name: "five", status: "fail", file: "tests/a.test.ts" },
  ];
  const afterTests = beforeTests.map((test, index) => ({
    ...test,
    status: index < 3 ? ("pass" as const) : ("fail" as const),
  }));
  const before = observation({
    head: "a1",
    state: "failing",
    checks: [check("ci/circleci: check", "fail")],
    failures: [failure("ci", "failing tests")],
    tests: beforeTests,
    testsComplete: true,
  });
  const after = observation({
    head: "a2",
    state: "failing",
    checks: [check("ci/circleci: check", "fail")],
    failures: [failure("ci", "failing tests")],
    tests: afterTests,
    testsComplete: true,
  });
  assert.equal(classifyProgress(before, after).outcome, "progress");
});

test("tests that were never executed are not resolved", () => {
  const before = observation({
    head: "a1",
    state: "failing",
    checks: [check("ci/circleci: check", "fail")],
    failures: [failure("ci", "lint failed")],
    tests: [{ id: testId("a.test.ts", "one"), name: "one", status: "fail", file: "a.test.ts" }],
    testsComplete: true,
  });
  const after = observation({
    head: "a2",
    state: "failing",
    checks: [check("ci/circleci: check", "fail")],
    failures: [failure("ci", "eslint error")],
    tests: [],
    testsComplete: false,
  });
  const result = classifyProgress(before, after);
  assert.notEqual(result.outcome, "progress");
  assert.notEqual(result.outcome, "resolved");
  assert.equal(result.outcome, "inconclusive");
});

test("five identical failures are no observable progress and escalate after two", () => {
  const tests: TestRecord[] = ["one", "two", "three", "four", "five"].map((name) => ({
    id: testId("a.test.ts", name),
    name,
    status: "fail",
    file: "a.test.ts",
  }));
  const before = observation({
    head: "a1",
    state: "failing",
    checks: [check("ci", "fail")],
    failures: [failure("ci", "same")],
    tests,
    testsComplete: true,
  });
  const after = observation({
    head: "a2",
    state: "failing",
    checks: [check("ci", "fail")],
    failures: [failure("ci", "same")],
    tests,
    testsComplete: true,
  });
  const result = classifyProgress(before, after);
  assert.equal(result.outcome, "no-observable-progress");
  const first = applyStagnation(0, result.outcome, true);
  const second = applyStagnation(first, result.outcome, true);
  assert.equal(second, 2);
  assert.equal(shouldRequestDiagnosis(second, 2, false), true);
  assert.equal(applyStagnation(second, "progress", true), 0);
});

test("infrastructure failure does not consume stagnation or corrections", () => {
  const result = classifyProgress(undefined, observation({
    state: "failing",
    checks: [check("ci", "fail")],
    failures: [failure("ci", "machine-agent timeout")],
    infrastructure: true,
  }));
  assert.equal(result.outcome, "infrastructure-failure");
  assert.equal(applyStagnation(1, result.outcome, true), 1);
});

test("an intentional red is recognized without stagnation", () => {
  const result = classifyProgress(undefined, observation({
    head: "a2",
    state: "failing",
    checks: [check("ci", "fail")],
    failures: [failure("ci", "rejects expired token")],
  }), { expectedRedSignature: "rejects expired token" });
  assert.equal(result.outcome, "red-observed");
  assert.equal(applyStagnation(0, result.outcome, true), 0);
});

test("test parser keeps file and test identity across volatile timings", () => {
  const first = extractTests("ci", "tests/a.test.ts\n✔ adds two numbers (12ms)\n✖ rejects zero (8ms)");
  const second = extractTests("ci", "tests/a.test.ts\n✔ adds two numbers (900ms)\n✖ rejects zero (1ms)");
  assert.equal(first.complete, true);
  assert.deepEqual(first.tests.map((test) => test.id), second.tests.map((test) => test.id));
  assert.deepEqual(first.tests.map((test) => test.status), ["pass", "fail"]);
});

test("cleanup refuses unowned, dirty, advanced or mismatched worktrees", () => {
  const base = {
    prMerged: true,
    prMergeShaMatches: true,
    worktreeOwned: true,
    worktreeClean: true,
    worktreeHead: "aaa",
    deliveredHead: "aaa",
    remoteHead: "aaa",
    branchDeletionAuthorized: false,
  };
  assert.equal(canRemoveWorktree(base), true);
  assert.ok(cleanupBlockers({ ...base, worktreeOwned: false }).includes("worktree-not-owned"));
  assert.ok(cleanupBlockers({ ...base, worktreeClean: false }).includes("worktree-dirty"));
  assert.ok(cleanupBlockers({ ...base, remoteHead: "bbb" }).includes("remote-branch-advanced"));
  assert.ok(cleanupBlockers({ ...base, worktreeHead: "bbb" }).includes("worktree-head-changed"));
});

async function tempRepo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "pr-delivery-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
  await writeFile(join(root, "base.txt"), "base\n");
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["commit", "-qm", "base"], { cwd: root });
  return root;
}

test("an existing large PR diff does not make a no-op attempt meaningful", async () => {
  const root = await tempRepo();
  execFileSync("git", ["branch", "base"], { cwd: root });
  await writeFile(join(root, "large.txt"), `${"line\n".repeat(400)}`);
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["commit", "-qm", "large PR change"], { cwd: root });
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();

  const full = await prDiff(root, "base");
  assert.ok(full.files.includes("large.txt"));
  assert.ok(full.patch.length > 1000);

  const attempt = await attemptDiff(root, head);
  assert.deepEqual(attempt.files, []);
  assert.equal(attempt.headMoved, false);
  assert.equal(attempt.patch, "");
});

test("attempt fingerprints cover tracked, untracked and deleted files without touching the index", async () => {
  const root = await tempRepo();
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "src", "new.ts"), "export const x = 1;\n");
  await writeFile(join(root, "base.txt"), "changed\n");
  const first = await attemptDiff(root, head);
  assert.ok(first.files.includes("src/new.ts"));
  assert.ok(first.files.includes("base.txt"));
  assert.equal(first.headMoved, false);

  const staged = execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: root, encoding: "utf8" });
  assert.equal(staged.trim(), "", "inspection must not stage files");

  await writeFile(join(root, "src", "new.ts"), "export const x = 2;\n");
  const second = await attemptDiff(root, head);
  assert.notEqual(first.fingerprint, second.fingerprint);

  await unlink(join(root, "base.txt"));
  const third = await attemptDiff(root, head);
  assert.ok(third.files.includes("base.txt"));
  assert.notEqual(second.fingerprint, third.fingerprint);
});

test("a lease is never taken over automatically", () => {
  const lease = { runId: "other", leaseUntil: "2026-11-28T01:00:00.000Z" };
  assert.equal(lockDecision(null, "me", Date.parse("2026-11-28T00:00:00Z")).decision, "acquired");
  assert.equal(lockDecision({ runId: "me", leaseUntil: lease.leaseUntil }, "me", 0).decision, "renew");
  assert.equal(lockDecision(lease, "me", Date.parse("2026-11-28T00:30:00Z")).decision, "held");
  assert.equal(lockDecision(lease, "me", Date.parse("2026-11-28T02:00:00Z")).decision, "expired-manual");
});

test("an external head or base update is distinguished from GitHub lag", () => {
  const base = { currentHead: "aaa", currentBase: "main", prHead: "aaa", prBase: "main", remoteHead: "aaa" };
  assert.equal(reconcileUpdate(base), "consistent");
  assert.equal(reconcileUpdate({ ...base, prHead: "bbb" }), "github-lag");
  assert.equal(reconcileUpdate({ ...base, prHead: "bbb", remoteHead: "bbb" }), "external-head");
  assert.equal(reconcileUpdate({ ...base, prBase: "next" }), "external-base");
});

async function remoteRepo(): Promise<{ repo: string; bare: string; head: string }> {
  const root = await tempRepo();
  const bare = await mkdtemp(join(tmpdir(), "pr-delivery-bare-"));
  execFileSync("git", ["init", "--bare", "-q", bare], { cwd: root });
  execFileSync("git", ["remote", "add", "origin", bare], { cwd: root });
  execFileSync("git", ["push", "-q", "origin", "main"], { cwd: root });
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  return { repo: root, bare, head };
}

test("recovery after a commit but before a push reuses the marked commit", async () => {
  const { repo, bare, head } = await remoteRepo();
  execFileSync("git", ["checkout", "-q", "-b", "pr"], { cwd: repo });
  execFileSync("git", ["push", "-q", "origin", "pr"], { cwd: repo });
  execFileSync("git", ["checkout", "-q", "main"], { cwd: repo });
  const worktree = await mkdtemp(join(tmpdir(), "pr-delivery-wt-"));
  execFileSync("git", ["worktree", "add", "-q", worktree, "pr"], { cwd: repo });

  await writeFile(join(worktree, "fix.txt"), "fix\n");
  execFileSync("git", ["add", "."], { cwd: worktree });
  execFileSync("git", ["commit", "-qm", "fix", "-m", "PR-Delivery-Attempt: run/0"], { cwd: worktree });
  const local = execFileSync("git", ["rev-parse", "HEAD"], { cwd: worktree, encoding: "utf8" }).trim();

  const result = await commitAndPush({
    worktree,
    mainPath: repo,
    branch: "pr",
    headBefore: head,
    marker: "PR-Delivery-Attempt: run/0",
    message: "fix",
  });
  assert.equal(result.ok, true);
  assert.equal(result.head, local);
  const remote = execFileSync("git", ["ls-remote", bare, "refs/heads/pr"], { encoding: "utf8" });
  assert.ok(remote.startsWith(local));

  const retry = await commitAndPush({
    worktree,
    mainPath: repo,
    branch: "pr",
    headBefore: head,
    marker: "PR-Delivery-Attempt: run/0",
    message: "fix",
  });
  assert.equal(retry.ok, true);
  assert.equal(retry.pushed, false);
});

test("a worktree from a different repository is not accepted", async () => {
  const first = await tempRepo();
  const second = await tempRepo();
  const worktree = await mkdtemp(join(tmpdir(), "pr-delivery-wt-"));
  execFileSync("git", ["worktree", "add", "-q", "-b", "wt", worktree], { cwd: first });
  const wrong = await inspectWorktree(worktree, second);
  assert.equal(wrong.belongsToRepository, false);
  assert.equal(wrong.ok, false);
  const right = await inspectWorktree(worktree, first);
  assert.equal(right.belongsToRepository, true);
});

test("a merged PR with failed or unverified post-merge CI is not fully validated", () => {
  assert.equal(deliveryOutcome("failing", false), "merged-ci-failed");
  assert.equal(deliveryOutcome("pending", false), "merged-unverified");
  assert.equal(deliveryOutcome("none", false), "merged-unverified");
  assert.equal(deliveryOutcome("passing", true), "merged-validated");
});

test("the PR lock key is normalized and independent of the workflow version", () => {
  assert.equal(prLockKey("Owner/Repo.git", 7), prLockKey("owner/repo", 7));
  assert.equal(prLockKey("owner/repo", 7), "pr-delivery/locks/owner/repo#7");
  assert.ok(!prLockKey("owner/repo", 7).includes("v2"));
});

test("execAsync writes the caller's input to the command's stdin", async () => {
  // `gh pr edit --body-file -` reads stdin. `input` was declared but never
  // written, so adding a closing reference failed at the merge boundary.
  const result = await execAsync(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], {
    input: "closing reference body\n",
  });
  assert.equal(result.ok, true);
  assert.equal(result.stdout, "closing reference body");
});

test("execAsync closes stdin for a command that does not read it", async () => {
  const result = await execAsync(process.execPath, ["-e", "process.stdout.write('done')"]);
  assert.equal(result.ok, true);
  assert.equal(result.stdout, "done");
});
