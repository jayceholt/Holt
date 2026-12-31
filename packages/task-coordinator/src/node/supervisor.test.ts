import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { AttemptStart } from "@holt/contracts";
import { GitWorktreeManager, LocalAttemptOwnerStore, NodeSupervisor, parseWorktreeListPorcelainZ,
  worktreeLocation, type SessionFactory } from "../index.js";

function git(dir: string, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", dir, ...args], { shell: false, encoding: "utf8" }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout.trim());
    });
  });
}

async function createTempGitRepo(dir: string) {
  mkdirSync(dir);
  await git(dir, "init");
  await git(dir, "config", "user.name", "Holt test");
  await git(dir, "config", "user.email", "test@example.invalid");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "README.md"), "Test");
  writeFileSync(shared(dir), "original");
  await git(dir, "add", ".");
  await git(dir, "commit", "-m", "Initial");
  return { repoRoot: dir, baseOid: await git(dir, "rev-parse", "HEAD") };
}

const first = "1".repeat(32);
const second = "2".repeat(32);
const shared = (dir: string) => join(dir, "src", "shared.txt");

async function fixture(t: TestContext) {
  const temp = mkdtempSync(join(tmpdir(), "holt supervisor "));
  const dbPath = join(temp, "owners.db");
  const store = LocalAttemptOwnerStore.open(dbPath);
  t.after(() => {
    store.close();
    rmSync(temp, { recursive: true, force: true });
  });
  const { repoRoot, baseOid } = await createTempGitRepo(join(temp, "repo"));
  const root = join(temp, "trees");
  mkdirSync(root);
  const worktrees = new GitWorktreeManager({ worktreesRoot: root });
  const calls = { created: 0, stopped: 0, confirmed: true, lost: false };
  const factory: SessionFactory = {
    async createSession() {
      calls.created++;
      return {
        async wake() { return calls.lost ? "session_lost" : "accepted"; },
        async stop() {
          calls.stopped++;
          return calls.confirmed ? "stopped" : "unconfirmed";
        },
      };
    },
  };
  const make = (sessionFactory = factory, ownerStore = store, repo = repoRoot) => new NodeSupervisor({
    nodeId: "local", ownerStore, worktrees, resolveRepoRoot: () => repo, sessionFactory,
  });
  const start = (runEpoch = 1, attemptId = first): AttemptStart => ({
    fence: { taskId: "task", nodeId: "local", runEpoch, attemptId },
    baseOid,
    dispatch: { taskId: "task", sessionId: "session", nodeId: "local", engine: "pi",
      workspaceRef: "repo", constraints: [], memoryHints: [], goal: "Report", createdAt: 1 },
    spec: { taskKind: "code", acceptanceCriteria: ["pass"], expectedHorizon: "short",
      prefixManifestRef: "manifest", staticPrefixHash: "a".repeat(64) },
  });
  return { temp, dbPath, store, root, worktrees, calls, make, start, supervisor: make(),
    directory: worktreeLocation(root, first).directory, target: { repoRoot, baseOid, attemptId: first } };
}

test("attempts have distinct registered branches and directories", async t => {
  const { root, target, worktrees } = await fixture(t);
  for (const attemptId of [first, second]) {
    const wt = await worktrees.ensureWorktree({ ...target, attemptId });
    assert.deepEqual(wt, { directory: join(root, "a-" + attemptId), branch: "holt/a-" + attemptId, created: true });
    assert.equal(await git(wt.directory, "branch", "--show-current"), wt.branch);
  }
});

test("concurrent attempts can independently edit the same path", async t => {
  const { supervisor, start, root, target, directory } = await fixture(t);
  await Promise.all([supervisor.start(start()), supervisor.start(start(1, second))]);
  const other = worktreeLocation(root, second).directory;
  writeFileSync(shared(directory), "one");
  writeFileSync(shared(other), "two");
  assert.deepEqual([directory, other, target.repoRoot].map(d => readFileSync(shared(d), "utf8")),
    ["one", "two", "original"]);
});

test("duplicate starts serialize and skip worktree verification and session creation", async t => {
  const { supervisor, start, calls, directory } = await fixture(t);
  await Promise.all([supervisor.start(start()), supervisor.start(start())]);
  await git(directory, "switch", "-c", "changed");
  await supervisor.start(start());
  assert.equal(calls.created, 1);
  assert.equal(await git(directory, "branch", "--show-current"), "changed");
});

