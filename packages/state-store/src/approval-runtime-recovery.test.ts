import { toolCallFingerprint } from "@holt/contracts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { test, type TestContext } from "node:test";
import { Worker } from "node:worker_threads";
import { SqliteApprovalStore, SqliteCardRoutingTxBridge, SqliteCoordinatorCardInboxTx } from "./index.js";
import { expiry, human, id, setup, timeout } from "./testing/fixture.js";

function runtime(t: TestContext, leaseMs = 100000) {
  const { store, db, file, a } = setup(t);
  const { coordinator, approvalExecution: execution } = store;
  const { scheduling } = coordinator;
  scheduling.registerNode({ nodeId: "local", label: "Local", os: "linux", status: "online",
    lastHeartbeatAt: 10, engines: ["pi"], tags: [] });
  coordinator.setLimit({ scopeId: "local", maxSlots: 1, workspaceRefs: ["repo"] });
  const bridge = new SqliteCardRoutingTxBridge({ db, now: () => 10, managedPlan: {
    baseOid: "b".repeat(40), model: "model", workspaceRef: "repo", prefixManifestRef: "manifest",
    prefix: { staticPrefixHash: "a".repeat(64), staticInputsRef: "inputs", promptVersion: "p", toolsetVersion: "t" },
  } });
  const taskId = "task";
  bridge.create(taskId, { title: "Title", brief: "Goal" }, "interactive", 1);
  const slot = scheduling.reserveNextSlot(10, {}, { workerRuntime: true })!;
  const { fence, gateFence } = slot;
  assert.ok(scheduling.confirmStarted(fence, 10, leaseMs).ok);
  const key = { taskId, attemptId: fence.attemptId, approvalId: id(1) };
  const binding = { fence, turnNo: 1, approvalRunFence: gateFence! };
  const request = { ...key, binding, now: () => 10, runFence: gateFence!, toolCallId: "call", toolName: "write",
    riskLevel: "L2_EXTERNAL_WRITE", timeoutPolicy: "auto_cancel", nowMs: 10, proposalHash: "a".repeat(64),
    proposal: { args: { file: "original" }, rewritten: false, toolRevision: "1", policyRevision: "1",
      effectScope: "repo", proposedAction: "write file", impactSummary: "changes repo" } } as const;
  function check(status: string, phase: string) {
    const current = coordinator.getCurrentAttempt(taskId)!;
    assert.equal(current.status, status);
    assert.equal(current.slotPhase, phase);
    assert.equal(db.prepare("SELECT status FROM task_ledger WHERE task_id=?").get(taskId)?.status, status);
  }
  function wait() {
    assert.equal(a.createRequest(request).kind, "created");
    check("waiting_approval", "held");
    assert.equal(db.prepare("SELECT hot_until FROM task_attempt_schedules").get()?.hot_until, 60010);
  }
  const hot = { ...key, binding, path: "hot", nextFence: gateFence!, now: () => 60009 } as const;
  return { store, db, file, slot, a, execution, coordinator, scheduling, bridge, fence, key, request, check, wait, hot };
}

test("worker run reports the same approval through started and clears it on completion", t => {
  const { store: { workerRuns }, fence, a, wait, execution, hot, key } = runtime(t);
  function checkApproval(phase: "pending" | "ready" | "started" | "done") {
    assert.equal(a.get(key.approvalId)?.phase, phase);
    assert.equal(workerRuns.isWaitingApproval(fence), phase !== "done");
    assert.equal(workerRuns.getWaitingApprovalId(fence), phase === "done" ? undefined : key.approvalId);
  }

  wait();
  checkApproval("pending");
  assert.equal(a.resolve(human()).kind, "applied");
  checkApproval("ready");
  assert.ok(execution.claimApprovedExecution(hot).ok);
  checkApproval("started");
  assert.ok(execution.completeApprovedExecution({ ...key, runFence: hot.nextFence, result: { ok: true }, now: () => 60010 }));
  checkApproval("done");
});

