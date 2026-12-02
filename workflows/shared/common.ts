// Small shared helpers for the three lifecycle workflows.
//
// Deliberately not a framework: each helper replaces a copy that would
// otherwise appear in three definitions, and nothing here decides policy.
// `resolveWorkflowModels` remains the single model authority; these helpers only
// pick a profile name.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type SkillFacts = {
  requested: string;
  path: string;
  available: boolean;
  text: string;
};

/** Skill availability is checked on disk; loading stays agent-reported. */
export function resolveSkill(name: string, project: string, explicit?: string): SkillFacts {
  const candidates = [
    ...(explicit ? [explicit] : []),
    join(project, ".agents", "skills", name, "SKILL.md"),
    join(project, ".opencode", "skills", name, "SKILL.md"),
    join(project, ".claude", "skills", name, "SKILL.md"),
    join(project, ".codex", "skills", name, "SKILL.md"),
    join(homedir(), ".agents", "skills", name, "SKILL.md"),
    join(homedir(), ".config", "agents", "skills", name, "SKILL.md"),
  ];
  const path = candidates.find((candidate) => existsSync(candidate)) ?? candidates[candidates.length - 1];
  try {
    return {
      requested: name,
      path,
      available: true,
      text: readFileSync(path, "utf8").slice(0, 12_000),
    };
  } catch {
    return { requested: name, path, available: false, text: "" };
  }
}

export function skillLine(skill: SkillFacts | null | undefined): string {
  if (!skill) return "";
  return skill.available
    ? `Skill ${skill.requested} at ${skill.path}: follow it.`
    : `Skill ${skill.requested} is not installed at ${skill.path}; follow this brief without it.`;
}

/** Bounded integers from optional payload numbers. */
export function numberInRange(value: unknown, fallback: number, min: number, max: number): number {
  const candidate = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(max, Math.max(min, candidate));
}

export function timeoutMinutes(value: unknown, fallback: number): number {
  const match = String(value ?? "").match(/(\d+)/);
  return numberInRange(match ? Number(match[1]) : fallback, fallback, 1, 120);
}

/** A bounded, deduplicated, truncation-honest excerpt list for a brief. */
export function excerpt(lines: string[], limit = 24_000): string {
  const joined = lines.filter((line) => line && line.trim() !== "").join("\n\n");
  return joined.length > limit ? `${joined.slice(0, limit)}\n\n(truncated)` : joined;
}

/** Deterministic JSON for a brief; never a provider-specific format. */
export function briefJson(value: unknown, limit = 12_000): string {
  const text = JSON.stringify(value ?? null, null, 2);
  return text.length > limit ? `${text.slice(0, limit)}\n…(truncated)` : text;
}

/** True when a reason is a provider availability failure. Kept as one predicate. */
export function isUnavailable(reason: string): boolean {
  return /rate[\s-]?limit|\b429\b|quota|resource[\s_-]?exhausted|model[^.]*unavailable|no such model|unknown model|unauthorized|forbidden|\b40[13]\b|overloaded|at capacity|service unavailable|\b50[234]\b|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|could not be started|turn was cut short/i.test(
    String(reason ?? ""),
  );
}
