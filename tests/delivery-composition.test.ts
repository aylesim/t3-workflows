// Composition invariants for `issue-delivery`.
//
// These encode what a native run taught us: preparation must not claim issue
// completion (only an authorized merge may), the lifecycle holds no lease of its
// own, and it never polls.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const DEFINITION = fileURLToPath(new URL("../workflows/issue-delivery/definition.ts", import.meta.url));
const CORE = fileURLToPath(new URL("../workflows/issue-delivery/core.ts", import.meta.url));
const REVIEW = fileURLToPath(new URL("../workflows/pr-review/definition.ts", import.meta.url));
const TRIAGE = fileURLToPath(new URL("../workflows/issue-triage/definition.ts", import.meta.url));
const ASSESS = fileURLToPath(new URL("../workflows/issue-assess/definition.ts", import.meta.url));

function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

test("pr-prepare is never asked to close the issue", async () => {
  const source = withoutComments(await readFile(DEFINITION, "utf8"));
  const prepareCalls = [...source.matchAll(/prepareWorkflow,\s*\{([\s\S]*?)\n\s*\},\s*\{ key/g)];
  assert.ok(prepareCalls.length >= 2, `expected the correction and preparation calls, found ${prepareCalls.length}`);
  for (const call of prepareCalls) {
    assert.match(
      call[1],
      /issues: \[\{ url: issueUrl, completes: false \}\]/,
      "preparation must not require a closing reference it is not allowed to add",
    );
  }
});

test("only the authorized merge declares completion", async () => {
  const source = withoutComments(await readFile(DEFINITION, "utf8"));
  const mergeIndex = source.indexOf('"merge",\n      mergeWorkflow,');
  assert.ok(mergeIndex > 0, "the lifecycle must invoke the merge child");
  const mergeCall = source.slice(mergeIndex, mergeIndex + 1200);
  assert.match(mergeCall, /issues: \[\{ url: issueUrl, completes: true \}\]/);
});

test("the lifecycle acquires no lease of its own", async () => {
  const source = withoutComments(await readFile(DEFINITION, "utf8"));
  // Children own their leases. An outer lease would deadlock them, so the
  // lifecycle must neither build a lease key nor write a lease record. Passing
  // `leaseMinutes` to a child is the child's own decision and is allowed.
  assert.doesNotMatch(source, /issueLeaseKey|prLockKey|leaseUntil|heartbeatAt/);
  assert.doesNotMatch(source, /store\.entry\([^)]*lease/);
});

test("the lifecycle never polls", async () => {
  const source = withoutComments(await readFile(DEFINITION, "utf8"));
  // Durable waits belong to the children.
  assert.doesNotMatch(source, /\bsleep\s*\(/, "issue-delivery must not sleep");
  assert.doesNotMatch(source, /while\s*\(\s*true\s*\)/, "issue-delivery must not loop on its own");
});

test("the merge child receives the approved head as its expected head", async () => {
  const source = withoutComments(await readFile(DEFINITION, "utf8"));
  const mergeIndex = source.indexOf('"merge",\n      mergeWorkflow,');
  const mergeCall = source.slice(mergeIndex, mergeIndex + 1200);
  assert.match(mergeCall, /expectedHead:\s*revalidated\.head/, "the merge boundary must pin the commit");
  // The exact-head approval comes from the shared contract through core.ts,
  // which is the only place allowed to combine record revalidation with the gate.
  assert.match(source, /approvalFromRecord\(/, "the merge boundary must revalidate the review record");
  const core = withoutComments(await readFile(CORE, "utf8"));
  assert.match(core, /recordApproval\b/, "core must revalidate the persisted record");
  assert.match(core, /mergeGate\b/, "core must evaluate the merge gate");
});

test("the review child accepts the CI summary the lifecycle can supply", async () => {
  // The lifecycle holds a summarised observation (state, head, evidence). A
  // stricter child schema paused a real composed run with
  // `Missing key at ["ciObservation"]["checks"]`.
  const review = withoutComments(await readFile(REVIEW, "utf8"));
  const observation = review.match(/const CiObservation = Schema\.Struct\(\{([\s\S]*?)\n\}\);/);
  assert.ok(observation, "pr-review must declare its CI observation schema");
  assert.match(
    observation[1],
    /checks:\s*Schema\.optional\(/,
    "a caller-supplied CI observation may carry only a summary",
  );
});

test("the lifecycle declares its own implementation PR as not-foreign work", async () => {
  // A stale triage/assessment re-derivation counted the recorded implementation
  // PR as in-flight foreign work and blocked the lifecycle on its own delivery.
  const source = withoutComments(await readFile(DEFINITION, "utf8"));
  const passes = [...source.matchAll(/ignorePullRequests:\s*discoveredPullRequest/g)];
  assert.ok(passes.length >= 2, "triage and assessment must both receive the owned PR");
  const triage = withoutComments(await readFile(TRIAGE, "utf8"));
  assert.match(triage, /ignorePullRequests:\s*Schema\.optional\(/);
  const assess = withoutComments(await readFile(ASSESS, "utf8"));
  assert.match(assess, /ignorePullRequests:\s*Schema\.optional\(/);
});

test("every helper called by the merge reconciliation is defined", async () => {
  // post-merge issue reconciliation had never run live; the first real merge
  // paused it with `jsonOf is not defined`.
  const source = withoutComments(await readFile(DEFINITION, "utf8"));
  for (const name of ["jsonOf"]) {
    if (!new RegExp(`\\b${name}<`).test(source) && !new RegExp(`\\b${name}\\(`).test(source)) continue;
    assert.match(
      source,
      new RegExp(`function ${name}[<(]`),
      `${name} is called by the merge reconciliation and must be defined`,
    );
  }
});
