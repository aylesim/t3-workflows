// Read-only context gathering for issue-implement.
//
// It reuses `issue-assess`'s context bundle (issue, labels, comments, linked
// issues, pull requests, repository documentation, base SHA and issue revision)
// and `issue-decompose`'s native parent state (sub-issues, blocked-by, blocking)
// so implementation reads the same facts the analysis workflows read.
//
// Everything here returns structured data and never throws, so a workflow step
// can decide what a failure means.

import { gatherContext, type ContextBundle } from "../issue-assess/context-v7.ts";
import { readParentState } from "../issue-decompose/context-v2.ts";
import { execAsync } from "../pr-delivery/engine-git.ts";

export interface ImplementationParentState {
  nodeId: string;
  number: number;
  title: string;
  url: string;
  state: string;
  updatedAt: string;
  labels: string[];
  parentNumber: number | null;
  parentState: string | null;
  parentTitle: string;
  openChildren: Array<{ number: number; title: string; state: string }>;
  blockedBy: Array<{ number: number; title: string; state: string }>;
  blocking: Array<{ number: number; title: string; state: string }>;
}

export interface ImplementationContext {
  ok: boolean;
  error?: string;
  base: ContextBundle;
  parent: ImplementationParentState | null;
  decisionPaths: string[];
}

const PARENT_QUERY = `query($owner:String!, $name:String!, $number:Int!) {
  repository(owner:$owner, name:$name) {
    issue(number:$number) {
      id number title url state updatedAt
      labels(first:50) { nodes { name } }
      parent { number state title }
      subIssues(first:100) { nodes { number title state } }
      blockedBy(first:100) { nodes { number title state } }
      blocking(first:100) { nodes { number title state } }
    }
  }
}`;

function parseJson<T>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

export async function readImplementationParent(repository: string, issue: number): Promise<{
  ok: boolean;
  parent?: ImplementationParentState;
  error?: string;
}> {
  // A single GraphQL read carries the parent chain and both relationship
  // directions; readParentState remains the shared fallback shape.
  const [owner, name] = repository.split("/");
  if (!owner || !name) return { ok: false, error: `invalid repository "${repository}"` };
  const result = await execAsync("gh", [
    "api",
    "graphql",
    "-f",
    `query=${PARENT_QUERY}`,
    "-f",
    `owner=${owner}`,
    "-f",
    `name=${name}`,
    "-F",
    `number=${issue}`,
  ]);
  if (!result.ok) {
    const fallback = await readParentState(repository, issue);
    if (!fallback.ok || !fallback.parent) {
      return { ok: false, error: fallback.error ?? result.stderr ?? "issue state unreadable" };
    }
    return {
      ok: true,
      parent: {
        nodeId: fallback.parent.nodeId,
        number: fallback.parent.number,
        title: fallback.parent.title,
        url: fallback.parent.url,
        state: fallback.parent.state,
        updatedAt: fallback.parent.updatedAt,
        labels: fallback.parent.labels,
        parentNumber: fallback.parent.parent,
        parentState: null,
        parentTitle: "",
        openChildren: fallback.parent.children.filter((child) => child.state.toUpperCase() === "OPEN"),
        blockedBy: fallback.parent.blockedBy,
        blocking: fallback.parent.blocking,
      },
    };
  }
  const node = parseJson<any>(result.stdout)?.data?.repository?.issue;
  if (!node) return { ok: false, error: "issue not found or unreadable" };
  return {
    ok: true,
    parent: {
      nodeId: String(node.id),
      number: Number(node.number),
      title: String(node.title ?? ""),
      url: String(node.url ?? ""),
      state: String(node.state ?? "UNKNOWN"),
      updatedAt: String(node.updatedAt ?? ""),
      labels: (node.labels?.nodes ?? []).map((label: any) => String(label.name ?? "")).filter(Boolean),
      parentNumber: node.parent?.number ? Number(node.parent.number) : null,
      parentState: node.parent ? String(node.parent.state ?? "") : null,
      parentTitle: node.parent ? String(node.parent.title ?? "") : "",
      openChildren: (node.subIssues?.nodes ?? [])
        .map((child: any) => ({
          number: Number(child.number),
          title: String(child.title ?? ""),
          state: String(child.state ?? "UNKNOWN"),
        }))
        .filter((child: any) => child.state.toUpperCase() === "OPEN"),
      blockedBy: (node.blockedBy?.nodes ?? []).map((entry: any) => ({
        number: Number(entry.number),
        title: String(entry.title ?? ""),
        state: String(entry.state ?? ""),
      })),
      blocking: (node.blocking?.nodes ?? []).map((entry: any) => ({
        number: Number(entry.number),
        title: String(entry.title ?? ""),
        state: String(entry.state ?? ""),
      })),
    },
  };
}