test("M5-I10/11 held fence and lease guard creation, hot edited execution and completion", t => {
  const { a, db, request, wait, check, execution, hot, key, coordinator } = runtime(t);
  assert.throws(() => new SqliteApprovalStore(db, { hotGraceMs: 0 }));
  assert.equal(a.createRequest({ ...request, runFence: id(0) }).kind, "unavailable");
  assert.equal(a.createRequest({ ...request, now: () => 100010 }).kind, "unavailable");
  check("running", "held");
  wait();
  assert.equal(a.resolve({ ...human(), decision: "edit_args", editedArgs: { file: "safe" } }).kind, "applied");
  assert.equal(execution.claimApprovedExecution({ ...hot, path: "cold" }).ok, false);
  const claim = execution.claimApprovedExecution(hot);
  assert.ok(claim.ok);
  assert.deepEqual(claim.effectiveArgs, { file: "safe" });
  check("running", "held");
  assert.equal(coordinator.getCurrentAttempt(key.taskId)?.turnNo, 1);
  const complete = { ...key, runFence: hot.nextFence, result: { ok: true } };
  assert.equal(execution.completeApprovedExecution({ ...complete, now: () => 100010 }), false);
  assert.ok(execution.completeApprovedExecution({ ...complete, now: () => 60010 }));
  assert.equal(execution.claimApprovedExecution(hot).ok, false);
});

