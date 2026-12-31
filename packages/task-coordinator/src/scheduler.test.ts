import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { initDataDir } from "@holt/bootstrap";
import type { NodeDescriptor, RunFence } from "@holt/contracts";
import { HoltStateStore, SqliteCoordinatorCardInboxTx } from "@holt/state-store";
import { TaskCoordinator, TaskScheduler } from "./index.js";

const spec = { taskKind: "code", acceptanceCriteria: ["pass"], expectedHorizon: "short",
  prefixManifestRef: "manifest", staticPrefixHash: "a".repeat(64) } as const;
const baseOid = "b".repeat(40);

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "holt-scheduler-"));
  const state = HoltStateStore.open(initDataDir(root).paths.dbFile);
  const { db, coordinator: store } = state;
  t.after(() => {
    state.close();
    rmSync(root, { recursive: true, force: true });
  });
  assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
  assert.equal(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys, 1);
  const clock = { time: 100 };
  const now = () => clock.time;
  const policy = { nodeFreshMs: 20, queueAgingMs: 10, startTimeoutMs: 5, leaseMs: 30 };
  const coordinator = new TaskCoordinator({ store, now, policy, cardInbox: new SqliteCoordinatorCardInboxTx(db) });
  const scheduler = new TaskScheduler({ store, now, policy });
  function submit(taskId: string, nodeId = "local", workspaceRef = "repo") {
    return coordinator.submit({ kind: "dispatch", sourceEventId: taskId, spec, baseOid,
      dispatch: { taskId, sessionId: "session", nodeId, engine: "pi", workspaceRef,
        constraints: ["safe"], memoryHints: ["hint"], goal: "Report", createdAt: now() } });
  }
  const limit = (scopeId: string, maxSlots: number, workspaceRefs = ["repo"]) =>
    store.setLimit({ scopeId, maxSlots, workspaceRefs });
  function node(nodeId: string, extra: Partial<NodeDescriptor> = {}) {
    store.scheduling.registerNode({ nodeId, label: nodeId, os: "linux", status: "online",
      engines: ["pi"], tags: [], lastHeartbeatAt: now(), ...extra });
  }
  node("local");
  limit("local", 4);
  const events = (kind: string) => state.mailbox.listPending("outbound").filter(e => e.payload.kind === kind);
  return { store, db, clock, policy, scheduler, coordinator, node, limit, submit, events };
}

test("FIFO tickets, bounded batches, node and global capacity", async t => {
  const { scheduler, submit, node, limit, store } = fixture(t);
  node("remote");
  limit("local", 1);
  limit("remote", 4);
  for (const id of ["z", "y", "x", "w"]) await submit(id);
  const first = await scheduler.scheduleAll(1);
  assert.equal(first.length, 1);
  assert.equal(first[0]?.started, false);
  const results = [...first, ...await scheduler.scheduleAll()];
  assert.deepEqual(results.map(r => [r.slot.ticket, r.slot.fence.taskId, r.slot.fence.nodeId]),
    [[1, "z", "local"], [2, "y", "remote"], [3, "x", "remote"]]);
  assert.equal(store.getCard("w")?.queuePosition, 1);
  assert.equal(scheduler.reserveNext(), undefined);
});

test("health, heartbeat boundaries, engine, workspace and limits gate admission", async t => {
  const { submit, node, scheduler, store, limit, db } = fixture(t);
  await submit("a");
  for (const extra of [{ status: "offline" }, { status: "degraded" }, { lastHeartbeatAt: 79 },
    { lastHeartbeatAt: 101 }, { engines: ["codex"] }] satisfies Partial<NodeDescriptor>[]) {
    node("local", extra);
    assert.equal(scheduler.reserveNext(), undefined);
  }
  node("local", { status: "offline" });
  assert.equal(store.scheduling.heartbeatNode("local", 80), true);
  assert.equal(scheduler.reserveNext(), undefined);
  assert.equal(store.scheduling.heartbeatNode("local", 80, "online"), true);
  limit("local", 1, ["other"]);
  assert.equal(scheduler.reserveNext(), undefined);
  limit("local", 0);
  assert.equal(scheduler.reserveNext(), undefined);
  db.exec("DELETE FROM scheduler_limits WHERE scope_id='local'");
  assert.equal(scheduler.reserveNext(), undefined);
  limit("local", 1);
  assert.equal(scheduler.reserveNext()?.fence.taskId, "a");
});