test("cold recovery preserves uncommitted edits", async t => {
  const { supervisor, start, directory, make, calls } = await fixture(t);
  await supervisor.start(start());
  writeFileSync(shared(directory), "pending");
  assert.equal(await supervisor.stop(start().fence), "stopped");
  await make().start(start(2));
  assert.equal(readFileSync(shared(directory), "utf8"), "pending");
  assert.equal(calls.created, 2);
});

test("stale starts, stops and wakes cannot affect a newer session", async t => {
  const { supervisor, start, calls } = await fixture(t);
  await supervisor.start(start(2));
  await assert.rejects(supervisor.start(start()), { code: "stale_epoch" });
  assert.equal(await supervisor.stop(start().fence), "stopped");
  assert.equal(calls.stopped, 0);
  assert.equal(await supervisor.wake(start().fence, "card_inbox"), "session_lost");
  assert.equal(await supervisor.wake(start(2).fence, "card_inbox"), "accepted");
});

test("stop before start persists a tombstone visible across connections", async t => {
  const { supervisor, start, directory, dbPath } = await fixture(t);
  assert.equal(await supervisor.stop(start().fence), "stopped");
  const reader = LocalAttemptOwnerStore.open(dbPath);
  try {
    assert.equal(reader.get(first)?.ownerToken, "tombstone:1");
    await supervisor.stop(start(2).fence);
    assert.equal(reader.get(first)?.ownerToken, "tombstone:2");
  } finally {
    reader.close();
  }
  await assert.rejects(supervisor.start(start()), { code: "stale_epoch" });
  await assert.rejects(supervisor.start(start(2)), { code: "stale_epoch" });
  assert.equal(existsSync(directory), false);
});

test("reject symlinked roots and attempt directories including during cleanup", async t => {
  const { temp, root, directory, worktrees, target } = await fixture(t);
  const link = join(temp, "link");
  symlinkSync(root, link, "dir");
  const linked = new GitWorktreeManager({ worktreesRoot: link });
  await assert.rejects(linked.ensureWorktree(target), { code: "symlink_rejected" });
  symlinkSync(target.repoRoot, directory, "dir");
  await assert.rejects(worktrees.ensureWorktree(target), { code: "symlink_rejected" });
  await assert.rejects(worktrees.safeCleanup({ ...target, ownerState: "stopped" }), { code: "symlink_rejected" });
});

test("foreign repositories are preserved", async t => {
  const { directory, target, worktrees } = await fixture(t);
  const foreign = await createTempGitRepo(directory);
  await assert.rejects(worktrees.ensureWorktree(target), { code: "repo_mismatch" });
  await assert.rejects(worktrees.safeCleanup({ ...target, ownerState: "archived" }), { code: "repo_mismatch" });
  assert.equal(await git(directory, "rev-parse", "HEAD"), foreign.baseOid);
});

test("wrong branch prevents reuse and cleanup", async t => {
  const { directory, target, worktrees } = await fixture(t);
  await worktrees.ensureWorktree(target);
  await git(directory, "switch", "-c", "unrelated");
  await assert.rejects(worktrees.ensureWorktree(target), { code: "branch_mismatch" });
  await assert.rejects(worktrees.safeCleanup({ ...target, ownerState: "stopped" }), { code: "branch_mismatch" });
  assert.equal(await git(directory, "branch", "--show-current"), "unrelated");
});

test("cleanup preserves active and dirty trees and archives clean stopped owners", async t => {
  const { supervisor, start, directory, store } = await fixture(t);
  const cleanup = () => supervisor.cleanupWorktree(first, "repo");
  await supervisor.start(start());
  assert.equal((await cleanup()).reason, "not_stopped");
  writeFileSync(shared(directory), "dirty");
  await supervisor.stop(start().fence);
  assert.deepEqual(await cleanup(), { removed: false, reason: "dirty_preserved" });
  assert.equal(readFileSync(shared(directory), "utf8"), "dirty");
  writeFileSync(shared(directory), "original");
  assert.deepEqual(await cleanup(), { removed: true, reason: "removed" });
  assert.equal(existsSync(directory), false);
  assert.equal(store.get(first)?.state, "archived");
  assert.equal((await cleanup()).reason, "missing");
});