for (const readyFirst of [true, false]) {
  test("M5-I10 cold park preserves applying through restart, ready before stop = " + readyFirst, t => {
    const { db, store, scheduling, bridge, a, execution, hot, key, wait, check, fence, coordinator } = runtime(t);
    const binding = { fence, turnNo: 1, approvalRunFence: hot.nextFence };
    store.ingressInbox.enqueue({ sourceEventId: "guide", category: "prompt", payload: {},
      laneKey: "lane", priority: "normal", createdAt: 10 });
    bridge.append({ cardId: "task", revision: coordinator.getCard("task")!.revision },
      { kind: "inspection", originSeq: 1, sourceEventId: "guide",
        wake: { wakeId: "w", triggerId: "t", eventSummary: "guide", suggestedGoal: "fix", createdAt: 10 } });
    const claim = store.cardInbox.claimNextFenced(binding, "pi", 10, 100);
    assert.ok(claim.kind === "claimed");
    assert.ok(store.cardInbox.beginApplyFenced(binding, "pi", claim.token, 10));
    const identity = { binding, now: () => 10, toolCallId: "read", fingerprint: toolCallFingerprint("read", {}), nowMs: 10 };
    assert.equal(store.workerRuns.verifyAndRecordToolCall(identity), "claimed");
    wait();
    assert.equal(store.workerRuns.getWaitingApprovalId(fence), key.approvalId);
    assert.equal(scheduling.verifyAndRepairOnStartup(200).revokedClaimAttempts, 0);
    assert.equal(store.cardInbox.get(claim.token.cardSeq)?.status, "claimed");
    assert.equal(db.prepare("SELECT applying_at FROM card_inbox").get()?.applying_at, 10);
    const now = () => readyFirst ? 60010 : 100011;
    if (readyFirst) assert.equal(a.resolve(human()).kind, "applied");
    assert.equal(execution.claimApprovedExecution({ ...hot, now }).ok, false);
    const release = { ...key, expectedFence: hot.nextFence };
    assert.equal(execution.releaseHotGrace({ ...release, now: hot.now }), false);
    if (readyFirst) assert.ok(execution.releaseHotGrace({ ...release, now }));
    else {
      // Grace elapsed before the lease, but startup repair sees both overdue.
      assert.equal(scheduling.verifyAndRepairOnStartup(now).revokedClaimAttempts, 0);
      assert.equal(db.prepare("SELECT applying_at FROM card_inbox").get()?.applying_at, 10);
      assert.equal(scheduling.sweepExpiredLeasesAndHot(now).length, 1);
    }
    check("waiting_approval", "draining");
    assert.equal(execution.enqueueColdResume({ ...key, now }).kind, "skipped");
    const run = store.workerRuns.get(key.attemptId, 1)!;
    assert.equal(run.stopReason, "approval_park");
    assert.equal(run.parkedCardSeq, claim.token.cardSeq);
    assert.equal(run.parkedClaimEpoch, claim.token.claimEpoch);
    const stopped = scheduling.confirmStopped(fence, now, { cardInbox: new SqliteCoordinatorCardInboxTx(db) });
    assert.ok(stopped.ok && stopped.recoveryMode === "resume_approval");
    assert.equal(stopped.requeued, readyFirst);
    check(readyFirst ? "queued" : "waiting_approval", "free");
    assert.equal(scheduling.verifyAndRepairOnStartup(now).revokedClaimAttempts, 0);
    if (!readyFirst) assert.equal(a.resolve(human(id(1), now())).kind, "applied");
    assert.equal(execution.enqueueColdResume({ ...key, now }).kind, "queued");
    check("queued", "free");
    db.exec("DELETE FROM task_queue");
    assert.equal(scheduling.verifyAndRepairOnStartup(now).repairedQueueCount, 1);
    assert.equal(db.prepare("SELECT priority FROM task_queue").get()?.priority, 1);
    assert.equal(db.prepare("SELECT applying_at FROM card_inbox").get()?.applying_at, 10);
    scheduling.heartbeatNode("local", now());
    const next = scheduling.reserveNextSlot(now)!;
    assert.equal(next.fence.runEpoch, 2);
    assert.notEqual(next.gateFence, hot.nextFence);
    const cold = { ...key, binding: { fence: next.fence, approvalRunFence: next.gateFence!, turnNo: 2 }, now, path: "cold", nextFence: next.gateFence! } as const;
    assert.equal(execution.claimApprovedExecution(cold).ok, false);
    assert.ok(scheduling.confirmStarted(next.fence, now).ok);
    assert.equal(execution.claimApprovedExecution({ ...cold, nextFence: hot.nextFence }).ok, false);
    assert.ok(execution.claimApprovedExecution(cold).ok);
    assert.ok(execution.completeApprovedExecution({ ...key, runFence: cold.nextFence, now, result: { ok: true } }));
    assert.deepEqual(store.workerRuns.getActiveRun(next.fence, now)?.parkedClaim, claim.token);
    // The legacy high-risk call has only its approval row. The read has only a command result.
    for (const toolCallId of ["read", "call"]) {
      assert.equal(store.workerRuns.verifyAndRecordToolCall({ ...identity, binding: cold.binding, toolCallId, now,
        fingerprint: toolCallFingerprint("changed", {}) }), "conflict");
    }
    assert.equal(store.workerRuns.verifyAndRecordToolCall({ ...identity, binding: cold.binding, now }), "duplicate");
    assert.equal(store.workerRuns.verifyAndRecordToolCall({ ...identity, binding: cold.binding, toolCallId: "call", now,
      fingerprint: toolCallFingerprint("write", { file: "original" }) }), "consumed");
    check("running", "held");
  });
}

