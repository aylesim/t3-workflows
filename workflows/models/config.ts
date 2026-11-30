// Central model configuration shared by every workflow in this repository.
//
// This helper lives in a subfolder because the T3 loader treats top-level
// workflow files as definitions but ignores subfolders. Editing it requires a
// T3 restart (or a new module path) so imported helpers are re-read; editing
// ~/.config/t3-workflows/models.json needs no restart because it is read inside
// the journaled models step on every run.
//
// Personal provider preferences live outside the repository, at
// ~/.config/t3-workflows/models.json. Workflow code only names the two shared
// profiles, so switching provider or model does not touch a workflow body.
//
// Resolution precedence per role:
//   1. explicit invocation override (payload.models.<role>)
//   2. workflows.<workflow>.<role> in the config file
//   3. the role's shared profile (profiles.primary or profiles.strong)
//
// There is no fallback. A missing file, profile, role or malformed model fails
// with an actionable message instead of silently using another provider. The
// resolver is called inside a journaled step, so a running or recoverable run
// keeps the models it resolved even if the file changes later.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type ModelOption = {
  id: string;
  value: string | number | boolean;
};

export type ModelSpec = {
  instanceId: string;
  model: string;
  options?: ModelOption[];
};

export type ModelConfig = {
  profiles?: Record<string, unknown>;
  workflows?: Record<string, Record<string, unknown>>;
};

export const DEFAULT_MODEL_CONFIG_PATH = join(
  homedir(),
  ".config",
  "t3-workflows",
  "models.json",
);

// Role -> shared profile. The OpenCode runtime instance is always named by the
// model entry itself; these mappings only choose primary or strong.
export const WORKFLOW_ROLES: Record<string, Record<string, string>> = {
  "issue-assess": {
    assessment: "primary",
    stronger: "strong",
  },
  "issue-decompose": {
    decomposition: "primary",
    assessment: "primary",
    stronger: "strong",
  },
  "pr-prepare": {
    correction: "primary",
    diagnosis: "strong",
  },
  "codebase-analysis": {
    explore: "primary",
    analyze: "strong",
  },
};