test("unconfirmed exit blocks newer owners until confirmed", async t => {
  const { supervisor, start, calls, store } = await fixture(t);
  await supervisor.start(start());
  calls.confirmed = false;
  assert.equal(await supervisor.stop(start().fence), "unconfirmed");
  assert.equal(store.get(first)?.state, "stopping");
  await assert.rejects(supervisor.start(start(2)), { code: "active_owner_conflict" });
  calls.confirmed = true;
  assert.equal(await supervisor.stop(start().fence), "stopped");
  await supervisor.start(start(2));
});

test("orphaned and lost handles require external reconciliation", async t => {
  const { supervisor, start, calls, store, make } = await fixture(t);
  await supervisor.start(start());
  await assert.rejects(make().start(start()), { code: "active_owner_conflict" });
  calls.lost = true;
  assert.equal(await supervisor.wake(start().fence, "card_inbox"), "session_lost");
  assert.equal(await supervisor.stop(start(2).fence), "unconfirmed");
  assert.equal(store.get(first)?.state, "live");
  assert.equal(await supervisor.stop(start().fence), "unconfirmed");
  assert.equal(await supervisor.confirmExternalStop(first, 2), false);
  assert.equal(await supervisor.confirmExternalStop(first, 1), true);
  await supervisor.start(start(2));
});

test("validate before acquisition and release failed starts", async t => {
  const { supervisor, start, store, make } = await fixture(t);
  await assert.rejects(supervisor.stop({ ...start().fence, nodeId: "other" }), { code: "node_mismatch" });
  await assert.rejects(supervisor.start(start(0)), { code: "invalid_input" });
  assert.deepEqual(store.listAll(), []);
  await assert.rejects(supervisor.start({ ...start(), baseOid: "f".repeat(40) }), { code: "invalid_base_oid" });
  assert.equal(store.get(first)?.state, "stopped");
  const failed = make({ async createSession() { throw new Error("launch failed"); } });
  await assert.rejects(failed.start(start(2)), /launch failed/);
  assert.equal(store.get(first)?.state, "stopped");
});

test("owner token, path, epoch and monotonic time fence transitions", async t => {
  const { store, directory, target } = await fixture(t);
  const claim = { ...target, worktreePath: directory, runEpoch: 1, ownerToken: "one", nowMs: 10 };
  assert.equal(store.acquireForStart(claim).kind, "acquired");
  assert.equal(store.markLive(first, 1, "two", 20), false);
  assert.equal(store.markLive(first, 1, "one", 5), true);
  assert.equal(store.get(first)?.updatedAt, 10);
  assert.equal(store.acquireForStart({ ...claim, repoRoot: "other" }).kind, "rejected_stale");
  assert.equal(store.markStopped(first, 1, 11), true);
  assert.equal(store.acquireForStart({ ...claim, runEpoch: 2, repoRoot: "other" }).kind, "blocked_by_active_owner");
  assert.equal(store.markArchived(first, 12), true);
  assert.equal(store.acquireForStart({ ...claim, runEpoch: 2 }).kind, "blocked_by_active_owner");
});

test("porcelain preserves embedded newlines and bare entries", () => {
  assert.deepEqual(parseWorktreeListPorcelainZ("worktree /a\nb\0HEAD abc\0detached\0\0worktree /c\0bare\0\0"),
    [{ path: "/a\nb", head: "abc", bare: false }, { path: "/c", bare: true }]);
});

test("unbound stop fences its epoch and binds exactly once on restart", async t => {
  const { supervisor, start, store, target, make } = await fixture(t);
  await supervisor.stop(start().fence);
  assert.equal(store.get(first)?.repoRoot, null);
  await assert.rejects(supervisor.start(start()), { code: "stale_epoch" });
  await supervisor.start(start(2));
  assert.equal(store.get(first)?.repoRoot, target.repoRoot);
  await supervisor.stop(start(2).fence);
  await assert.rejects(make(undefined, store, target.repoRoot + "-other").start(start(3)),
    { code: "active_owner_conflict" });
});