for (const path of ["auto_cancel", "cancel", "uncertain", "crash"]) {
  test("M5-I10 " + path + " closes both projections and fences further execution", t => {
    const { a, execution, hot, key, fence, scheduling, wait, check, store, coordinator, db, slot } = runtime(t);
    wait();
    if (path === "auto_cancel") assert.equal(a.resolve(timeout).kind, "applied");
    else if (path === "cancel") assert.ok(execution.cancelWaitingTask(hot));
    else {
      a.resolve(human());
      assert.ok(execution.claimApprovedExecution(hot).ok);
      assert.throws(() => coordinator.cancelCard({ kind: "cancel", taskId: key.taskId, sourceEventId: "cancel" },
        { cardInbox: new SqliteCoordinatorCardInboxTx(db), nowMs: 60010 }), { code: "unknown_external_action" });
      assert.throws(() => coordinator.supersedeAndRestartCard({ kind: "supersede_and_restart",
        taskId: key.taskId, sourceEventId: "restart", expectedAttemptId: key.attemptId,
        next: { goal: "retry", constraints: [], engine: "pi", preferredNodeId: "local",
          spec: slot.spec, baseOid: slot.baseOid } },
      { cardInbox: new SqliteCoordinatorCardInboxTx(db), nowMs: 60010, newAttemptId: "c".repeat(32) }),
      { code: "unknown_external_action" });
      if (path === "uncertain") assert.ok(execution.markStartedUncertain(hot));
      else assert.ok(scheduling.markDrainingForSessionLost(fence, 60010, "protocol_fault"));
    }
    const cancelled = path === "auto_cancel" || path === "cancel";
    const status = cancelled ? "cancelled" : "failed";
    check(path === "crash" ? "running" : status, "draining");
    assert.equal(execution.getRunBinding(key.taskId)?.runFence, null);
    assert.equal(coordinator.countOccupiedSlots(), 1);
    assert.ok(store.mailbox.listPending().some(e => e.payload.kind === "attempt.stop"));
    const stopped = scheduling.confirmStopped(fence, expiry);
    assert.ok(stopped.ok);
    if (path === "crash") assert.equal(stopped.recoveryMode, "fail_uncertain");
    check(status, "free");
    assert.equal(a.get(key.approvalId)?.phase, cancelled ? "void" : "uncertain");
    assert.equal(execution.claimApprovedExecution(hot).ok, false);
    scheduling.verifyAndRepairOnStartup(expiry);
  });
}

test("waiting worker lease expiry before grace is a crash even on a late sweep", t => {
  const { wait, scheduling, fence, store, check } = runtime(t, 100);
  wait();
  assert.equal(scheduling.sweepExpiredLeasesAndHot(60011).length, 1);
  assert.equal(store.workerRuns.get(fence.attemptId, 1)?.stopReason, "lease_expired");
  const stopped = scheduling.confirmStopped(fence, 60012);
  assert.ok(stopped.ok && stopped.recoveryMode === "replace_attempt");
  check("queued", "free");
});

test("waiting crash replaces the attempt even if recovery requested failure", t => {
  const { wait, scheduling, fence, check, a, key } = runtime(t);
  wait();
  assert.ok(scheduling.markDrainingForSessionLost(fence, 12));
  check("waiting_approval", "draining");
  const result = scheduling.confirmStopped(fence, 13, { recoveryStatus: "failed" });
  assert.ok(result.ok && result.recoveryMode === "replace_attempt");
  assert.notEqual(result.replacementAttemptId, key.attemptId);
  assert.equal(a.get(key.approvalId)?.phase, "void");
  check("queued", "free");
});

for (const elapsed of [9999, 10000]) {
  test("managed hot grace uses persisted deadline at " + elapsed, t => {
    const { db, request, execution, hot, key } = runtime(t);
    const approvals = new SqliteApprovalStore(db, { hotGraceMs: 10000 });
    assert.equal(approvals.createRequest(request).kind, "created");
    assert.equal(approvals.resolve(human()).kind, "applied");
    const now = () => request.nowMs + elapsed;
    assert.equal(execution.claimApprovedExecution({ ...hot, now }).ok, elapsed < 10000);
    assert.equal(execution.releaseHotGrace({ ...key, expectedFence: hot.nextFence, now }), elapsed >= 10000);
  });
}

