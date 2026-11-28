// Pure decomposition logic for issue-decompose: requirement coverage, dependency
// validation, label routing, publication planning and freshness checks.
//
// This module has no T3 globals and no I/O so it can be tested with node:test.

export interface Criterion {
  id: string;
  text: string;
}

export interface ProposedSlice {
  id: string;
  title: string;
  objective: string;
  scope: string[];
  exclusions: string[];
  acceptanceCriteria: string[];
  requirementsCovered: string[];
  constraints: string[];
  verification: string[];
  dependencies: string[];
  existingBlockers: number[];
  humanAuthorization: string[];
  externalBlockers: string[];
  affectedAreas: string[];
  changesSharedInterface: boolean;
  specStatus: "ready" | "needs-info" | "human-only";
  needsInfoReason: string;
  reuseIssue: number | null;
}

export interface ProposedPlan {
  summary: string;
  criteria: Criterion[];
  slices: ProposedSlice[];
  unresolvedRequirements: Array<{ criterionId: string; reason: string }>;
  confidence: "low" | "medium" | "high";
  notes: string;
}

export interface ExistingChild {
  number: number;
  title: string;
  state: string;
  url: string;
  marker: string | null;
  labels: string[];
}

export interface ValidationInput {
  parent: number;
  criteria: Criterion[];
  criteriaBasis: "extracted" | "assessed" | "agent";
  existingChildren: ExistingChild[];
  knownIssues: number[];
  maxSlices: number;
  minSlices: number;
}

export interface ValidationReport {
  ok: boolean;
  errors: string[];
  warnings: string[];
  order: string[];
  coverage: Array<{ criterionId: string; slices: string[]; unresolvedReason: string | null }>;
  uncovered: string[];
  unknownCoverage: string[];
}

export const DEFAULT_LABELS = {
  needsTriage: ["needs-triage"],
  needsInfo: ["needs-info"],
  readyForAgent: ["ready-for-agent", "ready"],
  readyForHuman: ["ready-for-human"],
  wontfix: ["wontfix", "invalid"],
  wayfinderPrefix: "wayfinder:",
};

export type LabelMapping = typeof DEFAULT_LABELS;

export function normalizeRepository(repository: string): string {
  return repository.trim().toLowerCase();
}

/** Shared with future issue workflows; the parent issue is the unit of ownership. */
export function issueLeaseKey(repository: string, issue: number): string {
  return `issue/${normalizeRepository(repository)}#${issue}/lease`;
}

export function publicationKey(repository: string, issue: number): string {
  return `issue-decompose/${normalizeRepository(repository)}#${issue}/publication`;
}

export interface LeaseSnapshot {
  runId: string;
  owner: string;
  acquiredAt: string;
  heartbeatAt: string;
  leaseUntil: string;
}

export function leaseDecision(
  existing: LeaseSnapshot | null,
  runId: string,
  nowMs: number,
): { decision: "acquired" | "renew" | "held" | "expired-manual"; holder: string } {
  if (!existing) return { decision: "acquired", holder: runId };
  if (existing.runId === runId) return { decision: "renew", holder: runId };
  return Date.parse(existing.leaseUntil) > nowMs
    ? { decision: "held", holder: existing.runId }
    : { decision: "expired-manual", holder: existing.runId };
}

export function normalizeTitle(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, " ").replace(/[.:;]+$/, "");
}

export function markerFor(parent: number, sliceId: string): string {
  return `<!-- t3-issue-decompose: parent=${parent} slice=${sliceId} -->`;
}

export function parseMarker(body: string): { parent: number; sliceId: string } | null {
  const match = String(body ?? "").match(/<!--\s*t3-issue-decompose:\s*parent=(\d+)\s+slice=([a-z0-9-]+)\s*-->/);
  return match ? { parent: Number(match[1]), sliceId: match[2] } : null;
}

