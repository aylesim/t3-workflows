// Integration contract for the review-correction path in `pr-prepare`.
//
// A correction from an independent review happens BEFORE the first CI
// observation: the review, not a failing pipeline, is the input. That path once
// produced a record the persisted attempt schema rejected (it required a
// non-null `before` observation), which paused a real run. These tests keep the
// shape honest without a T3 runtime by checking the definition and the contract.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { correctionDecision } from "../workflows/shared/delivery-contract.ts";
import { finding } from "./fixtures/contracts.ts";

const DEFINITION = fileURLToPath(new URL("../workflows/pr-delivery/definition.ts", import.meta.url));

test("the persisted attempt accepts a correction with no preceding CI observation", async () => {
  const text = await readFile(DEFINITION, "utf8");
  // The attempt schema is used by readHistory/attempt writes; `before` must be
  // nullable because a review-driven correction runs before CI is observed.
  // Comments sit between the fields, so strip them before matching.
  const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  assert.match(
    code,
    /attemptPatch:\s*Schema\.String,\s*before:\s*Schema\.NullOr\(ObservationSchema\)/,
    "before must be nullable for a review-driven correction",
  );
});

test("the review correction runs before the first CI observation", async () => {
  const text = await readFile(DEFINITION, "utf8");
  const reviewBlock = text.indexOf("payload.review.blocking.length > 0");
  const observeLoop = text.indexOf("while (true) {", text.indexOf("pull-request-already-merged"));
  assert.ok(reviewBlock > 0, "the review correction path must exist");
  assert.ok(observeLoop > 0, "the CI loop must exist");
  assert.ok(
    reviewBlock < observeLoop,
    "the review correction must precede the CI observation loop, so green CI is not a dead end",
  );
});

test("the review correction is part of the pr-prepare payload contract", async () => {
  const text = await readFile(DEFINITION, "utf8");
  assert.match(text, /review:\s*Schema\.optional\(/, "pr-prepare must accept review findings");
  assert.match(text, /reviewedHead:\s*Schema\.String/);
  assert.match(text, /blocking:\s*Schema\.Array\(/);
  // A caller that never sets it keeps the previous behaviour.
  assert.match(text, /payload\.review\s*&&/, "the review path is opt-in");
});

test("a review correction that changes nothing is refused, not reported ready", () => {
  // The merge gate refuses an approval for a superseded head, and the workflow
  // blocks `review-findings-unaddressed` when the session left the head alone.
  const text = readFile(DEFINITION, "utf8");
  return text.then((source) => {
    assert.match(source, /review-findings-unaddressed/);
    assert.match(source, /review-correct-push/);
  });
});

test("a repeated unchanged blocking finding stops the correction loop", () => {
  const first = correctionDecision({
    outcome: "changes-required",
    findings: [finding({ id: "F1" })],
    attempt: 0,
    maxAttempts: 2,
    previousBlockingIds: [],
  });
  assert.equal(first.correct, true);
  const repeated = correctionDecision({
    outcome: "changes-required",
    findings: [finding({ id: "F1" })],
    attempt: 1,
    maxAttempts: 2,
    previousBlockingIds: ["F1"],
  });
  assert.equal(repeated.correct, false);
  assert.deepEqual(repeated.reasons, ["no-progress-on-the-same-findings"]);
});

test("a new blocking finding after a correction is still correctable", () => {
  const decision = correctionDecision({
    outcome: "changes-required",
    findings: [finding({ id: "F7" })],
    attempt: 1,
    maxAttempts: 2,
    previousBlockingIds: ["F1"],
  });
  assert.equal(decision.correct, true);
  assert.deepEqual(decision.blockingIds, ["F7"]);
});
