import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { initDataDir } from "@holt/bootstrap";
import type { ApprovalResumeIntent, ToolArgs } from "@holt/contracts";
import { ApprovalExecutionStorageError, HoltStateStore, SqliteApprovalExecutionStore } from "@holt/state-store";
import { TaskCoordinatorApprovalBridge, type ToolExecutionRequest } from "./approval-bridge.js";

const key = { taskId: "task", attemptId: "attempt", approvalId: "a".repeat(36) };
const runFence = "b".repeat(36);
const replacement = "c".repeat(36);
const binding = { taskId: key.taskId, attemptId: key.attemptId, runFence };

const waiting = { ...key, runFence, toolCallId: "call", retainUntil: 60_010 };
const invalidated = { ...key, toolCallId: "call", sessionId: "session", nodeId: "local",
  decidedAt: 11, decidedBy: "system:task", source: "task", decision: "invalidated" } as const;

function setup(t: TestContext, hotGraceMs?: number) {
  const root = mkdtempSync(join(tmpdir(), "holt-bridge-"));
  const file = initDataDir(root).paths.dbFile;
  const store = HoltStateStore.open(file);
  const peer = HoltStateStore.open(file);
  const { tasks, approvals, db } = store;
  const execution = hotGraceMs === undefined ? store.approvalExecution :
    new SqliteApprovalExecutionStore(db, { hotGraceMs });
  t.after(() => {
    peer.close();
    store.close();
    rmSync(root, { force: true, recursive: true });
  });
  assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
  const spec = { taskId: key.taskId, nodeId: "local", sessionId: "session", engine: "pi" as const,
    goal: "test", constraints: [], workspaceRef: "repo", memoryHints: [], createdAt: 1 };
  tasks.create(spec);
  tasks.transition(key.taskId, "running", 2);
  assert.ok(execution.bindRunFence(binding, 3));
  assert.equal(approvals.createRequest({ ...key, runFence, toolCallId: "call", toolName: "write",
    riskLevel: "L2_EXTERNAL_WRITE", timeoutPolicy: "downgrade", nowMs: 10, proposalHash: "a".repeat(64),
    proposal: { args: { file: "one" }, rewritten: false, toolRevision: "1", policyRevision: "1",
      effectScope: "repo", proposedAction: "write", impactSummary: "changes repo" } }).kind, "created");
  const state = { elapsed: 1, wakes: 0, releases: 0, slots: 0, lost: false, onFree: () => {} };
  const now = () => 10 + state.elapsed;
  const resolve = (decision: "approve" | "reject" | "downgrade" | "edit_args" = "approve") => {
    const result = approvals.resolve(decision === "downgrade"
      ? { ...key, now, actorId: "system:timeout", source: "timeout", decision }
      : { ...key, now, actorId: "alice", source: "human", decision,
          editedArgs: decision === "edit_args" ? { file: "two" } : undefined });
    assert.equal(result.kind, "applied");
    return result.resolution;
  };
  const intents: ApprovalResumeIntent[] = [];
  const calls: ToolExecutionRequest[] = [];
  const session = {
    ...binding,
    async wake(): Promise<"accepted" | "session_lost"> {
      state.wakes++;
      return state.lost ? "session_lost" : "accepted";
    },
    release() { state.releases++; },
  };
  const options = {
    approvalStore: approvals, executionStore: execution, clock: now,
    hotSessions: {
      get: () => state.releases || (state.lost && state.wakes) ? undefined : session,
      releaseSlot(task: string, attempt: string, fence: string) {
        assert.deepEqual([task, attempt, fence], [key.taskId, key.attemptId, runFence]);
        state.slots++;
        state.onFree();
      },
    },
    coldQueue: { enqueueFast(intent: ApprovalResumeIntent) { if (!intents.some(i => i.eventId === intent.eventId)) intents.push(intent); } },
  };
  const bridge = new TaskCoordinatorApprovalBridge(options);
  t.after(() => bridge.dispose());
  const hot = { ...key, runFence, path: "hot" as const, executeTool: async (req: ToolExecutionRequest) => {
    calls.push(req);
    return { status: "ok" };
  } };
  const cold = { ...key, path: "cold" as const, executeTool: hot.executeTool };
  const status = () => tasks.get(key.taskId)?.status;
  const record = () => approvals.get(key.approvalId)!;
  return { state, bridge, hot, cold, resolve, calls, intents, now, status, record, execution, peer, db,
    options, tasks, spec, approvals, session };
}

