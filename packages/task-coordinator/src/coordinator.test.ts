import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { initDataDir } from "@holt/bootstrap";
import type { ArtifactUri, CoordinatorCommand, FencedAttemptReceipt, TaskId } from "@holt/contracts";
import { immediate, HoltStateStore, SqliteCoordinatorCardInboxTx, computeCommandRequestHash } from "@holt/state-store";
import { TaskCoordinator } from "./index.js";

const taskId = "task";
const spec = { taskKind: "code", acceptanceCriteria: ["pass"], expectedHorizon: "short",
  prefixManifestRef: "manifest", staticPrefixHash: "a".repeat(64) } as const;
const dispatch = {
  kind: "dispatch", sourceEventId: "dispatch", spec, baseOid: "b".repeat(40),
  dispatch: { taskId, sessionId: "session", nodeId: "local", engine: "pi", workspaceRef: "repo",
    constraints: [], memoryHints: [], goal: "Report", createdAt: 1 },
} satisfies CoordinatorCommand;
const steer = { kind: "steer", sourceEventId: "steer", taskId, guidance: "Focus", interruptCurrentTool: true } as const;
const cancel = { kind: "cancel", sourceEventId: "cancel", taskId } as const;

function restart(expectedAttemptId: string) {
  return { kind: "supersede_and_restart", sourceEventId: "restart", taskId, expectedAttemptId,
    next: { goal: "New", constraints: ["stay"], engine: "codex", preferredNodeId: "remote",
      baseOid: "c".repeat(40), spec: { ...spec, prefixManifestRef: "new" } } } as const;
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "holt-command-"));
  const store = HoltStateStore.open(initDataDir(root).paths.dbFile);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const { db } = store;
  assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
  assert.equal(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys, 1);
  const cardInbox = new SqliteCoordinatorCardInboxTx(db);
  const coordinator = new TaskCoordinator({ store: store.coordinator, cardInbox, now: () => 10 });
  const events = (kind: string) => store.mailbox.listPending("outbound").filter(e => e.payload.kind === kind);
  return { db, store, coordinator, cardInbox, events };
}

async function running(t: TestContext) {
  const f = fixture(t);
  const { attemptId } = await f.coordinator.submit(dispatch);
  f.db.exec(`DELETE FROM task_queue;
    UPDATE task_attempt_schedules SET status='running',node_id='local',slot_phase='held',
      lease_until=20,run_epoch=1,turn_no=1;
    UPDATE task_ledger SET status='running'; UPDATE task_attempts SET phase='ready'`);
  const ref: ArtifactUri = `artifact://local/task/attempts/${attemptId}/output`;
  const done: FencedAttemptReceipt = {
    fence: { taskId, attemptId, nodeId: "local", runEpoch: 1 }, receiptId: "done", turnNo: 1, appliedThrough: 0,
    receipt: { taskId, nodeId: "local", engine: "pi", status: "done", summary: "OK", artifactRefs: [ref], finishedAt: 9 },
  };
  return { ...f, done, attemptId, ref };
}

test("dispatch hashes nested fields deterministically and replays once", async t => {
  const { coordinator, db, events } = fixture(t);
  const result = await coordinator.submit(dispatch);
  const reordered = { ...dispatch, spec: { prefixManifestRef: spec.prefixManifestRef, taskKind: spec.taskKind,
    staticPrefixHash: spec.staticPrefixHash, acceptanceCriteria: spec.acceptanceCriteria, expectedHorizon: spec.expectedHorizon } };
  assert.equal(computeCommandRequestHash(reordered), computeCommandRequestHash(dispatch));
  assert.deepEqual(await coordinator.submit(reordered), { ...result, deduplicated: true });
  await assert.rejects(coordinator.submit({ ...dispatch, baseOid: "d".repeat(40) }), { code: "idempotency_conflict" });
  assert.equal(db.prepare("SELECT count(*) n FROM task_cards").get()?.n, 1);
  assert.equal(coordinator.listAttempts(taskId).length, 1);
  assert.equal(events("task.updated").length, 1);
  assert.equal(events("task.updated")[0]?.payload.queuePosition, 1);
  assert.equal(coordinator.getCard(taskId)?.revision, 1);
});

