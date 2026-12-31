import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Worker } from "node:worker_threads";
import { initDataDir } from "@holt/bootstrap";
import { workerReceiptId, type WorkerReceiptEnvelope } from "@holt/contracts";
import {
  canonicalReceiptJson, hashWorkerReceiptEnvelope, HoltStateStore, SqliteCoordinatorCardInboxTx,
  WorkerReceiptConflictError, WorkerReceiptSettlementError,
} from "./index.js";

const attemptId = "a".repeat(32);


function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "holt-receipt-"));
  const file = initDataDir(root).paths.dbFile;
  const store = HoltStateStore.open(file);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const { db, coordinator, workerRuns, workerReceipts: receipts } = store;
  const { scheduling, attempts } = coordinator;
  scheduling.registerNode({ nodeId: "local", label: "Local", os: "linux", status: "online",
    lastHeartbeatAt: 10, engines: ["pi"], tags: [] });
  coordinator.setLimit({ scopeId: "local", maxSlots: 2, workspaceRefs: ["repo"] });
  coordinator.dispatchCard({
    kind: "dispatch", sourceEventId: "dispatch", baseOid: "b".repeat(40),
    dispatch: { taskId: "task", sessionId: "session", nodeId: "local", engine: "pi", goal: "Test",
      workspaceRef: "repo", constraints: [], memoryHints: [], createdAt: 1 },
    spec: { taskKind: "code", acceptanceCriteria: ["pass"], expectedHorizon: "short",
      prefixManifestRef: "manifest", staticPrefixHash: "a".repeat(64) },
  }, { attemptId, nowMs: 1 });
  const { fence } = scheduling.reserveNextSlot(10)!;
  assert.ok(scheduling.confirmStarted(fence, 11).ok);
  const run = workerRuns.recordRun({ ...fence, nowMs: 11 });
  db.prepare("UPDATE task_ledger SET active_attempt_id=?,run_fence=?").run(attemptId, run.gateFence);
  function envelope(turnNo = 1, phase: WorkerReceiptEnvelope["phase"] = "done"): WorkerReceiptEnvelope {
    return { version: 1, kind: "worker.receipt", receiptId: workerReceiptId(fence, turnNo), fence,
      turnNo, engine: "pi", phase, summary: "Built", artifactRefs: [`artifact://local/task/attempts/${attemptId}/output`],
      tokenUsage: { inputTokens: 2, outputTokens: 1, cacheReadTokens: 0 }, appliedClaim: null, finishedAt: 12 };
  }
  const eventId = envelope().receiptId;
  const cardInbox = new SqliteCoordinatorCardInboxTx(db);
  const settle = { eventId, attempts, cardInbox, artifactStatus: "verified", now: 15 } as const;
  function claim(input: Parameters<typeof receipts.claimReportGeneration>[0]) {
    const result = receipts.claimReportGeneration(input);
    assert.ok(result.claimed);
    return result.leaseToken;
  }
  return { store, db, file, fence, receipts, eventId, envelope, settle, run, claim };
}

test("canonical replay, conflicting payload, orphan and failed A1 insert", t => {
  const { store, db, receipts, envelope, eventId } = fixture(t);
  const e = envelope();
  const reordered = { ...e, tokenUsage: { cacheReadTokens: 0, outputTokens: 1, inputTokens: 2 } };
  assert.equal(hashWorkerReceiptEnvelope(e), hashWorkerReceiptEnvelope(reordered));
  const result = receipts.persistReceipt(e, () => {
    assert.ok(db.isTransaction);
    return 12;
  });
  assert.equal(result.kind, "persisted");
  assert.match(result.payloadHash, /^[a-f0-9]{64}$/);
  assert.deepEqual(receipts.persistReceipt(reordered, 14), { ...result, kind: "duplicate" });
  assert.throws(() => receipts.persistReceipt({ ...e, summary: "changed" }, 14), WorkerReceiptConflictError);
  assert.equal(store.mailbox.ack(eventId), false);
  assert.equal(db.prepare("SELECT consumed FROM mailbox_events WHERE event_id=?").get(eventId)?.consumed, 0);
  const orphan = envelope(2);
  db.prepare("INSERT INTO mailbox_events VALUES (?,'inbound','task','local','{}',0,1)").run(orphan.receiptId);
  assert.throws(() => receipts.persistReceipt(orphan, 15), WorkerReceiptConflictError);
  assert.equal(store.mailbox.ack(orphan.receiptId), false);
  assert.equal(receipts.get(orphan.receiptId), undefined);
  const fence = { ...e.fence, runEpoch: 2 };
  const missing = workerReceiptId(fence, 1);
  assert.throws(() => receipts.persistReceipt({ ...e, fence, receiptId: missing }, 15), /FOREIGN KEY/);
  assert.equal(db.prepare("SELECT 1 FROM mailbox_events WHERE event_id=?").get(missing), undefined);
  assert.equal(receipts.listPendingReceived(5).length, 1);
});