test("59,999ms retains the hot session and fence", async t => {
  const f = setup(t);
  await f.bridge.onApprovalWaiting(waiting);
  f.state.elapsed = 59_999;
  assert.equal((await f.bridge.onApprovalResolved(f.resolve())).kind, "resumed_hot");
  assert.deepEqual(await f.bridge.claimAndExecute(f.hot), { kind: "executed", runFence, result: { status: "ok" } });
  assert.equal(f.calls.length, 1);
  assert.equal(f.state.slots, 0);
  assert.equal(f.record().phase, "done");
});

test("60,000ms queues one fast intent and cold recovery reuses the attempt, engine and worktree", async t => {
  const f = setup(t);
  f.db.prepare(`INSERT INTO task_cards (card_id, task_kind, expected_horizon, scope_summary, acceptance_json,
    preferred_engine, preferred_model, static_prefix_hash, prompt_version, toolset_version, static_inputs_ref)
    VALUES ('task','code','short','repo','["test"]','pi','model',?,'1','1','repo')`).run("a".repeat(64));
  f.db.prepare(`INSERT INTO task_attempts (attempt_id, card_id, card_revision, node_id, engine, model,
    worktree_ref, phase, prefix_json, created_at, updated_at)
    VALUES ('attempt','task',1,'local','pi','model','/repo/worktrees/attempt','ready',?,1,1)`)
    .run(JSON.stringify({ staticPrefixHash: "a".repeat(64), promptVersion: "1", toolsetVersion: "1", staticInputsRef: "repo" }));
  const attempts = () => f.peer.db.prepare("SELECT * FROM task_attempts").all();
  const before = attempts();
  f.state.elapsed = 60_000;
  const signal = f.resolve();
  assert.equal(f.status(), "waiting_approval");
  assert.equal((await f.bridge.onApprovalResolved(signal)).kind, "queued_fast");
  assert.equal(f.status(), "queued");
  assert.equal(f.state.slots, 1);
  assert.equal(f.state.releases, 1);
  assert.equal((await f.bridge.onApprovalResolved(signal)).kind, "queued_fast");
  assert.deepEqual(f.intents, [{ ...key, eventId: `approval-resume:${key.approvalId}`,
    kind: "approval_resolved", priority: "fast", createdAt: f.now() }]);
  assert.ok(Object.isFrozen(f.intents[0]));
  assert.equal((await f.bridge.claimAndExecute(f.cold)).kind, "executed");
  assert.notEqual(f.calls[0]?.runFence, runFence);
  assert.equal(f.calls[0]?.attemptId, key.attemptId);
  assert.deepEqual(attempts(), before);
  assert.equal(f.tasks.get(key.taskId)?.engine, "pi");
});

test("grace expiry schedules the next queued task while approval remains pending", async t => {
  const f = setup(t);
  f.tasks.create({ ...f.spec, taskId: "other" });
  f.state.onFree = () => { f.tasks.transition("other", "running", f.now()); };
  f.state.elapsed = 59_999;
  assert.equal(await f.bridge.releaseExpiredGrace(key.approvalId), false);
  f.state.elapsed++;
  assert.ok(await f.bridge.releaseExpiredGrace(key.approvalId));
  assert.equal(f.tasks.get("other")?.status, "running");
  assert.equal(f.status(), "waiting_approval");
  assert.equal(f.execution.getRunBinding(key.taskId)?.runFence, null);
});

test("duplicate callbacks across WAL connections claim exactly once after async verification", async t => {
  const f = setup(t);
  const guard = { async inspect() { return { kind: "clean" as const }; } };
  const bridges = [f.options, { ...f.options, approvalStore: f.peer.approvals, executionStore: f.peer.approvalExecution }]
    .map(options => new TaskCoordinatorApprovalBridge({ ...options, secretGuard: guard }));
  const signal = f.resolve();
  await Promise.all(bridges.map(b => b.onApprovalResolved(signal)));
  const results = await Promise.all(bridges.map(b => b.claimAndExecute(f.hot)));
  assert.deepEqual(results.map(r => r.kind).sort(), ["executed", "rejected"]);
  assert.equal(f.calls.length, 1);
});