test("commit before ack survives replay with incremented attempts, stale claims cannot create results", async t => {
  const { coordinator, db } = fixture(t);
  db.exec(`INSERT INTO ingress_inbox(source_event_id,lane_key,priority,category,payload_json,status,attempts,created_at,updated_at)
    VALUES ('dispatch','a','normal','prompt','{}','processing',1,1,1),('steer','b','normal','prompt','{}','processing',2,1,1)`);
  const command = { ...dispatch, ingressFence: { sourceEventId: "dispatch", inboxSeq: 1, expectedAttempts: 1 } };
  const result = await coordinator.submit(command);
  db.exec("UPDATE ingress_inbox SET attempts=2 WHERE inbox_seq=1");
  // Replayed after reclaim with expectedAttempts incremented from 1 -> 2 must deduplicate cleanly.
  const replayed = { ...dispatch, ingressFence: { sourceEventId: "dispatch", inboxSeq: 1, expectedAttempts: 2 } };
  assert.deepEqual(await coordinator.submit(replayed), { ...result, deduplicated: true });
  assert.equal(coordinator.listAttempts(taskId).length, 1);
  const stale = { ...steer, ingressFence: { sourceEventId: "steer", inboxSeq: 2, expectedAttempts: 1 } };
  await assert.rejects(coordinator.submit(stale), { code: "stale_ingress_claim" });
  db.exec("UPDATE ingress_inbox SET attempts=1,status='done'");
  await assert.rejects(coordinator.submit(stale), { code: "stale_ingress_claim" });
  assert.equal(db.prepare("SELECT 1 FROM card_inbox").get(), undefined);
});

for (const status of ["queued", "waiting_approval"] as const) {
  test(status + " accepts durable guidance without a wake", async t => {
    const { coordinator, db, events } = fixture(t);
    await coordinator.submit(dispatch);
    if (status === "waiting_approval") db.exec(`DELETE FROM task_queue;
      UPDATE task_attempt_schedules SET status='waiting_approval',node_id='local',slot_phase='held',
        lease_until=20,hot_until=15,run_epoch=1; UPDATE task_ledger SET status='waiting_approval'`);
    await coordinator.submit(steer);
    assert.equal((await coordinator.submit(steer)).deduplicated, true);
    assert.deepEqual(db.prepare("SELECT guidance FROM card_inbox WHERE status='queued'").all().map(r => r.guidance), ["Focus"]);
    assert.equal(events("attempt.wake").length, 0);
  });
}

test("held run wakes once and cannot settle over pending or unseen acted guidance", async t => {
  const { coordinator, events, done, db, attemptId } = await running(t);
  assert.equal((await coordinator.submit(steer)).attemptId, attemptId);
  await coordinator.submit(steer);
  assert.equal(coordinator.listAttempts(taskId).length, 1);
  assert.deepEqual(events("attempt.wake").map(e => e.payload), [
    { kind: "attempt.wake", fence: done.fence, reason: "card_inbox" },
  ]);
  assert.equal(coordinator.applyCompletionReceipt(done).kind, "continue_card_inbox");
  db.prepare(`UPDATE card_inbox SET status='acted',attempt_id=?,claim_epoch=1,applying_at=10,receipt_id='r'`).run(attemptId);
  assert.equal(coordinator.applyCompletionReceipt(done).kind, "continue_card_inbox");
  assert.equal(coordinator.applyCompletionReceipt({ ...done, appliedThrough: 1 }).kind, "settled");
});

test("restart wins before completion", async t => {
  const { coordinator, done, attemptId } = await running(t);
  const next = await coordinator.submit(restart(attemptId));
  assert.deepEqual(coordinator.applyCompletionReceipt(done), { kind: "rejected", reason: "stale_fence" });
  assert.equal(coordinator.getCard(taskId)?.currentAttemptId, next.attemptId);
  assert.equal(coordinator.getCard(taskId)?.status, "queued");
});

test("completion wins before restart and projects results once", async t => {
  const { coordinator, done, attemptId, events, ref, db } = await running(t);
  assert.deepEqual(coordinator.applyCompletionReceipt(done), { kind: "settled", taskId, attemptId, revision: 2 });
  await assert.rejects(coordinator.submit(restart(attemptId)), { code: "card_terminal" });
  assert.equal(coordinator.applyCompletionReceipt(done).kind, "rejected");
  assert.deepEqual(coordinator.getCard(taskId)?.artifactRefs, [ref]);
  assert.equal(db.prepare("SELECT phase FROM task_attempts").get()?.phase, "closed");
  assert.equal(events("attempt.stop").length, 1);
  assert.equal(events("task.updated").length, 2);
});

test("epoch, turn, engine and lease fence precede inbox settlement", async t => {
  const { coordinator, done, db } = await running(t);
  await coordinator.submit(steer);
  for (const receipt of [{ ...done, turnNo: 2 }, { ...done, fence: { ...done.fence, runEpoch: 2 } },
    { ...done, receipt: { ...done.receipt, engine: "agy" as const } }]) {
    assert.equal(coordinator.applyCompletionReceipt(receipt).kind, "rejected");
  }
  db.exec("UPDATE task_attempt_schedules SET lease_until=10");
  assert.equal(coordinator.applyCompletionReceipt(done).kind, "rejected");
  assert.equal(coordinator.getCard(taskId)?.status, "running");
});