for (const status of ["waiting_approval", "queued"]) {
  for (const stopReason of ["session_lost", "approval_park"] as const) {
    test("cold enqueue rejects mismatched " + stopReason + " for " + status, t => {
      const { db, execution, store, a, key, request, hot } = runtime(t);
      const previous = { ...key, approvalId: id(2) };
      assert.equal(a.createRequest({ ...request, ...previous, toolCallId: "previous" }).kind, "created");
      assert.equal(a.resolve(human(previous.approvalId)).kind, "applied");
      assert.ok(execution.claimApprovedExecution({ ...hot, ...previous, now: () => 11 }).ok);
      assert.ok(execution.completeApprovedExecution({ ...previous, runFence: hot.nextFence, result: {}, now: () => 11 }));
      assert.equal(a.createRequest({ ...request, now: () => 11 }).kind, "created");
      assert.equal(a.resolve(human()).kind, "applied");
      assert.ok(store.workerRuns.markStopped({ attemptId: key.attemptId, runEpoch: 1, stopReason,
        ...(stopReason === "approval_park" && { parkedApprovalId: id(2) }), nowMs: 12 }));
      // Model a stale free projection without mutating the immutable stop record.
      db.prepare("UPDATE task_attempt_schedules SET slot_phase='free',lease_until=NULL,hot_until=NULL,status=?").run(status);
      db.prepare("UPDATE task_ledger SET run_fence=NULL,status=?").run(status);
      assert.deepEqual(execution.enqueueColdResume({ ...key, now: () => 13 }), { kind: "skipped" });
    });
  }
}

for (const race of ["hot", "cold", "mixed", "expiry"]) {
  test("M5-I11 competing WAL workers: " + race, async t => {
    const { file, a, wait, key, db, hot, scheduling, execution, fence, check, store } = runtime(t);
    assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
    wait();
    assert.equal(a.resolve(human()).kind, "applied");
    let binding = hot.binding;
    let nextFence = hot.nextFence;
    if (race === "cold" || race === "mixed") {
      const now = () => 60010;
      assert.ok(execution.releaseHotGrace({ ...key, expectedFence: nextFence, now }));
      assert.ok(scheduling.confirmStopped(fence, now).ok);
      assert.equal(execution.enqueueColdResume({ ...key, now }).kind, "queued");
      scheduling.heartbeatNode("local", now());
      const next = scheduling.reserveNextSlot(now)!;
      assert.equal(next.fence.runEpoch, 2);
      assert.ok(scheduling.confirmStarted(next.fence, now).ok);
      nextFence = next.gateFence!;
      binding = { fence: next.fence, approvalRunFence: nextFence, turnNo: 2 };
    }
    const shared = new SharedArrayBuffer(8);
    const counters = new Int32Array(shared);
    const code = `
      import { parentPort, workerData } from "node:worker_threads";
      import { HoltStateStore } from "${new URL("./index.js", import.meta.url)}";
      const { file, key, shared, path, nextFence, race, binding } = workerData;
      const store = HoltStateStore.open(file);
      const counters = new Int32Array(shared);
      parentPort.postMessage("ready");
      Atomics.wait(counters, 0, 0);
      const now = () => path === "hot" ? 60009 : 60010;
      const claim = path === "expiry"
        ? { ok: store.approvalExecution.releaseHotGrace({ ...key, expectedFence: nextFence, now }) }
        : store.approvalExecution.claimApprovedExecution({ ...key, binding, now, path, nextFence });
      if (claim.ok && claim.phase === "started") {
        Atomics.add(counters, 1, 1);
        if (race !== "expiry") store.approvalExecution.completeApprovedExecution({ ...key, now, runFence: nextFence, result: { ok: true } });
      }
      store.close();
      parentPort.postMessage(claim.ok);`;
    const workers = [race === "cold" ? "cold" : "hot", race === "mixed" ? "cold" : race].map(path => new Worker(code, {
      eval: true, workerData: { file, shared, key, path, nextFence: path === "hot" ? hot.nextFence : nextFence, race,
        binding: path === "hot" ? hot.binding : binding } }));
    t.after(async () => { await Promise.all(workers.map(w => w.terminate())); });
    await Promise.all(workers.map(w => once(w, "message")));
    const results = workers.map(w => once(w, "message"));
    Atomics.store(counters, 0, 1);
    Atomics.notify(counters, 0);
    const winners = (await Promise.all(results)).flat();
    assert.deepEqual([...winners].sort(), [false, true]);
    if (race === "expiry" && winners[1]) {
      assert.equal(counters[1], 0);
      assert.equal(store.workerRuns.get(key.attemptId, 1)?.stopReason, "approval_park");
      check("waiting_approval", "draining");
    } else {
      assert.equal(counters[1], 1);
      assert.equal(a.get(key.approvalId)?.phase, race === "expiry" ? "started" : "done");
      check("running", "held");
    }
  });
}

