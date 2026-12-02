// Pure decision logic for issue-implement.
//
// Everything in this module is deterministic and free of T3 globals, Effect and
// I/O, so the workflow's safety and execution contracts are unit-tested with
// `node --test`. Agent judgment supplies facts (a plan, a diagnosis, a
// verification result); this module decides what those facts are allowed to
// cause.

import {
  classifyProgress,
  failureId,
  looksLikeSetupFailure,
  testId,
  type Classification,
  type Observation,
  type TestRecord,
} from "../pr-delivery/engine-logic.ts";

// ---------------------------------------------------------------------------
// Identity, workspace and ownership names.
// ---------------------------------------------------------------------------

/**
 * The issue lease key is owned by issue-decompose and imported, not
 * reimplemented: two definitions of the same key could normalize the repository
 * differently and let two workflows believe they own the same issue.
 */
export { issueLeaseKey } from "../issue-decompose/decompose-core-v2.ts";

export function normalizeRepository(repository: string): string {
  return repository.trim().toLowerCase().replace(/\.git$/, "");
}

/** Version-independent state namespace: a future version must not fork memory. */
export function stateKey(repository: string, issue: number): string {
  return `issue-implement/v1/${normalizeRepository(repository)}#${issue}/state`;
}

/**
 * Deterministic branch name. It depends only on the issue, so a rerun of the
 * same issue finds the branch it created instead of forking a second one.
 */
export function branchName(issue: number, prefix = "t3/issue"): string {
  const clean = prefix.replace(/\/+$/, "");
  return `${clean}-${issue}`;
}

// ---------------------------------------------------------------------------
// Requirements.
// ---------------------------------------------------------------------------

export interface Criterion {
  id: string;
  text: string;
  basis: "extracted" | "assessed" | "agent";
}

/**
 * Original extracted criteria are authoritative. An interpreted list is used
 * only when extraction was incomplete, and is labelled so a later reader can
 * tell interpretation from the original text.
 */
export function criteriaFor(input: {
  extracted: string[];
  interpreted: string[];
  extractionStatus: "complete" | "partial" | "none";
}): { criteria: Criterion[]; limitation: string | null } {
  if (input.extractionStatus === "complete" && input.extracted.length > 0) {
    return {
      criteria: input.extracted.map((text, index) => ({
        id: `C${index + 1}`,
        text,
        basis: "extracted" as const,
      })),
      limitation: null,
    };
  }
  if (input.interpreted.length > 0) {
    return {
      criteria: input.interpreted.map((text, index) => ({
        id: `C${index + 1}`,
        text,
        basis: "assessed" as const,
      })),
      limitation:
        "The issue has no complete acceptance-criteria section; criteria are the assessment's interpretation of the original text and the original requirements remain authoritative.",
    };
  }
  return {
    criteria: [],
    limitation:
      "No acceptance criteria were extracted or interpreted; final verification must derive them from the original issue text and report the limitation.",
  };
}

// ---------------------------------------------------------------------------
// Eligibility.
// ---------------------------------------------------------------------------

export interface LabelMapping {
  needsTriage: string[];
  needsInfo: string[];
  readyForAgent: string[];
  readyForHuman: string[];
  wontfix: string[];
  wayfinderPrefix: string;
}

export const DEFAULT_IMPLEMENTATION_LABELS: LabelMapping = {
  needsTriage: ["needs-triage"],
  needsInfo: ["needs-info"],
  readyForAgent: ["ready-for-agent", "ready"],
  readyForHuman: ["ready-for-human"],
  wontfix: ["wontfix", "invalid"],
  wayfinderPrefix: "wayfinder:",
};

export type ImplementationOutcome =
  | "ready"
  | "already-implemented"
  | "needs-decomposition"
  | "blocked-dependency"
  | "requires-human"
  | "assessment-inconclusive"
  | "implementation-incomplete"
  | "verification-failed"
  | "verification-unavailable"
  | "budget-exhausted"
  | "already-in-progress"
  | "interrupted";

export interface EligibilityFacts {
  labels: string[];
  state: string;
  openBlockedBy: number[];
  openChildren: number[];
  /**
   * Parent context. A GitHub parent is decomposition and organization, not an
   * execution dependency: an open parent never blocks its child. The fields are
   * carried so the planning brief can state the slice's place in the hierarchy,
   * and the deterministic gates deliberately do not read them as a blocker.
   */
  parentNumber: number | null;
  parentState: string | null;
  activeImplementation: Array<{ id: string; workflow: string; status: string }>;
  openPullRequests: Array<{ number: number; isDraft: boolean; body: string; headRefName: string }>;
  /** True when this issue already owns a pull request carrying its marker. */
  ownsPullRequest: boolean;
  assessmentOutcome: string | null;
  decompositionRecommended: boolean;
  granularity: string;
  requirementsStatus: string;
}

export interface EligibilityDecision {
  eligible: boolean;
  outcome: ImplementationOutcome | null;
  blockers: string[];
  reasons: string[];
  /** True when the workflow must not start a new implementation at all. */
  terminal: boolean;
}

/**
 * Deterministic pre-gate: everything checkable without an assessment.
 *
 * It runs before the assessment is invoked, so a decomposed parent or an
 * already-owned issue costs no model call. A ready label routes nothing here;
 * every fact comes from GitHub or the T3 run list.
 */