async function race(t: TestContext, file: string, eventId: string, operation: "settle" | "claim") {
  const code = `
    import { parentPort, workerData } from "node:worker_threads";
    import { HoltStateStore, SqliteCoordinatorCardInboxTx } from "${new URL("./index.js", import.meta.url)}";
    const { file, eventId, operation } = workerData;
    const store = HoltStateStore.open(file);
    parentPort.once("message", () => {
      const result = operation === "settle"
        ? store.workerReceipts.settleReceipt({ eventId, now: 15, artifactStatus: "verified",
            attempts: store.coordinator.attempts, cardInbox: new SqliteCoordinatorCardInboxTx(store.db) }).kind
        : store.workerReceipts.claimReportGeneration({ eventId, now: 20, leaseUntil: 40 }).claimed;
      store.close();
      parentPort.postMessage(result);
    });
    parentPort.postMessage(store.db.prepare("PRAGMA journal_mode").get().journal_mode);
  `;
  const workers = [0, 1].map(() => new Worker(new URL("data:text/javascript," + encodeURIComponent(code)),
    { workerData: { file, eventId, operation } }));
  t.after(async () => { await Promise.all(workers.map(w => w.terminate())); });
  const messages = () => Promise.all(workers.map(w => once(w, "message").then(([value]) => value)));
  assert.deepEqual(await messages(), ["wal", "wal"]);
  const results = messages();
  for (const w of workers) w.postMessage("go");
  return (await results).sort();
}

test("M5-I05 concurrent WAL settlement, draining barrier and single lease winner", { timeout: 30000 }, async t => {
  const { store, receipts, db, envelope, file, eventId, fence } = fixture(t);
  receipts.persistReceipt(envelope(), 12);
  const revision = store.coordinator.getCard("task")!.revision;
  assert.deepEqual(await race(t, file, eventId, "settle"), ["already_settled", "settled"]);
  assert.equal(store.coordinator.getCard("task")!.revision, revision + 1);
  assert.equal(store.workerRuns.get(attemptId, fence.runEpoch)?.stopReason, "terminal");
  assert.equal(db.prepare("SELECT run_fence FROM task_ledger").get()?.run_fence, null);
  assert.equal(receipts.claimReportGeneration({ eventId, now: 16, leaseUntil: 30 }).claimed, false);
  assert.deepEqual(receipts.listReportDue(16, 5), []);
  assert.ok(store.coordinator.scheduling.confirmStopped(fence, 17).ok);
  assert.deepEqual(await race(t, file, eventId, "claim"), [false, true]);
});

