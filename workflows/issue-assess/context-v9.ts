// Read-only GitHub and documentation context gathering for issue-assess.

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import {
  extractRequirements,
  pullRequestReferencesIssue,
  selectRelevantPaths,
  type ExistingPullRequest,
  type LinkedIssue,
  type RequirementExtraction,
} from "./assess-v9.ts";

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

export interface IssueData {
  number: number;
  title: string;
  body: string;
  state: string;
  url: string;
  updatedAt: string;
  createdAt: string;
  author: string | null;
  labels: string[];
  comments: Array<{ body: string; author: string | null; createdAt: string }>;
}

export interface RepoData {
  defaultBranch: string;
}

export interface DocSource {
  ref: string;
  kind: "instructions" | "context" | "glossary" | "adr" | "product" | "readme";
  authority: "accepted" | "historical" | "unknown";
  why: string;
  excerpt: string;
}

export interface ContextInput {
  project: string;
  repository: string;
  issue: number;
  baseBranch?: string;
  labels?: {
    needsTriage?: string[];
    needsInfo?: string[];
    readyForAgent?: string[];
    readyForHuman?: string[];
    wontfix?: string[];
    wayfinderPrefix?: string;
    extra?: Record<string, string>;
  };
  docs?: {
    instructions?: string[];
    context?: string[];
    glossary?: string[];
    adr?: string[];
    include?: string[];
    maxSources?: number;
    maxCharsPerSource?: number;
  };
  maxLinkedIssues?: number;
  maxComments?: number;
  acceptanceHeadings?: string[];
}

export interface ContextBundle {
  ok: boolean;
  error?: string;
  repository: string;
  issueNumber: number;
  issue: IssueData | null;
  baseBranch: string;
  baseSha: string;
  issueRevision: string;
  requirements: RequirementExtraction;
  labels: string[];
  linkedIssues: LinkedIssue[];
  pullRequests: ExistingPullRequest[];
  docs: DocSource[];
  contextChars: number;
  links: string[];
}

function labelNames(labels: unknown): string[] {
  if (!Array.isArray(labels)) return [];
  return labels
    .map((label) => (typeof label === "string" ? label : (label as { name?: string })?.name))
    .filter((name): name is string => Boolean(name));
}

async function readIssue(repository: string, number: number): Promise<{ ok: boolean; issue?: IssueData; error?: string }> {
  const result = await gh([
    "issue",
    "view",
    String(number),
    "--repo",
    repository,
    "--json",
    "number,title,body,state,url,createdAt,updatedAt,author,labels,comments",
  ]);
  if (!result.ok) return { ok: false, error: result.stderr || result.stdout };
  const raw = parseJson<any>(result.stdout);
  if (!raw) return { ok: false, error: "invalid issue JSON" };
  return {
    ok: true,
    issue: {
      number: raw.number,
      title: raw.title ?? "",
      body: raw.body ?? "",
      state: raw.state ?? "UNKNOWN",
      url: raw.url ?? "",
      createdAt: raw.createdAt ?? "",
      updatedAt: raw.updatedAt ?? "",
      author: raw.author?.login ?? null,
      labels: labelNames(raw.labels),
      comments: (raw.comments ?? []).map((comment: any) => ({
        body: String(comment.body ?? "").slice(0, 4_000),
        author: comment.author?.login ?? null,
        createdAt: comment.createdAt ?? "",
      })),
    },
  };
}

async function readRepo(repository: string): Promise<{ ok: boolean; repo?: RepoData; error?: string }> {
  const result = await gh(["repo", "view", repository, "--json", "defaultBranchRef"]);
  if (!result.ok) return { ok: false, error: result.stderr || result.stdout };
  const raw = parseJson<any>(result.stdout);
  return { ok: true, repo: { defaultBranch: raw?.defaultBranchRef?.name ?? "main" } };
}

async function readBaseSha(repository: string, branch: string): Promise<string> {
  const result = await gh(["api", `repos/${repository}/git/ref/heads/${branch}`]);
  if (!result.ok) return "";
  const raw = parseJson<any>(result.stdout);
  return raw?.object?.sha ?? "";
}