export function deterministicEligibility(
  facts: Omit<EligibilityFacts, "assessmentOutcome" | "decompositionRecommended" | "granularity" | "requirementsStatus">,
  mapping: LabelMapping = DEFAULT_IMPLEMENTATION_LABELS,
): EligibilityDecision {
  const labels = facts.labels.map((label) => label.toLowerCase());
  const blocked = (outcome: ImplementationOutcome, blocker: string, reason: string): EligibilityDecision => ({
    eligible: false,
    outcome,
    blockers: [blocker],
    reasons: [reason],
    terminal: true,
  });

  if (labels.some((label) => label.startsWith(mapping.wayfinderPrefix.toLowerCase()))) {
    return blocked(
      "requires-human",
      "wayfinder-issue",
      "Wayfinder work belongs to exploratory decision-making, not autonomous implementation.",
    );
  }
  if (labels.some((label) => mapping.wontfix.includes(label))) {
    return blocked("requires-human", "wontfix-issue", "Rejected or invalid work is not implemented.");
  }
  if (facts.state.toUpperCase() !== "OPEN") {
    return blocked(
      "requires-human",
      `issue-not-open:${facts.state}`,
      "The issue is not open, so there is nothing to implement.",
    );
  }
  if (labels.some((label) => mapping.needsInfo.includes(label))) {
    return blocked("requires-human", "needs-info-label", "The issue is explicitly waiting for information.");
  }
  if (labels.some((label) => mapping.needsTriage.includes(label))) {
    return blocked("requires-human", "needs-triage-label", "The issue has not been triaged.");
  }
  if (labels.some((label) => mapping.readyForHuman.includes(label))) {
    return blocked("requires-human", "ready-for-human-label", "The issue is reserved for a human implementer.");
  }

  // Resuming this workflow's own execution is always allowed: ownership, not
  // eligibility, is what the rest of the run depends on.
  if (facts.ownsPullRequest) {
    return {
      eligible: false,
      outcome: null,
      blockers: [],
      reasons: ["This issue already owns an implementation pull request; the run resumes it."],
      terminal: false,
    };
  }

  if (facts.openBlockedBy.length > 0) {
    return blocked(
      "blocked-dependency",
      `blocked-by:${facts.openBlockedBy.map((number) => `#${number}`).join(",")}`,
      "A native blocked-by relationship is still open; a ready label does not satisfy a dependency.",
    );
  }
  if (facts.openChildren.length > 0) {
    return blocked(
      "needs-decomposition",
      `decomposed-parent:${facts.openChildren.map((number) => `#${number}`).join(",")}`,
      "The issue has open sub-issues; its requirements belong to them.",
    );
  }
  // An open parent is intentionally not a blocker. Hierarchy records how a
  // parent was decomposed; only native blocked-by edges order execution. A
  // child of an open parent is the actionable slice, and rejecting it would
  // make the output of issue-decompose unimplementable until the parent closed.
  // The target issue remains the implementation scope: sibling and parent
  // requirements are context, never a silent expansion of that scope.
  if (facts.activeImplementation.length > 0) {
    const owner = facts.activeImplementation[0];
    return {
      eligible: false,
      outcome: "already-in-progress",
      blockers: [`active-implementation:${owner.workflow}:${owner.id}`],
      reasons: [`Another run (${owner.workflow} ${owner.id}) is active for this issue.`],
      terminal: true,
    };
  }
  if (facts.openPullRequests.length > 0) {
    const pullRequest = facts.openPullRequests[0];
    return blocked(
      "already-in-progress",
      `open-pull-request:${pullRequest.number}`,
      "An open pull request already references this issue and no implementation state owns it.",
    );
  }
  return { eligible: true, outcome: null, blockers: [], reasons: [], terminal: false };
}

/**
 * Assessment-dependent gate. It runs after a fresh assessment exists, so an
 * inconclusive or oversized issue never starts implementation.
 */
export function implementationEligibility(
  facts: EligibilityFacts,
  mapping: LabelMapping = DEFAULT_IMPLEMENTATION_LABELS,
): EligibilityDecision {
  const gate = deterministicEligibility(facts, mapping);
  if (!gate.eligible) return gate;

  const blocked = (outcome: ImplementationOutcome, blocker: string, reason: string): EligibilityDecision => ({
    eligible: false,
    outcome,
    blockers: [blocker],
    reasons: [reason],
    terminal: true,
  });

  if (facts.assessmentOutcome === "assessment-inconclusive") {
    return blocked(
      "assessment-inconclusive",
      "assessment-inconclusive",
      "The latest assessment is inconclusive; implement only after the disagreement is resolved.",
    );
  }
  if (facts.assessmentOutcome === "already-implemented") {
    return blocked(
      "already-implemented",
      "assessment-already-implemented",
      "The assessment reports the requirements already satisfied.",
    );
  }
  if (facts.assessmentOutcome === "needs-decomposition" || facts.decompositionRecommended) {
    return blocked(
      "needs-decomposition",
      "decomposition-recommended",
      "The assessment recommends independent slices; decompose before implementing.",
    );
  }
  if (facts.granularity === "oversized") {
    return blocked(
      "needs-decomposition",
      "granularity-oversized",
      "The issue is oversized for one implementation session.",
    );
  }
  if (facts.assessmentOutcome === "requires-human" || facts.requirementsStatus === "requires-human-decision") {
    return blocked(
      "requires-human",
      "human-decision-required",
      "An unresolved product decision belongs to a human.",
    );
  }
  if (facts.requirementsStatus === "contradictory") {
    return blocked(
      "assessment-inconclusive",
      "requirements-contradictory",
      "The requirements contradict each other or an accepted decision.",
    );
  }
  if (facts.assessmentOutcome === "blocked-dependency") {
    return blocked(
      "blocked-dependency",
      "assessment-blocked-dependency",
      "The assessment reports an unresolved blocking dependency.",
    );
  }
  if (facts.assessmentOutcome === "needs-info") {
    return blocked("requires-human", "assessment-needs-info", "The assessment requires human information.");
  }
  return { eligible: true, outcome: null, blockers: [], reasons: [], terminal: false };
}