test("grace release during hot wake prevents a late hot claim and duplicate cold scheduling", async t => {
  const f = setup(t);
  f.state.elapsed = 59_999;
  const signal = f.resolve();
  const waking = f.bridge.onApprovalResolved(signal);
  f.state.elapsed++;
  await Promise.all([waking, f.bridge.releaseExpiredGrace(key.approvalId), f.bridge.onApprovalResolved(signal)]);
  assert.equal(f.state.slots, 1);
  assert.equal(f.intents.length, 1);
  assert.equal((await f.bridge.claimAndExecute(f.hot)).kind, "rejected");
  assert.equal((await f.bridge.claimAndExecute(f.cold)).kind, "executed");
  assert.equal(f.calls.length, 1);
});

test("reject records denial without invoking the tool", async t => {
  const f = setup(t);
  f.resolve("reject");
  const result = { code: "APPROVAL_REJECTED", retrySameCall: false, status: "denied" };
  assert.deepEqual(await f.bridge.claimAndExecute(f.hot), { kind: "denied", result, runFence });
  assert.deepEqual(f.record().result, result);
  assert.equal(f.record().phase, "done");
  assert.equal(f.calls.length, 0);
});

test("timeout downgrade only builds a preview", async t => {
  const f = setup(t);
  f.state.elapsed = 86_400_000;
  await f.bridge.onApprovalResolved(f.resolve("downgrade"));
  const response = await f.bridge.claimAndExecute({ ...f.cold, buildDowngradePreview: p => ({ action: p.proposedAction }) });
  assert.equal(response.kind, "downgraded");
  assert.deepEqual(response.preview, { action: "write" });
  assert.deepEqual(f.record().result, { code: "TIMEOUT_DOWNGRADE", status: "skipped" });
  assert.equal(f.record().phase, "done");
  assert.equal(f.calls.length, 0);
});

test("rotation during execution fences completion and uncertainty fails the active task once", async t => {
  const f = setup(t);
  f.resolve();
  const pending = f.bridge.claimAndExecute(f.hot);
  assert.ok(f.peer.approvalExecution.rotateRunFence(binding, replacement, f.now()));
  assert.equal((await pending).kind, "stale_completion");
  assert.equal(f.execution.completeApprovedExecution({ ...key, runFence, now: f.now, result: {} }), false);
  assert.equal(f.record().phase, "started");
  assert.ok(f.execution.markStartedUncertain({ ...key, now: f.now }));
  assert.equal(f.execution.markStartedUncertain({ ...key, now: f.now }), false);
  assert.equal(f.status(), "failed");
  assert.equal(f.record().phase, "uncertain");
});

test("superseded approval cannot wake or claim for another attempt", async t => {
  const f = setup(t);
  const signal = f.resolve();
  assert.ok(f.execution.bindRunFence({ ...binding, attemptId: "new" }, f.now()));
  assert.deepEqual(await f.bridge.onApprovalResolved(signal), { kind: "ignored", reason: "stale_attempt" });
  assert.equal((await f.bridge.claimAndExecute(f.hot)).kind, "rejected");
  assert.equal(f.state.wakes + f.calls.length, 0);
});

for (const approveFirst of [true, false]) {
  test(`cancellation wins with approveFirst=${approveFirst}`, async t => {
    const f = setup(t);
    const signal = approveFirst ? f.resolve() : undefined;
    assert.ok(f.peer.approvalExecution.cancelWaitingTask({ ...key, now: f.now }));
    if (signal) assert.equal((await f.bridge.onApprovalResolved(signal)).kind, "ignored");
    else {
      f.approvals.resolve({ ...key, source: "human", decision: "approve", actorId: "alice", now: f.now });
      assert.equal(f.record().outcome, "invalidated");
    }
    assert.equal(f.record().phase, "void");
    assert.ok(f.db.prepare("SELECT 1 FROM mailbox_events WHERE direction='outbound' AND event_id=?")
      .get(`approval:${key.approvalId}:resolved`));
    assert.equal(f.execution.bindRunFence(binding, f.now()), false);
    assert.equal((await f.bridge.claimAndExecute(f.hot)).kind, "rejected");
    assert.equal(f.status(), "cancelled");
  });
}

