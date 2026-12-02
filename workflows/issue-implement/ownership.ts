// Shared ownership contract for autonomous issue implementation.
//
// Two independent mechanisms keep an in-flight implementation exclusive:
//
//   1. Leases in T3 store. The issue lease (`issue/<repo>#<n>/lease`, shared
//      with issue-decompose) is the unit of implementation work; the PR lease
//      (`pr-delivery/locks/<repo>#<n>`, shared with pr-prepare/pr-merge) is
//      acquired once a pull request exists. Both fail closed: a live lease
//      blocks another run, and an expired lease owned by another run requires
//      manual release instead of being taken over.
//
//   2. A marker in the pull-request body that records the implementation
//      phase (`red`, `implementation`, `corrections`, `verifying`,
//      `incomplete`, `ready`). A draft flag alone is not enough: a draft can be
//      marked ready by hand, and a lease expires. `pr-prepare` and `pr-merge`
//      therefore refuse a marked PR whose phase is not `ready`.
//
// This module is pure and free of T3 globals so the contract is unit-tested.

export type ImplementationPhase =
  | "red"
  | "implementation"
  | "corrections"
  | "verifying"
  | "incomplete"
  | "ready";

export const IMPLEMENTATION_PHASES: ImplementationPhase[] = [
  "red",
  "implementation",
  "corrections",
  "verifying",
  "incomplete",
  "ready",
];

const MARKER =
  /<!--\s*t3-issue-implement:\s*repo=([^\s]+)\s+issue=(\d+)\s+run=([A-Za-z0-9_-]+)\s+phase=([a-z]+)\s*-->/;

/**
 * The marker is rewritten by deterministic steps only. It is stable enough to
 * identify the owning issue and the phase, and it never carries secrets.
 */
export function prMarker(input: {
  repository: string;
  issue: number;
  runId: string;
  phase: ImplementationPhase;
}): string {
  return `<!-- t3-issue-implement:repo=${input.repository.trim()} issue=${input.issue} run=${input.runId} phase=${input.phase} -->`;
}

export interface ParsedPrMarker {
  repository: string;
  issue: number;
  runId: string;
  phase: ImplementationPhase;
}

export function parsePrMarker(body: string): ParsedPrMarker | null {
  const match = String(body ?? "").match(MARKER);
  if (!match) return null;
  const phase = match[4] as ImplementationPhase;
  if (!IMPLEMENTATION_PHASES.includes(phase)) return null;
  return {
    repository: match[1],
    issue: Number(match[2]),
    runId: match[3],
    phase,
  };
}

/** A body with its previous marker replaced by the next phase. */
export function withPrMarker(
  body: string,
  input: {
    repository: string;
    issue: number;
    runId: string;
    phase: ImplementationPhase;
    summary?: string;
  },
): string {
  const marker = prMarker(input);
  const withoutMarker = String(body ?? "").replace(MARKER, "").replace(/\n{3,}/g, "\n\n").trim();
  const summary = input.summary ? `\n\n${input.summary.trim()}` : "";
  return `${marker}\n${withoutMarker}${summary}\n`;
}

/**
 * Delivery-side guard. Only a PR whose marker says `ready` may be prepared or
 * merged by the PR workflows; an unmarked PR keeps the previous behaviour.
 */
export function implementationDeliveryBlocker(
  body: string,
  isDraft: boolean,
): string | null {
  const marker = parsePrMarker(body);
  if (!marker) return null;
  if (marker.phase === "ready") return null;
  if (isDraft) return `implementation-incomplete:${marker.phase}`;
  return `implementation-incomplete:${marker.phase}`;
}

/** True when this PR belongs to the given issue's implementation. */
export function markerBelongsToIssue(
  body: string,
  repository: string,
  issue: number,
): boolean {
  const marker = parsePrMarker(body);
  if (!marker) return false;
  return marker.issue === issue && normalizeRepo(marker.repository) === normalizeRepo(repository);
}

export function normalizeRepo(repository: string): string {
  return repository.trim().toLowerCase().replace(/\.git$/, "");
}

/**
 * Names one implementation attempt so a replay finds its own commit instead of
 * creating a second one. Native T3 journaling already deduplicates a completed
 * step; the marker makes an interrupted commit/push pair recognizable.
 */
export function attemptMarker(runId: string, stage: string, attempt: number): string {
  return `Issue-Implement: ${runId}/${stage}/${attempt}`;
}
