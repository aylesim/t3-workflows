import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import {
  DEFAULT_MODEL_CONFIG_PATH,
  WORKFLOW_ROLES,
  configuredModelEntries,
  modelCandidates,
  resolveWorkflowModels,
} from "../workflows/models/config.ts";
import { agentWithFallback, isAvailabilityFailure } from "../workflows/models/agent.ts";

const PRIMARY = {
  instanceId: "opencode",
  model: "example/primary-model",
};
const STRONG = {
  instanceId: "opencode",
  model: "example/strong-model",
  options: [{ id: "reasoningEffort", value: "medium" }],
};

async function withConfig(config: unknown, run: (path: string) => Promise<void> | void) {
  const directory = await mkdtemp(join(tmpdir(), "t3-models-"));
  const path = join(directory, "models.json");
  await writeFile(path, JSON.stringify(config), "utf8");
  try {
    await run(path);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("every workflow role resolves through primary or strong", () => {
  assert.deepEqual(Object.keys(WORKFLOW_ROLES).sort(), [
    "codebase-analysis",
    "issue-assess",
    "issue-decompose",
    "issue-implement",
    "issue-triage",
    "pr-prepare",
    "pr-review",
  ]);
  for (const roles of Object.values(WORKFLOW_ROLES)) {
    for (const profile of Object.values(roles)) {
      assert.ok(["primary", "strong"].includes(profile), `unexpected profile ${profile}`);
    }
  }
});

test("default profiles resolve each workflow role", async () => {
  await withConfig({ profiles: { primary: PRIMARY, strong: STRONG } }, (path) => {
    const models = resolveWorkflowModels({ workflow: "issue-assess", configPath: path });
    assert.deepEqual(models, { assessment: PRIMARY, stronger: STRONG });
  });
});

test("an explicit invocation override wins over workflow and shared config", async () => {
  await withConfig(
    {
      profiles: { primary: PRIMARY, strong: STRONG },
      workflows: { "issue-assess": { assessment: "strong" } },
    },
    (path) => {
      const override = {
        instanceId: "opencode",
        model: "example/primary-model-fast",
      };
      const models = resolveWorkflowModels({
        workflow: "issue-assess",
        overrides: { assessment: override },
        configPath: path,
      });
      assert.deepEqual(models.assessment, override);
      assert.deepEqual(models.stronger, STRONG);
    },
  );
});

test("a workflow-specific profile name wins over the shared default", async () => {
  await withConfig(
    {
      profiles: { primary: PRIMARY, strong: STRONG },
      workflows: { "codebase-analysis": { explore: "strong" } },
    },
    (path) => {
      const models = resolveWorkflowModels({ workflow: "codebase-analysis", configPath: path });
      assert.deepEqual(models.explore, STRONG);
      assert.deepEqual(models.analyze, STRONG);
    },
  );
});

test("a workflow-specific model object wins over the shared default", async () => {
  const specific = {
    instanceId: "opencode",
    model: "example/workflow-model",
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  await withConfig(
    {
      profiles: { primary: PRIMARY, strong: STRONG },
      workflows: { "pr-prepare": { correction: specific } },
    },
    (path) => {
      const models = resolveWorkflowModels({ workflow: "pr-prepare", configPath: path });
      assert.deepEqual(models.correction, specific);
      assert.deepEqual(models.diagnosis, STRONG);
    },
  );
});

test("options survive resolution unchanged", async () => {
  await withConfig({ profiles: { primary: PRIMARY, strong: STRONG } }, (path) => {
    const models = resolveWorkflowModels({ workflow: "issue-decompose", configPath: path });
    assert.deepEqual(models.stronger.options, [{ id: "reasoningEffort", value: "medium" }]);
  });
});

test("a missing config file fails without a fallback", async () => {
  const missing = join(tmpdir(), `t3-models-missing-${process.pid}.json`);
  await rm(missing, { force: true });
  assert.throws(
    () => resolveWorkflowModels({ workflow: "issue-assess", configPath: missing }),
    (error: Error) =>
      error.message.includes(missing) &&
      error.message.includes("docs/models.example.json") &&
      error.message.includes("No fallback model is used"),
  );
  assert.equal(DEFAULT_MODEL_CONFIG_PATH.endsWith(".config/t3-workflows/models.json"), true);
});

test("a missing profile fails with the available profiles", async () => {
  await withConfig({ profiles: { primary: PRIMARY } }, (path) => {
    assert.throws(
      () => resolveWorkflowModels({ workflow: "issue-assess", configPath: path }),
      (error: Error) =>
        error.message.includes('Model profile "strong" is not defined') &&
        error.message.includes("Available profiles: primary") &&
        error.message.includes("No fallback model is used"),
    );
  });
});

test("a malformed model fails instead of being coerced", async () => {
  await withConfig({ profiles: { primary: { model: "missing-instance" }, strong: STRONG } }, (path) => {
    assert.throws(
      () => resolveWorkflowModels({ workflow: "issue-assess", configPath: path }),
      /no non-empty "instanceId"/,
    );
  });
});

test("an unknown workflow fails instead of defaulting to a profile", async () => {
  await withConfig({ profiles: { primary: PRIMARY, strong: STRONG } }, (path) => {
    assert.throws(
      () => resolveWorkflowModels({ workflow: "not-a-workflow", configPath: path }),
      /No model roles are defined for workflow "not-a-workflow"/,
    );
  });
});

test("an unknown workflow-specific profile fails", async () => {
  await withConfig(
    {
      profiles: { primary: PRIMARY, strong: STRONG },
      workflows: { "issue-assess": { assessment: "nonexistent" } },
    },
    (path) => {
      assert.throws(
        () => resolveWorkflowModels({ workflow: "issue-assess", configPath: path }),
        /Model profile "nonexistent" is not defined/,
      );
    },
  );
});

test("an unknown workflow key fails instead of being ignored", async () => {
  await withConfig(
    {
      profiles: { primary: PRIMARY, strong: STRONG },
      workflows: { "issue-asses": { assessment: "primary" } },
    },
    (path) => {
      assert.throws(
        () => resolveWorkflowModels({ workflow: "issue-assess", configPath: path }),
        /Unknown workflow "issue-asses"/,
      );
    },
  );
});

test("an unknown role key fails instead of falling back", async () => {
  await withConfig(
    {
      profiles: { primary: PRIMARY, strong: STRONG },
      workflows: { "pr-prepare": { correctionn: "primary" } },
    },
    (path) => {
      assert.throws(
        () => resolveWorkflowModels({ workflow: "pr-prepare", configPath: path }),
        /Unknown model role "correctionn" for workflow "pr-prepare".*Known roles: correction, diagnosis/,
      );
    },
  );
});

test("fallbacks are preserved and ordered, including an identical fallback", async () => {
  const alternate = { instanceId: "opencode", model: "example/alternate-model" };
  await withConfig(
    {
      profiles: {
        primary: { ...PRIMARY, fallbacks: [PRIMARY, alternate] },
        strong: STRONG,
      },
    },
    (path) => {
      const models = resolveWorkflowModels({ workflow: "issue-assess", configPath: path });
      assert.deepEqual(models.assessment.fallbacks, [PRIMARY, alternate]);
      assert.deepEqual(modelCandidates(models.assessment), [PRIMARY, PRIMARY, alternate]);
      assert.deepEqual(configuredModelEntries("assessment", models.assessment), [
        { role: "assessment", instanceId: PRIMARY.instanceId, model: PRIMARY.model, used: false, available: true },
        { role: "assessment", instanceId: PRIMARY.instanceId, model: PRIMARY.model, used: false, available: true },
        { role: "assessment", instanceId: alternate.instanceId, model: alternate.model, used: false, available: true },
      ]);
    },
  );
});

test("a malformed fallback fails instead of being skipped", async () => {
  await withConfig(
    {
      profiles: {
        primary: { ...PRIMARY, fallbacks: [{ instanceId: "opencode" }] },
        strong: STRONG,
      },
    },
    (path) => {
      assert.throws(
        () => resolveWorkflowModels({ workflow: "issue-assess", configPath: path }),
        /profiles\.primary\.fallbacks\[0\] in .* has no non-empty "model"/,
      );
    },
  );
});

test("fallback classification covers availability failures but not task or output failures", () => {
  for (const reason of [
    "Model unavailable: commandcode/definitely-not-a-model",
    "the agent's turn was cut short: failed",
    "the agent could not be started: 429 Too Many Requests",
    "resource_exhausted: quota exceeded",
    "401 Unauthorized",
    "403 Forbidden",
    "503 Service Unavailable",
    "ECONNREFUSED",
  ]) {
    assert.equal(isAvailabilityFailure(reason), true, reason);
  }
  for (const reason of [
    "the agent's result did not fit: expected string",
    "the agent did not return a result: its turn ended with none accepted",
    "the agent's turn was stopped: it was not done after 25 minutes",
    "assertion failed: expected 1 test to pass",
    "the correction produced incorrect code",
  ]) {
    assert.equal(isAvailabilityFailure(reason), false, reason);
  }
});

function effect(value: unknown) {
  return { [Symbol.iterator]: function* () { return value; } };
}

function runAgentEffect(makeEffect: () => any) {
  const previous = (globalThis as any).Effect;
  (globalThis as any).Effect = { gen: (fn: any) => fn() };
  try {
    const input = makeEffect();
    let step = input.next();
    while (!step.done) step = input.next(step.value);
    return step.value;
  } finally {
    (globalThis as any).Effect = previous;
  }
}

function fallbackHarness(
  results: Array<{ outcome: "done" | "failed"; reason?: string; value?: unknown }>,
  beforeFallback?: (failure: any) => unknown,
) {
  const calls: string[] = [];
  const agent = {
    try: (name: string) => {
      calls.push(name);
      return effect(results.shift());
    },
  };
  const input = {
    agent,
    name: "probe",
    role: "probe",
    model: { ...PRIMARY, fallbacks: [PRIMARY] },
    options: { project: "/tmp" },
    ...(beforeFallback ? { beforeFallback: (failure: any) => beforeFallback(failure) } : {}),
  };
  return { calls, run: () => runAgentEffect(() => agentWithFallback(input)) };
}

test("an available primary does not try the fallback", () => {
  const harness = fallbackHarness([{ outcome: "done", value: "ok" }]);
  const result = harness.run();
  assert.deepEqual(harness.calls, ["probe"]);
  assert.equal(result.attempts.length, 1);
  assert.equal(result.attempts[0].used, true);
  assert.equal(result.model.model, PRIMARY.model);
});

test("an availability failure falls back once", () => {
  const harness = fallbackHarness([
    { outcome: "failed", reason: "the agent's turn was cut short: failed" },
    { outcome: "done", value: "ok" },
  ]);
  const result = harness.run();
  assert.deepEqual(harness.calls, ["probe", "probe-fallback-1"]);
  assert.deepEqual(result.attempts.map((attempt: any) => attempt.used), [false, true]);
  assert.match(result.attempts[0].reason, /cut short/);
  assert.equal(result.model.model, PRIMARY.model);
});

test("an output failure does not fall back", () => {
  const harness = fallbackHarness([
    { outcome: "failed", reason: "the agent's result did not fit: expected string" },
  ]);
  const result = harness.run();
  assert.deepEqual(harness.calls, ["probe"]);
  assert.equal(result.attempts.length, 1);
  assert.equal(result.attempts[0].available, true);
});

test("an identical fallback is a single bounded retry", () => {
  const harness = fallbackHarness([
    { outcome: "failed", reason: "429 rate limit" },
    { outcome: "failed", reason: "429 rate limit" },
  ]);
  const result = harness.run();
  assert.deepEqual(harness.calls, ["probe", "probe-fallback-1"]);
  assert.equal(result.attempts.length, 2);
  assert.equal(result.outcome, "failed");
});

test("a mutating fallback is refused when reconciliation finds changes", () => {
  const harness = fallbackHarness(
    [{ outcome: "failed", reason: "the agent's turn was cut short: failed" }],
    () => effect({ safe: false, detail: "left 2 changed files" }),
  );
  const result = harness.run();
  assert.deepEqual(harness.calls, ["probe"]);
  assert.equal(result.fallbackBlocked.detail, "left 2 changed files");
  assert.equal(result.attempts.length, 1);
});

test("a mutating fallback proceeds when reconciliation is clean", () => {
  const harness = fallbackHarness(
    [
      { outcome: "failed", reason: "the agent's turn was cut short: failed" },
      { outcome: "done", value: "ok" },
    ],
    () => effect({ safe: true, detail: "" }),
  );
  const result = harness.run();
  assert.deepEqual(harness.calls, ["probe", "probe-fallback-1"]);
  assert.equal(result.attempts[1].used, true);
});

const WORKFLOW_ROOT = fileURLToPath(new URL("../workflows", import.meta.url));

async function workflowSources(): Promise<Array<{ path: string; text: string }>> {
  const files = await readdir(WORKFLOW_ROOT, { recursive: true, withFileTypes: true });
  const sources = [];
  for (const entry of files) {
    if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
    const path = join(entry.parentPath, entry.name);
    sources.push({ path, text: await readFile(path, "utf8") });
  }
  return sources;
}

test("every agent-driven workflow resolves through the shared configuration", async () => {
  const sources = await workflowSources();
  let checked = 0;
  for (const source of sources) {
    if (source.path.includes(`${WORKFLOW_ROOT}/models/`)) continue;
    if (!/\bagent(?:\.try)?\s*\(|\bagentWithFallback\s*\(/.test(source.text)) continue;
    checked += 1;
    assert.match(source.text, /resolveWorkflowModels/, `${source.path} must import resolveWorkflowModels`);
    assert.match(source.text, /agentWithFallback/, `${source.path} must start agents through the fallback runner`);
    assert.match(source.text, /step\("models"/, `${source.path} must resolve models in a journaled step`);
    const names = [...source.text.matchAll(/resolveWorkflowModels\(\{\s*workflow:\s*"([^"]+)"/g)]
      .map((match) => match[1]);
    assert.ok(names.length > 0, `${source.path} must name its workflow`);
    for (const name of names) {
      assert.ok(name in WORKFLOW_ROLES, `${source.path} workflow "${name}" is missing from WORKFLOW_ROLES`);
    }
    assert.doesNotMatch(source.text, /opencode-go\//, `${source.path} still hardcodes an OpenCode Go model`);
    assert.doesNotMatch(
      source.text,
      /\bmodel:\s*["'`][^"'`]*\/[^"'`]*["'`]/,
      `${source.path} hardcodes a provider/model string`,
    );
    assert.doesNotMatch(
      source.text,
      /\bmodel:\s*\{[\s\S]{0,80}?instanceId:\s*["'`]/,
      `${source.path} hardcodes a model object`,
    );
    assert.doesNotMatch(
      source.text,
      /\binstanceId:\s*["'`]/,
      `${source.path} hardcodes a provider instance`,
    );
  }
  assert.ok(checked >= 5, `expected at least 5 agent-driven definitions, checked ${checked}`);
});

