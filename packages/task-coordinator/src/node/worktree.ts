import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { isAttemptIdHex, isGitOid, type AttemptId } from "@holt/contracts";
import type { LocalOwnerState } from "./owner-schema.js";

function resolveRoot(root: string) {
  if (typeof root !== "string" || !root.trim() || root.includes("\0")) throw new Error("Invalid root");
  return path.resolve(root);
}

export function worktreeLocation(root: string, attemptId: AttemptId): {
  readonly directory: string; readonly branch: string;
} {
  if (!isAttemptIdHex(attemptId)) throw new Error("Invalid attemptId");
  return { directory: path.join(resolveRoot(root), "a-" + attemptId), branch: "holt/a-" + attemptId };
}

export class WorktreeIsolationError extends Error {
  constructor(readonly code: "symlink_rejected" | "repo_mismatch" | "branch_mismatch" |
    "unregistered_directory" | "invalid_base_oid" | "git_failed", message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

export interface WorktreeListEntry {
  path: string;
  head?: string;
  branch?: string;
  bare: boolean;
  prunable?: string;
}

export function parseWorktreeListPorcelainZ(stdout: string): readonly WorktreeListEntry[] {
  const entries: WorktreeListEntry[] = [];
  let entry: WorktreeListEntry | undefined;
  for (const field of stdout.split("\0")) {
    if (field.startsWith("worktree ")) {
      entry = { path: field.slice(9), bare: false };
      entries.push(entry);
    } else if (!field) entry = undefined;
    else if (entry && field.startsWith("HEAD ")) entry.head = field.slice(5);
    else if (entry && field.startsWith("branch ")) entry.branch = field.slice(7);
    else if (entry && field === "prunable") entry.prunable = "";
    else if (entry && field.startsWith("prunable ")) entry.prunable = field.slice(9);
    else if (entry && field === "bare") entry.bare = true;
  }
  return entries;
}

function execGit(args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { shell: false, encoding: "utf8", maxBuffer: 10 * 1024 * 1024 }, (error, stdout) => {
      if (error) reject(new WorktreeIsolationError("git_failed", error.message, { cause: error }));
      else resolve(stdout);
    });
  });
}

function checkDirectory(dir: string, optional = false) {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat && optional) return false;
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new WorktreeIsolationError("symlink_rejected", "Expected a non-symlink directory at " + dir);
  }
  return true;
}

function assertNoSymlinkedAncestors(targetPath: string, trustedBaseDir?: string, optional = false) {
  const target = path.resolve(targetPath);
  const temp = path.resolve(tmpdir());
  const base = trustedBaseDir !== undefined ? resolveRoot(trustedBaseDir)
    : target === temp || target.startsWith(temp + path.sep) ? temp : path.parse(target).root;
  const relative = path.relative(base, target);
  if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
    throw new WorktreeIsolationError("symlink_rejected", "Outside trusted directory");
  }
  checkDirectory(base);
  const expected = path.join(fs.realpathSync(base), relative);
  let current = base;
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if (!checkDirectory(current, optional && current === target)) return { expected, exists: false };
  }
  if (fs.realpathSync(target) !== expected) {
    throw new WorktreeIsolationError("symlink_rejected", "Unexpected canonical path at " + target);
  }
  return { expected, exists: true };
}

function sameWorktreePath(itemPath: string, expectedDir: string): boolean {
  if (path.resolve(itemPath) === expectedDir) return true;
  if (!fs.existsSync(itemPath)) return false;
  try {
    return fs.realpathSync(itemPath) === expectedDir;
  } catch {
    return false;
  }
}

async function listWorktrees(repo: string) {
  return parseWorktreeListPorcelainZ(await execGit(["-C", repo, "worktree", "list", "--porcelain", "-z"]));
}

async function hasBranch(repo: string, ref: string) {
  try {
    await execGit(["-C", repo, "show-ref", "--verify", "--quiet", ref]);
    return true;
  } catch (error) {
    if (error instanceof WorktreeIsolationError && (error.cause as { code?: number })?.code === 1) return false;
    throw error;
  }
}

async function commonDir(dir: string) {
  const common = await execGit(["-C", dir, "rev-parse", "--git-common-dir"]);
  return fs.realpathSync(path.resolve(dir, common.trim()));
}

type Target = { readonly repoRoot: string; readonly attemptId: AttemptId };

export class GitWorktreeManager {
  private readonly worktreesRoot: string;

  private readonly trustedBaseDir?: string;

  constructor(options: { readonly worktreesRoot: string; readonly trustedBaseDir?: string }) {
    this.trustedBaseDir = options.trustedBaseDir === undefined ? undefined : resolveRoot(options.trustedBaseDir);
    this.worktreesRoot = resolveRoot(options.worktreesRoot);
  }