test("ledger transitions reject binding, attempt alone and active approval alone", t => {
  const f = setup(t);
  const transition = () => f.tasks.transition(key.taskId, "running", f.now());
  assert.throws(transition, /Execution-fenced task/);
  f.db.exec("UPDATE task_ledger SET run_fence=NULL, active_attempt_id=NULL");
  assert.throws(transition, /Execution-fenced task/);
  f.tasks.create({ ...f.spec, taskId: "other" });
  f.execution.bindRunFence({ ...binding, taskId: "other", runFence: null }, f.now());
  assert.throws(() => f.tasks.transition("other", "running", f.now()), /Execution-fenced task/);
});

test("lost second UPDATE rolls back the first ledger update", t => {
  const f = setup(t);
  f.resolve();
  f.db.exec(`CREATE TRIGGER skip_claim BEFORE UPDATE ON approval_requests BEGIN SELECT RAISE(IGNORE); END`);
  assert.deepEqual(f.execution.claimApprovedExecution({ ...key, nextFence: runFence, path: "hot",
    now: () => { assert.ok(f.db.isTransaction); return f.now(); } }), { ok: false, reason: "already_claimed" });
  assert.equal(f.status(), "waiting_approval");
  assert.equal(f.record().phase, "ready");
});

test("lost session falls back to cold and edited args must pass both guards", async t => {
  const f = setup(t);
  f.state.lost = true;
  assert.equal((await f.bridge.onApprovalResolved(f.resolve("edit_args"))).kind, "queued_fast");
  for (const guards of [
    { secretGuard: { async inspect() { return { kind: "deny" as const, reasonCode: "secret" }; } } },
    { riskClassifier: { classify(_: string, args: ToolArgs) {
      assert.deepEqual(args, { file: "two" });
      return "L3_HIGH_SENSITIVE" as const;
    } } },
  ]) {
    const bridge = new TaskCoordinatorApprovalBridge({ ...f.options, ...guards });
    assert.equal((await bridge.claimAndExecute(f.cold)).kind, "blocked");
    assert.equal(f.calls.length, 0);
  }
  assert.equal((await f.bridge.claimAndExecute(f.cold)).kind, "executed");
  assert.deepEqual(f.calls[0]?.args, { file: "two" });
});

test("completion rejects unsafe JSON without executing accessors or proxy traps", t => {
  const f = setup(t);
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  let touched = false;
  for (const result of [cycle, new Date(), new Proxy({}, { ownKeys() { touched = true; return []; } }),
    { get value() { touched = true; return 1; } }, { x: "\0" }, { x: "\ud800" }]) {
    assert.throws(() => f.execution.completeApprovedExecution({ ...key, runFence, now: f.now, result: result as ToolArgs }));
  }
  assert.equal(touched, false);
});

test("an expired waiting timer cannot clear a replacement fence", async t => {
  const f = setup(t);
  f.state.elapsed = 60_000;
  await f.bridge.onApprovalWaiting({ ...key, runFence, toolCallId: "call", retainUntil: f.now() });
  assert.ok(f.peer.approvalExecution.rotateRunFence(binding, replacement, f.now()));
  assert.equal(await f.bridge.releaseExpiredGrace(key.approvalId), false);
  assert.equal(f.execution.getRunBinding(key.taskId)?.runFence, replacement);
  assert.equal(f.state.slots, 0);
});

test("a mailbox failure rolls back cancellation and pending invalidation together", t => {
  const f = setup(t);
  f.db.exec(`CREATE TRIGGER abort_event BEFORE INSERT ON mailbox_events BEGIN SELECT RAISE(ABORT,'SECRET_TRIGGER_DIAGNOSTIC'); END`);
  assert.throws(() => f.execution.cancelWaitingTask({ ...key, now: f.now }), (error: unknown) => {
    assert.ok(error instanceof ApprovalExecutionStorageError);
    assert.equal(error.code, "STORAGE_ERROR");
    assert.doesNotMatch(error.message, /SECRET_TRIGGER_DIAGNOSTIC|mailbox_events/);
    return true;
  });
  assert.equal(f.db.isTransaction, false);
  assert.equal(f.status(), "waiting_approval");
  assert.equal(f.record().phase, "pending");
  assert.deepEqual(f.peer.approvalExecution.getRunBinding(key.taskId), { ...binding, status: "waiting_approval" });
});