test("restart preserves historical artifacts, voids approval, releases guidance and projects live routes", async t => {
  const { coordinator, attemptId, db, events, ref } = await running(t);
  await coordinator.submit(steer);
  db.prepare("UPDATE card_inbox SET status='claimed',claim_epoch=1,attempt_id=?,lease_until=20").run(attemptId);
  db.prepare("UPDATE task_attempt_schedules SET artifact_refs_json=?").run(JSON.stringify([ref]));
  db.prepare("UPDATE task_ledger SET artifact_refs_json=?,summary='old'").run(JSON.stringify([ref]));
  db.prepare("INSERT INTO task_approval_bindings VALUES ('a',?,'action',1,'pending',NULL,NULL,1)").run(attemptId);
  db.exec(`INSERT INTO route_entries VALUES
    ('cli:dm:r','sticky_dm','cli','session','worker_task','local','pi','task',10,1),
    ('cli:dm:x','sticky_dm','cli','session','worker_task','local','pi','task',9,1)`);
  const result = await coordinator.submit(restart(attemptId));
  assert.equal(result.revision, 2);
  assert.deepEqual(coordinator.listAttemptArtifacts(taskId), [
    { attemptId, attemptNo: 1, artifactRefs: [ref], status: "superseded", superseded: true, isCurrent: false },
    { attemptId: result.attemptId, attemptNo: 2, artifactRefs: [], status: "queued", superseded: false, isCurrent: true },
  ]);
  assert.deepEqual(coordinator.getCard(taskId)?.artifactRefs, []);
  assert.equal(coordinator.getCard(taskId)?.summary, undefined);
  assert.equal(db.prepare("SELECT state FROM task_approval_bindings").get()?.state, "void");
  assert.equal(db.prepare("SELECT status FROM card_inbox WHERE claim_epoch=0 AND attempt_id IS NULL").get()?.status, "queued");
  assert.equal(events("attempt.stop")[0]?.eventId, JSON.stringify(["attempt.stop", attemptId, 1]));
  assert.deepEqual(db.prepare("SELECT node_id,engine,sticky_until FROM route_entries ORDER BY route_key").all()
    .map(row => Object.values(row)), [["remote", "codex", 10], ["local", "pi", 9]]);
});

test("executing actions block restart and cancel, replay precedes expected attempt check", async t => {
  const { coordinator, db } = fixture(t);
  const { attemptId } = await coordinator.submit(dispatch);
  const command = restart(attemptId);
  db.prepare("INSERT INTO task_approval_bindings VALUES ('a',?,'action',1,'executing','{}',NULL,1)").run(attemptId);
  await assert.rejects(coordinator.submit(command), { code: "unknown_external_action", isBusinessRejection: false });
  await assert.rejects(coordinator.submit(cancel), { code: "unknown_external_action", isBusinessRejection: false });
  db.exec("UPDATE task_approval_bindings SET state='closed'");
  const result = await coordinator.submit(command);
  assert.deepEqual(await coordinator.submit(command), { ...result, deduplicated: true });
  await assert.rejects(coordinator.submit({ ...command, sourceEventId: "again" }), { code: "attempt_mismatch" });
  assert.equal(coordinator.listAttempts(taskId).length, 2);
});

test("late failure rolls back ingress, guidance, wake and command result", async t => {
  const { coordinator, db, events } = await running(t);
  db.exec(`CREATE TRIGGER fail_result AFTER INSERT ON task_command_results BEGIN SELECT RAISE(ABORT,'injected'); END`);
  await assert.rejects(coordinator.submit(steer), /injected/);
  assert.equal(db.prepare("SELECT 1 FROM task_command_results WHERE source_event_id='steer'").get(), undefined);
  assert.equal(db.prepare("SELECT 1 FROM card_inbox").get(), undefined);
  assert.equal(db.prepare("SELECT 1 FROM ingress_inbox").get(), undefined);
  assert.equal(events("attempt.wake").length, 0);
  assert.equal(coordinator.getCard(taskId)?.revision, 1);
});

test("cancellation advances queued sibling once and replays without another bump", async t => {
  const { coordinator, events } = fixture(t);
  await coordinator.submit(dispatch);
  await coordinator.submit({ ...dispatch, sourceEventId: "two", dispatch: { ...dispatch.dispatch, taskId: "two" } });
  assert.equal(coordinator.getCard("two")?.queuePosition, 2);
  await coordinator.submit(cancel);
  assert.equal((await coordinator.submit(cancel)).deduplicated, true);
  assert.equal(coordinator.getCard(taskId)?.status, "cancelled");
  assert.equal(coordinator.getCard("two")?.revision, 2);
  assert.equal(coordinator.getCard("two")?.queuePosition, 1);
  assert.equal(events("task.updated").length, 4);
});

