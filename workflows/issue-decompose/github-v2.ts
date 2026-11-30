// Deterministic GitHub operations for issue-decompose.
//
// Every function returns structured data and never throws, so a workflow step
// can decide between pausing, retrying or reporting a partial publication.

import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { normalizeTitle, parseMarker } from "./decompose-core-v2.ts";

const execFileAsync = promisify(execFile);

export interface GhResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  status?: number;
}

async function run(command: string, args: string[], options: { timeout?: number } = {}): Promise<GhResult> {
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

async function gh(args: string[]): Promise<GhResult> {
  return run("gh", args);
}

function parseJson<T>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

export { gh as ghRun, parseJson };

export async function readRepoLabels(repository: string): Promise<string[]> {
  const result = await gh(["label", "list", "--repo", repository, "--limit", "200", "--json", "name"]);
  if (!result.ok) return [];
  const rows = parseJson<Array<{ name?: string }>>(result.stdout) ?? [];
  return rows.map((row) => String(row.name ?? "")).filter(Boolean);
}

export async function readIssueState(repository: string, number: number): Promise<string | null> {
  const result = await gh(["issue", "view", String(number), "--repo", repository, "--json", "state"]);
  if (!result.ok) return null;
  return String(parseJson<any>(result.stdout)?.state ?? "") || null;
}

export async function issueNodeId(repository: string, number: number): Promise<string | null> {
  const [owner, name] = repository.split("/");
  const result = await gh([
    "api",
    "graphql",
    "-f",
    `query=query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){id}}}`,
    "-f",
    `owner=${owner}`,
    "-f",
    `name=${name}`,
    "-F",
    `number=${number}`,
  ]);
  if (!result.ok) return null;
  return parseJson<any>(result.stdout)?.data?.repository?.issue?.id ?? null;
}

export interface CreateIssueResult {
  ok: boolean;
  number: number | null;
  url: string;
  nodeId: string | null;
  skippedLabels: string[];
  error?: string;
}

export async function createIssue(input: {
  repository: string;
  title: string;
  body: string;
  labels: string[];
  availableLabels: string[];
  milestone: string | null;
}): Promise<CreateIssueResult> {
  const available = new Set(input.availableLabels);
  const usable = input.labels.filter((label) => available.size === 0 || available.has(label));
  const skippedLabels = input.labels.filter((label) => !usable.includes(label));
  const directory = await mkdtemp(join(tmpdir(), "issue-decompose-"));
  const bodyFile = join(directory, "body.md");
  try {
    await writeFile(bodyFile, input.body, "utf8");
    const args = [
      "issue",
      "create",
      "--repo",
      input.repository,
      "--title",
      input.title,
      "--body-file",
      bodyFile,
    ];
    for (const label of usable) args.push("--label", label);
    if (input.milestone) args.push("--milestone", input.milestone);
    const result = await gh(args);
    if (!result.ok) {
      return { ok: false, number: null, url: "", nodeId: null, skippedLabels, error: result.stderr || result.stdout };
    }
    const url = result.stdout
      .split("\n")
      .map((line) => line.trim())
      .find((line) => /^https?:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+$/.test(line));
    const number = url ? Number(url.split("/").pop()) : null;
    const nodeId = number ? await issueNodeId(input.repository, number) : null;
    return { ok: Boolean(url && number && nodeId), number, url: url ?? "", nodeId, skippedLabels, error: nodeId ? undefined : "created issue could not be resolved to a node id" };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function graphqlMutation(query: string, variables: Record<string, string>): Promise<GhResult> {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [key, value] of Object.entries(variables)) args.push("-f", `${key}=${value}`);
  return gh(args);
}

function alreadyExists(error: string): boolean {
  return /already|duplicate|existing/i.test(error);
}

export async function linkSubIssue(input: {
  repository: string;
  parentNodeId: string;
  childNodeId: string;
  alreadyChild: boolean;
}): Promise<{ ok: boolean; error?: string }> {
  if (input.alreadyChild) return { ok: true };
  const result = await graphqlMutation(
    "mutation($issue:ID!,$sub:ID!){addSubIssue(input:{issueId:$issue,subIssueId:$sub}){clientMutationId}}",
    { issue: input.parentNodeId, sub: input.childNodeId },
  );
  if (result.ok) return { ok: true };
  if (alreadyExists(result.stderr || result.stdout)) return { ok: true };
  return { ok: false, error: result.stderr || result.stdout };
}

export async function addBlockedBy(input: {
  issueNodeId: string;
  blockingNodeId: string;
}): Promise<{ ok: boolean; error?: string }> {
  const result = await graphqlMutation(
    "mutation($issue:ID!,$blocking:ID!){addBlockedBy(input:{issueId:$issue,blockingIssueId:$blocking}){clientMutationId}}",
    { issue: input.issueNodeId, blocking: input.blockingNodeId },
  );
  if (result.ok) return { ok: true };
  if (alreadyExists(result.stderr || result.stdout)) return { ok: true };
  return { ok: false, error: result.stderr || result.stdout };
}

export interface VerifyResult {
  ok: boolean;
  children: number[];
  missingChildren: number[];
  blockedBy: Record<string, number[]>;
  missingBlocks: Array<{ child: number; blocker: number }>;
  error?: string;
}

export async function verifyRelationships(input: {
  repository: string;
  issue: number;
  expectedChildren: number[];
  expectedBlocks: Array<{ child: number; blocker: number }>;
}): Promise<VerifyResult> {
  const [owner, name] = input.repository.split("/");
  const aliases = input.expectedBlocks
    .map((entry, index) => `b${index}:issue(number:${entry.child}){number blockedBy(first:50){nodes{number}}}`)
    .join(" ");
  const query = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){parent:issue(number:$number){subIssues(first:100){nodes{number}}} ${aliases}}}`;
  const result = await gh([
    "api",
    "graphql",
    "-f",
    `query=${query}`,
    "-f",
    `owner=${owner}`,
    "-f",
    `name=${name}`,
    "-F",
    `number=${input.issue}`,
  ]);
  if (!result.ok) {
    return {
      ok: false,
      children: [],
      missingChildren: input.expectedChildren,
      blockedBy: {},
      missingBlocks: input.expectedBlocks,
      error: result.stderr || result.stdout,
    };
  }
  const data = parseJson<any>(result.stdout)?.data?.repository;
  const children: number[] = (data?.parent?.subIssues?.nodes ?? []).map((child: any) => Number(child.number));
  const blockedBy: Record<string, number[]> = {};
  input.expectedBlocks.forEach((entry, index) => {
    const node = data?.[`b${index}`];
    blockedBy[String(entry.child)] = (node?.blockedBy?.nodes ?? []).map((blocker: any) => Number(blocker.number));
  });
  const missingChildren = input.expectedChildren.filter((number) => !children.includes(number));
  const missingBlocks = input.expectedBlocks.filter(
    (entry) => !(blockedBy[String(entry.child)] ?? []).includes(entry.blocker),
  );
  return { ok: missingChildren.length === 0 && missingBlocks.length === 0, children, missingChildren, blockedBy, missingBlocks };
}

export interface IntentCandidate {
  number: number;
  url: string;
  nodeId: string;
  title: string;
  state: string;
  parentNumber: number | null;
  body: string;
}

export interface IntentSearch {
  ok: boolean;
  found: IntentCandidate | null;
  ambiguous: boolean;
  searched: number;
  error?: string;
}

interface IssuePage {
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
  nodes: Array<{
    id: string;
    number: number;
    title: string;
    url: string;
    state: string;
    body: string;
    parent: { number: number } | null;
  }>;
}

/**
 * Repository-scoped recovery: enumerates the most recently created issues
 * (open and closed) instead of relying on the code-search index, which returned
 * 404 for this token on a private repository. The search stops at `maxPages`.
 *
 * It never decides that a missing issue is safe to recreate; the caller treats
 * `found: null` after an attempted create as ambiguous and stops.
 */
export async function findIssueByIntent(input: {
  repository: string;
  parent: number;
  sliceId: string;
  intentId: string;
  title: string;
  maxPages?: number;
}): Promise<IntentSearch> {
  const [owner, name] = input.repository.split("/");
  if (!owner || !name) return { ok: false, found: null, ambiguous: false, searched: 0, error: "invalid repository" };
  const maxPages = input.maxPages ?? 5;
  let cursor: string | null = null;
  let searched = 0;
  let matches: IntentCandidate[] = [];
  for (let page = 0; page < maxPages; page += 1) {
    const issues = cursor
      ? `issues(states:[OPEN,CLOSED], first:100, after:"${cursor}", orderBy:{field:CREATED_AT, direction:DESC})`
      : "issues(states:[OPEN,CLOSED], first:100, orderBy:{field:CREATED_AT, direction:DESC})";
    const query = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${issues}{pageInfo{hasNextPage endCursor} nodes{id number title url state body parent{number}}}}}`;
    const result = await gh([
      "api",
      "graphql",
      "-f",
      `query=${query}`,
      "-f",
      `owner=${owner}`,
      "-f",
      `name=${name}`,
    ]);
    if (!result.ok) {
      return { ok: false, found: null, ambiguous: false, searched, error: result.stderr || result.stdout };
    }
    const pageData = parseJson<any>(result.stdout)?.data?.repository?.issues as IssuePage | undefined;
    if (!pageData) {
      return { ok: false, found: null, ambiguous: false, searched, error: "repository issues were not readable" };
    }
    searched += pageData.nodes.length;
    for (const node of pageData.nodes) {
      const marker = parseMarker(node.body ?? "");
      if (!marker || marker.parent !== input.parent || marker.sliceId !== input.sliceId) continue;
      if (marker.intentId !== null && marker.intentId !== input.intentId) continue;
      if (marker.intentId === null && normalizeTitle(node.title) !== normalizeTitle(input.title)) continue;
      if (node.parent && Number(node.parent.number) !== input.parent) continue;
      matches = [
        ...matches,
        {
          number: Number(node.number),
          url: String(node.url),
          nodeId: String(node.id),
          title: String(node.title),
          state: String(node.state),
          parentNumber: node.parent ? Number(node.parent.number) : null,
          body: String(node.body ?? ""),
        },
      ];
    }
    if (!pageData.pageInfo.hasNextPage || !pageData.pageInfo.endCursor) break;
    cursor = pageData.pageInfo.endCursor;
  }
  if (matches.length > 1) {
    return {
      ok: true,
      found: null,
      ambiguous: true,
      searched,
      error: `multiple issues match intent ${input.intentId}: ${matches.map((match) => `#${match.number}`).join(", ")}`,
    };
  }
  return { ok: true, found: matches[0] ?? null, ambiguous: false, searched };
}