test("M5-I12/13 lease expiry drains until confirmed, then replaces exactly once", t => {
  const { execution, key, store, fence, scheduling, check } = runtime(t);
  assert.equal(scheduling.sweepExpiredLeasesAndHot(100010).length, 1);
  assert.equal(store.workerRuns.get(key.attemptId, 1)?.stopReason, "lease_expired");
  assert.equal(execution.getRunBinding(key.taskId)?.runFence, null);
  check("running", "draining");
  const recovered = scheduling.confirmStopped(fence, 100011);
  assert.ok(recovered.ok && recovered.recoveryMode === "replace_attempt");
  check("queued", "free");
  assert.equal(scheduling.confirmStopped(fence, 100012).ok, false);
});

for (const decision of ["reject", "approve"] as const) {
  test("M5-I10 coordinator cancellation voids " + decision + " before execution", t => {
    const { a, execution, key, wait, hot, coordinator, db, check, store } = runtime(t);
    wait();
    assert.equal(a.resolve({ ...human(), decision }).kind, "applied");
    coordinator.cancelCard({ kind: "cancel", taskId: key.taskId, sourceEventId: "cancel" },
      { cardInbox: new SqliteCoordinatorCardInboxTx(db), nowMs: 12 });
    check("cancelled", "draining");
    assert.equal(store.workerRuns.get(key.attemptId, 1)?.stopReason, "cancelled");
    assert.equal(a.get(key.approvalId)?.phase, "void");
    assert.equal(execution.claimApprovedExecution(hot).ok, false);
  });
}

test("M5-I11 worker exits after committing started and recovery refuses re-execution", async t => {
  const { file, wait, a, key, fence, hot, execution, scheduling, check } = runtime(t);
  wait();
  a.resolve(human());
  const worker = new Worker(`
    import { workerData } from "node:worker_threads";
    import { HoltStateStore } from "${new URL("./index.js", import.meta.url)}";
    const { file, key, nextFence, binding } = workerData;
    const store = HoltStateStore.open(file);
    const result = store.approvalExecution.claimApprovedExecution({ ...key, binding, nextFence, path: "hot", now: () => 12 });
    process.exit(result.ok && result.phase === "started" ? 17 : 1);`,
  { eval: true, workerData: { file, key, binding: hot.binding, nextFence: hot.nextFence } });
  assert.deepEqual(await once(worker, "exit"), [17]);
  assert.equal(a.get(key.approvalId)?.phase, "started");
  assert.ok(scheduling.markDrainingForSessionLost(fence, 13));
  const result = scheduling.confirmStopped(fence, 14);
  assert.ok(result.ok && result.recoveryMode === "fail_uncertain");
  check("failed", "free");
  assert.equal(a.get(key.approvalId)?.phase, "uncertain");
  assert.equal(execution.claimApprovedExecution(hot).ok, false);
});

for (const sessionLost of [false, true]) {
  test("late grace release drains a lease-first crash, sessionLost = " + sessionLost, t => {
    const { wait, execution, scheduling, fence, store, check, key, hot, db } = runtime(t, 100);
    wait();
    assert.equal(db.prepare("SELECT lease_until FROM task_attempt_schedules").get()?.lease_until, 110);
    assert.equal(execution.releaseHotGrace({ ...key, expectedFence: hot.nextFence, sessionLost, now: () => 60011 }), false);
    check("waiting_approval", "draining");
    assert.equal(store.workerRuns.get(fence.attemptId, 1)?.stopReason, "lease_expired");
    assert.equal(db.prepare("SELECT run_fence FROM task_ledger").get()?.run_fence, null);
    const stopped = scheduling.confirmStopped(fence, 60012);
    assert.ok(stopped.ok && stopped.recoveryMode === "replace_attempt");
    assert.notEqual(stopped.replacementAttemptId, fence.attemptId);
  });
}

