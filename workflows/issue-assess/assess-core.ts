// Pure, deterministic routing and staleness logic for issue-assess.
// No T3, Effect, GitHub or filesystem access: this module is unit-tested.

export interface LabelMapping {
  needsTriage: string[];
  needsInfo: string[];
  readyForAgent: string[];
  readyForHuman: string[];
  wontfix: string[];
  wayfinderPrefix: string;
}

export const DEFAULT_LABELS: LabelMapping = {
  needsTriage: ["needs-triage"],
  needsInfo: ["needs-info"],
  readyForAgent: ["ready-for-agent", "ready"],
  readyForHuman: ["ready-for-human"],
  wontfix: ["wontfix", "invalid"],
  wayfinderPrefix: "wayfinder:",
};

export type Outcome =
  | "ready"
  | "needs-decomposition"
  | "already-implemented"
  | "partially-implemented"
  | "superseded"
  | "blocked-dependency"
  | "needs-info"
  | "needs-triage"
  | "requires-human"
  | "already-in-progress"
  | "not-implementation-issue"
  | "assessment-inconclusive";

export interface Routing {
  kind:
    | "wayfinder"
    | "wontfix"
    | "needs-triage"
    | "needs-info"
    | "ready-for-human"
    | "ready-for-agent"
    | "unlabelled";
  outcome: Outcome;
  reason: string;
  excluded: boolean;
}

export interface LinkedIssue {
  number: number;
  title: string;
  state: string;
  url: string;
  relation: "parent" | "spec" | "sub-issue" | "dependency" | "reference";
  labels: string[];
}

export interface ExistingPullRequest {
  number: number;
  title: string;
  state: string;
  url: string;
  isDraft: boolean;
  mergedAt: string | null;
}

export interface IssueFacts {
  labels: string[];
  state: string;
  linked: LinkedIssue[];
  pullRequests: ExistingPullRequest[];
  body: string;
}

export interface LabelRouting {
  routing: Routing;
  wayfinderLabels: string[];
}

export function normalizeLabels(labels: string[]): string[] {
  return [...new Set(labels.map((label) => label.trim().toLowerCase()).filter(Boolean))];
}

export function routeLabels(labels: string[], mapping: LabelMapping = DEFAULT_LABELS): LabelRouting {
  const normal = normalizeLabels(labels);
  const wayfinderLabels = normal.filter((label) => label.startsWith(mapping.wayfinderPrefix.toLowerCase()));
  if (wayfinderLabels.length > 0) {
    return {
      routing: {
        kind: "wayfinder",
        outcome: "not-implementation-issue",
        reason: `Wayfinder label(s): ${wayfinderLabels.join(", ")}`,
        excluded: true,
      },
      wayfinderLabels,
    };
  }
  if (normal.some((label) => mapping.wontfix.includes(label))) {
    return {
      routing: { kind: "wontfix", outcome: "not-implementation-issue", reason: "Issue is marked wontfix/invalid", excluded: true },
      wayfinderLabels,
    };
  }
  if (normal.some((label) => mapping.needsTriage.includes(label))) {
    return {
      routing: { kind: "needs-triage", outcome: "needs-triage", reason: "Issue is explicitly marked needs-triage", excluded: false },
      wayfinderLabels,
    };
  }
  if (normal.some((label) => mapping.needsInfo.includes(label))) {
    return {
      routing: { kind: "needs-info", outcome: "needs-info", reason: "Issue is explicitly marked needs-info", excluded: false },
      wayfinderLabels,
    };
  }
  if (normal.some((label) => mapping.readyForHuman.includes(label))) {
    return {
      routing: { kind: "ready-for-human", outcome: "requires-human", reason: "Issue is marked ready-for-human", excluded: false },
      wayfinderLabels,
    };
  }
  if (normal.some((label) => mapping.readyForAgent.includes(label))) {
    return {
      routing: { kind: "ready-for-agent", outcome: "ready", reason: "Issue carries a ready-for-agent label", excluded: false },
      wayfinderLabels,
    };
  }
  return {
    routing: {
      kind: "unlabelled",
      outcome: "needs-triage",
      reason: "No ready-for-agent assessment label is present; missing labels are not proof of readiness",
      excluded: false,
    },
    wayfinderLabels,
  };
}

export interface RequirementExtraction {
  original: string;
  acceptanceCriteria: string[];
  explicitDependencies: number[];
  explicitParent: number | null;
  explicitSpec: number | null;
}