test("progress leases, retry, keyset paging and atomic authorized ACK", t => {
  const { store, receipts, db, envelope, eventId, settle, claim } = fixture(t);
  const ack = { eventId, authorizedSessionId: "session", now: 25 };
  for (const turn of [1, 2]) {
    const e = envelope(turn, "progress");
    receipts.persistReceipt(e, 12);
    const lease = { eventId: e.receiptId, now: 16, leaseUntil: 20 };
    assert.deepEqual(receipts.settleReceipt({ ...settle, eventId: e.receiptId }),
      { kind: "progress", eventId: e.receiptId, nextTurnNo: turn + 1, appliedThrough: 0 });
    assert.equal(receipts.ackReceipt({ ...ack, eventId: e.receiptId }).kind, "forbidden_or_not_ready");
    const leaseToken = claim(lease);
    assert.ok(receipts.releaseReportLease({ ...lease, leaseToken, retryAt: 18 }));
    assert.equal(receipts.claimReportGeneration(lease).claimed, false);
    assert.equal(receipts.listReportDue(18, 10)[0]?.retryCount, 1);
    const save = { ...lease, leaseToken: claim({ ...lease, now: 18 }), now: 19, reportText: "report" };
    assert.equal(receipts.saveReport({ ...save, leaseToken: randomUUID() }), false);
    assert.ok(receipts.saveReport(save));
    assert.equal(receipts.saveReport({ ...save, reportText: "rewrite" }), false);
  }
  const first = receipts.listUnackedReports({ limit: 1 })[0]!;
  assert.equal(first.eventId, eventId);
  assert.equal(receipts.listUnackedReports({ limit: 1, cursorTime: first.createdAt,
    cursorId: first.eventId })[0]?.eventId, envelope(2).receiptId);
  assert.equal(store.mailbox.ack(eventId), false);
  const wrong = { ...ack, authorizedSessionId: "wrong" };
  assert.equal(receipts.ackReceipt(wrong).kind, "forbidden_or_not_ready");
  db.exec("CREATE TEMP TRIGGER fail_ack BEFORE UPDATE ON mailbox_events BEGIN SELECT RAISE(IGNORE); END");
  assert.throws(() => receipts.ackReceipt(ack), WorkerReceiptSettlementError);
  assert.equal(receipts.get(eventId)?.ackedAt, null);
  db.exec("DROP TRIGGER temp.fail_ack");
  assert.equal(receipts.ackReceipt(ack).kind, "acked");
  assert.equal(receipts.ackReceipt({ ...ack, now: 26 }).kind, "already_acked");
  assert.equal(receipts.ackReceipt(wrong).kind, "forbidden_or_not_ready");
  assert.equal(receipts.get(eventId)?.ackedAt, 25);
  assert.equal(receipts.listUnackedReports({ limit: 5 }).length, 1);
  assert.equal(db.prepare("SELECT consumed FROM mailbox_events WHERE event_id=?").get(eventId)?.consumed, 1);
});

test("pending guidance advances turn and only an applying claim can settle", t => {
  const { store, receipts, envelope, settle, fence } = fixture(t);
  const { cardSeq } = settle.cardInbox.appendOnce({ taskId: "task", sourceEventId: "guide",
    guidance: "check", interruptCurrentTool: false, createdAt: 12 });
  receipts.persistReceipt(envelope(), 12);
  assert.equal(receipts.settleReceipt(settle).kind, "continue_card_inbox");
  const { binding } = store.workerRuns.getActiveRun(fence, () => 13)!;
  const resultClaim = store.cardInbox.claimNextFenced(binding, "pi", 13, 100);
  assert.equal(resultClaim.kind, "claimed");
  const claim = resultClaim.token;
  const e = { ...envelope(2), appliedClaim: claim };
  receipts.persistReceipt(e, 14);
  const input = { ...settle, eventId: e.receiptId };
  assert.throws(() => receipts.settleReceipt(input), WorkerReceiptSettlementError);
  assert.equal(receipts.get(e.receiptId)?.outcome, "received");
  assert.ok(store.cardInbox.beginApplyFenced(binding, "pi", claim, 14));
  const result = receipts.settleReceipt(input);
  assert.equal(result.kind, "settled");
  assert.equal(result.appliedThrough, cardSeq);
});

test("hash mismatch rolls back, invalid and stale receipts cannot finish a task", t => {
  const { store, receipts, envelope, settle, fence, run } = fixture(t);
  const key = { ...fence, nowMs: 13 };
  assert.deepEqual(store.workerRuns.recordRun(key), run);
  assert.throws(() => store.workerRuns.recordRun({ ...key, gateFence: randomUUID() }), /conflict/);
  receipts.persistReceipt(envelope(), 12);
  assert.throws(() => receipts.settleReceipt({ ...settle, expectedPayloadHash: "wrong" }), WorkerReceiptConflictError);
  assert.equal(receipts.settleReceipt({ ...settle, artifactStatus: "invalid" }).kind, "invalid");
  assert.equal(store.workerRuns.get(key.attemptId, key.runEpoch)?.stopReason, "protocol_fault");
  assert.equal(store.workerRuns.markStopped({ ...key, stopReason: "terminal" }), false);
  receipts.persistReceipt(envelope(2), 13);
  assert.equal(receipts.settleReceipt({ ...settle, now: Number.MAX_SAFE_INTEGER, eventId: envelope(2).receiptId }).kind, "stale");
  assert.equal(store.coordinator.getCard("task")?.status, "running");
});

