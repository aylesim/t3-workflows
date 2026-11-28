// Read-only GitHub and documentation context for issue-decompose.
//
// Reuses issue-assess v7 context gathering and adds the parent's native
// sub-issue/dependency state plus the CLI capability probe.

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { gatherContext, type ContextBundle } from "../issue-assess/context-v7.ts";
import { parseMarker, type ExistingChild } from "./decompose-core.ts";
import { readRepoLabels } from "./github.ts";

const execFileAsync = promisify(execFile);

export interface ExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  status?: number;
}

async function run(command: string, args: string[], options: { timeout?: number } = {}): Promise<ExecResult> {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, {
      encoding: "utf8",
      timeout: options.timeout ?? 120_000,
      maxBuffer: 24 * 1024 * 1024,
    });
    return { ok: true, stdout: String(stdout), stderr: String(stderr) };
  } catch (error) {
    const cause = error as { stdout?: unknown; stderr?: unknown; message?: string; code?: number };
    return {
      ok: false,
      stdout: String(cause.stdout ?? ""),
      stderr: String(cause.stderr ?? cause.message ?? ""),
      status: typeof cause.code === "number" ? cause.code : undefined,
    };
  }
}

async function gh(args: string[]): Promise<ExecResult> {
  return run("gh", args);
}

function parseJson<T>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

export interface ParentState {
  nodeId: string;
  number: number;
  title: string;
  url: string;
  state: string;
  updatedAt: string;
  labels: string[];
  milestone: { number: number; title: string; state: string } | null;
  parent: number | null;
  children: ExistingChild[];
  childrenTruncated: boolean;
  blockedBy: Array<{ number: number; title: string; state: string }>;
  blocking: Array<{ number: number; title: string; state: string }>;
}

export interface Capabilities {
  ghAvailable: boolean;
  ghVersion: string;
  authenticated: boolean;
  subIssues: boolean;
  blockedBy: boolean;
  nativeRelationships: boolean;
  details: string;
}

export interface DecomposeContext {
  ok: boolean;
  error?: string;
  base: ContextBundle;
  parent: ParentState | null;
  decisionPaths: string[];
  capabilities: Capabilities;
  repoLabels: string[];
  knownIssues: number[];
  openChildren: ExistingChild[];
  closedChildren: ExistingChild[];
}

const PARENT_QUERY = `query($owner:String!, $name:String!, $number:Int!) {
  repository(owner:$owner, name:$name) {
    issue(number:$number) {
      id number title url state updatedAt
      labels(first:50) { nodes { name } }
      milestone { number title state }
      parent { number }
      subIssues(first:100) {
        totalCount
        pageInfo { hasNextPage }
        nodes { id number title url state body labels(first:30) { nodes { name } } }
      }
      blockedBy(first:100) { nodes { number title state } }
      blocking(first:100) { nodes { number title state } }
    }
  }
}`;

function nodeLabels(raw: any): string[] {
  return Array.isArray(raw?.labels?.nodes) ? raw.labels.nodes.map((label: any) => String(label?.name ?? "")).filter(Boolean) : [];
}

