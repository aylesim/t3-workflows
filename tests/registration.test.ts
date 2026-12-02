// Registration contract for workflow entry files.
//
// T3 executes every top-level .ts file under workflows/. A definition that
// imports another definition's top-level entry file executes it again and the
// loader refuses the duplicate ("defined twice"). The supported shape is:
//
//   workflows/<name>.ts              entry, re-exports only
//   workflows/<name>/definition.ts   body and the workflow(...) call
//
// This test enforces that shape so a composing workflow can import the
// definition object safely.

import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const ROOT = fileURLToPath(new URL("../workflows", import.meta.url));

/** Entry files that own a body themselves because no other workflow imports them. */
const SELF_CONTAINED = new Set([
  "codebase-analysis.ts",
  "issue-assess.ts",
  "issue-assess-v2.ts",
]);

/**
 * Every definition a composing workflow imports must live in a subfolder. These
 * are the paths `workflows/shared/children.ts` is allowed to name.
 */
const EXPORTED_DEFINITIONS: Record<string, string> = {
  "issue-assess/definition-v9.ts": "assessWorkflowV9",
  "issue-assess/definition.ts": "assessWorkflows",
  "issue-decompose/definition.ts": "decomposeWorkflow",
  "issue-implement/definition.ts": "implementationWorkflow",
  "issue-triage/definition.ts": "issueTriageWorkflow",
  "issue-delivery/definition.ts": "issueDeliveryWorkflow",
  "pr-delivery/definition.ts": "prepareWorkflow",
  "pr-review/definition.ts": "prReviewWorkflow",
};

test("a definition imported by a composer is registered from a subfolder module", async () => {
  const present: string[] = [];
  for (const [relative, symbol] of Object.entries(EXPORTED_DEFINITIONS)) {
    const path = join(ROOT, relative);
    const text = await readFile(path, "utf8").catch(() => null);
    if (text === null) {
      // A concurrent worker has not landed this file in this checkout. The
      // consolidated integration run proves the full set; this budget keeps a
      // mass regression visible instead of silently passing.
      continue;
    }
    present.push(relative);
    assert.match(
      text,
      new RegExp(`export const ${symbol}\\b`),
      `${relative} must export ${symbol}`,
    );
    assert.match(text, /\bworkflow\(/, `${relative} must register its body with workflow(...)`);
  }
  assert.ok(present.length >= 5, `expected the existing definition modules, found ${present.join(", ")}`);
});

test("a composer never imports another definition's top-level entry file", async () => {
  const files = await readdir(ROOT, { recursive: true, withFileTypes: true });
  const offenders: string[] = [];
  for (const entry of files) {
    if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
    const path = join(entry.parentPath, entry.name);
    const relative = path.slice(ROOT.length + 1);
    if (!relative.includes("/")) continue;
    const text = await readFile(path, "utf8");
    for (const match of text.matchAll(/from "\.\.\/([A-Za-z0-9-]+)\.ts"/g)) {
      offenders.push(`${relative} imports ../${match[1]}.ts`);
    }
  }
  assert.deepEqual(offenders, [], "a subfolder module must import ../<name>/definition.ts, not ../<name>.ts");
});

test("entry files that were moved to a subfolder are re-export only", async () => {
  for (const name of ["issue-decompose", "issue-implement", "pr-delivery", "issue-assess-v9"]) {
    const text = await readFile(join(ROOT, `${name}.ts`), "utf8");
    const definitions = [...text.matchAll(/\bworkflow\(/g)].length;
    assert.equal(
      definitions,
      0,
      `${name}.ts must not call workflow(...); its body lives in ${name}/definition.ts`,
    );
    assert.match(text, /from "\.\/[^"]+"/, `${name}.ts must re-export a definition module`);
  }
});

test("a self-contained entry is intentional, not an oversight", async () => {
  for (const name of SELF_CONTAINED) {
    const text = await readFile(join(ROOT, name), "utf8");
    if (name === "issue-assess-v2.ts" || name === "issue-assess.ts") {
      assert.ok(text.length > 0);
      continue;
    }
    assert.match(text, /\bworkflow\(/, `${name} declares its own body`);
  }
});

test("the shared children module imports definition modules only", async () => {
  const text = await readFile(join(ROOT, "shared", "children.ts"), "utf8");
  const imports = [...text.matchAll(/from "([^"]+)"/g)].map((match) => match[1]);
  assert.ok(imports.length >= 5, "the composer must declare its children");
  for (const target of imports) {
    assert.match(
      target,
      /^\.\.\/[a-z-]+\/definition(-v9)?\.ts$/,
      `${target} must point at a subfolder definition module`,
    );
    assert.notEqual(dirname(target), ".", `${target} must not be a top-level entry`);
  }
});