async function readTree(repository: string, sha: string): Promise<{ paths: string[]; truncated: boolean }> {
  const result = await gh(["api", `repos/${repository}/git/trees/${sha}?recursive=1`]);
  if (!result.ok) return { paths: [], truncated: false };
  const raw = parseJson<any>(result.stdout);
  return {
    paths: (raw?.tree ?? [])
      .filter((entry: any) => entry.type === "blob")
      .map((entry: any) => String(entry.path)),
    truncated: Boolean(raw?.truncated),
  };
}

async function readContent(repository: string, path: string, sha: string): Promise<string> {
  const result = await gh([
    "api",
    `repos/${repository}/contents/${encodeURIComponent(path).replace(/%2F/g, "/")}?ref=${sha}`,
    "--jq",
    ".content",
  ]);
  if (!result.ok) return "";
  try {
    return Buffer.from(result.stdout.trim(), "base64").toString("utf8");
  } catch {
    return "";
  }
}

function authorityOf(path: string, text: string): DocSource["authority"] {
  if (!/adr|decision/i.test(path)) return "accepted";
  const head = text.slice(0, 800);
  if (/status\s*:?\s*(superseded|deprecated|rejected|obsolete)/i.test(head)) return "historical";
  if (/status\s*:?\s*(accepted|approved)/i.test(head)) return "accepted";
  return "unknown";
}

function kindOf(path: string): DocSource["kind"] {
  if (/agent|claude/i.test(path)) return "instructions";
  if (/context\.md$/i.test(path)) return "context";
  if (/glossary/i.test(path)) return "glossary";
  if (/adr|decision/i.test(path)) return "adr";
  if (/readme/i.test(path)) return "readme";
  return "product";
}