export async function readParentState(repository: string, issue: number): Promise<{ ok: boolean; parent?: ParentState; error?: string }> {
  const [owner, name] = repository.split("/");
  if (!owner || !name) return { ok: false, error: `invalid repository "${repository}"` };
  const result = await gh([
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
  if (!result.ok) return { ok: false, error: result.stderr || result.stdout };
  const raw = parseJson<any>(result.stdout);
  const node = raw?.data?.repository?.issue;
  if (!node) return { ok: false, error: "issue not found or unreadable" };
  const children: ExistingChild[] = (node.subIssues?.nodes ?? []).map((child: any) => ({
    number: Number(child.number),
    title: String(child.title ?? ""),
    state: String(child.state ?? "UNKNOWN"),
    url: String(child.url ?? ""),
    labels: nodeLabels(child),
    marker: (() => {
      const parsed = parseMarker(String(child.body ?? ""));
      return parsed ? `parent=${parsed.parent} slice=${parsed.sliceId}` : null;
    })(),
  }));
  return {
    ok: true,
    parent: {
      nodeId: String(node.id),
      number: Number(node.number),
      title: String(node.title ?? ""),
      url: String(node.url ?? ""),
      state: String(node.state ?? "UNKNOWN"),
      updatedAt: String(node.updatedAt ?? ""),
      labels: nodeLabels(node),
      milestone: node.milestone
        ? { number: Number(node.milestone.number), title: String(node.milestone.title), state: String(node.milestone.state) }
        : null,
      parent: node.parent?.number ? Number(node.parent.number) : null,
      children,
      childrenTruncated: Boolean(node.subIssues?.pageInfo?.hasNextPage),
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

export async function readCapabilities(): Promise<Capabilities> {
  const version = await gh(["--version"]);
  const auth = await gh(["auth", "status"]);
  const mutations = await gh([
    "api",
    "graphql",
    "-f",
    "query={__type(name:\"Mutation\"){fields{name}}}",
  ]);
  const names = new Set<string>(
    ((parseJson<any>(mutations.stdout)?.data?.__type?.fields ?? []) as Array<{ name?: string }>).map((field) => String(field.name)),
  );
  const ghAvailable = version.ok;
  const authenticated = auth.ok;
  const subIssues = names.has("addSubIssue");
  const blockedBy = names.has("addBlockedBy");
  return {
    ghAvailable,
    ghVersion: version.stdout.split("\n")[0]?.replace(/^gh version\s*/i, "").trim() ?? "",
    authenticated,
    subIssues,
    blockedBy,
    nativeRelationships: ghAvailable && authenticated && subIssues,
    details: [
      ghAvailable ? "gh available" : "gh unavailable",
      authenticated ? "authenticated" : "not authenticated",
      subIssues ? "addSubIssue available" : "addSubIssue unavailable",
      blockedBy ? "addBlockedBy available" : "addBlockedBy unavailable",
    ].join("; "),
  };
}

export async function readDecisionPaths(repository: string, sha: string): Promise<string[]> {
  if (!sha) return [];
  const result = await gh(["api", `repos/${repository}/git/trees/${sha}?recursive=1`]);
  if (!result.ok) return [];
  const raw = parseJson<any>(result.stdout);
  return (raw?.tree ?? [])
    .filter((entry: any) => entry.type === "blob")
    .map((entry: any) => String(entry.path))
    .filter((path: string) => /(^|\/)(adr|decisions?|glossary|context)(\/|\.|$)|adr-|glossary|context\.md/i.test(path));
}

/**
 * Finds issues whose body carries this parent's marker but that are not in the
 * native sub-issue list yet (a publication interrupted between create and link).
 */
export async function readMarkerCandidates(repository: string, parent: number): Promise<ExistingChild[]> {
  const query = `repo:${repository} t3-issue-decompose in:body`;
  const result = await gh([
    "api",
    "search/issues",
    "-f",
    `q=${query}`,
    "-f",
    "per_page=50",
  ]);
  if (!result.ok) return [];
  const raw = parseJson<any>(result.stdout);
  return (raw?.items ?? [])
    .map((item: any) => ({
      number: Number(item.number),
      title: String(item.title ?? ""),
      state: String(item.state ?? "UNKNOWN"),
      url: String(item.html_url ?? ""),
      labels: Array.isArray(item.labels) ? item.labels.map((label: any) => String(label?.name ?? label)) : [],
      marker: null,
    }))
    .filter((item: ExistingChild) => item.number > 0);
}

export async function readIssueBody(repository: string, number: number): Promise<{ state: string; body: string; labels: string[] } | null> {
  const result = await gh([
    "issue",
    "view",
    String(number),
    "--repo",
    repository,
    "--json",
    "state,body,labels",
  ]);
  if (!result.ok) return null;
  const raw = parseJson<any>(result.stdout);
  if (!raw) return null;
  return {
    state: String(raw.state ?? "UNKNOWN"),
    body: String(raw.body ?? ""),
    labels: Array.isArray(raw.labels) ? raw.labels.map((label: any) => String(label?.name ?? "")) : [],
  };
}

export async function gatherDecomposeContext(input: {
  project: string;
  repository: string;
  issue: number;
  baseBranch?: string;
  labels?: any;
  docs?: any;
  maxLinkedIssues?: number;
  maxComments?: number;
  acceptanceHeadings?: string[];
}): Promise<DecomposeContext> {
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
    return {
      ok: false,
      error: base.error ?? "issue context could not be read",
      base,
      parent: null,
      decisionPaths: [],
      capabilities: {
        ghAvailable: false,
        ghVersion: "",
        authenticated: false,
        subIssues: false,
        blockedBy: false,
        nativeRelationships: false,
        details: "context unavailable",
      },
      repoLabels: [],
      knownIssues: [],
      openChildren: [],
      closedChildren: [],
    };
  }

  const [parentRead, capabilities, decisionPaths, markerCandidates, repoLabels] = await Promise.all([
    readParentState(input.repository, input.issue),
    readCapabilities(),
    readDecisionPaths(input.repository, base.baseSha),
    readMarkerCandidates(input.repository, input.issue),
    readRepoLabels(input.repository),
  ]);
  if (!parentRead.ok || !parentRead.parent) {
    return {
      ok: false,
      error: `parent state unreadable: ${parentRead.error ?? "unknown"}`,
      base,
      parent: null,
      decisionPaths,
      capabilities,
      repoLabels,
      knownIssues: [],
      openChildren: [],
      closedChildren: [],
    };
  }

  const seen = new Set<number>();
  const children: ExistingChild[] = [];
  for (const child of [...parentRead.parent.children, ...markerCandidates]) {
    if (seen.has(child.number)) continue;
    seen.add(child.number);
    children.push(child);
  }
  // Marker search returns no marker (the body is not requested); re-read the
  // body for a candidate only when it is not already a native child.
  for (const child of children) {
    if (child.marker !== null) continue;
    const body = await readIssueBody(input.repository, child.number);
    child.marker = body?.body
      ? (() => {
          const parsed = parseMarker(body.body);
          return parsed?.parent === input.issue ? `parent=${parsed.parent} slice=${parsed.sliceId}` : null;
        })()
      : null;
  }

  const knownIssues = [
    ...base.linkedIssues.map((issue) => issue.number),
    ...children.map((child) => child.number),
    ...parentRead.parent.blockedBy.map((entry) => entry.number),
  ];

  return {
    ok: true,
    base,
    parent: { ...parentRead.parent, children },
    decisionPaths,
    capabilities,
    repoLabels,
    knownIssues: [...new Set(knownIssues)].sort((left, right) => left - right),
    openChildren: children.filter((child) => child.state.toUpperCase() === "OPEN"),
    closedChildren: children.filter((child) => child.state.toUpperCase() !== "OPEN"),
  };
}