test("a changed mailbox snapshot cannot be replayed or settled", t => {
  const { db, receipts, envelope, eventId, settle } = fixture(t);
  receipts.persistReceipt(envelope(), 12);
  db.prepare("UPDATE mailbox_events SET payload_json=payload_json || char(0) || 'extra' WHERE event_id=?").run(eventId);
  assert.throws(() => receipts.persistReceipt(envelope(), 13), WorkerReceiptConflictError);
  assert.throws(() => receipts.settleReceipt(settle), WorkerReceiptConflictError);
  assert.equal(receipts.get(eventId)?.outcome, "received");
});

for (const phase of ["blocked", "failed"] as const) {
  test(`${phase} settles as failed and revokes the worker fence`, t => {
    const { store, receipts, envelope, settle } = fixture(t);
    receipts.persistReceipt(envelope(1, phase), 12);
    const result = receipts.settleReceipt(settle);
    assert.equal(result.kind, "settled");
    assert.equal(result.status, "failed");
    assert.equal(store.workerRuns.getActive(attemptId), undefined);
  });
}

test("ledger fence rotation blocks a current turn without acting on guidance", t => {
  const { db, receipts, envelope, settle, store } = fixture(t);
  receipts.persistReceipt(envelope(), 12);
  db.prepare("UPDATE task_ledger SET run_fence=?").run(randomUUID());
  assert.equal(receipts.settleReceipt(settle).kind, "stale");
  assert.equal(store.coordinator.getCard("task")?.status, "running");
});

test("suppressed settlement CAS restores the applying claim and leaves received", t => {
  const { store, db, receipts, envelope, settle, fence } = fixture(t);
  settle.cardInbox.appendOnce({ taskId: "task", sourceEventId: "guide",
    guidance: "check", interruptCurrentTool: false, createdAt: 12 });
  const { binding } = store.workerRuns.getActiveRun(fence, () => 13)!;
  const resultClaim = store.cardInbox.claimNextFenced(binding, "pi", 13, 100);
  assert.equal(resultClaim.kind, "claimed");
  const claim = resultClaim.token;
  assert.ok(store.cardInbox.beginApplyFenced(binding, "pi", claim, 14));
  receipts.persistReceipt({ ...envelope(), appliedClaim: claim }, 14);
  const row = () => db.prepare("SELECT * FROM card_inbox").get();
  const before = row();
  db.exec(`CREATE TEMP TRIGGER reject_finish BEFORE UPDATE OF status ON task_attempt_schedules
    WHEN NEW.status='done' AND EXISTS (SELECT 1 FROM card_inbox WHERE status='acted')
    BEGIN SELECT RAISE(IGNORE); END`);
  assert.throws(() => receipts.settleReceipt(settle), { code: "storage_conflict" });
  assert.deepEqual(row(), before);
  assert.equal(receipts.get(settle.eventId)?.outcome, "received");
});

test("retry saturates and mailbox tampering cannot redirect either ACK check", t => {
  const { db, receipts, envelope, eventId, settle, claim } = fixture(t);
  receipts.persistReceipt(envelope(1, "progress"), 12);
  receipts.settleReceipt(settle);
  const lease = { eventId, now: 16, leaseUntil: 25 };
  const leaseToken = claim(lease);
  db.prepare("UPDATE worker_receipts SET retry_count=?").run(Number.MAX_SAFE_INTEGER);
  assert.ok(receipts.releaseReportLease({ ...lease, leaseToken, retryAt: 16 }));
  assert.equal(receipts.get(eventId)?.retryCount, Number.MAX_SAFE_INTEGER);
  assert.ok(receipts.saveReport({ ...lease, leaseToken: claim(lease), reportText: "ok" }));
  db.exec(`INSERT INTO task_ledger(task_id,session_id,node_id,engine,status,goal,constraints_json,workspace_ref,
    memory_hints_json,created_at,updated_at) VALUES ('other','wrong','local','pi','queued','test','[]','repo','[]',1,1)`);
  const ack = (authorizedSessionId: string) => receipts.ackReceipt({ eventId, authorizedSessionId, now: 17 }).kind;
  const redirect = db.prepare("UPDATE mailbox_events SET task_id=? WHERE event_id=?");
  redirect.run("other", eventId);
  assert.equal(ack("wrong"), "forbidden_or_not_ready");
  assert.equal(ack("session"), "forbidden_or_not_ready");
  redirect.run("task", eventId);
  const changeNode = db.prepare("UPDATE mailbox_events SET node_id=? WHERE event_id=?");
  changeNode.run("other", eventId);
  assert.deepEqual(receipts.listUnackedReports({ limit: 1 }), []);
  assert.equal(ack("session"), "forbidden_or_not_ready");
  changeNode.run("local", eventId);
  assert.equal(ack("session"), "acked");
  redirect.run("other", eventId);
  assert.equal(ack("wrong"), "forbidden_or_not_ready");
});