function issueLinkNumbers(body: string, own: number): number[] {
  const numbers = new Set<number>();
  for (const match of body.matchAll(/#(\d+)/g)) {
    const number = Number(match[1]);
    if (number !== own && Number.isFinite(number)) numbers.add(number);
  }
  return [...numbers].slice(0, 12);
}

function relationOf(body: string, number: number): LinkedIssue["relation"] {
  const before = body.slice(Math.max(0, body.indexOf(`#${number}`) - 100), body.indexOf(`#${number}`));
  if (/depends on|blocked by|dipend|bloccat/i.test(before)) return "dependency";
  if (/parent|part of|epic|madre/i.test(before)) return "parent";
  if (/spec|specifica/i.test(before)) return "spec";
  return "reference";
}

async function readLinkedIssue(
  repository: string,
  number: number,
  relation: LinkedIssue["relation"],
): Promise<LinkedIssue | null> {
  const result = await gh([
    "issue",
    "view",
    String(number),
    "--repo",
    repository,
    "--json",
    "number,title,state,url,labels",
  ]);
  if (!result.ok) return null;
  const raw = parseJson<any>(result.stdout);
  if (!raw) return null;
  return {
    number: raw.number,
    title: raw.title ?? "",
    state: raw.state ?? "UNKNOWN",
    url: raw.url ?? "",
    relation,
    labels: labelNames(raw.labels),
  };
}

async function listPullRequests(repository: string, number: number): Promise<ExistingPullRequest[]> {
  const result = await gh([
    "pr",
    "list",
    "--repo",
    repository,
    "--state",
    "all",
    "--search",
    `#${number}`,
    "--limit",
    "20",
    "--json",
    "number,title,body,state,url,isDraft,mergedAt,closingIssuesReferences",
  ]);
  if (!result.ok) return [];
  const rows = parseJson<any[]>(result.stdout) ?? [];
  return rows
    .filter((row) => pullRequestReferencesIssue(row, number))
    .map((row) => ({
      number: row.number,
      title: row.title ?? "",
      state: row.state ?? "UNKNOWN",
      url: row.url ?? "",
      isDraft: Boolean(row.isDraft),
      mergedAt: row.mergedAt ?? null,
    }));
}

export async function gatherContext(input: ContextInput): Promise<ContextBundle> {
  const repoRead = await readRepo(input.repository);
  if (!repoRead.ok || !repoRead.repo) {
    return {
      ok: false,
      error: `repository unreadable: ${repoRead.error ?? "unknown"}`,
      repository: input.repository,
      issueNumber: input.issue,
      issue: null,
      baseBranch: input.baseBranch ?? "main",
      baseSha: "",
      issueRevision: "",
      requirements: extractRequirements(""),
      labels: [],
      linkedIssues: [],
      pullRequests: [],
      docs: [],
      contextChars: 0,
      links: [],
    };
  }
  const issueRead = await readIssue(input.repository, input.issue);
  if (!issueRead.ok || !issueRead.issue) {
    return {
      ok: false,
      error: `issue unreadable: ${issueRead.error ?? "unknown"}`,
      repository: input.repository,
      issueNumber: input.issue,
      issue: null,
      baseBranch: input.baseBranch ?? repoRead.repo.defaultBranch,
      baseSha: "",
      issueRevision: "",
      requirements: extractRequirements(""),
      labels: [],
      linkedIssues: [],
      pullRequests: [],
      docs: [],
      contextChars: 0,
      links: [],
    };
  }
  const issue = issueRead.issue;
  const baseBranch = input.baseBranch ?? repoRead.repo.defaultBranch;
  const baseSha = await readBaseSha(input.repository, baseBranch);
  const requirements = extractRequirements(issue.body, input.acceptanceHeadings);

  const linkedNumbers = new Set<number>([
    ...issueLinkNumbers(`${issue.title}\n${issue.body}`, issue.number),
    ...requirements.explicitDependencies,
  ]);
  if (requirements.explicitParent) linkedNumbers.add(requirements.explicitParent);
  if (requirements.explicitSpec) linkedNumbers.add(requirements.explicitSpec);
  const linkedIssues: LinkedIssue[] = [];
  for (const number of [...linkedNumbers].slice(0, input.maxLinkedIssues ?? 6)) {
    const relation = relationOf(issue.body, number);
    const linked = await readLinkedIssue(input.repository, number, relation);
    if (linked) linkedIssues.push(linked);
  }

  const pullRequests = await listPullRequests(input.repository, issue.number);
  const tree = baseSha ? await readTree(input.repository, baseSha) : { paths: [], truncated: false };
  const relevantPaths = selectRelevantPaths({
    paths: tree.paths,
    title: issue.title,
    body: issue.body,
    conventions: input.docs,
    limit: input.docs?.maxSources ?? 8,
  });
  const docs: DocSource[] = [];
  let contextChars = 0;
  const maxPerSource = input.docs?.maxCharsPerSource ?? 6_000;
  for (const path of relevantPaths) {
    const text = await readContent(input.repository, path, baseSha);
    if (!text) continue;
    const excerpt = text.slice(0, maxPerSource);
    contextChars += excerpt.length;
    if (contextChars > 30_000) break;
    docs.push({
      ref: `${path}@${baseSha.slice(0, 12)}`,
      kind: kindOf(path),
      authority: authorityOf(path, text),
      why: `Repository documentation selected by ${kindOf(path)} convention and issue relevance`,
      excerpt,
    });
  }

  const links = [
    issue.url,
    ...linkedIssues.map((linked) => linked.url),
    ...pullRequests.map((pr) => pr.url),
    ...docs.map((doc) => `${input.repository}/${doc.ref.split("@")[0]}`),
  ];

  return {
    ok: true,
    repository: input.repository,
    issueNumber: issue.number,
    issue,
    baseBranch,
    baseSha,
    issueRevision: `${issue.updatedAt}:${[...issue.labels].sort().join(",")}`,
    requirements,
    labels: issue.labels,
    linkedIssues,
    pullRequests,
    docs,
    contextChars,
    links,
  };
}