export function extractRequirements(body: string): RequirementExtraction {
  const acceptance: string[] = [];
  const lines = body.split(/\r?\n/);
  let inAcceptance = false;
  for (const line of lines) {
    const heading = line.match(/^\s*#{1,6}\s+(.+)$/);
    if (heading) {
      inAcceptance = /acceptance|definition of done|done when|criteria|requisiti|risultato|prova/i.test(heading[1]);
      continue;
    }
    if (!inAcceptance) continue;
    const checkbox = line.match(/^\s*[-*]\s*\[[ xX]\]\s+(.+)$/);
    const bullet = line.match(/^\s*[-*]\s+(.+)$/);
    const value = (checkbox?.[1] ?? bullet?.[1] ?? "").trim();
    if (value && value.length > 3) acceptance.push(value);
  }
  const dependencyNumbers = new Set<number>();
  for (const match of body.matchAll(/(?:depends on|blocked by|blocker|dipend(?:e|enza) da|bloccat[oa] da)\s*:?\s*#(\d+)/gi)) {
    dependencyNumbers.add(Number(match[1]));
  }
  const parent = body.match(/(?:parent|part of|epic|madre)\s*:?\s*#(\d+)/i);
  const spec = body.match(/(?:spec|specification|specifica)\s*:?\s*#(\d+)/i);
  return {
    original: body.trim(),
    acceptanceCriteria: [...new Set(acceptance)].slice(0, 20),
    explicitDependencies: [...dependencyNumbers].sort((a, b) => a - b),
    explicitParent: parent ? Number(parent[1]) : null,
    explicitSpec: spec ? Number(spec[1]) : null,
  };
}

const OUTCOME_PRIORITY: Outcome[] = [
  "not-implementation-issue",
  "already-in-progress",
  "already-implemented",
  "superseded",
  "blocked-dependency",
  "needs-info",
  "needs-triage",
  "requires-human",
  "needs-decomposition",
  "partially-implemented",
  "assessment-inconclusive",
  "ready",
];

export function combineOutcome(input: {
  routing: Routing;
  agentOutcome: Outcome;
  hasOpenPullRequest: boolean;
  hasMergedPullRequest: boolean;
  explicitOpenDependency: boolean;
  decompositionRecommended: boolean;
  confidence: "low" | "medium" | "high";
  contradictions: string[];
  strongerOutcome?: Outcome;
}): { outcome: Outcome; rationale: string } {
  if (input.routing.excluded) return { outcome: input.routing.outcome, rationale: input.routing.reason };
  if (input.hasOpenPullRequest) {
    return { outcome: "already-in-progress", rationale: "An open pull request already references this issue" };
  }
  if (input.explicitOpenDependency) {
    return { outcome: "blocked-dependency", rationale: "An explicitly declared dependency is still open" };
  }
  if (input.routing.kind === "needs-triage" || input.routing.kind === "unlabelled") {
    return { outcome: "needs-triage", rationale: input.routing.reason };
  }
  if (input.routing.kind === "needs-info") return { outcome: "needs-info", rationale: input.routing.reason };
  if (input.routing.kind === "ready-for-human") return { outcome: "requires-human", rationale: input.routing.reason };

  const agent = input.decompositionRecommended && input.agentOutcome === "ready" ? "needs-decomposition" : input.agentOutcome;
  const stronger = input.strongerOutcome;
  if (stronger) {
    if (stronger !== agent) {
      return {
        outcome: "assessment-inconclusive",
        rationale: `The initial and stronger assessments disagree (${agent} vs ${stronger}); human review is needed`,
      };
    }
    return { outcome: stronger, rationale: "Both assessment models agree" };
  }
  if (input.confidence === "low" || (input.contradictions.length > 0 && input.confidence !== "high")) {
    return {
      outcome: "assessment-inconclusive",
      rationale: "Assessment confidence is low or the evidence contains unresolved contradictions",
    };
  }
  if (input.hasMergedPullRequest && agent === "ready") {
    return {
      outcome: "already-implemented",
      rationale: "A merged pull request references this issue and the assessment found implementation evidence",
    };
  }
  if (!OUTCOME_PRIORITY.includes(agent)) {
    return { outcome: "assessment-inconclusive", rationale: "Agent returned an unknown outcome" };
  }
  return { outcome: agent, rationale: "Agent assessment with no deterministic blocker" };
}

export interface StalenessInput {
  assessedBaseSha: string;
  assessedIssueUpdatedAt: string;
  assessedState: string;
  currentBaseSha: string;
  currentIssueUpdatedAt: string;
  currentState: string;
}

export function isAssessmentStale(input: StalenessInput): { stale: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (input.assessedBaseSha !== input.currentBaseSha) reasons.push("base-commit-changed");
  if (input.assessedIssueUpdatedAt !== input.currentIssueUpdatedAt) reasons.push("issue-updated");
  if (input.assessedState !== input.currentState) reasons.push("issue-state-changed");
  return { stale: reasons.length > 0, reasons };
}

export function selectRelevantPaths(input: {
  paths: string[];
  title: string;
  body: string;
  conventions?: { instructions?: string[]; context?: string[]; glossary?: string[]; adr?: string[]; include?: string[] };
  limit?: number;
}): string[] {
  const terms = new Set(
    `${input.title} ${input.body}`
      .toLowerCase()
      .split(/[^a-z0-9àèéìòù]+/)
      .filter((term) => term.length >= 4),
  );
  const exact = new Set([
    ...(input.conventions?.instructions ?? ["AGENTS.md", "CLAUDE.md"]),
    ...(input.conventions?.context ?? ["CONTEXT.md"]),
    ...(input.conventions?.glossary ?? ["GLOSSARY.md"]),
  ]);
  const prefixes = [
    ...(input.conventions?.adr ?? ["docs/adr/", "docs/adrs/"]),
    ...(input.conventions?.include ?? ["docs/"]),
  ];
  const scored = input.paths
    .filter((path) => /\.(md|mdx|txt)$/i.test(path))
    .filter((path) => exact.has(path) || prefixes.some((prefix) => path.startsWith(prefix)) || path === "README.md")
    .map((path) => {
      let score = 0;
      if (exact.has(path)) score += 100;
      if (prefixes.some((prefix) => path.startsWith(prefix))) score += 20;
      if (/adr|decision/i.test(path)) score += 10;
      const lower = path.toLowerCase();
      for (const term of terms) if (lower.includes(term)) score += 5;
      return { path, score };
    })
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return scored.slice(0, input.limit ?? 8).map((entry) => entry.path);
}