test("managed creation samples the clock under lock and rejects stale turns and legacy fence writers", t => {
  const { db, a, request, execution, key, hot, store } = runtime(t);
  const binding = { ...key, runFence: request.runFence };
  assert.equal(execution.bindRunFence(binding, 11), false);
  assert.equal(execution.rotateRunFence(binding, null, 11), false);
  for (const invalid of [undefined, { ...request.binding, turnNo: 2 },
    { ...request.binding, fence: { ...request.binding.fence, nodeId: "other" } }]) {
    assert.equal(a.createRequest({ ...request, binding: invalid }).kind, "unavailable");
  }
  assert.equal(a.createRequest({ ...request, now() { assert.ok(db.isTransaction); return 100010; } }).kind, "unavailable");
  const identity = { binding: { ...request.binding, turnNo: 2 }, toolCallId: "late",
    fingerprint: "a".repeat(64), now: () => 12 };
  assert.equal(store.workerRuns.verifyAndRecordToolCall(identity), "stale");
  assert.equal(store.workerRuns.verifyAndRecordToolCall({ ...identity, binding: hot.binding }), "claimed");
});

test("M3 cannot overwrite M4 started and legacy active rows veto M4 creation and claim", t => {
  const { db, a, request, execution, coordinator, hot, fence, wait, key } = runtime(t);
  const legacy = () => coordinator.attempts.requestApproval({ fence, turnNo: 1, now: () => 12, actionRef: "write",
    request: { ...fence, approvalId: "legacy", riskLevel: request.riskLevel, proposedAction: "write",
      impactSummary: "repo", requestedAt: 12 } });
  assert.equal(legacy().kind, "rejected");
  const insert = () => db.prepare(`INSERT INTO task_approval_bindings
    VALUES ('legacy',?,'write',1,'ready','{}',NULL,10)`).run(key.attemptId);
  insert();
  assert.equal(a.createRequest(request).kind, "conflict");
  db.exec("DELETE FROM task_approval_bindings");
  wait();
  a.resolve(human());
  insert();
  assert.equal(execution.claimApprovedExecution(hot).ok, false);
  assert.equal(coordinator.attempts.beginExecutingApproval("legacy", fence, 12).ok, false);
  db.exec("DELETE FROM task_approval_bindings");
  assert.ok(execution.claimApprovedExecution(hot).ok);
  assert.equal(legacy().kind, "rejected");
  assert.equal(a.get(key.approvalId)?.phase, "started");
});

test("explicit session loss before grace requires confirmed stop and replaces the waiting attempt", t => {
  const { wait, key, execution, hot, scheduling, fence, store, a, check, coordinator } = runtime(t);
  wait();
  assert.ok(execution.releaseHotGrace({ ...key, expectedFence: hot.nextFence, sessionLost: true, now: () => 12 }));
  check("waiting_approval", "draining");
  assert.equal(store.workerRuns.get(key.attemptId, 1)?.stopReason, "session_lost");
  const result = scheduling.confirmStopped(fence, 13);
  assert.ok(result.ok && result.recoveryMode === "replace_attempt");
  assert.notEqual(coordinator.getCurrentAttempt(key.taskId)?.attemptId, key.attemptId);
  assert.equal(a.get(key.approvalId)?.phase, "void");
});

test("managed attempt refuses legacy close and preserves executing evidence", t => {
  const { db, coordinator, key } = runtime(t);
  db.prepare(`INSERT INTO task_approval_bindings
    VALUES ('legacy',?,'write',1,'executing','{}',NULL,10)`).run(key.attemptId);
  assert.equal(coordinator.attempts.closeApproval("legacy", key.attemptId), false);
  assert.equal(db.prepare("SELECT state FROM task_approval_bindings WHERE approval_id='legacy'").get()?.state, "executing");
});