test("canonical JSON handles undefined and rejects unsupported values", t => {
  const e = fixture(t).envelope();
  const extra = { ...e, missing: undefined, values: [undefined, 1] };
  assert.deepEqual(JSON.parse(canonicalReceiptJson(extra)), { ...e, values: [null, 1] });
  for (const value of [NaN, Infinity, Symbol(), 1n]) {
    const bad = { ...e, value };
    assert.throws(() => canonicalReceiptJson(bad), TypeError);
  }
});

test("worker stores reject malformed text and negative zero before binding", t => {
  const { receipts, eventId, store, fence, settle } = fixture(t);
  const lease = { eventId, now: 16, leaseUntil: 20 };
  for (const bad of ["x\0y", "\ud800", "\udfff"]) {
    assert.throws(() => receipts.get(bad), RangeError);
    assert.throws(() => receipts.claimReportGeneration({ ...lease, eventId: bad }), RangeError);
    assert.throws(() => receipts.saveReport({ ...lease, leaseToken: randomUUID(), reportText: bad }), RangeError);
    assert.throws(() => receipts.ackReceipt({ ...lease, authorizedSessionId: bad }), RangeError);
    assert.throws(() => receipts.listUnackedReports({ limit: 1, cursorId: bad }), RangeError);
    assert.throws(() => receipts.settleReceipt({ ...settle, expectedPayloadHash: bad }), RangeError);
    assert.throws(() => store.workerRuns.getActive(bad), RangeError);
  }
  assert.throws(() => store.workerRuns.recordRun({ ...fence, nowMs: -0 }), RangeError);
  assert.throws(() => receipts.listReportDue(-0, 1), RangeError);
  assert.throws(() => receipts.listUnackedReports({ limit: 1, cursorTime: -0 }), RangeError);
  assert.throws(() => receipts.releaseReportLease({ ...lease, leaseToken: randomUUID(), retryAt: -0 }), RangeError);
});

test("legacy receipt cannot settle a worker-managed attempt", t => {
  const { settle, fence, eventId } = fixture(t);
  assert.deepEqual(settle.attempts.applyAttemptReceipt({
    fence, turnNo: 1, appliedThrough: 0, receiptId: eventId,
    receipt: { taskId: "task", nodeId: "local", engine: "pi", status: "done",
      summary: "Built", artifactRefs: [], finishedAt: 12 },
  }, 15, settle.cardInbox), { kind: "rejected", reason: "stale_fence" });
});

test("future turn remains pending until progress advances the attempt", t => {
  const { receipts, envelope, settle } = fixture(t);
  const second = receipts.persistReceipt(envelope(2), 12);
  const input = { ...settle, eventId: second.eventId };
  assert.throws(() => receipts.settleReceipt(input), /Receipt turn ahead of active attempt/);
  assert.equal(receipts.get(second.eventId)?.outcome, "received");
  receipts.persistReceipt(envelope(1, "progress"), 13);
  assert.equal(receipts.settleReceipt(settle).kind, "progress");
  assert.equal(receipts.settleReceipt(input).kind, "settled");
});

test("reclaimed lease excludes the expired holder from saving and releasing", t => {
  const { receipts, envelope, settle, eventId, claim } = fixture(t);
  receipts.persistReceipt(envelope(1, "progress"), 12);
  receipts.settleReceipt(settle);
  const old = claim({ eventId, now: 16, leaseUntil: 20 });
  const leaseToken = claim({ eventId, now: 20, leaseUntil: 30 });
  assert.notEqual(leaseToken, old);
  const save = { eventId, leaseToken: old, now: 21, reportText: "report" };
  assert.equal(receipts.saveReport(save), false);
  assert.equal(receipts.releaseReportLease({ ...save, retryAt: 22 }), false);
  assert.ok(receipts.saveReport({ ...save, leaseToken }));
});