export function isValidSliceId(id: string): boolean {
  return /^[a-z][a-z0-9-]{1,39}$/.test(id);
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function dependencyMap(slices: ProposedSlice[]): Map<string, string[]> {
  return new Map(slices.map((slice) => [slice.id, slice.dependencies]));
}

/** Cycle detection plus a deterministic topological order (ties keep plan order). */
export function dependencyOrder(slices: ProposedSlice[]): { order: string[]; cycles: string[][] } {
  const map = dependencyMap(slices);
  const order: string[] = [];
  const state = new Map<string, "open" | "done">();
  const cycles: string[][] = [];

  const visit = (id: string, stack: string[]): boolean => {
    if (state.get(id) === "done") return true;
    if (state.get(id) === "open") {
      const at = stack.indexOf(id);
      cycles.push([...stack.slice(at), id]);
      return false;
    }
    state.set(id, "open");
    let acyclic = true;
    for (const dependency of map.get(id) ?? []) {
      if (!map.has(dependency)) continue;
      if (!visit(dependency, [...stack, id])) acyclic = false;
    }
    state.set(id, "done");
    if (acyclic) order.push(id);
    return acyclic;
  };

  for (const slice of slices) visit(slice.id, []);
  return { order, cycles };
}

export function validateDecomposition(plan: ProposedPlan, input: ValidationInput): ValidationReport {
  const errors: string[] = [];
  const warnings: string[] = [];
  const slices = plan.slices ?? [];

  if (slices.length < input.minSlices) {
    errors.push(`The plan has ${slices.length} slice(s); decomposition needs at least ${input.minSlices}.`);
  }
  if (slices.length > input.maxSlices) {
    errors.push(`The plan has ${slices.length} slices, above the configured maximum of ${input.maxSlices}.`);
  }

  const seenIds = new Set<string>();
  for (const slice of slices) {
    if (!isValidSliceId(slice.id)) {
      errors.push(`Slice id "${slice.id}" is not a lowercase slug (a-z, 0-9, -).`);
      continue;
    }
    if (seenIds.has(slice.id)) errors.push(`Duplicate slice id "${slice.id}".`);
    seenIds.add(slice.id);
    if (!slice.title.trim()) errors.push(`Slice "${slice.id}" has no title.`);
    if (slice.title.length > 120) errors.push(`Slice "${slice.id}" title is longer than 120 characters.`);
    if (!slice.objective.trim()) errors.push(`Slice "${slice.id}" has no objective.`);
    if ((slice.acceptanceCriteria ?? []).length === 0) {
      errors.push(`Slice "${slice.id}" has no acceptance criteria.`);
    }
    if ((slice.verification ?? []).length === 0) {
      errors.push(`Slice "${slice.id}" has no expected verification evidence.`);
    }
    if (slice.specStatus === "human-only" && (slice.humanAuthorization ?? []).length === 0) {
      errors.push(`Slice "${slice.id}" is human-only but names no human authorization.`);
    }
    if (slice.specStatus === "needs-info" && !slice.needsInfoReason.trim()) {
      errors.push(`Slice "${slice.id}" needs information but gives no reason.`);
    }
    if (!["ready", "needs-info", "human-only"].includes(slice.specStatus)) {
      errors.push(`Slice "${slice.id}" has an unknown specStatus "${String(slice.specStatus)}".`);
    }
  }

  // The plan must echo the original criteria exactly; silent rewording is not allowed.
  const expected = input.criteria;
  if (input.criteriaBasis !== "agent") {
    if (plan.criteria.length !== expected.length) {
      errors.push(`The plan lists ${plan.criteria.length} original criteria; ${expected.length} were supplied.`);
    }
    for (const criterion of expected) {
      const echoed = plan.criteria.find((candidate) => candidate.id === criterion.id);
      if (!echoed) {
        errors.push(`Original criterion ${criterion.id} is missing from the plan.`);
      } else if (echoed.text.trim() !== criterion.text.trim()) {
        errors.push(`Original criterion ${criterion.id} was reworded.`);
      }
    }
  }

  const criteriaIds = new Set(expected.map((criterion) => criterion.id));
  const unresolved = new Map(
    (plan.unresolvedRequirements ?? []).map((entry) => [entry.criterionId, entry.reason] as const),
  );
  const coverage = new Map<string, string[]>();
  const unknownCoverage: string[] = [];
  for (const slice of slices) {
    for (const criterionId of slice.requirementsCovered ?? []) {
      if (!criteriaIds.has(criterionId)) {
        unknownCoverage.push(criterionId);
        errors.push(`Slice "${slice.id}" covers unknown criterion "${criterionId}".`);
        continue;
      }
      coverage.set(criterionId, [...(coverage.get(criterionId) ?? []), slice.id]);
    }
  }
  for (const [criterionId, reason] of unresolved) {
    if (!criteriaIds.has(criterionId)) errors.push(`Unresolved requirement references unknown criterion "${criterionId}".`);
    if (!reason.trim()) errors.push(`Unresolved requirement ${criterionId} has no reason.`);
  }
  if (expected.length > 0 && unresolved.size >= expected.length) {
    errors.push("Every original criterion is unresolved; meaningful decomposition is not possible.");
  }
  const uncovered = expected
    .map((criterion) => criterion.id)
    .filter((id) => !coverage.has(id) && !unresolved.has(id));
  for (const id of uncovered) {
    errors.push(`Criterion ${id} is neither covered by a slice nor explicitly unresolved.`);
  }
  for (const criterion of expected) {
    const by = coverage.get(criterion.id) ?? [];
    if (by.length > 1) warnings.push(`Criterion ${criterion.id} is covered by ${by.length} slices (${by.join(", ")}).`);
  }

  const knownIssues = new Set(input.knownIssues);
  const existingChildren = new Map(input.existingChildren.map((child) => [child.number, child]));
  const titles = new Map<string, string>();
  for (const slice of slices) {
    const title = normalizeTitle(slice.title);
    if (titles.has(title) && !slice.reuseIssue) {
      errors.push(`Slices "${titles.get(title)}" and "${slice.id}" have the same title.`);
    }
    titles.set(title, slice.id);
    const existing = input.existingChildren.find(
      (child) => normalizeTitle(child.title) === title && child.state.toUpperCase() === "OPEN",
    );
    if (existing && existing.number !== slice.reuseIssue && existing.marker === null) {
      errors.push(
        `Slice "${slice.id}" duplicates open sub-issue #${existing.number}; reuse it or give the slice a distinct scope.`,
      );
    }

    const deps = slice.dependencies ?? [];
    if (new Set(deps).size !== deps.length) errors.push(`Slice "${slice.id}" repeats a dependency.`);
    if (deps.includes(slice.id)) errors.push(`Slice "${slice.id}" depends on itself.`);
    for (const dependency of deps) {
      if (!seenIds.has(dependency)) errors.push(`Slice "${slice.id}" depends on unknown slice "${dependency}".`);
    }

    for (const blocker of slice.existingBlockers ?? []) {
      if (!Number.isInteger(blocker) || blocker <= 0) {
        errors.push(`Slice "${slice.id}" has an invalid existing blocker number ${blocker}.`);
      } else if (blocker === input.parent) {
        errors.push(`Slice "${slice.id}" lists the parent #${input.parent} as a blocker.`);
      } else if (!knownIssues.has(blocker)) {
        errors.push(`Slice "${slice.id}" depends on #${blocker}, which is not a known linked or existing issue.`);
      }
    }

    if (slice.reuseIssue !== null && slice.reuseIssue !== undefined) {
      const reuse = existingChildren.get(slice.reuseIssue);
      if (!reuse) {
        errors.push(`Slice "${slice.id}" reuses #${slice.reuseIssue}, which is not an existing sub-issue of the parent.`);
      } else if (reuse.state.toUpperCase() !== "OPEN") {
        errors.push(`Slice "${slice.id}" reuses #${slice.reuseIssue}, which is ${reuse.state}; do not reuse closed work.`);
      }
    }
  }

  const { order, cycles } = dependencyOrder(slices);
  for (const cycle of cycles) errors.push(`Dependency cycle: ${cycle.join(" -> ")}.`);

  // A slice with no direct criterion is a prefactor only when some covered
  // slice depends on it, directly or transitively.
  const coveredSlices = slices.filter((slice) => (slice.requirementsCovered ?? []).length > 0);
  const transitiveDeps = (id: string): Set<string> => {
    const seen = new Set<string>();
    const queue = [...(slices.find((slice) => slice.id === id)?.dependencies ?? [])];
    while (queue.length > 0) {
      const next = queue.shift() as string;
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(...(slices.find((slice) => slice.id === next)?.dependencies ?? []));
    }
    return seen;
  };
  for (const slice of slices) {
    if ((slice.requirementsCovered ?? []).length > 0) continue;
    const enables = coveredSlices.some((covered) => transitiveDeps(covered.id).has(slice.id));
    if (enables) {
      warnings.push(`Slice "${slice.id}" has no direct criterion; it is recorded as an enabling prefactor for covered work.`);
    } else {
      errors.push(`Slice "${slice.id}" is neither mapped to an original criterion nor an enabling prefactor for covered work.`);
    }
  }

  // Independent slices must not both change a shared interface.
  const byId = new Map(slices.map((slice) => [slice.id, slice]));
  const reachable = (from: string, to: string): boolean => {
    const queue = [...(byId.get(from)?.dependencies ?? [])];
    const seen = new Set<string>();
    while (queue.length > 0) {
      const next = queue.shift() as string;
      if (next === to) return true;
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(...(byId.get(next)?.dependencies ?? []));
    }
    return false;
  };
  for (let left = 0; left < slices.length; left += 1) {
    for (let right = left + 1; right < slices.length; right += 1) {
      const a = slices[left];
      const b = slices[right];
      if (!a.changesSharedInterface || !b.changesSharedInterface) continue;
      if (reachable(a.id, b.id) || reachable(b.id, a.id)) continue;
      const shared = (a.affectedAreas ?? []).filter((area) =>
        (b.affectedAreas ?? []).some((other) => normalizeTitle(other) === normalizeTitle(area)),
      );
      if (shared.length > 0) {
        errors.push(
          `Slices "${a.id}" and "${b.id}" are independent but both change the shared area ${shared[0]}; order them or isolate the interface change.`,
        );
      }
    }
  }

  if (plan.confidence === "low") {
    warnings.push("The decomposition agent reported low confidence; review the slices before publishing.");
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    order,
    coverage: expected.map((criterion) => ({
      criterionId: criterion.id,
      slices: coverage.get(criterion.id) ?? [],
      unresolvedReason: unresolved.get(criterion.id) ?? null,
    })),
    uncovered,
    unknownCoverage,
  };
}

export function labelsForSlice(slice: ProposedSlice, mapping: LabelMapping = DEFAULT_LABELS): string[] {
  if (slice.specStatus === "human-only") return [...mapping.readyForHuman];
  if (slice.specStatus === "needs-info") return [...mapping.needsInfo];
  return [...mapping.readyForAgent];
}

export interface ClassifiedSlices {
  actionable: Array<{ id: string; title: string; reason: string }>;
  blocked: Array<{ id: string; title: string; reasons: string[] }>;
  needsInfo: Array<{ id: string; title: string; reason: string }>;
  humanOnly: Array<{ id: string; title: string; reason: string }>;
}

export function classifySlices(plan: ProposedPlan): ClassifiedSlices {
  const result: ClassifiedSlices = { actionable: [], blocked: [], needsInfo: [], humanOnly: [] };
  for (const slice of plan.slices) {
    if (slice.specStatus === "human-only") {
      result.humanOnly.push({ id: slice.id, title: slice.title, reason: slice.humanAuthorization.join("; ") });
      continue;
    }
    if (slice.specStatus === "needs-info") {
      result.needsInfo.push({ id: slice.id, title: slice.title, reason: slice.needsInfoReason });
      continue;
    }
    const reasons = [
      ...slice.dependencies.map((dependency) => `blocked-by-slice:${dependency}`),
      ...slice.existingBlockers.map((blocker) => `blocked-by:#${blocker}`),
      ...slice.externalBlockers.map((blocker) => `external:${blocker}`),
    ];
    if (reasons.length === 0) result.actionable.push({ id: slice.id, title: slice.title, reason: "no blockers" });
    else result.blocked.push({ id: slice.id, title: slice.title, reasons });
  }
  return result;
}

export function assessmentFresh(supplied: any, current: { baseSha: string; issueRevision: string; decisionPaths: string[] }): {
  fresh: boolean;
  reasons: string[];
} {
  const reasons: string[] = [];
  if (!supplied) return { fresh: false, reasons: ["no assessment supplied"] };
  if (!supplied.baseSha) reasons.push("assessment has no base SHA");
  else if (supplied.baseSha !== current.baseSha) reasons.push(`base SHA changed (${supplied.baseSha} -> ${current.baseSha})`);
  if (!supplied.issueRevision) reasons.push("assessment has no issue revision");
  else if (supplied.issueRevision !== current.issueRevision) {
    reasons.push(`issue revision changed (${supplied.issueRevision} -> ${current.issueRevision})`);
  }
  const observed = Array.isArray(supplied.observed?.sources) ? supplied.observed.sources : [];
  for (const source of observed) {
    const ref = String(source?.ref ?? "");
    if (!ref || source?.authority === "historical") continue;
    const file = ref.split("@")[0];
    if (!file || (!/adr|glossary|context|decision/i.test(file) && source?.kind !== "adr")) continue;
    if (current.decisionPaths.length > 0 && !current.decisionPaths.includes(file)) {
      reasons.push(`referenced decision source no longer exists: ${file}`);
    }
  }
  return { fresh: reasons.length === 0, reasons };
}

export function decompositionGuard(input: {
  supplied: any;
  labels: string[];
  state: string;
  decompositionRecommended: boolean;
  mapping?: LabelMapping;
}): { allowed: boolean; reason: string } {
  const mapping = input.mapping ?? DEFAULT_LABELS;
  const labels = input.labels.map((label) => label.toLowerCase());
  if (labels.some((label) => label.startsWith(mapping.wayfinderPrefix.toLowerCase()))) {
    return { allowed: false, reason: "Wayfinder issues are not decomposed by this workflow." };
  }
  if (labels.some((label) => mapping.wontfix.includes(label))) {
    return { allowed: false, reason: "Rejected or invalid work is not decomposed." };
  }
  if (input.state.toUpperCase() !== "OPEN") {
    return { allowed: false, reason: `Parent issue is ${input.state}, not open.` };
  }
  if (input.supplied?.outcome === "already-in-progress") {
    return { allowed: false, reason: "Another active run or open pull request already covers this issue." };
  }
  if (!input.decompositionRecommended) {
    return { allowed: false, reason: "The assessment does not recommend decomposition." };
  }
  const completed = input.supplied?.outcome === "already-implemented" || input.supplied?.dimensions?.relevance?.status === "implemented";
  if (completed) {
    return { allowed: false, reason: "The assessment reports the work already implemented; there is nothing to decompose." };
  }
  return { allowed: true, reason: "decomposition recommended" };
}

export type PublicationOperation =
  | { kind: "create"; sliceId: string; title: string; labels: string[] }
  | { kind: "reuse"; sliceId: string; number: number }
  | { kind: "link-parent"; sliceId: string }
  | { kind: "block"; sliceId: string; blockerKind: "slice" | "issue"; blocker: string };

export interface PublicationPlan {
  operations: PublicationOperation[];
  creates: number;
  reuses: number;
  errors: string[];
}

/**
 * Plans publication from stable markers. Replaying with some slices already
 * created produces only the missing creates, so an interrupted run resumes.
 */
export function planPublication(input: {
  parent: number;
  plan: ProposedPlan;
  order: string[];
  existingChildren: ExistingChild[];
  capabilities: { subIssues: boolean; blockedBy: boolean };
  mapping?: LabelMapping;
}): PublicationPlan {
  const mapping = input.mapping ?? DEFAULT_LABELS;
  const errors: string[] = [];
  const operations: PublicationOperation[] = [];
  const byMarker = new Map<string, ExistingChild>();
  for (const child of input.existingChildren) {
    if (!child.marker) continue;
    const parsed = parseMarker(child.marker);
    if (parsed && parsed.parent === input.parent) byMarker.set(parsed.sliceId, child);
  }
  if (!input.capabilities.subIssues) {
    errors.push("GitHub native sub-issues are unavailable; refusing to publish without the parent relationship.");
  }

  const reuse = new Map<string, number>();
  for (const id of input.order) {
    const slice = input.plan.slices.find((candidate) => candidate.id === id);
    if (!slice) continue;
    const matched = byMarker.get(slice.id);
    if (slice.reuseIssue) {
      reuse.set(slice.id, slice.reuseIssue);
      operations.push({ kind: "reuse", sliceId: slice.id, number: slice.reuseIssue });
    } else if (matched) {
      if (matched.state.toUpperCase() !== "OPEN") {
        errors.push(`Existing child #${matched.number} for slice "${slice.id}" is ${matched.state}; refusing to reuse closed work.`);
        continue;
      }
      reuse.set(slice.id, matched.number);
      operations.push({ kind: "reuse", sliceId: slice.id, number: matched.number });
    } else {
      operations.push({
        kind: "create",
        sliceId: slice.id,
        title: slice.title,
        labels: labelsForSlice(slice, mapping),
      });
    }
  }

  for (const id of input.order) {
    const slice = input.plan.slices.find((candidate) => candidate.id === id);
    if (!slice) continue;
    operations.push({ kind: "link-parent", sliceId: slice.id });
  }

  for (const id of input.order) {
    const slice = input.plan.slices.find((candidate) => candidate.id === id);
    if (!slice) continue;
    for (const dependency of slice.dependencies) {
      operations.push({ kind: "block", sliceId: slice.id, blockerKind: "slice", blocker: dependency });
    }
    for (const blocker of slice.existingBlockers) {
      operations.push({ kind: "block", sliceId: slice.id, blockerKind: "issue", blocker: String(blocker) });
    }
  }

  return {
    operations,
    creates: operations.filter((operation) => operation.kind === "create").length,
    reuses: operations.filter((operation) => operation.kind === "reuse").length,
    errors,
  };
}

export function buildIssueBody(input: {
  parent: number;
  parentTitle: string;
  parentUrl: string;
  slice: ProposedSlice;
  criteria: Criterion[];
  dependencies: Array<{ id: string; number: number | null }>;
  existingBlockers: number[];
}): string {
  const covered = input.criteria.filter((criterion) => input.slice.requirementsCovered.includes(criterion.id));
  const blocked = [
    ...input.dependencies.map((dependency) =>
      dependency.number ? `- #${dependency.number} (${dependency.id})` : `- slice ${dependency.id}`,
    ),
    ...input.existingBlockers.map((blocker) => `- #${blocker}`),
  ];
  return [
    markerFor(input.parent, input.slice.id),
    "## Parent",
    `#${input.parent} — ${input.parentTitle}`,
    input.parentUrl,
    "",
    "## What to build",
    input.slice.objective,
    "",
    "## Scope",
    ...(input.slice.scope.length > 0 ? input.slice.scope.map((item) => `- ${item}`) : ["- See the objective."]),
    "",
    "## Out of scope",
    ...(input.slice.exclusions.length > 0 ? input.slice.exclusions.map((item) => `- ${item}`) : ["- Nothing explicitly excluded."]),
    "",
    "## Acceptance criteria",
    ...input.slice.acceptanceCriteria.map((criterion) => `- [ ] ${criterion}`),
    "",
    "## Original requirements",
    ...covered.map((criterion) => `- ${criterion.id}: ${criterion.text}`),
    "",
    "## Constraints",
    ...(input.slice.constraints.length > 0 ? input.slice.constraints.map((item) => `- ${item}`) : ["- Preserve accepted architectural decisions."]),
    "",
    "## Verification",
    ...input.slice.verification.map((item) => `- ${item}`),
    "",
    "## Dependencies",
    ...(blocked.length > 0 ? blocked : ["- None (can start immediately)."]),
    "",
    "## Human authorization",
    ...(input.slice.humanAuthorization.length > 0
      ? input.slice.humanAuthorization.map((item) => `- ${item}`)
      : ["- None beyond the normal review."]),
    "",
    "## External blockers",
    ...(input.slice.externalBlockers.length > 0 ? input.slice.externalBlockers.map((item) => `- ${item}`) : ["- None."]),
    "",
    "## Likely affected areas",
    ...input.slice.affectedAreas.map((item) => `- ${item}`),
    "",
    `<!-- t3-issue-decompose:end parent=${input.parent} slice=${input.slice.id} -->`,
    "",
  ].join("\n");
}

export function publicationOutcome(input: {
  mode: "publish" | "preview";
  hasPlan: boolean;
  validationOk: boolean;
  complete: boolean;
  created: number;
  reused: number;
}): "decomposed" | "preview" | "partially-published" | "already-decomposed" | "not-decomposable" | "inconclusive" {
  if (!input.hasPlan || !input.validationOk) return "inconclusive";
  if (input.mode === "preview") return "preview";
  if (input.complete && input.created === 0 && input.reused > 0) return "already-decomposed";
  if (input.complete) return "decomposed";
  if (input.created > 0 || input.reused > 0) return "partially-published";
  return "inconclusive";
}