test("skip blocked head and update only changed ranks", async t => {
  const { submit, scheduler, events, store } = fixture(t);
  await submit("a", "local", "other");
  await submit("b");
  await submit("c");
  assert.equal(scheduler.reserveNext()?.fence.taskId, "b");
  assert.deepEqual(scheduler.recomputeQueue(), []);
  assert.deepEqual(["a", "b", "c"].map(id => store.getCard(id)?.revision), [1, 2, 2]);
  assert.deepEqual(events("task.updated").map(e => e.taskId).sort(), ["a", "b", "b", "c", "c"]);
  assert.equal(store.getCard("c")?.queuePosition, 2);
});

for (const aged of [false, true]) {
  test("approval_resume preemption with aged normal = " + aged, async t => {
    const { submit, scheduler, db, clock, store } = fixture(t);
    await submit("normal");
    clock.time++;
    const { attemptId } = await submit("resume");
    db.prepare("UPDATE task_queue SET priority=1 WHERE attempt_id=?").run(attemptId);
    assert.equal(scheduler.recomputeQueue().length, 2);
    assert.equal(store.getCard("resume")?.queuePosition, 1);
    clock.time = aged ? 110 : 109;
    assert.equal(scheduler.reserveNext()?.fence.taskId, aged ? "normal" : "resume");
  });
}

test("preference outranks load, then relative utilization breaks ties, bound attempts stay put", async t => {
  const { submit, scheduler, node, limit, db } = fixture(t);
  node("remote");
  limit("local", 2);
  limit("remote", 5);
  limit("*", 6);
  for (const [id, preferred, expected] of [
    ["a", "remote", "remote"], ["b", "remote", "remote"], ["c", "local", "local"],
    ["d", "none", "remote"], ["e", "none", "local"],
  ] as const) {
    await submit(id, preferred);
    assert.equal(scheduler.reserveNext()?.fence.nodeId, expected);
  }
  const { attemptId } = await submit("f", "remote");
  db.prepare("UPDATE task_attempt_schedules SET node_id='local',run_epoch=1 WHERE attempt_id=?").run(attemptId);
  assert.equal(scheduler.reserveNext(), undefined);
  limit("local", 3);
  assert.equal(scheduler.reserveNext()?.fence.nodeId, "local");
});

test("draining consumes both limits and blocks replacement even with spare capacity", async t => {
  const { submit, scheduler, coordinator, limit, db } = fixture(t);
  const { attemptId } = await submit("a");
  const slot = scheduler.reserveNext()!;
  assert.ok(scheduler.confirmStarted(slot.fence).ok);
  await coordinator.submit({ kind: "supersede_and_restart", sourceEventId: "restart", taskId: "a",
    expectedAttemptId: attemptId, next: { goal: "New", constraints: [], engine: "pi",
      preferredNodeId: "local", baseOid, spec } });
  assert.equal(coordinator.listAttempts("a")[0]?.slotPhase, "draining");
  await submit("b");
  limit("*", 1);
  assert.equal(scheduler.reserveNext(), undefined);
  limit("*", 3);
  limit("local", 1);
  assert.equal(scheduler.reserveNext(), undefined);
  limit("local", 4);
  assert.equal(scheduler.reserveNext()?.fence.taskId, "b");
  assert.equal(scheduler.reserveNext(), undefined);
  db.prepare("UPDATE task_attempt_schedules SET slot_phase='free',lease_until=NULL WHERE attempt_id=?").run(attemptId);
  assert.equal(scheduler.reserveNext()?.fence.taskId, "a");
});

for (const late of [false, true]) {
  test("runtime outside transaction, late = " + late, async t => {
    const { submit, store, db, policy, clock, events } = fixture(t);
    await submit("a");
    const stops: RunFence[] = [];
    const scheduler = new TaskScheduler({ store, policy, now: () => {
      assert.equal(db.isTransaction, true);
      return clock.time;
    }, runtime: {
      async start(input) {
        assert.equal(db.isTransaction, false);
        assert.equal(store.listAttempts("a")[0]?.slotPhase, "starting");
        assert.deepEqual(events("attempt.start")[0]?.payload, { kind: "attempt.start", ...input });
        assert.deepEqual(input.spec, spec);
        assert.equal(input.baseOid, baseOid);
        assert.deepEqual(input.dispatch.memoryHints, ["hint"]);
        clock.time += late ? 5 : 4;
      },
      async stop(fence) {
        assert.equal(db.isTransaction, false);
        stops.push(fence);
        return "stopped";
      },
      async wake() { return "accepted"; },
    } });
    const result = await scheduler.dispatchOnce();
    assert.ok(result);
    const { slot } = result;
    assert.deepEqual(stops, late ? [slot.fence] : []);
    assert.deepEqual(result, late ? { slot, started: false, lateStartStopped: true }
      : { slot, started: true, turnNo: 1, leaseUntil: 134 });
    assert.equal(store.listAttempts("a")[0]?.slotPhase, late ? "starting" : "held");
    if (!late) {
      assert.equal(db.prepare("SELECT phase FROM task_attempts").get()?.phase, "ready");
      // Duplicate confirmation on an already-held, unexpired matching fence is idempotent.
      assert.deepEqual(scheduler.confirmStarted(slot.fence), { ok: true, turnNo: 1, leaseUntil: 134 });
    } else {
      assert.deepEqual(scheduler.confirmStarted(slot.fence), { ok: false, reason: "stale_or_expired" });
    }
  });
}