  get root(): string {
    return this.worktreesRoot;
  }

  private checkPaths(repo: string, directory: string, optional = false) {
    assertNoSymlinkedAncestors(this.root, this.trustedBaseDir);
    assertNoSymlinkedAncestors(repo, this.trustedBaseDir);
    return assertNoSymlinkedAncestors(directory, this.trustedBaseDir, optional);
  }

  private async verify(repo: string, location: ReturnType<typeof worktreeLocation>) {
    const { directory, branch } = location;
    const { expected: expectedDir, exists } = this.checkPaths(repo, directory, true);
    if (!exists) return false;
    const repoCommon = await commonDir(repo);
    const actual = await commonDir(directory).catch(() => undefined);
    if (!actual) throw new WorktreeIsolationError("unregistered_directory", directory);
    if (actual !== repoCommon) throw new WorktreeIsolationError("repo_mismatch", directory);
    const top = await execGit(["-C", directory, "rev-parse", "--show-toplevel"]);
    if (fs.realpathSync(top.trimEnd()) !== expectedDir) {
      throw new WorktreeIsolationError("unregistered_directory", directory);
    }
    const entries = await listWorktrees(repo);
    const entry = entries.find(item => sameWorktreePath(item.path, expectedDir));
    if (!entry || entry.prunable !== undefined) throw new WorktreeIsolationError("unregistered_directory", directory);
    const ref = "refs/heads/" + branch;
    const branchHolders = entries.filter(item => item.branch === ref);
    if (branchHolders.length > 1 || (branchHolders.length === 1 && !sameWorktreePath(branchHolders[0]!.path, expectedDir))) {
      throw new WorktreeIsolationError("unregistered_directory", directory);
    }
    if (entry.branch !== ref ||
      (await execGit(["-C", directory, "symbolic-ref", "--quiet", "HEAD"]).catch(() => "")).trim() !== ref) {
      throw new WorktreeIsolationError("branch_mismatch", directory);
    }
    return true;
  }

  async ensureWorktree(input: Target & { readonly baseOid: string }): Promise<{
    readonly directory: string; readonly branch: string; readonly created: boolean;
  }> {
    const location = worktreeLocation(this.root, input.attemptId);
    if (!isGitOid(input.baseOid)) throw new WorktreeIsolationError("invalid_base_oid", "Invalid base OID");
    const repo = resolveRoot(input.repoRoot);
    if (await this.verify(repo, location)) return { ...location, created: false };
    const { expected } = this.checkPaths(repo, location.directory, true);
    const ref = "refs/heads/" + location.branch;
    const entries = await listWorktrees(repo);
    if (entries.some(item => sameWorktreePath(item.path, expected) || item.branch === ref)) {
      throw new WorktreeIsolationError("unregistered_directory", "Worktree registration requires reconciliation");
    }
    const existing = await hasBranch(repo, ref);
    if (!existing) {
      try {
        await execGit(["-C", repo, "rev-parse", "--verify", input.baseOid + "^{commit}"]);
      } catch (cause) {
        throw new WorktreeIsolationError("invalid_base_oid", "Missing base commit", { cause });
      }
    }
    if (this.checkPaths(repo, location.directory, true).exists) {
      throw new WorktreeIsolationError("unregistered_directory", "Worktree path appeared during creation");
    }
    const args = existing ? [location.directory, location.branch]
      : ["-b", location.branch, location.directory, input.baseOid];
    await execGit(["-C", repo, "worktree", "add", ...args]);
    return { ...location, created: true };
  }

  async isDirty(worktreeDir: string): Promise<boolean> {
    return (await execGit(["-C", worktreeDir, "status", "--porcelain", "--untracked-files=all",
      "--ignore-submodules=none", "--ignored=matching"])).trim().length > 0;
  }

  async safeCleanup(input: Target & { readonly ownerState: LocalOwnerState }): Promise<{
    readonly removed: boolean; readonly reason: "removed" | "dirty_preserved" | "not_stopped" | "missing";
  }> {
    if (input.ownerState !== "stopped" && input.ownerState !== "archived") {
      return { removed: false, reason: "not_stopped" };
    }
    const location = worktreeLocation(this.root, input.attemptId);
    const repo = resolveRoot(input.repoRoot);
    if (!await this.verify(repo, location)) return { removed: false, reason: "missing" };
    if (await this.isDirty(location.directory)) return { removed: false, reason: "dirty_preserved" };
    this.checkPaths(repo, location.directory);
    await execGit(["-C", repo, "worktree", "remove", location.directory]);
    return { removed: true, reason: "removed" };
  }
}
