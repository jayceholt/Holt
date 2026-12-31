import assert from "node:assert/strict";
import { once } from "node:events";
import { parentPort, workerData, Worker } from "node:worker_threads";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { initDataDir } from "@holt/bootstrap";
import type { AttemptRuntimePort, FencedAttemptReceipt, HookVerdictAction, RunFence } from "@holt/contracts";
import { HoltStateStore, SqliteCoordinatorCardInboxTx } from "@holt/state-store";
import { CoordinatorLifecycle, TaskCoordinator, TaskScheduler } from "./index.js";

const spec = { taskKind: "code", acceptanceCriteria: ["pass"], expectedHorizon: "short",
  prefixManifestRef: "manifest", staticPrefixHash: "a".repeat(64) } as const;
const baseOid = "b".repeat(40);
const decision = { approvalId: "gate", decidedBy: "human", decidedAt: 100, decision: "approve" } as const;
const steer = { kind: "steer", taskId: "A", guidance: "check", sourceEventId: "guide", interruptCurrentTool: false } as const;

function receipt(fence: RunFence, status: "done" | "failed" | "blocked" | "need_approval" = "done", turnNo = 1): FencedAttemptReceipt {
  return { fence, turnNo, receiptId: "result", appliedThrough: 0, receipt: { taskId: "A", nodeId: "local",
    engine: "pi", status, summary: "result", artifactRefs: [], finishedAt: 100 } };
}

async function fixture(t: TestContext, starting = false) {
  const root = mkdtempSync(join(tmpdir(), "holt-lifecycle-"));
  const file = initDataDir(root).paths.dbFile;
  const state = HoltStateStore.open(file);
  const peer = HoltStateStore.open(file);
  t.after(() => {
    peer.close();
    state.close();
    rmSync(root, { recursive: true, force: true });
  });
  const { coordinator: store, db, mailbox } = state;
  const control = { time: 100, online: true, confirmed: true, lost: false, verdict: "allow" as HookVerdictAction };
  const now = () => control.time;
  const policy = { leaseMs: 30, approvalHotMs: 10 };
  const starts: RunFence[] = [];
  const runtime: AttemptRuntimePort = {
    async start({ fence }) { starts.push(fence); },
    async wake() { return control.lost ? "session_lost" : "accepted"; },
    async stop() { return control.confirmed ? "stopped" : "unconfirmed"; },
  };
  const cardInbox = new SqliteCoordinatorCardInboxTx(db);
  const coordinator = new TaskCoordinator({ store, cardInbox, now, policy,
    editGuard: { evaluateEditedArgs(input) {
      assert.equal(input.actionRef, "write");
      assert.deepEqual(input.editedArgs, { a: 1, b: 2 });
      return control.verdict;
    } } });
  const scheduler = new TaskScheduler({ store, now, policy, runtime });
  const lifecycle = new CoordinatorLifecycle({ store, coordinator, scheduler, cardInbox, mailbox, now, policy,
    resolveRuntime: () => control.online ? runtime : undefined });
  store.scheduling.registerNode({ nodeId: "local", label: "local", os: "linux", status: "online",
    engines: ["pi","codex"], tags: [], lastHeartbeatAt: now() });
  store.setLimit({ scopeId: "local", maxSlots: 1, workspaceRefs: ["repo"] });
  const submit = (taskId: string) => coordinator.submit({ kind: "dispatch", sourceEventId: taskId, spec, baseOid,
    dispatch: { taskId, sessionId: "session", nodeId: "local", engine: "pi", workspaceRef: "repo",
      constraints: [], memoryHints: [], goal: "Report", createdAt: now() } });
  await submit("A");
  const { fence } = scheduler.reserveNext()!;
  if (!starting) await lifecycle.replayOutboundMailbox();
  const request = (expiresAt?: number, actionRef = "write") => coordinator.requestApproval({ fence, turnNo: 1, actionRef, expiresAt,
    request: { approvalId: "gate", taskId: "A", nodeId: "local", riskLevel: "L2_EXTERNAL_WRITE",
      proposedAction: "write", impactSummary: "external", requestedAt: now() } });
  const attempt = () => coordinator.listAttempts("A")[0]!;
  return { store, now, policy, cardInbox, file, control, coordinator, scheduler, lifecycle, request, attempt, fence, submit, starts, db, peer, mailbox, runtime };
}