for (const ready of [false, true]) {
  test(`bridge cancellation releases exactly once with ready=${ready}`, async t => {
    const f = setup(t);
    await f.bridge.onApprovalWaiting(waiting);
    const signal = ready ? f.resolve() : invalidated;
    assert.ok(await f.bridge.cancelWaitingTask({ ...key, now: f.now }));
    assert.equal(f.record().phase, "void");
    assert.equal(f.record().outcome, ready ? "approve" : "invalidated");
    assert.equal(f.execution.getRunBinding(key.taskId)?.runFence, null);
    assert.deepEqual([f.state.releases, f.state.slots], [1, 1]);
    await f.bridge.onApprovalResolved(signal);
    assert.deepEqual([f.state.releases, f.state.slots], [1, 1]);
  });

  test(`peer cancellation cleans up the captured fence with ready=${ready}`, async t => {
    const f = setup(t);
    await f.bridge.onApprovalWaiting(waiting);
    const signal = ready ? f.resolve() : invalidated;
    assert.ok(f.peer.approvalExecution.cancelWaitingTask({ ...key, now: f.now }));
    assert.equal((await f.bridge.onApprovalResolved(signal)).kind, "cancelled");
    await f.bridge.onApprovalResolved(signal);
    assert.deepEqual([f.state.releases, f.state.slots], [1, 1]);
  });
}

// Production timers are unref'ed. Keep the test process alive until the observed callback.
async function waitForTimer<T>(observed: Promise<T>): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => reject(new Error("Grace timer did not fire")), 3000);
  });
  try {
    return await Promise.race([observed, deadline]);
  } finally {
    clearTimeout(timeout);
  }
}

test("crafted invalidations leave the real pending timer armed", async t => {
  const f = setup(t);
  const freed = new Promise<void>(resolve => { f.state.onFree = resolve; });
  f.state.elapsed = 60_000;
  await f.bridge.onApprovalWaiting(waiting);
  for (const patch of [{ taskId: "other" }, { attemptId: "other" }, { approvalId: replacement }, {}]) {
    assert.deepEqual(await f.bridge.onApprovalResolved({ ...invalidated, ...patch }),
      { kind: "ignored", reason: "not_eligible" });
  }
  assert.deepEqual([f.state.releases, f.state.slots], [0, 0]);
  await waitForTimer(freed);
  assert.deepEqual([f.state.releases, f.state.slots], [1, 1]);
  assert.equal(f.record().phase, "pending");
});

test("delayed invalidation releases only F1 and leaves F2's timer armed", async t => {
  const f = setup(t);
  const slots: string[] = [];
  const freed = new Promise<void>(resolve => {
    f.options.hotSessions.releaseSlot = (_, __, fence) => {
      slots.push(fence);
      if (fence === replacement) resolve();
    };
  });
  await f.bridge.onApprovalWaiting(waiting);
  assert.equal(f.approvals.invalidateAttemptApprovals(key.taskId, key.attemptId, f.now), 1);
  assert.ok(f.execution.rotateRunFence(binding, replacement, f.now()));
  f.db.exec("UPDATE task_ledger SET status='running'");
  f.session.runFence = replacement;
  const next = { ...waiting, approvalId: "d".repeat(36), runFence: replacement, toolCallId: "next" };
  assert.equal(f.approvals.createRequest({ ...f.record(), ...next, nowMs: f.now() }).kind, "created");
  f.state.elapsed += 60_000;
  await f.bridge.onApprovalWaiting(next);
  await f.bridge.onApprovalResolved(invalidated);
  assert.deepEqual(slots, [runFence]);
  assert.equal(f.state.releases, 0);
  assert.equal(f.execution.getRunBinding(key.taskId)?.runFence, replacement);
  await waitForTimer(freed);
  assert.deepEqual(slots, [runFence, replacement]);
  assert.equal(f.state.releases, 1);
});

test("rotation before resolution protects F2 with and without a waiting entry", async t => {
  const f = setup(t);
  await f.bridge.onApprovalWaiting(waiting);
  const signal = f.resolve();
  assert.ok(f.peer.approvalExecution.rotateRunFence(binding, replacement, f.now()));
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await f.bridge.onApprovalResolved(signal), { kind: "ignored", reason: "stale_fence" });
  }
  assert.equal(f.execution.getRunBinding(key.taskId)?.runFence, replacement);
  assert.deepEqual([f.state.wakes, f.state.slots, f.state.releases, f.intents.length], [0, 0, 0, 0]);
});