// ---------------------------------------------------------------------------
// Plan validation.
// ---------------------------------------------------------------------------

export interface Behavior {
  id: string;
  description: string;
  criteria: string[];
  kind: "behavioral" | "mechanical";
  nonBehavioralReason: string;
}

export interface TddGroup {
  id: string;
  title: string;
  kind: "tracer" | "group";
  behaviorIds: string[];
  expectedRed: string;
  rationale: string;
}

export type ArchitecturalKind =
  | "shared-interface"
  | "public-contract"
  | "ownership-invariant"
  | "security-privacy"
  | "decision-conflict";

export interface ArchitecturalChange {
  kind: ArchitecturalKind;
  present: boolean;
  detail: string;
  evidence: string[];
}

export interface AgentSignal {
  question: string;
  uncertainty: string;
  sourceReferences: string[];
  whyItMatters: string;
  evidence: string[];
  whatToResolve: string;
}

export interface ImplementationPlan {
  summary: string;
  behaviors: Behavior[];
  groups: TddGroup[];
  architecturalChanges: ArchitecturalChange[];
  risks: string[];
  unresolvedQuestions: string[];
  agentSignal: AgentSignal | null;
  confidence: "low" | "medium" | "high";
  notes: string;
}

export interface PlanValidation {
  ok: boolean;
  errors: string[];
  warnings: string[];
  uncoveredCriteria: string[];
  assignedBehaviors: string[];
}

function slug(value: string): boolean {
  return /^[a-z][a-z0-9-]{1,39}$/.test(value);
}

/**
 * Structural validation of the initial plan. Semantic quality is an agent
 * judgment; this only rejects plans whose coverage or grouping cannot support
 * the execution loop (a behavior with no group can never be verified).
 */
export function validatePlan(input: {
  plan: ImplementationPlan;
  criteria: Criterion[];
  maxGroups: number;
  minGroupRationaleChars?: number;
}): PlanValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  const plan = input.plan;
  const minRationale = input.minGroupRationaleChars ?? 20;
  const criterionIds = new Set(input.criteria.map((criterion) => criterion.id));
  const behaviors = plan.behaviors ?? [];
  const groups = plan.groups ?? [];

  if (behaviors.length === 0) errors.push("The plan names no behavior.");
  if (groups.length === 0) errors.push("The plan names no TDD group.");
  if (groups.length > input.maxGroups) {
    errors.push(`The plan has ${groups.length} groups, above the configured maximum of ${input.maxGroups}.`);
  }

  const behaviorIds = new Set<string>();
  for (const behavior of behaviors) {
    if (!slug(behavior.id)) errors.push(`Behavior id "${behavior.id}" is not a lowercase slug.`);
    if (behaviorIds.has(behavior.id)) errors.push(`Duplicate behavior id "${behavior.id}".`);
    behaviorIds.add(behavior.id);
    if (!behavior.description.trim()) errors.push(`Behavior "${behavior.id}" has no description.`);
    if (!["behavioral", "mechanical"].includes(behavior.kind)) {
      errors.push(`Behavior "${behavior.id}" has unknown kind "${String(behavior.kind)}".`);
    }
    if (behavior.kind === "mechanical" && behavior.nonBehavioralReason.trim().length < 20) {
      errors.push(
        `Behavior "${behavior.id}" is mechanical without a concrete reason why behavioral TDD does not apply.`,
      );
    }
    for (const criterion of behavior.criteria ?? []) {
      if (!criterionIds.has(criterion)) {
        errors.push(`Behavior "${behavior.id}" maps to unknown criterion "${criterion}".`);
      }
    }
    if (input.criteria.length > 0 && (behavior.criteria ?? []).length === 0 && behavior.kind !== "mechanical") {
      errors.push(`Behavior "${behavior.id}" maps to no original criterion.`);
    }
  }

  const groupIds = new Set<string>();
  const assigned = new Set<string>();
  for (const group of groups) {
    if (!slug(group.id)) errors.push(`Group id "${group.id}" is not a lowercase slug.`);
    if (groupIds.has(group.id)) errors.push(`Duplicate group id "${group.id}".`);
    groupIds.add(group.id);
    if (!group.title.trim()) errors.push(`Group "${group.id}" has no title.`);
    if (!["tracer", "group"].includes(group.kind)) {
      errors.push(`Group "${group.id}" has unknown kind "${String(group.kind)}".`);
    }
    if ((group.behaviorIds ?? []).length === 0) errors.push(`Group "${group.id}" tests no behavior.`);
    if (!group.expectedRed.trim()) {
      errors.push(`Group "${group.id}" does not state the expected RED evidence.`);
    }
    if (group.rationale.trim().length < minRationale) {
      errors.push(`Group "${group.id}" must record why its behaviors form one coherent cycle.`);
    }
    if (group.kind === "tracer" && (group.behaviorIds ?? []).length > 3) {
      warnings.push(`Tracer group "${group.id}" tests ${group.behaviorIds.length} behaviors; confirm it is still narrow.`);
    }
    for (const behavior of group.behaviorIds ?? []) {
      if (!behaviorIds.has(behavior)) {
        errors.push(`Group "${group.id}" tests unknown behavior "${behavior}".`);
        continue;
      }
      assigned.add(behavior);
    }
  }

  for (const behavior of behaviors) {
    if (!assigned.has(behavior.id)) {
      errors.push(`Behavior "${behavior.id}" is not assigned to any TDD group and can never be verified.`);
    }
  }

  // A behavior may appear in one group only: the same test written twice is a
  // re-implementation, not a new cycle.
  const seen = new Map<string, string>();
  for (const group of groups) {
    for (const behavior of group.behaviorIds ?? []) {
      if (seen.has(behavior)) {
        errors.push(`Behavior "${behavior}" appears in groups "${seen.get(behavior)}" and "${group.id}".`);
      }
      seen.set(behavior, group.id);
    }
  }

  const covered = new Set(
    behaviors.flatMap((behavior) => behavior.criteria ?? []),
  );
  const uncoveredCriteria = input.criteria
    .map((criterion) => criterion.id)
    .filter((id) => !covered.has(id));
  if (covered.size > 0) {
    for (const id of uncoveredCriteria) {
      errors.push(`Criterion ${id} is not mapped to any planned behavior.`);
    }
  }

  if (plan.agentSignal) {
    if (plan.agentSignal.uncertainty.trim().length < 30) {
      errors.push("The agent escalation signal must describe the concrete uncertainty.");
    }
    if (`${plan.agentSignal.whyItMatters}${plan.agentSignal.whatToResolve}`.trim().length < 30) {
      errors.push("The agent escalation signal must explain why the decision matters and what to resolve.");
    }
    if (plan.agentSignal.sourceReferences.length === 0) {
      errors.push("The agent escalation signal must cite the sources it inspected.");
    }
  }
  for (const change of plan.architecturalChanges ?? []) {
    if (change.present && (change.detail.trim().length < 20 || change.evidence.length === 0)) {
      errors.push(
        `Architectural change "${change.kind}" is reported without a concrete detail and source evidence.`,
      );
    }
  }

  if (plan.confidence === "low") {
    warnings.push("The planning agent reported low confidence; escalation policy may apply.");
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    uncoveredCriteria,
    assignedBehaviors: [...assigned],
  };
}