export function readModelConfig(configPath: string = DEFAULT_MODEL_CONFIG_PATH): ModelConfig {
  let text: string;
  try {
    text = readFileSync(configPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        `No model configuration at ${configPath}. Create it with "primary" and "strong" profiles; ` +
          "see docs/models.example.json. No fallback model is used.",
      );
    }
    throw new Error(`Could not read model configuration at ${configPath}: ${String(error)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`Model configuration at ${configPath} is not valid JSON: ${String(error)}`);
  }
  if (!isObject(parsed)) {
    throw new Error(`Model configuration at ${configPath} must be a JSON object.`);
  }
  if (parsed.profiles !== undefined && !isObject(parsed.profiles)) {
    throw new Error(`"profiles" in ${configPath} must be an object.`);
  }
  if (parsed.workflows !== undefined && !isObject(parsed.workflows)) {
    throw new Error(`"workflows" in ${configPath} must be an object.`);
  }
  if (isObject(parsed.workflows)) {
    const known = Object.keys(WORKFLOW_ROLES).sort();
    for (const workflow of Object.keys(parsed.workflows)) {
      if (!(workflow in WORKFLOW_ROLES)) {
        throw new Error(
          `Unknown workflow "${workflow}" in ${configPath}. Workflows with model roles: ${known.join(", ")}. ` +
            "No fallback model is used.",
        );
      }
    }
  }
  return parsed as ModelConfig;
}

/**
 * Resolve every model role for one workflow.
 *
 * `overrides` is the workflow's optional payload models map. `roles` defaults
 * to the central WORKFLOW_ROLES entry for `workflow`; pass it explicitly only
 * when a definition needs a different role set.
 */
export function resolveWorkflowModels(input: {
  workflow: string;
  roles?: Record<string, string>;
  overrides?: Record<string, ModelSpec | undefined>;
  configPath?: string;
}): Record<string, ModelSpec> {
  const configPath = input.configPath ?? DEFAULT_MODEL_CONFIG_PATH;
  const config = readModelConfig(configPath);
  const roles = input.roles ?? WORKFLOW_ROLES[input.workflow];
  if (!roles || Object.keys(roles).length === 0) {
    throw new Error(
      `No model roles are defined for workflow "${input.workflow}". Add them to WORKFLOW_ROLES in workflows/models/config.ts.`,
    );
  }

  const workflowConfig = workflowSection(config, input.workflow, configPath);
  const knownRoles = Object.keys(roles).sort();
  for (const role of Object.keys(workflowConfig)) {
    if (!(role in roles)) {
      throw new Error(
        `Unknown model role "${role}" for workflow "${input.workflow}" in ${configPath}. ` +
          `Known roles: ${knownRoles.join(", ")}. No fallback model is used.`,
      );
    }
  }
  const models: Record<string, ModelSpec> = {};

  for (const [role, defaultProfile] of Object.entries(roles)) {
    const override = input.overrides?.[role];
    if (override !== undefined) {
      models[role] = normalizeModel(override, `payload.models.${role}`, configPath);
      continue;
    }

    const specific = workflowConfig[role];
    if (specific !== undefined) {
      if (typeof specific === "string") {
        models[role] = profileModel(config, specific, configPath, role, input.workflow);
      } else {
        models[role] = normalizeModel(
          specific,
          `workflows.${input.workflow}.${role}`,
          configPath,
        );
      }
      continue;
    }

    models[role] = profileModel(config, defaultProfile, configPath, role, input.workflow);
  }

  return models;
}

function workflowSection(
  config: ModelConfig,
  workflow: string,
  configPath: string,
): Record<string, unknown> {
  const section = config.workflows?.[workflow];
  if (section === undefined) return {};
  if (!isObject(section)) {
    throw new Error(`"workflows.${workflow}" in ${configPath} must be an object.`);
  }
  return section;
}

function profileModel(
  config: ModelConfig,
  name: string,
  configPath: string,
  role: string,
  workflow: string,
): ModelSpec {
  if (!isObject(config.profiles)) {
    throw new Error(
      `"profiles" is missing from ${configPath}; workflow "${workflow}" role "${role}" needs profile "${name}". ` +
        "No fallback model is used.",
    );
  }
  const value = config.profiles[name];
  if (value === undefined) {
    const available = Object.keys(config.profiles).sort().join(", ") || "none";
    throw new Error(
      `Model profile "${name}" is not defined in ${configPath} ` +
        `(workflow "${workflow}", role "${role}"). Available profiles: ${available}. ` +
        "No fallback model is used.",
    );
  }
  return normalizeModel(value, `profiles.${name}`, configPath);
}

function normalizeModel(value: unknown, context: string, configPath: string): ModelSpec {
  if (!isObject(value)) {
    throw new Error(`${context} in ${configPath} must be an object with "instanceId" and "model".`);
  }
  if (typeof value.instanceId !== "string" || value.instanceId.trim() === "") {
    throw new Error(`${context} in ${configPath} has no non-empty "instanceId".`);
  }
  if (typeof value.model !== "string" || value.model.trim() === "") {
    throw new Error(`${context} in ${configPath} has no non-empty "model".`);
  }

  let options: ModelOption[] | undefined;
  if (value.options !== undefined) {
    if (!Array.isArray(value.options)) {
      throw new Error(`${context}.options in ${configPath} must be an array.`);
    }
    options = value.options.map((option, index) => {
      if (!isObject(option)) {
        throw new Error(`${context}.options[${index}] in ${configPath} must be an object.`);
      }
      if (typeof option.id !== "string" || option.id.trim() === "") {
        throw new Error(`${context}.options[${index}] in ${configPath} has no non-empty "id".`);
      }
      const type = typeof option.value;
      if (type !== "string" && type !== "number" && type !== "boolean") {
        throw new Error(
          `${context}.options[${index}] in ${configPath} must have a string, number or boolean "value".`,
        );
      }
      return { id: option.id, value: option.value as string | number | boolean };
    });
  }

  return {
    instanceId: value.instanceId,
    model: value.model,
    ...(options ? { options } : {}),
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