for (const grace of [60_000, 30_000]) {
  test(`accepted hot wake crossing ${grace}ms recovers in one callback`, async t => {
    const f = setup(t, grace);
    await f.bridge.onApprovalWaiting(waiting);
    f.state.elapsed = grace - 1;
    const signal = f.resolve();
    assert.equal(await f.bridge.releaseExpiredGrace(key.approvalId), false);
    assert.equal((await f.bridge.onApprovalResolved(signal)).kind, "resumed_hot");
    f.state.elapsed++;
    const result = await f.bridge.claimAndExecute(f.hot);
    assert.deepEqual(result, { kind: "fallback_cold", intent: f.intents[0] });
    assert.deepEqual([f.state.slots, f.state.releases, f.intents.length], [1, 1, 1]);
    assert.equal((await f.bridge.claimAndExecute(f.cold)).kind, "executed");
    assert.equal((await f.bridge.claimAndExecute(f.cold)).kind, "rejected");
    assert.equal(f.calls.length, 1);
  });
}

test("custom grace expires at 30s in the bridge and store", async t => {
  const f = setup(t, 30_000);
  for (const hotGraceMs of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => new SqliteApprovalExecutionStore(f.db, { hotGraceMs }), RangeError);
  }
  f.state.elapsed = 30_000;
  assert.equal((await f.bridge.onApprovalResolved(f.resolve())).kind, "queued_fast");
  assert.equal(f.state.wakes, 0);
});

test("retry after committed queue transition redelivers the identical intent", async t => {
  const f = setup(t);
  const attempts: ApprovalResumeIntent[] = [];
  f.options.coldQueue.enqueueFast = intent => {
    attempts.push(intent);
    if (attempts.length === 1) throw new Error("offline");
    f.intents.push(intent);
  };
  f.state.elapsed = 60_000;
  const signal = f.resolve();
  await assert.rejects(f.bridge.onApprovalResolved(signal), /offline/);
  assert.equal(f.peer.tasks.get(key.taskId)?.status, "queued");
  f.state.elapsed++;
  assert.equal((await f.bridge.onApprovalResolved(signal)).kind, "queued_fast");
  assert.deepEqual(attempts, [f.intents[0], f.intents[0]]);
  assert.equal(f.intents[0]?.eventId, `approval-resume:${key.approvalId}`);
  assert.equal(f.intents.length, 1);
  assert.equal(f.state.slots, 1);
  assert.equal((await f.bridge.claimAndExecute(f.cold)).kind, "executed");
  assert.equal(f.calls.length, 1);
});

test("busy WAL writer returns a safe retryable error", t => {
  const f = setup(t);
  f.db.exec("PRAGMA busy_timeout=0");
  f.peer.db.exec("BEGIN IMMEDIATE");
  try {
    assert.throws(() => f.execution.cancelWaitingTask({ ...key, now: f.now }),
      { name: "ApprovalExecutionStorageError", code: "STORAGE_BUSY" });
  } finally {
    f.peer.db.exec("ROLLBACK");
  }
  assert.equal(f.record().phase, "pending");
});

test("timer sanitizes exceptions before reporting them", async t => {
  const f = setup(t);
  f.state.elapsed = 60_000;
  f.state.onFree = () => { throw new Error("SECRET_TRIGGER_DIAGNOSTIC"); };
  const error = await waitForTimer(new Promise<unknown>((resolve, reject) => {
    const bridge = new TaskCoordinatorApprovalBridge({ ...f.options, onTimerError: resolve });
    t.after(() => bridge.dispose());
    void bridge.onApprovalWaiting(waiting).catch(reject);
  }));
  assert.ok(error instanceof Error);
  assert.equal(error.message, "Approval grace expiry failed");
});

test("duplicate resolution remembers F1 after its session disappears", async t => {
  const f = setup(t);
  await f.bridge.onApprovalWaiting(waiting);
  const signal = f.resolve();
  assert.ok(f.peer.approvalExecution.rotateRunFence(binding, replacement, f.now()));
  const stale = { kind: "ignored", reason: "stale_fence" };
  assert.deepEqual(await f.bridge.onApprovalResolved(signal), stale);
  f.options.hotSessions.get = () => undefined;
  assert.deepEqual(await f.bridge.onApprovalResolved(signal), stale);
  f.state.elapsed = 60_000;
  assert.equal(await f.bridge.releaseExpiredGrace(key.approvalId), false);
  assert.equal(f.execution.getRunBinding(key.taskId)?.runFence, replacement);
  assert.deepEqual([f.state.slots, f.state.releases, f.intents.length], [0, 0, 0]);
});