/**
 * An adaptive revision may replace only work that has not started. Completed
 * groups, their behaviors and their verification evidence stay intact.
 */
export function validateReplan(input: {
  revision: { summary: string; behaviors: Behavior[]; groups: TddGroup[]; notes: string };
  completedGroupIds: string[];
  completedBehaviors: string[];
  criteria: Criterion[];
  maxTotalGroups: number;
}): PlanValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  const completedGroups = new Set(input.completedGroupIds);
  const completedBehaviors = new Set(input.completedBehaviors);

  for (const group of input.revision.groups ?? []) {
    if (completedGroups.has(group.id)) {
      errors.push(`A revision may not replace completed group "${group.id}".`);
    }
    for (const behavior of group.behaviorIds ?? []) {
      if (completedBehaviors.has(behavior)) {
        errors.push(`A revision may not re-assign completed behavior "${behavior}".`);
      }
    }
  }
  if ((input.revision.groups ?? []).length === 0) {
    errors.push("A revision must leave the remaining groups; an empty revision would drop unfinished work.");
  }
  if ((input.revision.groups ?? []).length + input.completedGroupIds.length > input.maxTotalGroups) {
    errors.push(
      `The revised plan would need ${input.revision.groups.length + input.completedGroupIds.length} groups, above the planned maximum of ${input.maxTotalGroups}.`,
    );
  }

  const behaviorIds = new Set((input.revision.behaviors ?? []).map((behavior) => behavior.id));
  for (const behavior of completedBehaviors) {
    if (!behaviorIds.has(behavior)) {
      errors.push(`A revision may not remove completed behavior "${behavior}".`);
    }
  }
  const criterionIds = new Set(input.criteria.map((criterion) => criterion.id));
  const covered = new Set(
    (input.revision.behaviors ?? []).flatMap((behavior) => behavior.criteria ?? []),
  );
  for (const id of criterionIds) {
    if (!covered.has(id)) {
      errors.push(`The revised plan loses coverage of criterion ${id}.`);
    }
  }
  const ids = new Set<string>();
  for (const group of input.revision.groups ?? []) {
    if (!slug(group.id)) errors.push(`Group id "${group.id}" is not a lowercase slug.`);
    if (ids.has(group.id)) errors.push(`Duplicate group id "${group.id}".`);
    ids.add(group.id);
  }
  for (const group of input.revision.groups ?? []) {
    for (const behavior of group.behaviorIds ?? []) {
      if (!behaviorIds.has(behavior)) {
        errors.push(`Group "${group.id}" tests unknown behavior "${behavior}".`);
      }
    }
  }
  if ((input.revision.notes ?? "").trim().length < 20) {
    warnings.push("A revision should record what the previous cycles taught.");
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    uncoveredCriteria: [],
    assignedBehaviors: [...behaviorIds],
  };
}

// ---------------------------------------------------------------------------
// Architectural risk and escalation.
// ---------------------------------------------------------------------------

export interface ArchitecturalSignal {
  kind: ArchitecturalKind;
  detail: string;
  evidence: string[];
  source: "agent-plan" | "diff";
}

/**
 * Turns the plan's architectural claims into eligible signals. A claim only
 * counts when its evidence names a file the implementation actually changes:
 * this is the mechanically observable part of the architectural heuristic, and
 * it rejects a bare "this looks architectural" label.
 */
export function architecturalSignalsFromPlan(
  changes: ArchitecturalChange[],
  changedFiles: string[],
): ArchitecturalSignal[] {
  const changed = new Set(changedFiles.map((file) => file.trim()));
  const signals: ArchitecturalSignal[] = [];
  for (const change of changes ?? []) {
    if (!change.present) continue;
    if (change.kind === "decision-conflict") {
      signals.push({
        kind: change.kind,
        detail: change.detail,
        evidence: change.evidence,
        source: "agent-plan",
      });
      continue;
    }
    const verified = (change.evidence ?? []).filter((entry) => {
      const reference = String(entry).split(":")[0].split("#")[0].trim();
      if (!reference) return false;
      return [...changed].some(
        (file) => file === reference || file.endsWith(`/${reference}`) || reference.endsWith(`/${file}`),
      );
    });
    if (verified.length > 0) {
      signals.push({
        kind: change.kind,
        detail: change.detail,
        evidence: verified,
        source: "agent-plan",
      });
    }
  }
  return signals;
}