test("confirmation exception stops runtime, concurrent confirmation stays alive, and aging emits no spurious bumps", async t => {
  const { submit, store, db, policy, clock } = fixture(t);
  await submit("normal");
  await submit("resume");
  db.exec("UPDATE task_queue SET priority=1,enqueued_at=105 WHERE ticket=2");
  store.scheduling.recomputeQueuePositions(105, policy.queueAgingMs);
  // Before aging, resume is at pos 1 (rev 2) and normal is at pos 2 (rev 2).
  assert.equal(store.getCard("resume")?.queuePosition, 1);
  const resumeRevBefore = store.getCard("resume")!.revision;
  const normalRevBefore = store.getCard("normal")!.revision;
  // Advance past aging cutoff and admit normal: resume stays at pos 1 with ZERO spurious revision bumps!
  clock.time = 120;
  store.scheduling.heartbeatNode("local", 120);
  const stops: RunFence[] = [];
  const scheduler = new TaskScheduler({
    store, policy, now: () => clock.time,
    runtime: {
      async start(input) {
        // Simulate another caller confirming the exact same fence before dispatchOnce calls confirmStarted.
        const first = store.scheduling.confirmStarted(input.fence, clock.time, policy.leaseMs);
        assert.equal(first.ok, true);
      },
      async stop(fence) { stops.push(fence); return "stopped"; },
      async wake() { return "accepted"; },
    },
  });
  const res = await scheduler.dispatchOnce();
  assert.ok(res && res.started);
  assert.equal(res.slot.fence.taskId, "normal");
  assert.equal(stops.length, 0);
  assert.equal(store.getCard("normal")?.revision, normalRevBefore + 1);
  assert.equal(store.getCard("resume")?.queuePosition, 1);
  assert.equal(store.getCard("resume")?.revision, resumeRevBefore);

  // Confirmation overflow throws and triggers runtime.stop teardown.
  const badStops: RunFence[] = [];
  const badScheduler = new TaskScheduler({
    store, policy: { ...policy, leaseMs: Number.MAX_SAFE_INTEGER }, now: () => clock.time,
    runtime: {
      async start() {},
      async stop(fence) { badStops.push(fence); return "stopped"; },
      async wake() { return "accepted"; },
    },
  });
  await assert.rejects(badScheduler.dispatchOnce(), RangeError);
  assert.equal(badStops.length, 1);
  assert.equal(badStops[0]?.taskId, "resume");
});

test("invalid timing and projection conflicts roll back admission", async t => {
  const { submit, store, scheduler, db, events } = fixture(t);
  const { scheduling } = store;
  await submit("a");
  for (const policy of [{ nodeFreshMs: -1 }, { startTimeoutMs: 0 }, { queueAgingMs: 0 },
    { startTimeoutMs: Number.MAX_SAFE_INTEGER }]) {
    assert.throws(() => scheduling.reserveNextSlot(100, policy), RangeError);
  }
  assert.throws(() => scheduling.reserveNextSlot(() => NaN), RangeError);
  db.exec(`CREATE TEMP TRIGGER ignore_delete BEFORE DELETE ON task_queue BEGIN SELECT RAISE(IGNORE); END`);
  assert.throws(() => scheduler.reserveNext(), /projection conflict/);
  assert.equal(store.listAttempts("a")[0]?.runEpoch, 0);
  assert.equal(store.getCard("a")?.queuePosition, 1);
  assert.equal(events("attempt.start").length, 0);
  db.exec("DROP TRIGGER ignore_delete");
  const { fence } = scheduler.reserveNext()!;
  assert.throws(() => scheduling.confirmStarted({ ...fence, runEpoch: 0 }, 100), RangeError);
  assert.throws(() => scheduling.confirmStarted(fence, 100, 0), RangeError);
  assert.throws(() => scheduling.confirmStarted(fence, 100, Number.MAX_SAFE_INTEGER), RangeError);
  assert.deepEqual(scheduler.confirmStarted({ ...fence, runEpoch: 2 }), { ok: false, reason: "stale_or_expired" });
  assert.equal(scheduler.confirmStarted(fence).ok, true);
});
