// Asynchronous Git and process helpers for pr-delivery. Everything here is
// awaited inside a journaled step so the T3 server loop stays responsive and a
// cancelled step can abort its child process.

import { execFile } from "node:child_process";
import { readFile, realpath, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";

export interface ExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  status?: number;
}

export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeout?: number;
  input?: string;
  signal?: AbortSignal;
}

const MAX_BUFFER = 32 * 1024 * 1024;
const DEFAULT_TIMEOUT = 120_000;

export function execAsync(command: string, args: string[], options: ExecOptions = {}): Promise<ExecResult> {
  return new Promise((resolvePromise) => {
    const child = execFile(
      command,
      args,
      {
        encoding: "utf8",
        cwd: options.cwd,
        env: { ...process.env, ...(options.env ?? {}) },
        timeout: options.timeout ?? DEFAULT_TIMEOUT,
        maxBuffer: MAX_BUFFER,
        signal: options.signal,
      },
      (error, stdout, stderr) => {
        const out = String(stdout ?? "").replace(/\n$/, "");
        const err = String(stderr ?? "").replace(/\n$/, "");
        if (error) {
          resolvePromise({
            ok: false,
            stdout: out,
            stderr: err || String(error.message ?? ""),
            status: typeof (error as { code?: unknown }).code === "number"
              ? (error as { code: number }).code
              : undefined,
          });
          return;
        }
        resolvePromise({ ok: true, stdout: out, stderr: err });
      },
    );
    // `input` was declared but never written: a command such as
    // `gh pr edit --body-file -` read an empty stdin and failed, which blocked
    // the merge that adds a closing reference. Always close stdin so a command
    // that reads it does not wait, and write the caller's bytes when given.
    if (child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(options.input ?? "");
    }
  });
}

export function git(cwd: string, args: string[], options: Omit<ExecOptions, "cwd"> = {}): Promise<ExecResult> {
  return execAsync("git", ["-C", cwd, ...args], options);
}

export function gh(args: string[], options: ExecOptions = {}): Promise<ExecResult> {
  return execAsync("gh", args, options);
}

export function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

export interface DiffResult {
  head: string;
  headMoved: boolean;
  files: string[];
  patch: string;
  truncated: boolean;
  fingerprint: string;
  dirty: boolean;
}

function splitZ(value: string): string[] {
  return value.split("\u0000").filter(Boolean);
}

/**
 * The attempt diff: what the agent changed relative to the commit it started
 * from. It never compares against the PR base, and it never stages anything.
 */
export async function attemptDiff(worktree: string, headBefore: string): Promise<DiffResult> {
  const headResult = await git(worktree, ["rev-parse", "HEAD"]);
  const head = headResult.stdout.trim();
  const headMoved = !headResult.ok || head !== headBefore;
  const status = await git(worktree, ["status", "--porcelain=v1", "-z"]);
  const names = await git(worktree, ["diff", "--name-status", "--no-renames", "-z", headBefore]);
  const untracked = await git(worktree, ["ls-files", "--others", "--exclude-standard", "-z"]);
  const binary = await git(worktree, ["diff", "--binary", headBefore]);

  const files: string[] = [];
  const entries = splitZ(names.stdout);
  for (let index = 0; index + 1 < entries.length; index += 2) {
    const statusCode = entries[index];
    const path = entries[index + 1];
    if (statusCode && path) files.push(path);
  }
  const untrackedFiles = splitZ(untracked.stdout).sort();
  files.push(...untrackedFiles);

  const untrackedHashes: string[] = [];
  for (const path of untrackedFiles) {
    const full = join(worktree, path);
    try {
      const info = await stat(full);
      if (info.size <= 5 * 1024 * 1024) {
        const content = await readFile(full);
        untrackedHashes.push(`${path}:${sha256(content.toString("utf8"))}`);
      } else {
        const object = await git(worktree, ["hash-object", "--", path]);
        untrackedHashes.push(`${path}:${object.stdout.trim()}`);
      }
    } catch {
      untrackedHashes.push(`${path}:unreadable`);
    }
  }

  const fingerprint = sha256(`${binary.stdout}\n${untrackedHashes.join("\n")}`);
  const patch = binary.stdout.slice(0, 20_000);
  return {
    head,
    headMoved,
    files: [...new Set(files)].sort(),
    patch,
    truncated: binary.stdout.length > patch.length,
    fingerprint,
    dirty: status.stdout.length > 0,
  };
}