export interface EscalationInput {
  enabled: boolean;
  maxEscalations: number;
  escalationsUsed: number;
  architecturalThreshold: number;
  agentSignal: AgentSignal | null;
  architecturalSignals: ArchitecturalSignal[];
  attemptsWithoutProgress: number;
  progressThreshold: number;
  question: string | null;
  previousEscalations: Array<{ question: string; evidence: string[]; resolved: boolean }>;
}

export interface EscalationDecision {
  escalate: boolean;
  trigger: "agent-signal" | "architectural-evidence" | "stagnation" | "unsupported" | null;
  question: string;
  evidence: string[];
  reason: string;
}

function normalizeQuestion(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/**
 * The stagnation counter is progress bookkeeping, not new evidence: escalating
 * the same question again with only a higher count would spend the strong model
 * on a question it already answered.
 */
function evidenceKey(evidence: string[]): string {
  return evidence
    .map((entry) => entry.replace(/\battempts-without-progress:\d+/g, "attempts-without-progress").trim())
    .sort()
    .join("|");
}

/**
 * Selects at most one escalation. Precedence:
 *
 *   1. an evidence-backed agent signal for a consequential decision;
 *   2. independently observable architectural change characteristics;
 *   3. the configured number of meaningful attempts without progress.
 *
 * A question that was already escalated without new evidence is not asked
 * again. Ordinary changes inside established boundaries set none of these, so a
 * normal implementation never calls the strong profile.
 */
export function escalationDecision(input: EscalationInput): EscalationDecision {
  const none = (reason: string): EscalationDecision => ({
    escalate: false,
    trigger: null,
    question: "",
    evidence: [],
    reason,
  });
  if (!input.enabled) return none("strong-model escalation is disabled");
  if (input.escalationsUsed >= input.maxEscalations) {
    return none(`escalation budget exhausted (${input.escalationsUsed}/${input.maxEscalations})`);
  }

  const duplicate = (question: string, evidence: string[]) => {
    const key = normalizeQuestion(question);
    if (!key) return false;
    const candidate = evidenceKey(evidence);
    return input.previousEscalations.some(
      (entry) =>
        normalizeQuestion(entry.question) === key &&
        !entry.resolved &&
        evidenceKey(entry.evidence) === candidate,
    );
  };

  const agent = input.agentSignal;
  if (agent && agent.uncertainty.trim().length >= 30 && agent.sourceReferences.length > 0) {
    const evidence = [...agent.sourceReferences, ...agent.evidence];
    if (!duplicate(agent.uncertainty, evidence)) {
      return {
        escalate: true,
        trigger: "agent-signal",
        question: agent.uncertainty,
        evidence,
        reason: "the planning agent reported a consequential uncertainty it cannot resolve from the sources",
      };
    }
  }

  const architectural = input.architecturalSignals.filter((signal, index, all) =>
    all.findIndex((candidate) => candidate.detail === signal.detail) === index,
  );
  if (architectural.length >= Math.max(1, input.architecturalThreshold)) {
    const primary = architectural[0];
    const evidence = architectural.flatMap((signal) => signal.evidence);
    if (!duplicate(primary.detail, evidence)) {
      return {
        escalate: true,
        trigger: "architectural-evidence",
        question: primary.detail,
        evidence,
        reason: `${architectural.length} evidence-backed architectural change characteristic(s)`,
      };
    }
  }

  if (input.attemptsWithoutProgress >= Math.max(1, input.progressThreshold)) {
    const question = input.question ?? "Why do the same failures persist after meaningful corrections?";
    const evidence = [`attempts-without-progress:${input.attemptsWithoutProgress}`];
    if (!duplicate(question, evidence)) {
      return {
        escalate: true,
        trigger: "stagnation",
        question,
        evidence,
        reason: `${input.attemptsWithoutProgress} meaningful attempts produced no observable progress`,
      };
    }
  }

  return none("no escalation condition is met");
}

// ---------------------------------------------------------------------------
// RED evidence.
// ---------------------------------------------------------------------------

export type RedVerdict =
  | "expected-failure"
  | "unexpected-failure"
  | "undiscovered-test"
  | "already-passing"
  | "infrastructure"
  | "missing-evidence"
  | "pending"
  | "invalid";

export interface RedAssessment {
  verdict: RedVerdict;
  expectedTest: string;
  matchingFailures: string[];
  otherFailures: string[];
  detail: string;
}

function testMatches(expected: string, test: TestRecord): boolean {
  const want = expected.toLowerCase().replace(/\s+/g, " ").trim();
  const identity = testId(test.file, test.name).toLowerCase();
  return (
    identity.includes(want) ||
    want.includes(identity) ||
    test.name.toLowerCase().includes(want) ||
    want.includes(test.name.toLowerCase().trim())
  );
}

/**
 * A failing pipeline is not RED evidence. This decides whether the intended
 * test executed and failed for the intended reason, using the provider's test
 * records when they are reliable and normalized failure signatures otherwise.
 */
export function assessRed(input: {
  observation: Observation;
  expectedTest: string;
  expectedFailure: string;
}): RedAssessment {
  const observation = input.observation;
  const expectedTest = input.expectedTest.trim();
  const base = { expectedTest, matchingFailures: [] as string[], otherFailures: [] as string[] };

  if (observation.infrastructure) {
    return {
      ...base,
      verdict: "infrastructure",
      detail: "CI failed for infrastructure reasons, not because of the new test.",
    };
  }
  if (!observation.apiOk || observation.evidence === "missing") {
    return {
      ...base,
      verdict: "missing-evidence",
      detail: "CI evidence could not be retrieved for this commit.",
    };
  }
  if (observation.state === "pending") {
    return { ...base, verdict: "pending", detail: "CI results are still pending." };
  }
  if (observation.state === "none" || observation.state === "unknown") {
    return {
      ...base,
      verdict: "missing-evidence",
      detail: `No usable CI execution was observed (${observation.state}).`,
    };
  }
  if (observation.state === "passing") {
    return {
      ...base,
      verdict: "already-passing",
      detail: "The intended tests already pass; this behavior may already exist or the test may be insufficient.",
    };
  }

  const failures = observation.failures.map((failure) => ({
    id: failureId(failure),
    signature: failure.signature.toLowerCase(),
    message: failure.message.toLowerCase(),
    check: failure.check,
  }));
  const intended = observation.tests.filter((test) => testMatches(expectedTest, test));
  const intendedFailures = intended.filter((test) => test.status === "fail");
  const intendedPasses = intended.filter((test) => test.status === "pass");

  const signature = input.expectedFailure.trim().toLowerCase();
  const matching = failures.filter((failure) =>
    (signature && (failure.signature.includes(signature) || failure.message.includes(signature))) ||
    (expectedTest && (failure.signature.includes(expectedTest.toLowerCase()) || failure.message.includes(expectedTest.toLowerCase()))),
  );

  if (observation.testsComplete) {
    if (intended.length === 0) {
      return {
        ...base,
        verdict: "undiscovered-test",
        detail: `The intended test "${expectedTest}" did not execute in this CI run.`,
      };
    }
    if (intendedFailures.length > 0) {
      // The test ran and failed — but why? A failure whose evidence is a module
      // resolution, import or syntax error never reached the assertion, so it
      // proves nothing about the behavior. Treat it as a setup failure and
      // require the test to fail on its own assertion instead.
      const setupText = observation.failures
        .map((failure) => `${failure.message} ${failure.signature}`)
        .join("\n");
      if (looksLikeSetupFailure(setupText)) {
        return {
          ...base,
          verdict: "invalid",
          matchingFailures: intendedFailures.map((test) => test.id),
          otherFailures: observation.failures.map(failureId),
          detail:
            "The intended test failed before its assertion ran (module resolution, import or syntax error); this is not behavioral RED evidence.",
        };
      }
      return {
        ...base,
        verdict: "expected-failure",
        matchingFailures: intendedFailures.map((test) => test.id),
        otherFailures: observation.failures.map(failureId).filter((id) => !matching.some((entry) => entry.id === id)),
        detail: `The intended test failed: ${intendedFailures.map((test) => test.name).join(", ")}.`,
      };
    }
    if (intendedPasses.length === intended.length) {
      return {
        ...base,
        verdict: "already-passing",
        detail: `The intended test passed while another check failed: ${observation.failures.map((failure) => failure.check).join(", ") || "unknown"}.`,
      };
    }
    return {
      ...base,
      verdict: "undiscovered-test",
      detail: "The intended test did not produce pass or fail evidence.",
    };
  }

  if (matching.length > 0) {
    return {
      ...base,
      verdict: "expected-failure",
      matchingFailures: matching.map((failure) => failure.id),
      otherFailures: failures.map((failure) => failure.id).filter((id) => !matching.some((entry) => entry.id === id)),
      detail: "A failure matching the expected RED evidence was observed, without complete test identity data.",
    };
  }
  if (failures.length === 0) {
    return {
      ...base,
      verdict: "missing-evidence",
      detail: "The pipeline failed but no failure detail was retrievable.",
    };
  }
  return {
    ...base,
    verdict: "unexpected-failure",
    otherFailures: failures.map((failure) => failure.id),
    detail: `The failure does not match the expected behavior: ${failures.map((failure) => failure.check).join(", ")}.`,
  };
}

// ---------------------------------------------------------------------------
// Progress, stagnation and test integrity.
// ---------------------------------------------------------------------------

export { applyStagnation, classifyProgress, shouldRequestDiagnosis } from "../pr-delivery/engine-logic.ts";
export type { Classification } from "../pr-delivery/engine-logic.ts";

/** CI failures after a push. Infrastructure and pending are not code failures. */
export interface IntegrityInput {
  redTests: TestRecord[];
  greenTests: TestRecord[];
  redTestsComplete: boolean;
  greenTestsComplete: boolean;
  changedTestFiles: string[];
  /** Test files the RED stage recorded for this group, from durable state. */
  redTestFiles?: string[];
  documentedReason: string | null;
}

export interface IntegrityReport {
  blocking: boolean;
  signals: string[];
}

/**
 * Mechanically verifiable test weakening. Deleting or skipping a test that was
 * observed failing is blocking unless the workflow received a concrete written
 * reason, and even then the reason is recorded as evidence rather than trust.
 *
 * A resumed group may have no comparable test-level baseline because its RED
 * observation is no longer in memory. In that case a GREEN change to a file the
 * RED stage recorded is treated as a lost baseline: the workflow cannot prove
 * the tests survived, so it refuses to call the group verified without a
 * written reason. Silence is never read as integrity.
 */
export function testIntegritySignals(input: IntegrityInput): IntegrityReport {
  const signals: string[] = [];
  const redById = new Map(input.redTests.map((test) => [test.id, test]));
  const greenById = new Map(input.greenTests.map((test) => [test.id, test]));
  const documented = Boolean(input.documentedReason && input.documentedReason.trim().length >= 20);

  if (input.redTestsComplete && input.greenTestsComplete) {
    for (const [id, test] of redById) {
      const after = greenById.get(id);
      if (!after) {
        signals.push(`test-removed:${id}`);
        continue;
      }
      if (test.status === "fail" && after.status === "skip") {
        signals.push(`test-skipped:${id}`);
      }
    }
  }

  for (const file of input.changedTestFiles) {
    const relevant = [...redById.values()].some(
      (test) => test.file && (test.file === file || file.endsWith(`/${test.file}`)),
    );
    if (relevant) signals.push(`test-file-modified:${file}`);
  }

  const baselineLacking = !input.redTestsComplete || !input.greenTestsComplete;
  const recordedRedFiles = new Set((input.redTestFiles ?? []).map((file) => file.trim()).filter(Boolean));
  const lostBaseline = baselineLacking
    ? input.changedTestFiles.filter((file) => recordedRedFiles.has(file))
    : [];

  const blocking =
    !documented &&
    (signals.some((signal) => signal.startsWith("test-removed:") || signal.startsWith("test-skipped:")) ||
      lostBaseline.length > 0);
  return {
    blocking,
    signals: [...signals, ...lostBaseline.map((file) => `test-baseline-lost:${file}`)],
  };
}

/**
 * Counts correction attempts that produced a new commit but no observable
 * progress. Infrastructure, pending, unknown and inconclusive results never
 * consume a correction or increment stagnation.
 */
export function correctionOutcome(input: {
  classification: Classification;
  meaningfulChange: boolean;
  stagnation: number;
  threshold: number;
}): {
  stagnation: number;
  consumedAttempt: boolean;
  escalate: boolean;
  blocked: boolean;
} {
  if (input.classification === "progress" || input.classification === "resolved") {
    return { stagnation: 0, consumedAttempt: true, escalate: false, blocked: false };
  }
  if (input.classification === "no-observable-progress" && input.meaningfulChange) {
    const stagnation = input.stagnation + 1;
    return {
      stagnation,
      consumedAttempt: true,
      escalate: stagnation >= input.threshold,
      blocked: false,
    };
  }
  if (input.classification === "regression" || input.classification === "baseline") {
    return { stagnation: 0, consumedAttempt: true, escalate: false, blocked: false };
  }
  return { stagnation: input.stagnation, consumedAttempt: false, escalate: false, blocked: false };
}

// ---------------------------------------------------------------------------
// Final requirement verification.
// ---------------------------------------------------------------------------

export interface VerificationCriterion {
  id: string;
  requirement: string;
  status: "verified" | "partially-verified" | "unverified" | "contradicted";
  evidence: string[];
  note: string;
}

export interface ReportedChange {
  change: string;
  /** Whether the issue or an accepted decision authorizes this change. */
  authorization: "authorized" | "unauthorized" | "unknown";
  reason: string;
}

export interface TestChangeReview {
  test: string;
  change: "none" | "strengthened" | "weakened" | "replaced" | "removed" | "added";
  /** Whether the test would still fail if the required behavior regressed. */
  stillFailsOnDefect: boolean;
  assertionPreserved: boolean;
  mocksBehavior: boolean;
  expectedValueValid: boolean;
  justification: string;
  evidence: string[];
}

export interface FinalVerification {
  criteria: VerificationCriterion[];
  negativeRequirements: Array<{ requirement: string; satisfied: boolean; evidence: string[] }>;
  documentation: { required: boolean; updated: boolean; note: string };
  /** Behaviour that is no longer supported, with its authorization. */
  weakenedBehaviour: ReportedChange[];
  /** Requirement or decision drift, with its authorization. */
  requirementChanges: ReportedChange[];
  /** Semantic review of every test the change touched. */
  testChanges?: TestChangeReview[];
  incomplete: string[];
  testsAdded: string[];
  note: string;
}

export interface CoverageVerdict {
  complete: boolean;
  outcome: "verified" | "incomplete" | "failed";
  blockers: string[];
  missing: string[];
  contradicted: string[];
  partiallyVerified: string[];
}

/**
 * Final verification fails closed. Only an explicit `verified` for every
 * criterion, satisfied negative obligations, accepted documentation and no
 * reported weakening yields a ready-for-review result.
 */
export function coverageVerdict(input: {
  criteria: Criterion[];
  verification: FinalVerification;
  ciReused: boolean;
}): CoverageVerdict {
  const blockers: string[] = [];
  const missing: string[] = [];
  const contradicted: string[] = [];
  const partiallyVerified: string[] = [];
  const byId = new Map(input.verification.criteria.map((entry) => [entry.id, entry]));

  for (const criterion of input.criteria) {
    const entry = byId.get(criterion.id);
    if (!entry) {
      missing.push(criterion.id);
      blockers.push(`criterion-not-verified:${criterion.id}`);
      continue;
    }
    if (entry.status === "verified" && entry.evidence.length > 0) continue;
    if (entry.status === "contradicted") {
      contradicted.push(criterion.id);
      blockers.push(`criterion-contradicted:${criterion.id}`);
      continue;
    }
    if (entry.status === "partially-verified") {
      partiallyVerified.push(criterion.id);
      blockers.push(`criterion-partial:${criterion.id}`);
      continue;
    }
    missing.push(criterion.id);
    blockers.push(`criterion-not-verified:${criterion.id}`);
  }
  if (input.criteria.length === 0) {
    const agentCriteria = input.verification.criteria;
    if (agentCriteria.length === 0) {
      blockers.push("criteria-not-identified");
      missing.push("all");
    }
    for (const entry of agentCriteria) {
      if (entry.status !== "verified" || entry.evidence.length === 0) {
        blockers.push(`criterion-not-verified:${entry.id}`);
        if (entry.status === "contradicted") contradicted.push(entry.id);
        else missing.push(entry.id);
      }
    }
  }

  for (const negative of input.verification.negativeRequirements) {
    if (!negative.satisfied) blockers.push(`negative-requirement-unsatisfied:${negative.requirement.slice(0, 80)}`);
  }
  if (input.verification.documentation.required && !input.verification.documentation.updated) {
    blockers.push("documentation-not-updated");
  }
  // Reporting a change is not the same as making an unauthorized one. A change
  // the issue itself mandates, or one covered by an accepted decision, is
  // recorded as evidence; anything unauthorized blocks readiness.
  const unauthorizedBehaviour = input.verification.weakenedBehaviour.filter(
    (change) => change.authorization !== "authorized",
  );
  const unauthorizedRequirements = input.verification.requirementChanges.filter(
    (change) => change.authorization !== "authorized",
  );
  if (unauthorizedBehaviour.length > 0) blockers.push("previous-behaviour-weakened");
  if (unauthorizedRequirements.length > 0) blockers.push("issue-requirements-changed");

  // Semantic test integrity. The verifier inspects every test the change
  // touched. The four flags are the part that can be judged against the
  // requirement rather than asserted away: a test that would still pass with
  // the behavior broken, no longer asserts what it claims, stubs out the very
  // behavior it should observe, or hardcodes an expected value the
  // implementation happens to produce is not verification evidence.
  //
  // A legitimate correction (the test itself was wrong) survives by keeping all
  // four flags true for its replacement, and must carry a written justification
  // that the workflow records.
  const testChanges = input.verification.testChanges ?? [];
  const unsound = testChanges.filter(
    (change) =>
      !change.stillFailsOnDefect ||
      !change.assertionPreserved ||
      change.mocksBehavior ||
      !change.expectedValueValid,
  );
  const undocumentedModifications = testChanges.filter(
    (change) =>
      ["weakened", "replaced", "removed"].includes(change.change) &&
      !String(change.justification ?? "").trim(),
  );
  if (unsound.length > 0) {
    blockers.push(`test-semantics-weakened:${unsound.map((change) => change.test).join(",")}`);
  }
  if (undocumentedModifications.length > 0) {
    blockers.push(
      `test-change-unjustified:${undocumentedModifications.map((change) => change.test).join(",")}`,
    );
  }
  if (input.verification.incomplete.length > 0) blockers.push("mandatory-work-incomplete");

  const deduped = [...new Set(blockers)];
  const outcome =
    contradicted.length > 0 || unauthorizedBehaviour.some((change) => change.authorization === "unknown")
      ? "failed"
      : deduped.length === 0
        ? "verified"
        : "incomplete";
  return { complete: deduped.length === 0, outcome, blockers: deduped, missing, contradicted, partiallyVerified };
}

/**
 * The latest verified GREEN observation may be reused only when it is for the
 * exact final commit and still passing.
 */
export function canReuseVerification(input: {
  verifiedHead: string | null;
  verifiedState: string | null;
  currentHead: string;
}): boolean {
  return Boolean(
    input.verifiedHead &&
      input.verifiedHead === input.currentHead &&
      input.verifiedState === "passing",
  );
}

/**
 * Verified group state is only meaningful when the commits it was earned at are
 * still part of the branch. A resumed run whose worktree was recreated from base
 * has group records that describe work which is no longer present; trusting them
 * would let final verification pass for an unbuilt branch and would let
 * remediation rewrite the whole implementation as one non-TDD commit.
 */
export function missingGroupEvidence(input: {
  groups: Array<{
    id: string;
    status: string;
    redHead: string | null;
    greenHead: string | null;
  }>;
  /** Recorded heads the caller proved are reachable from the current HEAD. */
  presentHeads: string[];
}): { missing: string[]; staleGroups: string[] } {
  const present = new Set(input.presentHeads);
  const missing: string[] = [];
  const staleGroups: string[] = [];
  for (const group of input.groups) {
    if (group.status !== "verified" && group.status !== "already-passing") continue;
    const heads = [group.greenHead, group.redHead].filter(
      (head): head is string => Boolean(head),
    );
    if (heads.length === 0) {
      staleGroups.push(group.id);
      missing.push(`${group.id}:no-recorded-head`);
      continue;
    }
    const absent = heads.filter((head) => !present.has(head));
    if (absent.length > 0) {
      staleGroups.push(group.id);
      for (const head of absent) missing.push(`${group.id}:${head}`);
    }
  }
  return { missing, staleGroups };
}

// ---------------------------------------------------------------------------
// Small deterministic helpers.
// ---------------------------------------------------------------------------

export function isTestPath(path: string): boolean {
  const lower = path.toLowerCase();
  return (
    /(^|\/)(tests?|__tests__|spec)\//.test(lower) ||
    /\.(test|spec)\.[cm]?[jt]sx?$/.test(lower) ||
    /_test\.go$/.test(lower) ||
    /(^|\/)test_[^/]+\.py$/.test(lower) ||
    /_spec\.rb$/.test(lower)
  );
}

/**
 * RED must change tests only. Documentation or fixture changes are allowed
 * only when they are test support, which a caller must state explicitly.
 */
export function testOnlyDiff(input: {
  files: string[];
  allowedSupportFiles?: string[];
}): { ok: boolean; offending: string[] } {
  const allowed = new Set((input.allowedSupportFiles ?? []).map((file) => file.trim()));
  const offending = input.files.filter(
    (file) => !isTestPath(file) && !allowed.has(file),
  );
  return { ok: offending.length === 0, offending };
}

export function numberInRange(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}
