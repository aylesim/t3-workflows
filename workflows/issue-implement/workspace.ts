// Deterministic workspace and pull-request mutations for issue-implement.
//
// Agents edit files in an isolated worktree. Everything that publishes — the
// branch, commits, pushes, the draft pull request and readiness changes — runs
// here, inside journaled steps, so replay can find its own earlier work instead
// of duplicating it.

import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { execAsync, git, gh, inspectWorktree, mainWorktree, type ExecResult } from "../pr-delivery/engine-git.ts";

export interface WorkspaceResult {
  ok: boolean;
  detail: string;
  worktree: string;
  mainPath: string;
  branch: string;
  baseBranch: string;
  head: string;
  created: boolean;
  adopted: boolean;
  reasons: string[];
}

export const T3_BIN_CANDIDATES = [
  process.env.T3_BIN,
  join(homedir(), ".t3", "bin", "t3"),
  "/opt/homebrew/bin/t3",
  "/usr/local/bin/t3",
];

export function t3Bin(): string | null {
  return T3_BIN_CANDIDATES.find((candidate) => Boolean(candidate) && existsSync(candidate as string)) ?? null;
}

/** Asynchronous by design: a synchronous CLI call deadlocks the T3 server. */
export async function registerProject(path: string, title: string): Promise<{ registered: boolean; detail: string }> {
  const bin = t3Bin();
  if (!bin) return { registered: false, detail: "t3 CLI not found" };
  const result = await execAsync(bin, ["project", "add", "--title", title, path], { timeout: 90_000 });
  const registered = result.ok || /already|exist/i.test(`${result.stderr} ${result.stdout}`);
  return {
    registered,
    detail: registered ? "registered or already present" : (result.stderr || result.stdout).slice(0, 500),
  };
}

