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

export interface PullRequestReference {
  title?: string | null;
  body?: string | null;
  closingIssuesReferences?: Array<{ number?: number }>;
}

/**
 * GitHub's search for `#<issue>` is fuzzy and can return unrelated pull
 * requests. A PR only covers an issue when it names that exact issue in its
 * title/body or GitHub records it as a closing reference. Without this check an
 * unrelated open PR turns every other issue in the repository into
 * already-in-progress.
 */
export function pullRequestReferencesIssue(pr: PullRequestReference, issueNumber: number): boolean {
  if ((pr.closingIssuesReferences ?? []).some((reference) => Number(reference?.number) === issueNumber)) {
    return true;
  }
  const exact = new RegExp(`(^|[^0-9])#${issueNumber}(?![0-9])`);
  return exact.test(pr.title ?? "") || exact.test(pr.body ?? "");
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
  status: "complete" | "partial" | "none";
  headingsFound: string[];
  limitation: string | null;
}

export const DEFAULT_ACCEPTANCE_HEADINGS = [
  "acceptance criteria",
  "definition of done",
  "done when",
  "criteri di accettazione",
  "criteri",
  "requisiti",
  "risultato e prova",
  "criterios de aceptación",
  "criterios de aceptacion",
  "criterios",
  "critères d'acceptation",
  "criteres d'acceptation",
  "akzeptanzkriterien",
  "critérios de aceitação",
  "criterios de aceitacao",
  "acceptatiecriteria",
  "sucesso",
];