test("aged normal tickets regain FIFO order against approval resumes", async t => {
  const { coordinator, store, db } = fixture(t);
  await coordinator.submit(dispatch);
  await coordinator.submit({ ...dispatch, sourceEventId: "two", dispatch: { ...dispatch.dispatch, taskId: "two" } });
  db.exec("UPDATE task_queue SET priority=1,enqueued_at=15 WHERE ticket=2");
  const rank = (now: number) => immediate(db, () => store.coordinator.attempts.recomputeQueuePositions(now, 10));
  assert.equal(rank(19).length, 2);
  assert.equal(coordinator.getCard(taskId)?.queuePosition, 2);
  assert.equal(rank(20).length, 2);
  assert.equal(coordinator.getCard(taskId)?.queuePosition, 1);
  assert.equal(rank(20).length, 0);
  assert.equal(coordinator.getCard(taskId)?.revision, 3);
});

test("cancelling or restarting during application abandons old claim without requeuing or stranding replacement", async t => {
  const { coordinator, db, events, attemptId } = await running(t);
  await coordinator.submit(steer);
  db.prepare("UPDATE card_inbox SET status='claimed',claim_epoch=1,attempt_id=?,applying_at=10").run(attemptId);
  const next = await coordinator.submit(restart(attemptId));
  assert.equal(coordinator.listAttempts(taskId)[0]?.slotPhase, "draining");
  assert.equal(events("attempt.stop").length, 1);
  // Old applying claim is abandoned (never re-queued) and does not block replacement attempt settlement.
  const inboxRow = db.prepare("SELECT status,withdraw_reason,attempt_id FROM card_inbox").get();
  assert.deepEqual({ ...inboxRow }, { status: "withdrawn", withdraw_reason: "abandoned", attempt_id: attemptId });
  db.exec(`UPDATE task_attempt_schedules SET slot_phase='free' WHERE attempt_id='${attemptId}';
    DELETE FROM task_queue;
    UPDATE task_attempt_schedules SET status='running',node_id='local',slot_phase='held',
      lease_until=20,run_epoch=1,turn_no=1 WHERE attempt_id='${next.attemptId}';
    UPDATE task_ledger SET status='running';
    UPDATE task_attempts SET phase='ready' WHERE attempt_id='${next.attemptId}'`);
  const nextDone: FencedAttemptReceipt = {
    fence: { taskId, attemptId: next.attemptId, nodeId: "local", runEpoch: 1 },
    receiptId: "done-next", turnNo: 1, appliedThrough: 0,
    receipt: { taskId, nodeId: "local", engine: "codex", status: "done", summary: "OK2", artifactRefs: [], finishedAt: 10 },
  };
  assert.equal(coordinator.applyCompletionReceipt(nextDone).kind, "settled");
});

test("unregistered cardInbox wrapper fails closed and completion samples clock inside write lock", async t => {
  const { store, db, done } = await running(t);
  const foreignRoot = mkdtempSync(join(tmpdir(), "holt-foreign-"));
  const foreignStore = HoltStateStore.open(initDataDir(foreignRoot).paths.dbFile);
  t.after(() => {
    foreignStore.close();
    rmSync(foreignRoot, { recursive: true, force: true });
  });
  const foreignInbox = new SqliteCoordinatorCardInboxTx(foreignStore.db);
  const unregisteredWrapper = {
    appendOnce: (input: Parameters<typeof foreignInbox.appendOnce>[0]) => foreignInbox.appendOnce(input),
    revokeClaims: (f: Parameters<typeof foreignInbox.revokeClaims>[0]) => foreignInbox.revokeClaims(f),
    canSettle: (f: Parameters<typeof foreignInbox.canSettle>[0], turn: number, through: number) =>
      foreignInbox.canSettle(f, turn, through),
    hasPending: (id: TaskId) => foreignInbox.hasPending(id),
  };
  const unsafeCoord = new TaskCoordinator({ store: store.coordinator, cardInbox: unregisteredWrapper, now: () => 10 });
  await assert.rejects(unsafeCoord.submit(steer), /registered on the coordinator SQLite connection/);
  assert.equal(db.prepare("SELECT 1 FROM card_inbox").get(), undefined);
  assert.equal(foreignStore.db.prepare("SELECT 1 FROM card_inbox").get(), undefined);

  // Clock sampled inside BEGIN IMMEDIATE rejects a lease that expired by the time lock is acquired.
  let clockValue = 10;
  const liveClockCoord = new TaskCoordinator({
    store: store.coordinator, cardInbox: new SqliteCoordinatorCardInboxTx(db), now: () => clockValue,
  });
  clockValue = 25; // lease_until is 20
  assert.deepEqual(liveClockCoord.applyCompletionReceipt(done), { kind: "rejected", reason: "stale_fence" });
});