test("starting owners require explicit token-fenced reconciliation", async t => {
  const { supervisor, target, directory, store } = await fixture(t);
  const claim = { ...target, worktreePath: directory, ownerToken: "one", runEpoch: 1, nowMs: 1 };
  store.acquireForStart(claim);
  assert.equal(await supervisor.confirmExternalStop(first, 1), false);
  assert.equal(await supervisor.confirmExternalStop(first, 1, { ownerToken: "one" }), false);
  await assert.rejects(supervisor.confirmExternalStop(first, 1, { allowStarting: true }), /ownerToken/);
  assert.equal(await supervisor.confirmExternalStop(first, 1, { allowStarting: true, ownerToken: "two" }), false);
  assert.equal(store.get(first)?.state, "starting");
  assert.equal(await supervisor.confirmExternalStop(first, 1, { allowStarting: true, ownerToken: "one" }), true);
  await assert.rejects(supervisor.confirmExternalStop(first, 0), { code: "invalid_input" });
  await assert.rejects(supervisor.confirmExternalStop("bad", 1), { code: "invalid_input" });
});

function gate() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

test("confirmation queues behind launch and refuses an active handle", async t => {
  const { make, store, start } = await fixture(t);
  const launching = gate();
  const proceed = gate();
  const supervisor = make({ async createSession() {
    launching.release();
    await proceed.ready;
    return { async wake() { return "accepted"; }, async stop() { return "stopped"; } };
  } });
  const launch = supervisor.start(start());
  await launching.ready;
  const confirmation = supervisor.confirmExternalStop(first, 1, {
    allowStarting: true, ownerToken: store.get(first)!.ownerToken,
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.get(first)?.state, "starting");
  proceed.release();
  await launch;
  assert.equal(await confirmation, false);
  assert.equal(store.get(first)?.state, "live");
});

test("cleanup reservation blocks another supervisor and interrupted reservations recover by epoch", async t => {
  const { supervisor, start, dbPath, make, worktrees, target, directory, store } = await fixture(t);
  const reader = LocalAttemptOwnerStore.open(dbPath);
  t.after(() => reader.close());
  const peer = make(undefined, reader);
  await supervisor.start(start());
  await supervisor.stop(start().fence);
  const entered = gate();
  const proceed = gate();
  const cleanup = worktrees.safeCleanup.bind(worktrees);
  worktrees.safeCleanup = async input => {
    entered.release();
    await proceed.ready;
    return cleanup(input);
  };
  writeFileSync(shared(directory), "pending");
  const pending = supervisor.cleanupWorktree(first, "repo");
  await entered.ready;
  assert.equal(reader.get(first)?.state, "archiving");
  await assert.rejects(peer.start(start(2)), { code: "active_owner_conflict" });
  assert.equal(await peer.stop(start(2).fence), "unconfirmed");
  assert.equal(await peer.stop(start().fence), "stopped");
  assert.equal(reader.get(first)?.state, "archiving");
  proceed.release();
  assert.equal((await pending).reason, "dirty_preserved");
  const reserved = store.beginArchive({
    ...target, worktreePath: directory, runEpoch: 1, archiveToken: "archive:1", nowMs: 1,
  });
  assert.equal(reserved.kind, "reserved");
  assert.equal(reader.finishArchive(first, 2, "archive:1", 2), false);
  assert.equal(reader.finishArchive(first, 1, "archive:wrong", 2), false);
  assert.equal(reader.recoverInterruptedArchive(first, 2, "archive:1", 2), false);
  assert.equal(reader.recoverInterruptedArchive(first, 1, "archive:wrong", 2), false);
  assert.equal(reader.recoverInterruptedArchive(first, 1, "archive:1", 2), true);
  // Replacement archive reservation on the same epoch cannot be stolen by delayed recovery of archive:1
  assert.equal(store.beginArchive({
    ...target, worktreePath: directory, runEpoch: 1, archiveToken: "archive:2", nowMs: 3,
  }).kind, "reserved");
  assert.equal(reader.recoverInterruptedArchive(first, 1, "archive:1", 4), false);
  assert.equal(reader.get(first)?.state, "archiving");
  assert.equal(reader.recoverInterruptedArchive(first, 1, "archive:2", 5), true);
  await peer.start(start(2));
  assert.equal(store.get(first)?.state, "live");
});

test("cleanup refuses invalid, unbound and remapped identities before touching Git", async t => {
  const { supervisor, start, temp, store, make, worktrees, directory } = await fixture(t);
  await assert.rejects(supervisor.cleanupWorktree("bad", "repo"), { code: "invalid_input" });
  await supervisor.stop(start().fence);
  await assert.rejects(supervisor.cleanupWorktree(first, "repo"), { code: "active_owner_conflict" });
  await supervisor.stop(start(2).fence, "repo");
  const other = await createTempGitRepo(join(temp, "other"));
  await worktrees.ensureWorktree({ ...other, attemptId: first });
  await assert.rejects(make(undefined, store, other.repoRoot).cleanupWorktree(first, "repo"),
    { code: "active_owner_conflict" });
  assert.equal(await git(directory, "rev-parse", "HEAD"), other.baseOid);
  await assert.rejects(supervisor.cleanupWorktree(first, "repo"), { code: "repo_mismatch" });
  assert.equal(store.get(first)?.state, "stopped");
});

test("reject ancestor links for either root and enforce trusted containment", async t => {
  const { temp, root, target, worktrees } = await fixture(t);
  const link = join(temp, "link");
  symlinkSync(temp, link, "dir");
  const linked = new GitWorktreeManager({ worktreesRoot: join(link, "trees") });
  await assert.rejects(linked.ensureWorktree(target), { code: "symlink_rejected" });
  await assert.rejects(worktrees.ensureWorktree({ ...target, repoRoot: join(link, "repo") }),
    { code: "symlink_rejected" });
  const confined = new GitWorktreeManager({ worktreesRoot: root, trustedBaseDir: root });
  await assert.rejects(confined.ensureWorktree(target), { code: "symlink_rejected" });
  await new GitWorktreeManager({ worktreesRoot: root, trustedBaseDir: temp }).ensureWorktree(target);
});

test("missing checkout reattaches branch tip and refuses stale or occupied registrations", async t => {
  const { worktrees, target, directory, temp } = await fixture(t);
  const { branch } = await worktrees.ensureWorktree(target);
  writeFileSync(shared(directory), "committed");
  await git(directory, "commit", "-am", "advance");
  const tip = await git(directory, "rev-parse", "HEAD");
  await git(target.repoRoot, "worktree", "remove", directory);
  assert.equal((await worktrees.ensureWorktree(target)).created, true);
  assert.equal(await git(directory, "rev-parse", "HEAD"), tip);
  const moved = join(temp, "moved");
  await git(target.repoRoot, "worktree", "move", directory, moved);
  await assert.rejects(worktrees.ensureWorktree(target), { code: "unregistered_directory" });
  await git(target.repoRoot, "worktree", "move", moved, directory);
  renameSync(directory, moved);
  await assert.rejects(worktrees.ensureWorktree(target), { code: "unregistered_directory" });
  assert.equal(await git(target.repoRoot, "rev-parse", branch), tip);
});

test("ordinary directories and nested repository subdirectories are unregistered", async t => {
  const { target, directory, worktrees } = await fixture(t);
  mkdirSync(directory);
  await assert.rejects(worktrees.ensureWorktree(target), { code: "unregistered_directory" });
  const nested = new GitWorktreeManager({ worktreesRoot: target.repoRoot });
  mkdirSync(worktreeLocation(nested.root, first).directory);
  await assert.rejects(nested.ensureWorktree(target), { code: "unregistered_directory" });
});

test("ignored-only changes preserve the worktree and release cleanup reservation", async t => {
  const { supervisor, start, store, directory } = await fixture(t);
  await supervisor.start(start());
  writeFileSync(join(directory, ".gitignore"), ".env\n");
  await git(directory, "add", ".gitignore");
  await git(directory, "commit", "-m", "ignore local config");
  const env = join(directory, ".env");
  writeFileSync(env, "local");
  assert.equal(await git(directory, "status", "--porcelain"), "");
  await supervisor.stop(start().fence);
  assert.equal((await supervisor.cleanupWorktree(first, "repo")).reason, "dirty_preserved");
  assert.equal(readFileSync(env, "utf8"), "local");
  assert.equal(store.get(first)?.state, "stopped");
});

test("porcelain retains both forms of prunable metadata", () => {
  assert.deepEqual(parseWorktreeListPorcelainZ("worktree /a\0prunable\0\0worktree /b\0prunable missing file\0\0"),
    [{ path: "/a", bare: false, prunable: "" }, { path: "/b", bare: false, prunable: "missing file" }]);
});

test("owner store rejects path collisions, conflicting tombstones and invalid transitions", async t => {
  const { target, directory, store } = await fixture(t);
  const claim = { ...target, worktreePath: directory, ownerToken: "one", runEpoch: 1, nowMs: 1 };
  assert.throws(() => store.acquireForStart({ ...claim, repoRoot: " " }));
  store.acquireForStart(claim);
  const blocked = { kind: "blocked_by_active_owner", existingEpoch: 1, existingState: "starting" };
  assert.deepEqual(store.acquireForStart({ ...claim, attemptId: second }), blocked);
  assert.deepEqual(store.recordStopRequested({ ...claim, runEpoch: 2 }), blocked);
  assert.equal(store.markStopped(first, 1, 2, "wrong"), false);
  assert.equal(store.markStopped(first, 1, 2, "one"), true);
  const newer = { ...claim, runEpoch: 2 };
  assert.equal(store.recordStopRequested({ ...newer, repoRoot: "other" }).kind, blocked.kind);
  assert.equal(store.recordStopRequested({ ...newer, worktreePath: "other" }).kind, blocked.kind);
  assert.equal(store.recordStopRequested({ ...newer, repoRoot: null }).kind, "tombstoned");
  assert.equal(store.get(first)?.repoRoot, target.repoRoot);
  assert.throws(() => store.get("bad"));
  assert.throws(() => store.markLive(first, 1, "", 1));
  assert.throws(() => store.markStopped(first, 0, 1));
  assert.throws(() => store.confirmExternalStop({ ...claim, ownerToken: " " }));
  assert.throws(() => store.beginArchive({ ...claim, worktreePath: "", archiveToken: "a" }));
  assert.throws(() => store.finishArchive(first, 1, "a", -1));
  assert.throws(() => store.abortArchive(first, 0, "a", 1));
  assert.throws(() => store.recoverInterruptedArchive(first, 1, "a", NaN));
  assert.throws(() => store.markArchived(first, -1));
});

test("cross-supervisor stop during startup preserves startup fence and aborts session launch", async t => {
  const { make, dbPath, start, worktrees, calls, store } = await fixture(t);
  const peerStore = LocalAttemptOwnerStore.open(dbPath);
  t.after(() => peerStore.close());
  const peer = make(undefined, peerStore);
  const entered = gate();
  const proceed = gate();
  const ensure = worktrees.ensureWorktree.bind(worktrees);
  worktrees.ensureWorktree = async input => {
    entered.release();
    await proceed.ready;
    return ensure(input);
  };
  const supervisor = make();
  const launching = supervisor.start(start());
  await entered.ready;
  // Peer supervisor cancels while A is still ensuring worktree
  assert.equal(await peer.stop(start().fence), "unconfirmed");
  assert.equal(peerStore.get(first)?.state, "starting_stopping");
  // Ordinary tokenless confirmation cannot steal startup ownership
  assert.equal(await peer.confirmExternalStop(first, 1), false);
  await assert.rejects(peer.start(start(2)), { code: "active_owner_conflict" });
  // When A resumes, it detects cancellation before launching a session and cleanly marks stopped
  proceed.release();
  await assert.rejects(launching, { code: "stale_epoch" });
  assert.equal(calls.created, 0);
  assert.equal(store.get(first)?.state, "stopped");
  // Now epoch 2 can cleanly start
  await peer.start(start(2));
  assert.equal(calls.created, 1);
});

test("duplicate branch checkout is rejected during existing worktree verification and cleanup", async t => {
  const { worktrees, target, directory, temp } = await fixture(t);
  const { branch } = await worktrees.ensureWorktree(target);
  const duplicate = join(temp, "dup-checkout");
  await git(target.repoRoot, "worktree", "add", "--force", duplicate, branch);
  await assert.rejects(worktrees.ensureWorktree(target), { code: "unregistered_directory" });
  await assert.rejects(worktrees.safeCleanup({ ...target, ownerState: "stopped" }), { code: "unregistered_directory" });
  assert.equal(existsSync(directory), true);
});