function headingMatches(line: string, headings: string[]): string | null {
  const match = line.match(/^\s*#{1,6}\s+(.+?)\s*$/);
  if (!match) return null;
  const normalized = match[1].replace(/\(.*\)\s*$/, "").trim().toLowerCase().replace(/:$/, "");
  const found = headings.find((heading) => normalized === heading || normalized.startsWith(`${heading} `));
  return found ?? null;
}

export function extractRequirements(
  body: string,
  acceptanceHeadings: string[] = DEFAULT_ACCEPTANCE_HEADINGS,
): RequirementExtraction {
  const headings = [...new Set([...DEFAULT_ACCEPTANCE_HEADINGS, ...acceptanceHeadings].map((h) => h.toLowerCase()))];
  const acceptance: string[] = [];
  const headingsFound: string[] = [];
  const lines = body.split(/\r?\n/);
  let inAcceptance = false;
  for (const line of lines) {
    const heading = headingMatches(line, headings);
    if (heading) {
      headingsFound.push(heading);
      inAcceptance = true;
      continue;
    }
    if (/^\s*#{1,6}\s+/.test(line)) {
      inAcceptance = false;
      continue;
    }
    if (!inAcceptance) continue;
    const checkbox = line.match(/^\s*[-*]\s*\[[ xX]\]\s+(.+)$/);
    const bullet = line.match(/^\s*[-*]\s+(.+)$/);
    const numbered = line.match(/^\s*\d+[.)]\s+(.+)$/);
    const value = (checkbox?.[1] ?? bullet?.[1] ?? numbered?.[1] ?? "").trim();
    if (value && value.length >= 3) acceptance.push(value);
  }
  const dependencyNumbers = new Set<number>();
  for (const match of body.matchAll(/(?:depends on|blocked by|blocker|dipend(?:e|enza) da|bloccat[oa] da)\s*:?\s*#(\d+)/gi)) {
    dependencyNumbers.add(Number(match[1]));
  }
  const parent = body.match(/(?:parent|part of|epic|madre)\s*:?\s*#(\d+)/i);
  const spec = body.match(/(?:spec|specification|specifica)\s*:?\s*#(\d+)/i);
  const status = acceptance.length > 0 ? "complete" : headingsFound.length > 0 ? "partial" : "none";
  return {
    original: body.trim(),
    acceptanceCriteria: [...new Set(acceptance)].slice(0, 30),
    explicitDependencies: [...dependencyNumbers].sort((a, b) => a - b),
    explicitParent: parent ? Number(parent[1]) : null,
    explicitSpec: spec ? Number(spec[1]) : null,
    status,
    headingsFound: [...new Set(headingsFound)],
    limitation:
      status === "none"
        ? "No configured acceptance-criteria heading was found; original requirements are preserved but structured criteria are incomplete."
        : status === "partial"
          ? `Heading(s) ${headingsFound.join(", ")} were found but no checklist or bullet requirements were extracted.`
          : null,
  };
}

export interface AssessmentDimensions {
  relevance: { status: "necessary" | "partially-implemented" | "implemented" | "superseded" | "uncertain"; rationale: string };
  requirements: { status: "sufficient" | "ambiguous" | "contradictory" | "requires-human-decision"; rationale: string };
  granularity: { status: "appropriate" | "large" | "oversized"; rationale: string; singleUnitJustification: string | null };
  dependencies: { status: "satisfied" | "partially-blocked" | "blocked"; blockedBy: number[]; rationale: string };
  decomposition: { recommended: boolean; rationale: string; slices: Array<{ id: string; title: string; requirementsCovered: string[]; dependencies: string[]; externalBlockers: string[]; humanAuthorization: string[]; independentlyImplementable: boolean }> };
  execution: { eligibility: "actionable" | "blocked" | "requires-external-intervention"; blockers: string[]; rationale: string };
}

export function deriveDimensions(input: {
  routing: Routing;
  assessment: any | null;
  completionOverall?: "complete" | "partial" | "unverified" | "contradicted";
  openDependency: boolean;
  openPullRequest: boolean;
  activeRun: boolean;
  requirementsExtraction: "complete" | "partial" | "none";
  /** Version 7 treated any listed ambiguity or missing decision as blocking. */
  legacyRequirementLists?: boolean;
}): AssessmentDimensions {
  const a = input.assessment;
  const relevanceStatus = a?.relevance?.status === "already-implemented" ? "implemented"
    : a?.relevance?.status === "partially-implemented" ? "partially-implemented"
    : a?.relevance?.status === "superseded" ? "superseded"
    : a?.relevance?.status === "unclear" ? "uncertain" : "necessary";
  const contradictory = (a?.requirements?.contradictions?.length ?? 0) > 0;
  // Requirement sufficiency is judged from evidence, not from a summary that
  // contradicts it. A blocking ambiguity or missing decision is captured in
  // `ambiguities`/`missingDecisions`; optional, non-blocking questions belong in
  // `unresolvedQuestions` and never appear here. When a list is non-empty the
  // structured evidence is inconsistent with `sufficient: true`, so the
  // assessment stays conservatively not-ready instead of trusting the summary.
  // `sufficient: false` remains a blocking signal even with empty lists. Version
  // 7 applies the same list rule and adds no extra summary check.
  const sufficient = a?.requirements?.sufficient;
  const humanDecision = input.legacyRequirementLists
    ? (a?.requirements?.missingDecisions?.length ?? 0) > 0 || input.routing.outcome === "requires-human"
    : input.routing.outcome === "requires-human" ||
      (a?.requirements?.missingDecisions?.length ?? 0) > 0;
  const completionAttention =
    input.completionOverall === "partial" ||
    input.completionOverall === "contradicted" ||
    (a?.completion?.criteria ?? []).some((criterion: any) => criterion.authorization === "missing");
  const ambiguous = input.legacyRequirementLists
    ? (a?.requirements?.ambiguities?.length ?? 0) > 0 || completionAttention || input.requirementsExtraction !== "complete"
    : input.requirementsExtraction !== "complete" ||
      sufficient === false ||
      (a?.requirements?.ambiguities?.length ?? 0) > 0 ||
      completionAttention;
  const requirementsStatus = contradictory ? "contradictory" : humanDecision ? "requires-human-decision" : ambiguous ? "ambiguous" : "sufficient";
  const size = a?.granularity?.size === "small" ? "appropriate" : a?.granularity?.size === "medium" ? "appropriate" : a?.granularity?.size === "large" ? "large" : a?.granularity?.size === "oversized" ? "oversized" : "appropriate";
  const decompositionRecommended = Boolean(a?.granularity?.decompositionRecommended);
  const slices = (a?.granularity?.slices ?? []).map((slice: any, index: number) => ({
    id: String(slice?.id ?? `slice-${index + 1}`),
    title: String(slice?.title ?? ""),
    requirementsCovered: Array.isArray(slice?.requirementsCovered) ? slice.requirementsCovered : [],
    dependencies: Array.isArray(slice?.dependencies) ? slice.dependencies : [],
    externalBlockers: Array.isArray(slice?.externalBlockers) ? slice.externalBlockers : [],
    humanAuthorization: Array.isArray(slice?.humanAuthorization) ? slice.humanAuthorization : [],
    independentlyImplementable: Boolean(slice?.independentlyImplementable),
  }));
  const blockedBy = input.openDependency ? [0] : [];
  const dependencyStatus = input.openDependency ? "blocked" : "satisfied";
  const executionBlockers: string[] = [];
  if (input.openPullRequest) executionBlockers.push("open-pull-request");
  if (input.activeRun) executionBlockers.push("active-run");
  if (input.openDependency) executionBlockers.push("open-dependency");
  if (requirementsStatus === "requires-human-decision") executionBlockers.push("human-decision");
  if (input.completionOverall === "contradicted") executionBlockers.push("contradicted-requirements");
  const eligibility = executionBlockers.length === 0 ? "actionable" : requirementsStatus === "requires-human-decision" ? "requires-external-intervention" : "blocked";
  return {
    relevance: { status: relevanceStatus, rationale: a?.relevance?.rationale ?? input.routing.reason },
    requirements: { status: requirementsStatus, rationale: a?.requirements ? "Derived from agent requirement evidence" : input.routing.reason },
    granularity: { status: size, rationale: a?.granularity?.rationale ?? "No agent granularity assessment", singleUnitJustification: a?.granularity?.singleUnitJustification || null },
    dependencies: { status: dependencyStatus, blockedBy, rationale: input.openDependency ? "An explicit dependency is open" : "No explicitly declared open dependency" },
    decomposition: {
      recommended: decompositionRecommended,
      rationale: decompositionRecommended
        ? `${a?.granularity?.rationale ?? "No decomposition rationale"}${
            slices.length === 0 ? " (slice metadata missing: no requirements, dependencies, blockers or authorization recorded)" : ""
          }`
        : (a?.granularity?.rationale ?? "No decomposition assessment"),
      slices,
    },
    execution: { eligibility, blockers: executionBlockers, rationale: executionBlockers.length ? "Execution is not currently actionable" : "No execution blocker observed" },
  };
}

export function effectiveCompletion(
  assessment: any | null,
  originalCriteriaCount = 0,
  options: { legacy?: boolean } = {},
): "complete" | "partial" | "unverified" | "contradicted" {
  const declared = assessment?.completion?.overall ?? "unverified";
  const criteria: any[] = assessment?.completion?.criteria ?? [];
  if (declared === "contradicted" || criteria.some((criterion) => criterion.status === "contradicted")) {
    return "contradicted";
  }
  if (criteria.some((criterion) => criterion.authorization === "missing")) return "partial";
  if (options.legacy) {
    if (criteria.some((criterion) => criterion.status === "partially-verified")) {
      return declared === "complete" ? "partial" : declared;
    }
    if (originalCriteriaCount > 0 && criteria.length < originalCriteriaCount) return "partial";
    if (declared === "complete" && criteria.some((criterion) => criterion.status === "unverified")) return "partial";
    return declared;
  }
  // Captured evidence decides downwards. A single partially-verified criterion
  // means some work exists, so an overall claim of "unverified" cannot turn it
  // into a greenfield issue eligible for a fresh implementation.
  if (criteria.some((criterion) => criterion.status === "partially-verified")) return "partial";
  if (originalCriteriaCount > 0 && criteria.length < originalCriteriaCount) {
    return declared === "complete" ? "partial" : declared;
  }
  if (declared === "complete" && criteria.some((criterion) => criterion.status === "unverified")) return "partial";
  // A completion claim with no criterion entries has no criterion-level
  // evidence; it must not be consumed as verified completion.
  if (declared === "complete" && criteria.length === 0) return "unverified";
  // Conversely, a verified criterion proves that the issue is not purely
  // unimplemented even when the overall field says "unverified".
  if (declared === "unverified" && criteria.some((criterion) => criterion.status === "verified")) return "partial";
  return declared;
}

export function explorationExhausted(input: {
  toolCallsReported: number;
  advisoryToolCalls: number;
  elapsedMs: number;
  timeoutMinutes: number;
  stoppedReason: string;
}): boolean {
  return (
    input.stoppedReason === "budget-exhausted" ||
    input.toolCallsReported >= input.advisoryToolCalls ||
    input.elapsedMs >= input.timeoutMinutes * 60_000 * 0.9
  );
}

export interface OutcomeOptions {
  /**
   * The corrected readiness contract: an honestly unverified completion is not
   * by itself evidence that the requirements are insufficient. Disabled for
   * version 7 so existing journals replay their original decision.
   */
  allowUnverifiedNewFeature?: boolean;
  /** Exploration stopped before the evidence was exhausted. */
  explorationExhausted?: boolean;
  /**
   * Assess the issue's evidence even when it carries no routing label.
   *
   * A routing label answers "who should look at this next?". It is not an
   * assessment input. Without this option an unlabelled issue is answered
   * `needs-triage` before any evidence is read, so a triage workflow that must
   * decide the route can never obtain the requirements evidence it exists to
   * produce: that is circular routing. `issue-triage` sets this and still
   * applies its own deterministic eligibility gate; no label is applied to
   * bypass anything. Default false keeps every existing caller unchanged.
   */
  labelIndependent?: boolean;
}

export function outcomeFromDimensions(
  dimensions: AssessmentDimensions,
  routing: Routing,
  completionOverall: "complete" | "partial" | "unverified" | "contradicted",
  options: OutcomeOptions = {},
): { outcome: Outcome; rationale: string } {
  if (routing.excluded) return { outcome: routing.outcome, rationale: routing.reason };
  if (!options.labelIndependent) {
    if (routing.kind === "needs-triage" || routing.kind === "unlabelled") return { outcome: "needs-triage", rationale: routing.reason };
    if (routing.kind === "needs-info") return { outcome: "needs-info", rationale: routing.reason };
    if (routing.kind === "ready-for-human") return { outcome: "requires-human", rationale: routing.reason };
  } else {
    // An explicit needs-info or ready-for-human label is a human statement about
    // the issue, not the absence of one; it keeps routing.
    if (routing.kind === "needs-info") return { outcome: "needs-info", rationale: routing.reason };
    if (routing.kind === "ready-for-human") return { outcome: "requires-human", rationale: routing.reason };
  }
  if (dimensions.execution.blockers.includes("active-run") || dimensions.execution.blockers.includes("open-pull-request")) {
    return { outcome: "already-in-progress", rationale: "An active run or open pull request already covers this issue" };
  }
  if (completionOverall === "contradicted") {
    return {
      outcome: "assessment-inconclusive",
      rationale: "Criterion-level evidence contradicts an original requirement; human review is needed",
    };
  }
  if (completionOverall === "complete" && dimensions.relevance.status === "implemented") {
    if (dimensions.requirements.status === "contradictory") {
      return {
        outcome: "assessment-inconclusive",
        rationale: "Implementation evidence is complete but an original requirement is contradicted; human review is needed",
      };
    }
    if (dimensions.requirements.status === "requires-human-decision") {
      return { outcome: "needs-info", rationale: "The implementation is complete but a human product decision remains" };
    }
    return { outcome: "already-implemented", rationale: "Every original criterion is verified against repository evidence" };
  }
  if (dimensions.decomposition.recommended) {
    return {
      outcome: "needs-decomposition",
      rationale: "Granularity assessment recommends independent slices; completion, requirement and blocker details remain visible in dimensions",
    };
  }
  if (completionOverall === "partial" || dimensions.relevance.status === "partially-implemented") {
    return { outcome: "partially-implemented", rationale: "Some original requirements are implemented, but at least one remains unverified or contradicted" };
  }
  if (dimensions.relevance.status === "superseded") return { outcome: "superseded", rationale: "Evidence shows a later decision superseded this issue" };
  if (dimensions.dependencies.status === "blocked") return { outcome: "blocked-dependency", rationale: "An explicit dependency is open" };
  if (dimensions.requirements.status === "contradictory") {
    return {
      outcome: "assessment-inconclusive",
      rationale: "Evidence contains an unresolved contradiction about an original requirement; human review is needed",
    };
  }
  if (dimensions.requirements.status === "requires-human-decision") {
    return { outcome: "needs-info", rationale: "Human product decisions are required" };
  }
  if (dimensions.granularity.status === "oversized" || (dimensions.granularity.status === "large" && !dimensions.granularity.singleUnitJustification)) {
    return { outcome: "needs-decomposition", rationale: "Large scope lacks a concrete single-unit justification" };
  }
  if (dimensions.requirements.status === "ambiguous") {
    return { outcome: "needs-info", rationale: "Requirements or evidence are insufficient" };
  }
  if (options.allowUnverifiedNewFeature) {
    // Completion evidence answers "does this already exist?", while requirement
    // sufficiency answers "is it clear what should exist?". Only the second
    // question gates a new feature, so read the remaining uncertainty explicitly
    // instead of treating every unverified completion as missing information.
    if (dimensions.relevance.status === "uncertain") {
      return {
        outcome: "assessment-inconclusive",
        rationale: "Existing behaviour could not be determined; readiness is not claimed without reliable relevance evidence",
      };
    }
    if (dimensions.relevance.status === "implemented" && completionOverall === "unverified") {
      return {
        outcome: "assessment-inconclusive",
        rationale: "The assessment claims an existing implementation without criterion-level completion evidence; readiness is not claimed",
      };
    }
    if (dimensions.relevance.status === "necessary" && completionOverall === "complete") {
      return {
        outcome: "assessment-inconclusive",
        rationale: "The assessment verifies every criterion while reporting the feature as absent; the evidence contradicts itself",
      };
    }
    if (options.explorationExhausted) {
      return {
        outcome: "assessment-inconclusive",
        rationale: "Exploration stopped before the evidence was exhausted; run the assessment again with more evidence before claiming readiness",
      };
    }
  } else if (completionOverall === "unverified") {
    // Version 7 keeps its original rule for stored journals.
    return { outcome: "needs-info", rationale: "Requirements or evidence are insufficient" };
  }
  return { outcome: "ready", rationale: "Requirements are sufficient, dependencies satisfied and granularity appropriate" };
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