export async function resolveBaseBranch(mainPath: string, requested?: string): Promise<string> {
  if (requested) return requested;
  const head = await git(mainPath, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  if (head.ok && head.stdout.trim()) return head.stdout.trim().replace(/^origin\//, "");
  const remote = await git(mainPath, ["remote", "show", "origin"]);
  const match = remote.stdout.match(/HEAD branch:\s*(\S+)/);
  if (match) return match[1];
  return "main";
}

/**
 * Creates or recovers the isolated worktree. The base commit is the verified
 * base SHA, never an unpinned branch tip, so every later comparison is stable.
 */
export async function prepareWorkspace(input: {
  project: string;
  repository: string;
  issue: number;
  baseBranch: string;
  baseSha: string;
  branch: string;
  path?: string | null;
  adoptPath?: string | null;
  existingHead?: string | null;
}): Promise<WorkspaceResult> {
  const empty: WorkspaceResult = {
    ok: false,
    detail: "",
    worktree: input.adoptPath ?? input.path ?? "",
    mainPath: input.project,
    branch: input.branch,
    baseBranch: input.baseBranch,
    head: "",
    created: false,
    adopted: false,
    reasons: [],
  };

  const mainPath = await mainWorktree(input.project);
  if (!mainPath) {
    return { ...empty, detail: "the project has no git worktree", mainPath: input.project, reasons: ["not-a-repository"] };
  }

  const fetch = await git(mainPath, ["fetch", "origin", input.baseBranch]);
  if (!fetch.ok) {
    return { ...empty, mainPath, detail: `could not fetch ${input.baseBranch}: ${fetch.stderr}`, reasons: ["fetch-failed"] };
  }
  const basePresent = await git(mainPath, ["cat-file", "-e", `${input.baseSha}^{commit}`]);
  if (!basePresent.ok) {
    return {
      ...empty,
      mainPath,
      detail: `base commit ${input.baseSha.slice(0, 12)} is not present after fetch`,
      reasons: ["base-commit-unavailable"],
    };
  }

  const target = input.adoptPath ?? input.path ?? join(dirname(mainPath), `${basename(mainPath)}-issue-${input.issue}`);
  const conventional = join(dirname(mainPath), `${basename(mainPath)}-issue-${input.issue}`);

  if (input.adoptPath) {
    if (!existsSync(input.adoptPath)) {
      return { ...empty, mainPath, detail: `the caller-supplied worktree ${input.adoptPath} does not exist`, reasons: ["worktree-missing"] };
    }
    const facts = await inspectWorktree(input.adoptPath, mainPath);
    const reasons = [...facts.reasons];
    if (facts.head !== input.baseSha && facts.head !== input.existingHead) {
      reasons.push(
        `the worktree head ${facts.head.slice(0, 12)} is neither the base ${input.baseSha.slice(0, 12)} nor the recorded head`,
      );
    }
    if (reasons.length > 0) {
      return { ...empty, mainPath, worktree: input.adoptPath, head: facts.head, detail: reasons.join("; "), reasons };
    }
    return {
      ok: true,
      detail: "adopted the caller-supplied worktree",
      worktree: input.adoptPath,
      mainPath,
      branch: facts.branch === "HEAD" ? input.branch : facts.branch,
      baseBranch: input.baseBranch,
      head: facts.head,
      created: false,
      adopted: true,
      reasons: [],
    };
  }

  if (existsSync(target)) {
    const facts = await inspectWorktree(target, mainPath);
    if (!facts.belongsToRepository) {
      return {
        ...empty,
        mainPath,
        worktree: target,
        detail: "an existing path belongs to a different repository; it is never overwritten",
        reasons: ["path-belongs-to-another-repository"],
      };
    }
    if (!facts.clean) {
      return {
        ...empty,
        mainPath,
        worktree: target,
        head: facts.head,
        detail: "the existing implementation worktree is not clean; reconcile it before resuming",
        reasons: ["worktree-dirty"],
      };
    }
    const recognized =
      facts.head === input.baseSha ||
      facts.head === input.existingHead ||
      facts.branch === input.branch;
    if (!recognized) {
      return {
        ...empty,
        mainPath,
        worktree: target,
        head: facts.head,
        detail: "an existing worktree is not part of a recognized implementation of this issue",
        reasons: ["worktree-identity-unproven"],
      };
    }
    const checkout = await git(target, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (checkout.stdout.trim() !== input.branch) {
      const switchBranch = await git(target, ["checkout", "-B", input.branch]);
      if (!switchBranch.ok) {
        return { ...empty, mainPath, worktree: target, detail: switchBranch.stderr, reasons: ["branch-switch-failed"] };
      }
    }
    return {
      ok: true,
      detail: "recovered the existing implementation worktree",
      worktree: target,
      mainPath,
      branch: input.branch,
      baseBranch: input.baseBranch,
      head: facts.head,
      created: false,
      adopted: false,
      reasons: [],
    };
  }

  // The branch may exist remotely from an interrupted run. Reuse it only when
  // it is the recorded head, or absent; otherwise it belongs to someone else.
  const remote = await git(mainPath, ["ls-remote", "origin", `refs/heads/${input.branch}`]);
  const remoteHead = remote.ok ? remote.stdout.split(/\s+/)[0] || "" : "";
  if (remoteHead && remoteHead !== input.existingHead) {
    return {
      ...empty,
      mainPath,
      detail: `remote branch ${input.branch} exists at ${remoteHead.slice(0, 12)} but this execution never recorded that head`,
      reasons: ["remote-branch-foreign"],
    };
  }
  const add = remoteHead
    ? await git(mainPath, ["worktree", "add", "-B", input.branch, conventional, remoteHead])
    : await git(mainPath, ["worktree", "add", "-B", input.branch, conventional, input.baseSha]);
  if (!add.ok) {
    return { ...empty, mainPath, detail: add.stderr, reasons: ["worktree-create-failed"] };
  }
  const head = (await git(conventional, ["rev-parse", "HEAD"])).stdout.trim();
  return {
    ok: true,
    detail: "created the implementation worktree",
    worktree: conventional,
    mainPath,
    branch: input.branch,
    baseBranch: input.baseBranch,
    head,
    created: true,
    adopted: false,
    reasons: [],
  };
}

export interface CommitResult {
  ok: boolean;
  committed: boolean;
  pushed: boolean;
  head: string;
  detail: string;
}

/**
 * Commits exactly the workflow-visible changes and pushes the branch. A step
 * that is retried after a committed-but-unpushed attempt recognizes its own
 * marker and only repeats the push.
 */
export async function commitAndPush(input: {
  worktree: string;
  mainPath: string;
  branch: string;
  expectedHead: string;
  message: string;
  marker: string;
  allowEmpty?: boolean;
}): Promise<CommitResult> {
  const headResult = await git(input.worktree, ["rev-parse", "HEAD"]);
  if (!headResult.ok) return { ok: false, committed: false, pushed: false, head: "", detail: headResult.stderr };
  let head = headResult.stdout.trim();
  const log = await git(input.worktree, ["log", "-1", "--format=%B"]);
  const alreadyCommitted = log.ok && log.stdout.includes(input.marker);

  if (!alreadyCommitted) {
    if (head !== input.expectedHead) {
      return {
        ok: false,
        committed: false,
        pushed: false,
        head,
        detail: `HEAD moved from ${input.expectedHead.slice(0, 12)} to ${head.slice(0, 12)} outside the workflow`,
      };
    }
    const status = await git(input.worktree, ["status", "--porcelain"]);
    if (!status.ok) return { ok: false, committed: false, pushed: false, head, detail: status.stderr };
    if (!status.stdout.trim() && !input.allowEmpty) {
      return { ok: false, committed: false, pushed: false, head, detail: "no changes to commit" };
    }
    const add = await git(input.worktree, ["add", "-A"]);
    if (!add.ok) return { ok: false, committed: false, pushed: false, head, detail: add.stderr };
    const commit = await git(input.worktree, [
      "-c",
      "user.name=t3-issue-implement",
      "-c",
      "user.email=t3-issue-implement@users.noreply.github.com",
      "commit",
      "-m",
      input.message,
      "-m",
      input.marker,
      ...(input.allowEmpty ? ["--allow-empty"] : []),
    ]);
    if (!commit.ok) return { ok: false, committed: false, pushed: false, head, detail: commit.stderr };
    head = (await git(input.worktree, ["rev-parse", "HEAD"])).stdout.trim();
  }

  const fetch = await git(input.mainPath, ["fetch", "origin", input.branch]);
  if (!fetch.ok && !/couldn't find remote ref|could not read from remote/i.test(fetch.stderr)) {
    return { ok: false, committed: true, pushed: false, head, detail: fetch.stderr };
  }
  // A local remote-tracking ref survives after the branch is deleted remotely,
  // so it can never be the authority for "did the remote advance?". Read the
  // remote itself.
  const live = await git(input.mainPath, ["ls-remote", "origin", `refs/heads/${input.branch}`]);
  if (!live.ok) {
    return { ok: false, committed: true, pushed: false, head, detail: live.stderr || "could not read the remote branch" };
  }
  const remoteHead = live.stdout.split(/\s+/)[0] || "";
  if (remoteHead && remoteHead !== input.expectedHead && remoteHead !== head) {
    return {
      ok: false,
      committed: true,
      pushed: false,
      head,
      detail: "the remote branch advanced; refusing to overwrite another writer's work",
    };
  }
  if (remoteHead !== head) {
    const push = await git(input.worktree, ["push", "origin", `HEAD:refs/heads/${input.branch}`]);
    if (!push.ok) return { ok: false, committed: true, pushed: false, head, detail: push.stderr };
  }
  const verify = await git(input.mainPath, ["ls-remote", "origin", `refs/heads/${input.branch}`]);
  const verifiedHead = verify.ok ? verify.stdout.split(/\s+/)[0] || "" : "";
  if (verifiedHead !== head) {
    return { ok: false, committed: true, pushed: false, head, detail: "the remote head does not match the pushed commit" };
  }
  return { ok: true, committed: true, pushed: remoteHead !== head, head, detail: "pushed" };
}

export interface PullRequestState {
  number: number;
  url: string;
  isDraft: boolean;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  body: string;
  state: string;
}

const PR_FIELDS = "number,url,isDraft,headRefName,headRefOid,baseRefName,body,state";

function parsePr(result: ExecResult): PullRequestState | null {
  try {
    const row = JSON.parse(result.stdout);
    return {
      number: Number(row.number),
      url: String(row.url ?? ""),
      isDraft: Boolean(row.isDraft),
      headRefName: String(row.headRefName ?? ""),
      headRefOid: String(row.headRefOid ?? ""),
      baseRefName: String(row.baseRefName ?? ""),
      body: String(row.body ?? ""),
      state: String(row.state ?? "OPEN"),
    };
  } catch {
    return null;
  }
}

export async function readPullRequestState(
  repository: string,
  number: number,
): Promise<{ ok: boolean; pullRequest?: PullRequestState; error?: string }> {
  const result = await gh(["pr", "view", String(number), "--repo", repository, "--json", PR_FIELDS]);
  if (!result.ok) return { ok: false, error: result.stderr || result.stdout };
  const pullRequest = parsePr(result);
  return pullRequest ? { ok: true, pullRequest } : { ok: false, error: "invalid PR JSON" };
}

export async function findOwnBranchPullRequest(
  repository: string,
  branch: string,
): Promise<{ ok: boolean; pullRequest?: PullRequestState; error?: string }> {
  const result = await gh(["pr", "list", "--repo", repository, "--head", branch, "--state", "open", "--json", PR_FIELDS]);
  if (!result.ok) return { ok: false, error: result.stderr || result.stdout };
  try {
    const rows = JSON.parse(result.stdout);
    if (!Array.isArray(rows)) return { ok: false, error: "invalid PR list" };
    if (rows.length === 0) return { ok: true };
    if (rows.length > 1) return { ok: false, error: `${rows.length} open pull requests use ${branch}` };
    const pullRequest = parsePr({ ok: true, stdout: JSON.stringify(rows[0]), stderr: "" });
    return pullRequest ? { ok: true, pullRequest } : { ok: false, error: "invalid PR JSON" };
  } catch {
    return { ok: false, error: "invalid PR list JSON" };
  }
}

/**
 * Creates the draft pull request used to obtain remote verification. A RED
 * stage PR is created as a draft with the `red` marker, so the PR workflows
 * refuse to touch it even if someone marks it ready by hand.
 */
export async function createDraftPullRequest(input: {
  repository: string;
  branch: string;
  baseBranch: string;
  title: string;
  body: string;
  worktree: string;
}): Promise<{ ok: boolean; pullRequest?: PullRequestState; error?: string }> {
  const directory = await mkdtemp(join(tmpdir(), "issue-implement-pr-"));
  const bodyFile = join(directory, "body.md");
  try {
    await writeFile(bodyFile, input.body, "utf8");
    const created = await execAsync("gh", [
      "pr",
      "create",
      "--repo",
      input.repository,
      "--head",
      input.branch,
      "--base",
      input.baseBranch,
      "--title",
      input.title,
      "--body-file",
      bodyFile,
      "--draft",
    ], { cwd: input.worktree, timeout: 120_000 });
    if (!created.ok) {
      // A retried create can succeed remotely and still report an error. Read
      // the branch back before deciding the operation failed.
      const existing = await findOwnBranchPullRequest(input.repository, input.branch);
      if (existing.ok && existing.pullRequest) return { ok: true, pullRequest: existing.pullRequest };
      return { ok: false, error: created.stderr || created.stdout };
    }
    const url = created.stdout
      .split("\n")
      .map((line) => line.trim())
      .find((line) => /^https?:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/.test(line));
    const number = url ? Number(url.split("/").pop()) : 0;
    if (!number) {
      const existing = await findOwnBranchPullRequest(input.repository, input.branch);
      return existing.ok && existing.pullRequest
        ? { ok: true, pullRequest: existing.pullRequest }
        : { ok: false, error: "the created pull request could not be resolved" };
    }
    return (await readPullRequestState(input.repository, number)) as {
      ok: boolean;
      pullRequest?: PullRequestState;
      error?: string;
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function editPullRequestBody(input: {
  repository: string;
  number: number;
  body: string;
}): Promise<{ ok: boolean; detail: string }> {
  const directory = await mkdtemp(join(tmpdir(), "issue-implement-body-"));
  const bodyFile = join(directory, "body.md");
  try {
    await writeFile(bodyFile, input.body, "utf8");
    const result = await gh([
      "pr",
      "edit",
      String(input.number),
      "--repo",
      input.repository,
      "--body-file",
      bodyFile,
    ]);
    return { ok: result.ok, detail: result.ok ? "body updated" : result.stderr || result.stdout };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function markPullRequestReady(input: {
  repository: string;
  number: number;
}): Promise<{ ok: boolean; detail: string }> {
  const result = await gh(["pr", "ready", String(input.number), "--repo", input.repository]);
  if (result.ok) return { ok: true, detail: "marked ready for review" };
  const read = await readPullRequestState(input.repository, input.number);
  if (read.ok && read.pullRequest && !read.pullRequest.isDraft) {
    return { ok: true, detail: "already ready for review" };
  }
  return { ok: false, detail: result.stderr || result.stdout };
}

export async function readCiConfigFiles(worktree: string): Promise<{ providers: string[]; files: string[] }> {
  if (!worktree) return { providers: [], files: [] };
  const { readdir } = await import("node:fs/promises");
  const files: string[] = [];
  const providers = new Set<string>();
  if (existsSync(join(worktree, ".circleci", "config.yml"))) {
    files.push(".circleci/config.yml");
    providers.add("circleci");
  }
  const workflows = join(worktree, ".github", "workflows");
  if (existsSync(workflows)) {
    try {
      for (const entry of await readdir(workflows)) {
        if (/\.ya?ml$/.test(entry)) {
          files.push(`.github/workflows/${entry}`);
          providers.add("github-actions");
        }
      }
    } catch {
      // An unreadable workflows folder is not a verification failure.
    }
  }
  return { providers: [...providers], files };
}

export { gh, git };