export async function readDecisionPaths(repository: string, sha: string): Promise<string[]> {
  if (!sha) return [];
  const result = await execAsync("gh", ["api", `repos/${repository}/git/trees/${sha}?recursive=1`]);
  if (!result.ok) return [];
  const tree = parseJson<any>(result.stdout)?.tree ?? [];
  return tree
    .filter((entry: any) => entry.type === "blob")
    .map((entry: any) => String(entry.path))
    .filter((path: string) => /(^|\/)(adr|decisions?|glossary|context)(\/|\.|$)|adr-|glossary|context\.md/i.test(path));
}

export async function gatherImplementationContext(input: {
  project: string;
  repository: string;
  issue: number;
  baseBranch?: string;
  labels?: any;
  docs?: any;
  maxLinkedIssues?: number;
  maxComments?: number;
  acceptanceHeadings?: string[];
}): Promise<ImplementationContext> {
  const base = await gatherContext({
    project: input.project,
    repository: input.repository,
    issue: input.issue,
    baseBranch: input.baseBranch,
    labels: input.labels,
    docs: input.docs,
    maxLinkedIssues: input.maxLinkedIssues,
    maxComments: input.maxComments,
    acceptanceHeadings: input.acceptanceHeadings,
  });
  if (!base.ok || !base.issue) {
    return { ok: false, error: base.error ?? "issue context could not be read", base, parent: null, decisionPaths: [] };
  }
  const [parent, decisionPaths] = await Promise.all([
    readImplementationParent(input.repository, input.issue),
    readDecisionPaths(input.repository, base.baseSha),
  ]);
  if (!parent.ok || !parent.parent) {
    return {
      ok: false,
      error: `issue relationships unreadable: ${parent.error ?? "unknown"}`,
      base,
      parent: null,
      decisionPaths,
    };
  }
  return { ok: true, base, parent: parent.parent, decisionPaths };
}

// ---------------------------------------------------------------------------
// Pull-request ownership reads.
// ---------------------------------------------------------------------------

export interface PullRequestSummary {
  number: number;
  url: string;
  isDraft: boolean;
  state: string;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  body: string;
  mergeStateStatus: string;
  mergeable: string;
  reviewDecision: string;
  closingIssuesReferences: number[];
}

const PR_FIELDS =
  "number,url,isDraft,state,headRefName,headRefOid,baseRefName,body,mergeStateStatus,mergeable,reviewDecision,closingIssuesReferences";

export async function listPullRequestsForIssue(
  repository: string,
  issue: number,
): Promise<{ ok: boolean; pullRequests: PullRequestSummary[]; error?: string }> {
  const result = await execAsync("gh", [
    "pr",
    "list",
    "--repo",
    repository,
    "--state",
    "open",
    "--search",
    `#${issue}`,
    "--limit",
    "20",
    "--json",
    PR_FIELDS,
  ]);
  if (!result.ok) return { ok: false, pullRequests: [], error: result.stderr || result.stdout };
  const rows = parseJson<any[]>(result.stdout);
  if (!Array.isArray(rows)) return { ok: false, pullRequests: [], error: "gh pr list returned invalid JSON" };
  return {
    ok: true,
    pullRequests: rows.map((row) => ({
      number: Number(row.number),
      url: String(row.url ?? ""),
      isDraft: Boolean(row.isDraft),
      state: String(row.state ?? "OPEN"),
      headRefName: String(row.headRefName ?? ""),
      headRefOid: String(row.headRefOid ?? ""),
      baseRefName: String(row.baseRefName ?? ""),
      body: String(row.body ?? ""),
      mergeStateStatus: String(row.mergeStateStatus ?? ""),
      mergeable: String(row.mergeable ?? ""),
      reviewDecision: String(row.reviewDecision ?? ""),
      closingIssuesReferences: (row.closingIssuesReferences ?? []).map((entry: any) => Number(entry.number)),
    })),
  };
}

export async function readPullRequest(
  repository: string,
  number: number,
): Promise<{ ok: boolean; pullRequest?: PullRequestSummary; error?: string }> {
  const result = await execAsync("gh", [
    "pr",
    "view",
    String(number),
    "--repo",
    repository,
    "--json",
    PR_FIELDS,
  ]);
  if (!result.ok) return { ok: false, error: result.stderr || result.stdout };
  const row = parseJson<any>(result.stdout);
  if (!row) return { ok: false, error: "gh pr view returned invalid JSON" };
  return {
    ok: true,
    pullRequest: {
      number: Number(row.number),
      url: String(row.url ?? ""),
      isDraft: Boolean(row.isDraft),
      state: String(row.state ?? "OPEN"),
      headRefName: String(row.headRefName ?? ""),
      headRefOid: String(row.headRefOid ?? ""),
      baseRefName: String(row.baseRefName ?? ""),
      body: String(row.body ?? ""),
      mergeStateStatus: String(row.mergeStateStatus ?? ""),
      mergeable: String(row.mergeable ?? ""),
      reviewDecision: String(row.reviewDecision ?? ""),
      closingIssuesReferences: (row.closingIssuesReferences ?? []).map((entry: any) => Number(entry.number)),
    },
  };
}