test("grace timer frees an accepted session once after silent peer cancellation", async t => {
  const f = setup(t, 10);
  const freed = new Promise<void>(resolve => { f.state.onFree = resolve; });
  await f.bridge.onApprovalWaiting(waiting);
  assert.equal((await f.bridge.onApprovalResolved(f.resolve())).kind, "resumed_hot");
  assert.ok(f.peer.approvalExecution.cancelWaitingTask({ ...key, now: f.now }));
  assert.equal(f.record().phase, "void");
  assert.equal(f.execution.getRunBinding(key.taskId)?.runFence, null);
  f.state.elapsed = 11;
  await waitForTimer(freed);
  assert.equal(await f.bridge.releaseExpiredGrace(key.approvalId), false);
  assert.deepEqual([f.state.releases, f.state.slots, f.intents.length], [1, 1, 0]);
});

test("peer cannot cancel a claimed execution while its tool is pending", async t => {
  const f = setup(t);
  f.resolve();
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const execution = f.bridge.claimAndExecute({ ...f.hot, async executeTool() {
    await pending;
    return { status: "ok" };
  } });
  assert.equal(f.peer.approvals.get(key.approvalId)?.phase, "started");
  assert.equal(f.status(), "running");
  assert.equal(f.peer.approvalExecution.cancelWaitingTask({ ...key, now: f.now }), false);
  assert.equal(f.status(), "running");
  assert.equal(f.execution.getRunBinding(key.taskId)?.runFence, runFence);
  finish();
  assert.equal((await execution).kind, "executed");
  assert.equal(f.record().phase, "done");
});

test("grace retries a busy WAL writer and a failed cold delivery without releasing twice", async t => {
  const f = setup(t);
  f.resolve();
  f.state.elapsed = 60_000;
  f.db.exec("PRAGMA busy_timeout=0");
  const errors: unknown[] = [];
  let attempts = 0;
  let bridge!: TaskCoordinatorApprovalBridge;
  const delivered = new Promise<void>(resolve => {
    bridge = new TaskCoordinatorApprovalBridge({
      ...f.options, graceRetryDelayMs: 10, maxGraceRetries: 1,
      onTimerError(error) {
        errors.push(error);
        if (errors.length === 1) f.peer.db.exec("ROLLBACK");
      },
      coldQueue: { enqueueFast(intent) {
        if (++attempts === 1) throw new Error("private queue diagnostic");
        f.options.coldQueue.enqueueFast(intent);
        resolve();
      } },
    });
  });
  t.after(() => bridge.dispose());
  f.peer.db.exec("BEGIN IMMEDIATE");
  await bridge.onApprovalWaiting(waiting);
  await waitForTimer(delivered);
  assert.equal(errors.length, 2);
  for (const error of errors) {
    assert.ok(error instanceof Error);
    assert.equal(error.message, "Approval grace expiry failed");
  }
  assert.equal(f.execution.getRunBinding(key.taskId)?.runFence, null);
  assert.equal(f.status(), "queued");
  assert.deepEqual([f.state.releases, f.state.slots, attempts], [1, 1, 2]);
  assert.deepEqual(f.intents.map(intent => intent.approvalId), [key.approvalId]);
});

test("claim sanitizes a malformed persisted proposal and rolls back both updates", t => {
  const f = setup(t);
  f.resolve();
  // Simulate persisted corruption, restoring the identity guard before the claim.
  const db = f.peer.db;
  const trigger = db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'approval_identity_immutable'").get()?.sql;
  assert.ok(typeof trigger === "string");
  db.exec("BEGIN IMMEDIATE; DROP TRIGGER approval_identity_immutable");
  db.prepare("UPDATE approval_requests SET proposal_json = json_remove(proposal_json, '$.rewritten') WHERE approval_id = ?")
    .run(key.approvalId);
  db.exec(trigger);
  db.exec("COMMIT");
  assert.throws(() => f.execution.claimApprovedExecution({ ...key, path: "hot", nextFence: runFence, now: f.now }),
    (error: unknown) => error instanceof ApprovalExecutionStorageError && error.code === "STORAGE_ERROR");
  assert.equal(f.status(), "waiting_approval");
  assert.equal(f.peer.db.prepare("SELECT phase FROM approval_requests WHERE approval_id = ?").get(key.approvalId)?.phase, "ready");
});