async function raceWriter(t: TestContext, file: string, race: "sweep" | "steer") {
  const worker = new Worker(new URL(import.meta.url), { workerData: { file, race } });
  t.after(async () => { await worker.terminate(); });
  assert.deepEqual(await once(worker, "message"), ["ready"]);
  const result = once(worker, "message");
  worker.postMessage("go");
  return { result };
}

if (parentPort && workerData?.race) {
  const writer = HoltStateStore.open(workerData.file);
  const start = once(parentPort, "message");
  parentPort.postMessage("ready");
  await start;
  let outcome: string;
  try {
    if (workerData.race === "sweep") {
      outcome = String(writer.coordinator.scheduling.sweepExpiredLeasesAndHot(110).length);
    } else {
      writer.coordinator.steerCard(steer, { nowMs: 100, cardInbox: new SqliteCoordinatorCardInboxTx(writer.db) });
      outcome = "accepted";
    }
  } catch (error) {
    if ((error as { code?: string }).code !== "card_terminal") throw error;
    outcome = "terminal";
  } finally {
    writer.close();
  }
  parentPort.postMessage(outcome);
} else {
  test("independent sweep and resolution writers produce one stop and one queue entry", async t => {
    const f = await fixture(t);
    f.request();
    f.control.time = 110;
    const writer = await raceWriter(t, f.file, "sweep");
    await f.coordinator.resolveApproval(decision);
    await writer.result;
    assert.equal(f.mailbox.listPending().filter(e => e.payload.kind === "attempt.stop").length, 1);
    assert.equal(f.db.prepare("SELECT count(*) n FROM task_queue").get()?.n, 1);
    assert.equal(f.attempt().slotPhase, "draining");
    assert.equal(f.scheduler.reserveNext(), undefined);
    await f.lifecycle.tick();
    assert.deepEqual(f.starts, [f.fence, { ...f.fence, runEpoch: 2 }]);
  });

  test("racing steer and settlement serialize without losing accepted input", async t => {
    const f = await fixture(t);
    const writer = await raceWriter(t, f.file, "steer");
    const result = f.coordinator.applyAttemptReceipt(receipt(f.fence));
    const [outcome] = await writer.result;
    assert.equal(result.kind, outcome === "accepted" ? "continue_card_inbox" : "settled");
    assert.equal(f.db.prepare("SELECT count(*) n FROM card_inbox").get()?.n, outcome === "accepted" ? 1 : 0);
  });

  test("hot approval wakes the same writer, advances turn and gates execution once", async t => {
    const f = await fixture(t);
    assert.equal(f.request().kind, "waiting_approval");
    assert.equal(f.coordinator.beginExecutingApproval("gate", f.fence).ok, false);
    await f.coordinator.resolveApproval(decision);
    assert.equal((await f.lifecycle.tick()).replayed.woken, 1);
    assert.deepEqual(f.starts, [f.fence]);
    assert.equal(f.attempt().turnNo, 2);
    assert.deepEqual(f.coordinator.beginExecutingApproval("gate", f.fence), { ok: true, actionRef: "write", decision });
    assert.equal(f.coordinator.beginExecutingApproval("gate", f.fence).ok, false);
    assert.equal(f.coordinator.closeApproval("gate", f.fence.attemptId), true);
    assert.equal(f.coordinator.closeApproval("gate", f.fence.attemptId), false);
  });

  for (const sweepFirst of [true, false]) {
    test("cold resume wins priority without duplicate slots, sweep first = " + sweepFirst, async t => {
      const f = await fixture(t);
      await f.submit("B");
      f.request();
      f.control.time = 110;
      if (sweepFirst) f.peer.coordinator.scheduling.sweepExpiredLeasesAndHot(110);
      await f.coordinator.resolveApproval(decision);
      assert.equal(f.peer.coordinator.scheduling.sweepExpiredLeasesAndHot(110).length, 0);
      assert.equal(f.attempt().slotPhase, "draining");
      assert.equal(f.scheduler.reserveNext(), undefined);
      assert.equal(f.coordinator.getCard("A")?.queuePosition, 1);
      assert.equal(f.coordinator.getCard("B")?.queuePosition, 2);
      await f.lifecycle.tick();
      assert.deepEqual(f.starts, [f.fence, { ...f.fence, runEpoch: 2 }]);
      assert.equal(f.lifecycle.confirmStopped(f.fence).ok, false);
      assert.equal(f.attempt().slotPhase, "held");
      assert.equal(f.lifecycle.heartbeatAttempt(f.fence).ok, false);
    });
  }

  test("edited arguments are guarded and canonically deduplicated across connections", async t => {
    const f = await fixture(t);
    f.request();
    const edit = { ...decision, decision: "edit_args", editedArgs: { a: 1, b: 2 } } as const;
    f.control.verdict = "deny_silent";
    await assert.rejects(f.coordinator.resolveApproval(edit), { code: "approval_denied" });
    f.control.verdict = "allow";
    const first = await f.coordinator.resolveApproval(edit);
    assert.equal(f.attempt().status, "running");
    assert.deepEqual(f.peer.coordinator.attempts.resolveApproval({ ...edit, decidedAt: 200, editedArgs: { b: 2, a: 1 } },
      { now: 200 }), { ...first, mode: "deduplicated", deduplicated: true });
    await assert.rejects(f.coordinator.resolveApproval(decision), { code: "approval_conflict" });
  });

  test("guard can require fresh approval and rejection closes the attempt", async t => {
    const f = await fixture(t);
    f.request();
    f.control.verdict = "require_human_approval";
    const { reapprovalId } = await f.coordinator.resolveApproval({ ...decision, decision: "edit_args", editedArgs: { a: 1, b: 2 } });
    assert.ok(reapprovalId);
    assert.equal(f.coordinator.getApprovalBinding("gate")?.state, "void");
    assert.equal(f.coordinator.getApprovalBinding(reapprovalId)?.state, "pending");
    assert.equal(f.attempt().status, "waiting_approval");
    await f.coordinator.resolveApproval({ ...decision, approvalId: reapprovalId, decision: "reject" });
    assert.equal(f.attempt().status, "cancelled");
    await f.lifecycle.tick();
    assert.equal(f.attempt().slotPhase, "free");
  });

  test("expired, unknown and superseded bindings cannot authorize a run", async t => {
    const f = await fixture(t);
    await assert.rejects(f.coordinator.resolveApproval(decision), { code: "approval_not_found" });
    assert.throws(() => f.request(100), { code: "approval_expired" });
    f.request(101);
    f.control.time = 101;
    await assert.rejects(f.coordinator.resolveApproval(decision), { code: "approval_expired" });
    await f.coordinator.submit({ kind: "supersede_and_restart", sourceEventId: "replace", taskId: "A",
      expectedAttemptId: f.fence.attemptId, next: { goal: "New", constraints: [], engine: "codex",
        preferredNodeId: "local", baseOid, spec } });
    await assert.rejects(f.coordinator.resolveApproval(decision), { code: "approval_conflict" });
  });

  test("heartbeat never moves hot deadline or renews expired slots", async t => {
    const f = await fixture(t);
    f.request();
    f.control.time = 105;
    assert.deepEqual(f.lifecycle.heartbeatAttempt(f.fence), { ok: true, leaseUntil: 135 });
    assert.deepEqual(f.peer.coordinator.scheduling.heartbeatAttempt(f.fence, 105, 1), { ok: true, leaseUntil: 135 });
    assert.equal(f.attempt().hotUntil, 110);
    f.control.time = 110;
    assert.equal(f.lifecycle.heartbeatAttempt(f.fence).ok, false);
    assert.equal(f.attempt().leaseUntil, 135);
  });

  test("old turns cannot settle and concurrent guidance prevents settlement", async t => {
    const f = await fixture(t);
    f.request();
    await f.coordinator.resolveApproval(decision);
    assert.deepEqual(f.coordinator.applyAttemptReceipt(receipt(f.fence)), { kind: "rejected", reason: "stale_fence" });
    const peer = new TaskCoordinator({ store: f.peer.coordinator, cardInbox: new SqliteCoordinatorCardInboxTx(f.peer.db) });
    const guidance = peer.submit(steer);
    assert.deepEqual(f.coordinator.applyAttemptReceipt(receipt(f.fence, "done", 2)), { kind: "continue_card_inbox" });
    await guidance;
    assert.equal(f.attempt().status, "running");
  });

  test("startup retains starting slot and repairs queue before retrying transient start", async t => {
    const f = await fixture(t, true);
    await f.submit("B");
    f.db.exec("DELETE FROM task_queue");
    const start = f.runtime.start;
    f.runtime.start = async () => { throw new Error("transient"); };
    const result = await f.lifecycle.recoverOnStartup();
    assert.deepEqual(result.repaired.starting, [f.fence]);
    assert.equal(result.repaired.repairedQueueCount, 1);
    assert.equal(f.coordinator.getCard("B")?.queuePosition, 1);
    assert.equal(f.attempt().slotPhase, "starting");
    f.runtime.start = start;
    assert.equal((await f.lifecycle.recoverOnStartup()).replayed.started, 1);
    assert.deepEqual(f.starts, [f.fence]);
  });

  test("partition and unconfirmed stop keep expired writer draining", async t => {
    const f = await fixture(t);
    f.control.time = 130;
    assert.equal(f.lifecycle.heartbeatAttempt(f.fence).ok, false);
    f.control.online = false;
    await f.lifecycle.tick();
    f.control.online = true;
    f.control.confirmed = false;
    assert.deepEqual((await f.lifecycle.recoverOnStartup()).repaired.draining, [f.fence]);
    assert.equal(f.attempt().slotPhase, "draining");
    assert.deepEqual(f.starts, [f.fence]);
    assert.ok(f.mailbox.listPending().some(e => e.payload.kind === "attempt.stop"));
  });

  test("crash during external execution fails closed and retains evidence", async t => {
    const f = await fixture(t);
    f.request();
    await f.coordinator.resolveApproval(decision);
    assert.ok(f.coordinator.beginExecutingApproval("gate", f.fence).ok);
    f.control.time = 130;
    await f.lifecycle.recoverOnStartup();
    assert.equal(f.attempt().status, "failed");
    assert.equal(f.coordinator.getApprovalBinding("gate")?.state, "executing");
    assert.deepEqual(f.starts, [f.fence]);
  });

  test("session loss after approval drains then recovers ahead of normal work", async t => {
    const f = await fixture(t);
    await f.submit("B");
    f.request();
    await f.coordinator.resolveApproval(decision);
    f.control.lost = true;
    await f.lifecycle.tick();
    assert.equal(f.attempt().slotPhase, "draining");
    await f.lifecycle.replayOutboundMailbox();
    assert.equal(f.coordinator.getCard("A")?.queuePriority, "approval_resume");
    await f.lifecycle.tick();
    assert.deepEqual(f.starts[1], { ...f.fence, runEpoch: 2 });
  });

  for (const status of ["failed", "blocked"] as const) {
    test(status + " settles as failed and voids unused approvals", async t => {
      const f = await fixture(t);
      assert.throws(() => f.coordinator.applyAttemptReceipt(receipt(f.fence, "need_approval")), /requestApproval/);
      f.request();
      await f.coordinator.resolveApproval(decision);
      assert.equal(f.coordinator.applyAttemptReceipt(receipt(f.fence, status, 2)).kind, "settled");
      assert.equal(f.attempt().status, "failed");
      assert.equal(f.coordinator.getApprovalBinding("gate")?.state, "void");
      assert.equal(f.attempt().slotPhase, "draining");
    });
  }

  test("startup revokes only stranded claims and restores approval queue priority", async t => {
    const f = await fixture(t);
    await f.coordinator.submit(steer);
    f.db.prepare("UPDATE card_inbox SET status='claimed',claim_epoch=1,attempt_id=?,lease_until=200")
      .run(f.fence.attemptId);
    const repair = () => f.peer.coordinator.scheduling.verifyAndRepairOnStartup(f.control.time, {
      cardInbox: new SqliteCoordinatorCardInboxTx(f.peer.db),
    });
    assert.equal(repair().revokedClaimAttempts, 0);
    f.request();
    assert.equal(repair().revokedClaimAttempts, 0);
    assert.equal(f.db.prepare("SELECT status FROM card_inbox").get()?.status, "claimed");
    f.control.time += f.policy.leaseMs;
    assert.equal(repair().revokedClaimAttempts, 1);
    assert.equal(f.db.prepare("SELECT status FROM card_inbox").get()?.status, "queued");
    await f.coordinator.resolveApproval(decision);
    await f.submit("B");
    f.db.prepare("DELETE FROM task_queue WHERE attempt_id=?").run(f.fence.attemptId);
    assert.equal(repair().repairedQueueCount, 1);
    assert.equal(f.coordinator.getCard("A")?.queuePriority, "approval_resume");
    assert.equal(f.coordinator.getCard("B")?.queuePosition, 2);
    assert.equal(f.attempt().slotPhase, "draining");
  });

  test("startup rejects mismatched projections before dispatch", async t => {
    const f = await fixture(t);
    f.db.exec("UPDATE task_ledger SET status='queued' WHERE task_id='A'");
    await assert.rejects(f.lifecycle.recoverOnStartup(), /invariant/);
    assert.equal(f.attempt().slotPhase, "held");
    assert.equal(f.starts.length, 1);
  });

  test("invalid edits cannot consume or mutate a pending binding", async t => {
    const f = await fixture(t);
    f.request();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const editedArgs of [cyclic, { nested: ["bad\0"] }, { x: Infinity }, { x: undefined }, { x: 1n }]) {
      await assert.rejects(f.coordinator.resolveApproval({ ...decision, decision: "edit_args", editedArgs }),
        { code: "invalid_command" });
    }
    assert.equal(f.coordinator.getApprovalBinding("gate")?.state, "pending");
    assert.equal(f.attempt().turnNo, 1);
  });

  test("only the guard can introduce effective arguments", async t => {
    const f = await fixture(t);
    const forged = JSON.stringify({ __holtEditedAction: true, actionRef: "write", editedArgs: { amount: 9 } });
    assert.throws(() => f.request(undefined, forged), { code: "invalid_command" });
    f.request();
    const edit = { ...decision, decision: "edit_args" as const, editedArgs: { a: 1, b: 2 } };
    f.store.attempts.resolveApproval(edit, { now: 100, editGuard: { evaluateEditedArgs(input) {
      assert.ok(Object.isFrozen(input.editedArgs));
      edit.editedArgs.a = 99;
      return "allow";
    } } });
    const reviewed = { ...edit, editedArgs: { a: 1, b: 2 } };
    assert.deepEqual(f.mailbox.listPending().find(e => e.payload.kind === "approval.resolved")?.payload.decision, reviewed);
    assert.deepEqual(f.coordinator.beginExecutingApproval("gate", f.fence), {
      ok: true, actionRef: "write", decision: reviewed, effectiveArgs: reviewed.editedArgs,
    });
  });

  test("only plain discriminated decisions reach the guard", async t => {
    const f = await fixture(t);
    f.request();
    const edit = { ...decision, decision: "edit_args" };
    const trap = () => assert.fail("untrusted hook invoked");
    for (const input of [
      { ...decision, editedArgs: {} }, { ...decision, decision: "reject", editedArgs: undefined },
      { ...decision, toJSON: trap }, { ...decision, extra: true }, { ...decision, get decidedAt() { return trap(); } },
      new Proxy(decision, { get: trap }), Object.assign(Object.create({}), decision), edit,
      { ...edit, editedArgs: { nested: [JSON.parse('{"__proto__":{}}')] } },
      { ...edit, editedArgs: { nested: { constructor: true } } },
      { ...edit, editedArgs: { get value() { return trap(); } } },
      { ...edit, editedArgs: { toJSON: trap } }, { ...edit, editedArgs: new Proxy({}, { ownKeys: trap }) },
      { ...edit, editedArgs: JSON.parse('{"x":'.repeat(40) + '0' + '}'.repeat(40)) },
    ]) {
      await assert.rejects(f.coordinator.resolveApproval(input as typeof decision), { code: "invalid_command" });
    }
    assert.equal(f.coordinator.getApprovalBinding("gate")?.state, "pending");
  });

  test("repeated edits preserve only the latest reviewed snapshot and base action", async t => {
    const f = await fixture(t);
    f.request();
    const attempts = f.peer.coordinator.attempts;
    const edit = { ...decision, decision: "edit_args", editedArgs: { nested: [{ amount: 1 }] } } as const;
    const editGuard = { evaluateEditedArgs: () => "require_human_approval" as const };
    assert.throws(() => attempts.resolveApproval(edit, { now: 100, editGuard, reapprovalId: "gate" }),
      { code: "approval_conflict" });
    assert.throws(() => attempts.resolveApproval(edit, { now: 100, editGuard, reapprovalId: " " }),
      { code: "invalid_command" });
    const first = attempts.resolveApproval(edit, { now: 100, editGuard }).reapprovalId!;
    assert.match(first, /^gate:reapprove:[a-f0-9]{12}$/);
    const editedArgs = { nested: [{ amount: 2 }] };
    const second = attempts.resolveApproval({ ...edit, approvalId: first, editedArgs }, { now: 100,
      editGuard: { evaluateEditedArgs(input) {
        assert.equal(input.actionRef, "write");
        assert.ok(Object.isFrozen(input.editedArgs));
        assert.ok(Object.isFrozen(input.editedArgs.nested));
        editedArgs.nested[0]!.amount = 3;
        return "require_human_approval";
      } } }).reapprovalId!;
    assert.notEqual(first, second);
    const approve = { ...decision, approvalId: second };
    await f.coordinator.resolveApproval(approve);
    assert.deepEqual(f.coordinator.beginExecutingApproval(second, f.fence), {
      ok: true, actionRef: "write", decision: approve, effectiveArgs: { nested: [{ amount: 2 }] },
    });
    assert.throws(() => f.request(), { code: "unknown_external_action" });
  });

  test("concurrent replay cannot stop a start confirmed by a peer", async t => {
    const f = await fixture(t, true);
    let starts = 0, stops = 0;
    f.runtime.start = async () => {
      starts++;
      assert.ok(f.peer.coordinator.scheduling.confirmStarted(f.fence, 100, 1).ok);
      f.control.time = 101;
    };
    f.runtime.stop = async () => { stops++; return "stopped"; };
    await Promise.all([f.lifecycle.replayOutboundMailbox(), f.lifecycle.replayOutboundMailbox()]);
    f.db.exec("UPDATE mailbox_events SET consumed=0");
    await f.lifecycle.replayOutboundMailbox();
    assert.equal(starts, 1);
    assert.equal(stops, 0);
    assert.equal(f.attempt().slotPhase, "held");
    assert.ok(!f.mailbox.listPending().some(e => e.payload.kind === "attempt.start"));
  });

  for (const stale of ["expired", "draining", "superseded", "turn"]) {
    test("discard stale approval wake after " + stale, async t => {
      const f = await fixture(t);
      f.request();
      await f.coordinator.resolveApproval(decision);
      const wake = f.mailbox.listPending().find(e => e.payload.kind === "attempt.wake")!;
      assert.equal(wake.payload.turnNo, 2);
      if (stale === "expired") f.control.time = 130;
      if (stale === "draining") f.store.scheduling.markDrainingForSessionLost(f.fence, 100);
      if (stale === "turn") f.db.exec("UPDATE task_attempt_schedules SET turn_no=3");
      if (stale === "superseded") await f.coordinator.submit({ kind: "supersede_and_restart", sourceEventId: "replace",
        taskId: "A", expectedAttemptId: f.fence.attemptId, next: { goal: "New", constraints: [], engine: "codex",
          preferredNodeId: "local", baseOid, spec } });
      let calls = 0;
      f.runtime.wake = async () => { calls++; return "accepted"; };
      await f.lifecycle.replayOutboundMailbox();
      assert.equal(calls, 0);
      assert.ok(f.mailbox.get(wake.eventId)?.consumed);
    });
  }

  for (const status of ["waiting_approval", "queued"]) {
    test("stop fails closed with executing action while " + status, async t => {
      const f = await fixture(t);
      f.request();
      await f.coordinator.resolveApproval(decision);
      assert.ok(f.coordinator.beginExecutingApproval("gate", f.fence).ok);
      f.store.scheduling.markDrainingForSessionLost(f.fence, 100);
      f.db.prepare("UPDATE task_attempt_schedules SET status=?").run(status);
      f.db.prepare("UPDATE task_ledger SET status=?").run(status);
      if (status === "queued") f.db.prepare("INSERT INTO task_queue(attempt_id,enqueued_at) VALUES (?,100)").run(f.fence.attemptId);
      const result = f.lifecycle.confirmStopped(f.fence);
      assert.ok(result.ok && !result.requeued && result.status === "failed");
      assert.equal(f.attempt().slotPhase, "free");
      assert.equal(f.coordinator.getCard("A")?.status, "failed");
      assert.equal(f.coordinator.getApprovalBinding("gate")?.state, "executing");
      assert.equal(f.db.prepare("SELECT 1 FROM task_queue").get(), undefined);
    });
  }

  test("expired and never-dispatched attempts cannot retain claims", async t => {
    const f = await fixture(t);
    await f.coordinator.submit(steer);
    await f.submit("B");
    await f.coordinator.submit({ ...steer, taskId: "B", sourceEventId: "guide-B" });
    f.db.exec(`UPDATE card_inbox SET status='claimed',claim_epoch=1,lease_until=200,
      attempt_id=(SELECT current_attempt_id FROM task_card_schedules WHERE task_id=card_inbox.card_id)`);
    assert.equal(f.store.scheduling.verifyAndRepairOnStartup(130, { cardInbox: f.cardInbox }).revokedClaimAttempts, 2);
    assert.equal(f.db.prepare("SELECT count(*) n FROM card_inbox WHERE status='queued'").get()?.n, 2);
  });

  for (const failure of ["wake", "stop"]) {
    test("isolate failed " + failure + " and broadcasts while recovering another writer", async t => {
      const f = await fixture(t);
      f.store.setLimit({ scopeId: "*", maxSlots: 2, workspaceRefs: [] });
      f.store.setLimit({ scopeId: "local", maxSlots: 2, workspaceRefs: ["repo"] });
      await f.submit("B");
      const b = (await f.scheduler.dispatchOnce())!.slot.fence;
      await f.lifecycle.replayOutboundMailbox();
      const calls: string[] = [];
      const lifecycle = new CoordinatorLifecycle({ ...f, resolveRuntime: () => f.runtime,
        onBroadcastEvent() { calls.push("broadcast"); throw Error("sink"); } });
      f.runtime.stop = async fence => {
        calls.push(fence.taskId);
        if (fence.taskId === "A") throw Error("stop");
        return "stopped";
      };
      f.runtime.wake = async () => { calls.push("A"); throw Error("wake"); };
      if (failure === "wake") await f.coordinator.submit(steer);
      else f.store.scheduling.markDrainingForSessionLost(f.fence, 100);
      f.mailbox.enqueue({ eventId: "later-A", direction: "outbound", taskId: "A", nodeId: "local",
        payload: { kind: "attempt.stop", fence: f.fence }, createdAt: 101 });
      f.store.scheduling.markDrainingForSessionLost(b, 100);
      const result = failure === "wake" ? await lifecycle.tick() : await lifecycle.recoverOnStartup();
      assert.ok(result.replayed.errors >= 2);
      assert.equal(result.replayed.stopped, 1);
      assert.equal(calls.filter(c => c === "A").length, 1);
      assert.ok(calls.indexOf("B") < calls.indexOf("broadcast"));
      assert.equal(f.mailbox.get("later-A")?.consumed, false);
      assert.equal(result.dispatched[0]?.slot.fence.taskId, "B");
    });
  }

  test("dispatch keeps a failed start pending and continues with independent tasks", async t => {
    const f = await fixture(t);
    f.store.setLimit({ scopeId: "*", maxSlots: 3, workspaceRefs: [] });
    f.store.setLimit({ scopeId: "local", maxSlots: 3, workspaceRefs: ["repo"] });
    await f.submit("B");
    await f.submit("C");
    f.runtime.start = async ({ fence }) => { if (fence.taskId === "B") throw Error("offline"); };
    assert.deepEqual((await f.lifecycle.tick()).dispatched.map(r => r.started), [false, true]);
    assert.equal(f.coordinator.listAttempts("B")[0]?.slotPhase, "starting");
    assert.equal(f.coordinator.listAttempts("C")[0]?.slotPhase, "held");
  });

  test("idempotent confirmStarted protects already-held hot approval waits without stopping", async t => {
    const f = await fixture(t);
    let stopCalls = 0;
    f.runtime.stop = async () => { stopCalls++; return "stopped"; };
    f.request();
    assert.equal(f.attempt().status, "waiting_approval");
    assert.equal(f.attempt().slotPhase, "held");
    const confirmed = f.store.scheduling.confirmStarted(f.fence, f.now, 100);
    assert.equal(confirmed.ok, true);
    assert.equal(stopCalls, 0);
  });

  test("approval_resolved wake without numeric turnNo is rejected and never wakes runtime", async t => {
    const f = await fixture(t);
    let wakeCalls = 0;
    f.runtime.wake = async () => { wakeCalls++; return "accepted"; };
    f.mailbox.enqueue({
      eventId: "bad-wake-no-turn",
      direction: "outbound",
      taskId: "A",
      nodeId: "local",
      payload: { kind: "attempt.wake", fence: f.fence, reason: "approval_resolved" },
      createdAt: 100,
    });
    await f.lifecycle.replayOutboundMailbox();
    assert.equal(wakeCalls, 0);
    assert.equal(f.mailbox.get("bad-wake-no-turn")?.consumed, true);
  });

  test("malformed control event missing fence does not abort independent recovery", async t => {
    const f = await fixture(t);
    f.mailbox.enqueue({
      eventId: "000-malformed-control",
      direction: "outbound",
      taskId: "A",
      nodeId: "local",
      payload: { kind: "attempt.stop" },
      createdAt: 1,
    });
    f.store.scheduling.markDrainingForSessionLost(f.fence, 100);
    const replayed = await f.lifecycle.replayOutboundMailbox();
    assert.ok(replayed.errors >= 1);
    assert.equal(replayed.stopped, 1);
    assert.equal(f.attempt().slotPhase, "free");
    assert.equal(f.mailbox.get("000-malformed-control")?.consumed, false);
  });

  test("reject and edit_args cannot mutate an attempt while an executing approval exists", async t => {
    const f = await fixture(t);
    f.request();
    await f.coordinator.resolveApproval(decision);
    assert.equal(f.coordinator.beginExecutingApproval("gate", f.fence).ok, true);
    // Simulate a recovered mixed state with a pending approval alongside the executing evidence
    f.db.prepare("DROP INDEX idx_attempt_open_approval").run();
    f.db.prepare("UPDATE task_attempt_schedules SET status='waiting_approval',hot_until=200 WHERE attempt_id=?")
      .run(f.fence.attemptId);
    f.db.prepare("UPDATE task_ledger SET status='waiting_approval' WHERE task_id='A'").run();
    f.db.prepare(`INSERT INTO task_approval_bindings(approval_id,attempt_id,action_ref,requested_turn,state,created_at)
      VALUES ('gate2',?,'write2',2,'pending',100)`).run(f.fence.attemptId);
    await assert.rejects(f.coordinator.resolveApproval({ ...decision, decision: "reject", approvalId: "gate2" }),
      { code: "unknown_external_action" });
    await assert.rejects(f.coordinator.resolveApproval({ ...decision, decision: "edit_args", approvalId: "gate2", editedArgs: { a: 1, b: 2 } }),
      { code: "unknown_external_action" });
    assert.equal(f.attempt().status, "waiting_approval");
  });
}

test("queue repair does not implicitly replay or dispatch", async t => {
  const f = await fixture(t, true);
  assert.equal(f.lifecycle.repairQueuesAndClaims().starting.length, 1);
  assert.equal(f.starts.length, 0);
  assert.equal((await f.lifecycle.replayOutboundMailbox()).started, 1);
  assert.equal((await f.lifecycle.replayOutboundMailbox()).started, 0);
});