/**
 * The PR diff: everything introduced by the branch relative to its merge base.
 * Used for reporting, documentation inspection and specialist context only.
 */
export async function prDiff(worktree: string, base: string): Promise<DiffResult> {
  const baseRef = `origin/${base}`;
  const remoteBase = await git(worktree, ["rev-parse", "--verify", baseRef]);
  const candidate = remoteBase.ok ? baseRef : base;
  const baseResult = await git(worktree, ["merge-base", candidate, "HEAD"]);
  const baseline = baseResult.ok && baseResult.stdout ? baseResult.stdout.trim() : candidate;
  const head = (await git(worktree, ["rev-parse", "HEAD"])).stdout.trim();
  const names = await git(worktree, ["diff", "--name-only", baseline]);
  const binary = await git(worktree, ["diff", "--binary", baseline]);
  const files = names.stdout.split(/\r?\n/).filter(Boolean);
  const fingerprint = sha256(binary.stdout);
  const patch = binary.stdout.slice(0, 40_000);
  return {
    head,
    headMoved: false,
    files,
    patch,
    truncated: binary.stdout.length > patch.length,
    fingerprint,
    dirty: false,
  };
}

export interface WorktreeFacts {
  ok: boolean;
  path: string;
  mainPath: string;
  belongsToRepository: boolean;
  created: boolean;
  head: string;
  branch: string;
  clean: boolean;
  reasons: string[];
}