test("finalized replay and report listing check mailbox integrity", t => {
  const { receipts, envelope, settle, eventId, db, claim } = fixture(t);
  receipts.persistReceipt(envelope(1, "progress"), 12);
  receipts.settleReceipt(settle);
  assert.throws(() => receipts.settleReceipt({ ...settle, expectedPayloadHash: "wrong" }), WorkerReceiptConflictError);
  const leaseToken = claim({ eventId, now: 16, leaseUntil: 20 });
  assert.ok(receipts.saveReport({ eventId, leaseToken, now: 17, reportText: "report" }));
  db.prepare("UPDATE mailbox_events SET payload_json=replace(payload_json,'Built','Changed') WHERE event_id=?").run(eventId);
  assert.throws(() => receipts.settleReceipt(settle), WorkerReceiptConflictError);
  assert.deepEqual(receipts.listUnackedReports({ limit: 1 }), []);
});

test("ACK requires an assigned node before and after consumption", t => {
  const { receipts, envelope, settle, eventId, db, claim } = fixture(t);
  receipts.persistReceipt(envelope(1, "progress"), 12);
  receipts.settleReceipt(settle);
  const leaseToken = claim({ eventId, now: 16, leaseUntil: 20 });
  assert.ok(receipts.saveReport({ eventId, leaseToken, now: 17, reportText: "report" }));
  const ack = () => receipts.ackReceipt({ eventId, authorizedSessionId: "session", now: 18 }).kind;
  // Simulate a damaged schedule that normal attempt transitions cannot produce.
  db.exec("DROP TRIGGER protect_attempt_identity");
  const unassign = () => db.exec(`UPDATE task_attempt_schedules SET node_id=NULL,run_epoch=0,
    slot_phase='free',status='queued',lease_until=NULL`);
  unassign();
  assert.equal(ack(), "forbidden_or_not_ready");
  db.exec("UPDATE task_attempt_schedules SET node_id='local',run_epoch=1");
  assert.equal(ack(), "acked");
  unassign();
  assert.equal(ack(), "forbidden_or_not_ready");
});

for (const table of ["task_attempts", "task_ledger", "worker_runs"]) {
  test(`ignored ${table} update rolls back terminal settlement`, t => {
    const { receipts, envelope, settle, db, eventId } = fixture(t);
    receipts.persistReceipt(envelope(), 12);
    db.exec(`CREATE TEMP TRIGGER skip_update BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(IGNORE); END`);
    assert.throws(() => receipts.settleReceipt(settle), { code: "storage_conflict" });
    assert.equal(receipts.get(eventId)?.outcome, "received");
    db.exec("DROP TRIGGER temp.skip_update");
    assert.equal(receipts.settleReceipt(settle).kind, "settled");
  });
}

test("reverse orphan and false worker identity cannot repair or create an intake pair", t => {
  const { db, receipts, envelope, eventId } = fixture(t);
  const e = envelope();
  assert.throws(() => receipts.persistReceipt({ ...e, fence: { ...e.fence, nodeId: "remote" } }, 12),
    WorkerReceiptConflictError);
  assert.equal(receipts.get(eventId), undefined);
  receipts.persistReceipt(e, 12);
  db.exec("PRAGMA foreign_keys=OFF");
  db.prepare("DELETE FROM mailbox_events WHERE event_id=?").run(eventId);
  db.exec("PRAGMA foreign_keys=ON");
  assert.throws(() => receipts.persistReceipt(e, 13), WorkerReceiptConflictError);
  assert.equal(db.prepare("SELECT 1 FROM mailbox_events WHERE event_id=?").get(eventId), undefined);
});

test("invalid stop CAS failure rolls back isolation, fence and draining", t => {
  const { db, receipts, envelope, settle, store, fence } = fixture(t);
  receipts.persistReceipt(envelope(), 12);
  db.exec("CREATE TEMP TRIGGER deny_stop BEFORE UPDATE ON worker_runs BEGIN SELECT RAISE(IGNORE); END");
  assert.throws(() => receipts.settleReceipt({ ...settle, artifactStatus: "invalid" }));
  assert.equal(receipts.get(settle.eventId)?.outcome, "received");
  assert.ok(store.workerRuns.getActiveRun(fence, () => 16));
  assert.equal(store.coordinator.getCurrentAttempt("task")?.slotPhase, "held");
});
