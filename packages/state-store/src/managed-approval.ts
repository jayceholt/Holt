import type { DatabaseSync } from "node:sqlite";
import type { RunFence } from "@holt/contracts";
import { SqliteAttemptStore, SqliteCoordinatorCardInboxTx } from "./attempt-store.js";
import { SqliteWorkerRunStore } from "./worker-run-store.js";

export function isManagedTask(db: DatabaseSync, taskId: string) {
  return !!db.prepare("SELECT 1 FROM task_card_schedules WHERE task_id = ?").get(taskId);
}

export function hasLegacyApproval(db: DatabaseSync, attemptId: string) {
  return !!db.prepare(`SELECT 1 FROM task_approval_bindings WHERE attempt_id=?
    AND state IN ('pending','ready','executing')`).get(attemptId);
}

export function publishApprovalChange(db: DatabaseSync, taskId: string, ms: number) {
  const attempts = new SqliteAttemptStore(db);
  attempts.bumpRevision(taskId);
  attempts.emitTaskUpdated(taskId, ms);
}

export function parkRun(db: DatabaseSync, fence: RunFence, approvalId: string, nowMs: number) {
  const { taskId, attemptId, runEpoch } = fence;
  const applying = db.prepare(`SELECT card_seq, claim_epoch FROM card_inbox WHERE card_id=? AND attempt_id=?
    AND status='claimed' AND applying_at IS NOT NULL ORDER BY card_seq LIMIT 1`).get(taskId, attemptId);
  if (!new SqliteWorkerRunStore(db).markStoppedInTx({
    attemptId, runEpoch, nowMs, stopReason: "approval_park", parkedApprovalId: approvalId,
    parkedCardSeq: applying ? Number(applying.card_seq) : null,
    parkedClaimEpoch: applying ? Number(applying.claim_epoch) : null,
  })) throw new Error("Approval park conflict");
}

export function closeManagedAttempt(db: DatabaseSync, taskId: string, attemptId: string, ms: number,
  status: "failed" | "cancelled", waitingOnly = false) {
  const row = db.prepare(`SELECT node_id,run_epoch,slot_phase,status FROM task_attempt_schedules
    WHERE task_id=? AND attempt_id=? AND status IN ('waiting_approval','running','queued')
    AND EXISTS (SELECT 1 FROM task_card_schedules WHERE task_id=? AND current_attempt_id=?)`)
    .get(taskId, attemptId, taskId, attemptId);
  if (!row || (waitingOnly && row.status !== "waiting_approval") ||
      db.prepare(`UPDATE task_attempt_schedules SET status=?,
        slot_phase=CASE WHEN slot_phase='free' THEN 'free' ELSE 'draining' END,
        lease_until=NULL,hot_until=NULL,updated_at=max(updated_at,?)
        WHERE task_id=? AND attempt_id=? AND status=?`).run(status, ms, taskId, attemptId, row.status!).changes !== 1) {
    throw new Error("Approval closure conflict");
  }
  db.prepare("UPDATE task_attempts SET phase='closed',updated_at=max(updated_at,?) WHERE attempt_id=?")
    .run(ms, attemptId);
  db.prepare("DELETE FROM task_queue WHERE attempt_id=?").run(attemptId);
  db.prepare("UPDATE worker_runs SET stop_reason=?,updated_at=max(updated_at,?) WHERE attempt_id=? AND stop_reason IS NULL")
    .run(status === "failed" ? "session_lost" : "cancelled", ms, attemptId);
  new SqliteCoordinatorCardInboxTx(db).revokeAttemptClaims({ taskId, attemptId });
  if (row.slot_phase !== "free" && row.node_id !== null && Number(row.run_epoch) > 0) {
    new SqliteAttemptStore(db).emitStop({ taskId, attemptId, nodeId: String(row.node_id), runEpoch: Number(row.run_epoch) }, ms);
  }
  publishApprovalChange(db, taskId, ms);
}