export async function inspectWorktree(path: string, project: string): Promise<WorktreeFacts> {
  const reasons: string[] = [];
  const top = await git(path, ["rev-parse", "--show-toplevel"]);
  const projectTop = await git(project, ["rev-parse", "--show-toplevel"]);
  const common = await git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const projectCommon = await git(project, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const head = await git(path, ["rev-parse", "HEAD"]);
  const branch = await git(path, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const status = await git(path, ["status", "--porcelain"]);
  const real = async (value: string) => {
    try {
      return await realpath(value);
    } catch {
      return resolve(value);
    }
  };
  const sameDirectory = async (left: string, right: string) => (await real(left)) === (await real(right));
  const belongsToRepository =
    top.ok &&
    projectTop.ok &&
    (await sameDirectory(top.stdout, path)) &&
    common.ok &&
    projectCommon.ok &&
    (await sameDirectory(common.stdout, projectCommon.stdout));
  if (!belongsToRepository) reasons.push("worktree does not belong to the expected repository");
  const clean = status.ok && !status.stdout.trim();
  if (!clean) reasons.push("worktree contains uncommitted changes");
  return {
    ok: belongsToRepository && clean && head.ok,
    path,
    mainPath: projectTop.ok ? projectTop.stdout : project,
    belongsToRepository,
    created: false,
    head: head.stdout.trim(),
    branch: branch.stdout.trim(),
    clean,
    reasons,
  };
}

export async function mainWorktree(project: string): Promise<string> {
  const listed = await git(project, ["worktree", "list", "--porcelain"]);
  const line = listed.stdout.split(/\r?\n/).find((entry) => entry.startsWith("worktree "));
  return line ? line.slice("worktree ".length) : project;
}

export async function createWorktree(input: {
  mainPath: string;
  path: string;
  head: string;
  branch: string;
  number: number;
}): Promise<{ ok: boolean; detail: string }> {
  const fetch = await git(input.mainPath, ["fetch", "origin", input.branch]);
  if (!fetch.ok) return { ok: false, detail: fetch.stderr };
  const present = await git(input.mainPath, ["cat-file", "-e", `${input.head}^{commit}`]);
  if (!present.ok) {
    const pull = await git(input.mainPath, ["fetch", "origin", `pull/${input.number}/head`]);
    if (!pull.ok) return { ok: false, detail: pull.stderr };
  }
  const add = await git(input.mainPath, ["worktree", "add", "--detach", input.path, input.head]);
  return add.ok ? { ok: true, detail: "created" } : { ok: false, detail: add.stderr };
}

export interface PushResult {
  ok: boolean;
  pushed: boolean;
  head: string;
  reason: string;
}

/**
 * Commit and push one attempt. It refuses to act if HEAD moved from the
 * starting commit. A retried step detects its own commit by its marker and
 * only retries the push.
 */
export async function commitAndPush(input: {
  worktree: string;
  mainPath: string;
  branch: string;
  headBefore: string;
  marker: string;
  message: string;
}): Promise<PushResult> {
  const head = await git(input.worktree, ["rev-parse", "HEAD"]);
  if (!head.ok) return { ok: false, pushed: false, head: "", reason: head.stderr };
  let localHead = head.stdout.trim();
  const log = await git(input.worktree, ["log", "-1", "--format=%B"]);
  const alreadyCommitted = log.ok && log.stdout.includes(input.marker);
  if (!alreadyCommitted && localHead !== input.headBefore) {
    return { ok: false, pushed: false, head: localHead, reason: "agent moved HEAD before the workflow commit" };
  }
  if (!alreadyCommitted) {
    const status = await git(input.worktree, ["status", "--porcelain"]);
    if (!status.ok) return { ok: false, pushed: false, head: localHead, reason: status.stderr };
    if (!status.stdout.trim()) return { ok: false, pushed: false, head: localHead, reason: "no changes to commit" };
    const add = await git(input.worktree, ["add", "-A"]);
    if (!add.ok) return { ok: false, pushed: false, head: localHead, reason: add.stderr };
    const commit = await git(input.worktree, [
      "-c",
      "user.name=t3-pr-delivery",
      "-c",
      "user.email=t3-pr-delivery@users.noreply.github.com",
      "commit",
      "-m",
      input.message,
      "-m",
      input.marker,
    ]);
    if (!commit.ok) return { ok: false, pushed: false, head: localHead, reason: commit.stderr };
    localHead = (await git(input.worktree, ["rev-parse", "HEAD"])).stdout.trim();
  }

  const fetch = await git(input.mainPath, ["fetch", "origin", input.branch]);
  if (!fetch.ok) return { ok: false, pushed: false, head: localHead, reason: fetch.stderr };
  const remote = await git(input.mainPath, ["rev-parse", `origin/${input.branch}`]);
  if (!remote.ok) return { ok: false, pushed: false, head: localHead, reason: remote.stderr };
  if (remote.stdout !== input.headBefore && remote.stdout !== localHead) {
    return { ok: false, pushed: false, head: localHead, reason: "remote branch advanced; refusing to overwrite" };
  }
  if (remote.stdout !== localHead) {
    const push = await git(input.worktree, ["push", "origin", `HEAD:refs/heads/${input.branch}`]);
    if (!push.ok) return { ok: false, pushed: false, head: localHead, reason: push.stderr };
  }
  const verify = await git(input.mainPath, ["ls-remote", "origin", `refs/heads/${input.branch}`]);
  const remoteHead = verify.stdout.split(/\s+/)[0] ?? "";
  if (remoteHead !== localHead) {
    return { ok: false, pushed: false, head: localHead, reason: "remote head does not match the pushed commit" };
  }
  return { ok: true, pushed: remote.stdout !== localHead, head: localHead, reason: "pushed" };
}
