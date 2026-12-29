import type { DatabaseSync } from "node:sqlite";
import type {
  ApprovalClock, ApprovalExecutionStore, ApprovalRunFence, CancelWaitingTaskInput, ClaimApprovedExecutionInput,
  ClaimApprovedExecutionResult, CompleteApprovedExecutionInput, EnqueueColdResumeInput,
  EnqueueColdResumeResult, MarkUncertainInput, ReleaseHotGraceInput, TaskId, TaskRunBinding, TaskStatus,
  TimestampMs, ToolArgs,
} from "@holt/contracts";
import { clean, invalidateInTx, objectJson, readObject, readProposal, timestamp } from "./approval-store.js";
import { inImmediateTx, registerDbOwner } from "./transaction.js";

import { DEFAULT_COORDINATOR_POLICY } from "@holt/contracts";
import { SqliteWorkerRunStore } from "./worker-run-store.js";
import { SqliteAttemptStore } from "./attempt-store.js";
import { closeManagedAttempt, hasLegacyApproval, isManagedTask, parkRun, publishApprovalChange } from "./managed-approval.js";

export const DEFAULT_HOT_GRACE_MS = 60_000;

function heldRun(db: DatabaseSync, taskId: string, attemptId: string, gate: string, status: string) {
  return db.prepare(`SELECT a.turn_no,a.node_id,a.run_epoch,a.lease_until,a.hot_until FROM task_attempt_schedules a
    JOIN task_card_schedules c ON c.task_id=a.task_id AND c.current_attempt_id=a.attempt_id
    JOIN worker_runs r ON r.attempt_id=a.attempt_id AND r.run_epoch=a.run_epoch
    JOIN task_ledger t ON t.task_id=a.task_id AND t.active_attempt_id=a.attempt_id
    WHERE a.task_id=? AND a.attempt_id=? AND a.status=? AND a.slot_phase='held'
      AND t.status=a.status AND t.run_fence=r.gate_fence AND r.gate_fence=? AND r.stop_reason IS NULL`)
    .get(taskId, attemptId, status, gate);
}

const hotDeadline = `CASE WHEN ? THEN
  (SELECT hot_until FROM task_attempt_schedules WHERE attempt_id=a.attempt_id)
  ELSE a.requested_at + ? END`;

const lostClaim = Symbol("lost claim");

const inputErrors = new WeakSet<object>();

function sampleTimestamp(now: ApprovalClock) {
  try {
    return timestamp(now());
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) inputErrors.add(error);
    throw error;
  }
}

export class ApprovalExecutionStorageError extends Error {
  constructor(operation: string, readonly code: "STORAGE_BUSY" | "STORAGE_ERROR") {
    super(`Approval execution storage failed during ${operation}`);
    this.name = "ApprovalExecutionStorageError";
  }
}

function storage<T>(operation: string, run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error === lostClaim || (typeof error === "object" && error !== null && inputErrors.has(error))) throw error;
    const { errcode, code } = error as { errcode?: number; code?: string } ?? {};
    const primary = (errcode ?? 0) & 255;
    const busy = primary === 5 || primary === 6 || code === "SQLITE_BUSY" || code === "SQLITE_LOCKED";
    throw new ApprovalExecutionStorageError(operation, busy ? "STORAGE_BUSY" : "STORAGE_ERROR");
  }
}

function fence(value: ApprovalRunFence | null) {
  return value === null ? null : clean(value, 36);
}

export class SqliteApprovalExecutionStore implements ApprovalExecutionStore {
  readonly hotGraceMs: number;

  constructor(private readonly db: DatabaseSync, options?: { readonly hotGraceMs?: number }) {
    this.hotGraceMs = options?.hotGraceMs ?? DEFAULT_HOT_GRACE_MS;
    if (!Number.isSafeInteger(this.hotGraceMs) || this.hotGraceMs < 1) throw new RangeError("Invalid hot grace");
    registerDbOwner(this, db);
  }

  private transaction<T>(operation: string, run: Parameters<typeof inImmediateTx<T>>[1]): T {
    return storage(operation, () => inImmediateTx<T>(this.db, run));
  }

  isManagedTask(taskId: TaskId) { return isManagedTask(this.db, taskId); }

  getRunBinding(taskId: TaskId) {
    const params = [clean(taskId)] as const;
    return storage("getRunBinding", () => {
      const row = this.db.prepare("SELECT active_attempt_id, run_fence, status FROM task_ledger WHERE task_id = ?")
        .get(...params);
      if (!row || row.active_attempt_id === null) return undefined;
      return Object.freeze({ taskId, attemptId: row.active_attempt_id as string,
        runFence: row.run_fence as string | null, status: row.status as TaskStatus });
    });
  }

  bindRunFence(binding: TaskRunBinding, nowMs: TimestampMs): boolean {
    const params = [clean(binding.attemptId), fence(binding.runFence), timestamp(nowMs), clean(binding.taskId)] as const;
    return this.transaction("bindRunFence", () => this.db.prepare(`
      UPDATE task_ledger SET active_attempt_id = ?, run_fence = ?, updated_at = MAX(updated_at, ?)
      WHERE task_id = ? AND status IN ('queued','running','waiting_approval')
        AND NOT EXISTS (SELECT 1 FROM task_card_schedules WHERE task_id=task_ledger.task_id)
    `).run(...params).changes === 1);
  }

  rotateRunFence(expected: TaskRunBinding, nextFence: ApprovalRunFence | null, nowMs: TimestampMs): boolean {
    const params = [fence(nextFence), timestamp(nowMs), clean(expected.taskId), clean(expected.attemptId),
      fence(expected.runFence)] as const;
    return this.transaction("rotateRunFence", () => this.db.prepare(`
      UPDATE task_ledger SET run_fence = ?, updated_at = MAX(updated_at, ?)
      WHERE task_id = ? AND active_attempt_id = ? AND run_fence IS ?
        AND NOT EXISTS (SELECT 1 FROM task_card_schedules WHERE task_id=task_ledger.task_id)
        AND status IN ('queued','running','waiting_approval')
    `).run(...params).changes === 1);
  }

  releaseHotGrace({ approvalId, taskId, attemptId, expectedFence, sessionLost, now }: ReleaseHotGraceInput): boolean {
    const params = [clean(taskId), clean(attemptId), clean(expectedFence, 36), clean(approvalId, 36)] as const;
    return this.transaction("releaseHotGrace", () => {
      const ms = sampleTimestamp(now);
      const managed = isManagedTask(this.db, taskId);
      const run = managed && heldRun(this.db, taskId, attemptId, expectedFence, "waiting_approval");
      if (managed && !run) return false;
      const leaseExpiredFirst = run && run.lease_until !== null && Number(run.lease_until) <= ms &&
        (run.hot_until === null || Number(run.lease_until) < Number(run.hot_until));
      if (run && !leaseExpiredFirst && run.hot_until === null) return false;
      const released = Boolean(this.db.prepare(`
        UPDATE task_ledger AS t SET run_fence = NULL, updated_at = MAX(updated_at, ?)
        WHERE t.task_id = ? AND t.active_attempt_id = ? AND t.status = 'waiting_approval'
          AND t.run_fence = ? AND EXISTS (
            SELECT 1 FROM approval_requests AS a WHERE a.approval_id = ?
              AND a.task_id = t.task_id AND a.attempt_id = t.active_attempt_id
              AND a.phase IN ('pending','ready') AND (? >= ${hotDeadline} OR ? = 1)
          ) RETURNING task_id
      `).get(ms, ...params, ms, Number(managed), this.hotGraceMs,
        Number(leaseExpiredFirst || sessionLost === true)));
      if (released && run) {
        const fence = { taskId, attemptId, nodeId: String(run.node_id), runEpoch: Number(run.run_epoch) };
        if (leaseExpiredFirst || sessionLost) {
          if (!new SqliteWorkerRunStore(this.db).markStoppedInTx({ ...fence, nowMs: ms, stopReason: leaseExpiredFirst ? "lease_expired" : "session_lost" })) {
            throw new Error("Lease expiry conflict");
          }
        } else parkRun(this.db, fence, approvalId, ms);
        if (this.db.prepare(`UPDATE task_attempt_schedules SET slot_phase='draining',lease_until=NULL,
          hot_until=NULL,updated_at=max(updated_at,?) WHERE attempt_id=? AND slot_phase='held'`)
          .run(ms, attemptId).changes !== 1) throw new Error("Approval drain conflict");
        new SqliteAttemptStore(this.db).emitStop(fence, ms);
      }
      return released && !leaseExpiredFirst;
    });
  }

  enqueueColdResume({ approvalId, taskId, attemptId, now }: EnqueueColdResumeInput): EnqueueColdResumeResult {
    const params = [clean(taskId), clean(attemptId), clean(approvalId, 36)] as const;
    return this.transaction<EnqueueColdResumeResult>("enqueueColdResume", () => {
      const ms = sampleTimestamp(now);
      const managed = isManagedTask(this.db, taskId);
      const schedule = managed && this.db.prepare(`SELECT a.status FROM task_attempt_schedules a
        JOIN task_card_schedules c ON c.task_id=a.task_id AND c.current_attempt_id=a.attempt_id
        JOIN task_ledger t ON t.task_id=a.task_id AND t.status=a.status
        JOIN worker_runs r ON r.attempt_id=a.attempt_id AND r.run_epoch=a.run_epoch
        WHERE a.task_id=? AND a.attempt_id=? AND a.slot_phase='free'
          AND r.stop_reason='approval_park' AND r.parked_approval_id=?`).get(...params);
      if (managed && !schedule) return { kind: "skipped" };
      const row = this.db.prepare(`
        UPDATE task_ledger AS t SET status = 'queued', updated_at = MAX(updated_at, ?)
        WHERE t.task_id = ? AND t.active_attempt_id = ? AND t.status = 'waiting_approval'
          AND t.run_fence IS NULL AND EXISTS (
            SELECT 1 FROM approval_requests AS a WHERE a.approval_id = ?
              AND a.task_id = t.task_id AND a.attempt_id = t.active_attempt_id AND a.phase = 'ready'
          ) RETURNING updated_at
      `).get(ms, ...params) ?? this.db.prepare(`
        SELECT t.updated_at FROM task_ledger t JOIN approval_requests a
          ON a.task_id = t.task_id AND a.attempt_id = t.active_attempt_id
        WHERE t.task_id = ? AND t.status = 'queued' AND t.active_attempt_id = ?
          AND t.run_fence IS NULL AND a.approval_id = ? AND a.phase = 'ready'
      `).get(taskId, attemptId, approvalId);
      if (!row) return { kind: "skipped" };
      if (schedule) {
        this.db.prepare("INSERT OR IGNORE INTO task_queue(attempt_id,priority,enqueued_at) VALUES (?,1,?)")
          .run(attemptId, ms);
        if (schedule.status === "waiting_approval") {
          if (this.db.prepare(`UPDATE task_attempt_schedules SET status='queued',updated_at=max(updated_at,?)
            WHERE attempt_id=? AND status='waiting_approval' AND slot_phase='free'`).run(ms, attemptId).changes !== 1) {
            throw new Error("Approval queue conflict");
          }
          new SqliteAttemptStore(this.db).recomputeQueuePositions(ms, DEFAULT_COORDINATOR_POLICY.queueAgingMs, new Set([taskId]));
          publishApprovalChange(this.db, taskId, ms);
        }
      }
      return { kind: "queued", intent: Object.freeze({
        eventId: `approval-resume:${approvalId}`, kind: "approval_resolved", taskId, attemptId,
        approvalId, priority: "fast", createdAt: row.updated_at as number,
      }) };
    });
  }

  claimApprovedExecution(input: ClaimApprovedExecutionInput): ClaimApprovedExecutionResult {
    const { approvalId, taskId, attemptId, path, nextFence, now } = input;
    clean(approvalId, 36);
    clean(nextFence, 36);
    clean(taskId);
    clean(attemptId);
    if (path !== "hot" && path !== "cold") throw new RangeError("Invalid execution path");
    try {
      return this.transaction<ClaimApprovedExecutionResult>("claimApprovedExecution", () => {
        const ms = sampleTimestamp(now);
        const managed = isManagedTask(this.db, taskId);
        if (hasLegacyApproval(this.db, attemptId)) return { ok: false, reason: "stale_or_ineligible" };
        if (managed) {
          const b = input.binding;
          const run = heldRun(this.db, taskId, attemptId, nextFence, path === "hot" ? "waiting_approval" : "running");
          if (!run || !b || b.approvalRunFence !== nextFence || b.fence.taskId !== taskId ||
              b.fence.attemptId !== attemptId || b.fence.nodeId !== run.node_id || b.fence.runEpoch !== run.run_epoch ||
              b.turnNo !== run.turn_no || Number(run.lease_until) <= ms || (path === "cold" && !this.db.prepare(`SELECT 1 FROM worker_runs
            WHERE attempt_id=? AND run_epoch=? AND stop_reason='approval_park' AND parked_approval_id=?`)
            .get(attemptId, Number(run.run_epoch) - 1, approvalId))) {
            return { ok: false, reason: "stale_or_ineligible" };
          }
        }
        const task = (managed && path === "cold") || this.db.prepare(`
          UPDATE task_ledger AS t SET status = 'running', run_fence = ?, updated_at = MAX(updated_at, ?)
          WHERE t.task_id = ? AND t.active_attempt_id = ? AND EXISTS (
            SELECT 1 FROM approval_requests AS a WHERE a.approval_id = ?
              AND a.task_id = t.task_id AND a.attempt_id = t.active_attempt_id AND a.phase = 'ready'
              AND ((? = 'hot' AND t.status = 'waiting_approval' AND t.run_fence = ?
                    AND ? < ${hotDeadline})
                OR (? = 'cold' AND t.status = 'queued' AND t.run_fence IS NULL))
          ) RETURNING task_id
        `).get(nextFence, ms, taskId, attemptId, approvalId, path, nextFence, ms, Number(managed), this.hotGraceMs, path);
        if (!task) return { ok: false, reason: "stale_or_ineligible" };
        const row = this.db.prepare(`
          UPDATE approval_requests
          SET phase = CASE WHEN outcome IN ('approve','edit_args') THEN 'started' ELSE 'done' END,
              result_json = CASE
                WHEN outcome = 'reject' THEN '{"code":"APPROVAL_REJECTED","retrySameCall":false,"status":"denied"}'
                WHEN outcome = 'downgrade' THEN '{"code":"TIMEOUT_DOWNGRADE","status":"skipped"}'
                ELSE NULL END
          WHERE approval_id = ? AND task_id = ? AND attempt_id = ? AND phase = 'ready'
          RETURNING outcome, phase, proposal_json, edited_args_json, result_json
        `).get(approvalId, taskId, attemptId);
        // Escape the transaction before reporting a lost second update.
        if (!row) throw lostClaim;
        if (managed && path === "hot") {
          if (this.db.prepare(`UPDATE task_attempt_schedules SET status='running',hot_until=NULL,
            updated_at=max(updated_at,?) WHERE attempt_id=? AND status='waiting_approval'`)
            .run(ms, attemptId).changes !== 1) throw lostClaim;
          publishApprovalChange(this.db, taskId, ms);
        }
        const { outcome, phase } = row;
        if ((outcome !== "approve" && outcome !== "edit_args" && outcome !== "reject" && outcome !== "downgrade")
            || (phase !== "started" && phase !== "done")) throw new Error("Invalid approval claim");
        const proposal = readProposal(row.proposal_json);
        const effectiveArgs = outcome === "approve" ? proposal.args :
          outcome === "edit_args" ? readObject<ToolArgs>(row.edited_args_json, "edited_args_json") : null;
        const result = row.result_json === null ? null : readObject<ToolArgs>(row.result_json, "result_json");
        return { ok: true, approvalId, outcome, phase, effectiveArgs, proposal, result, runFence: nextFence };
      });
    } catch (error) {
      if (error === lostClaim) return { ok: false, reason: "already_claimed" };
      throw error;
    }
  }

  completeApprovedExecution(input: CompleteApprovedExecutionInput): boolean {
    const { approvalId, taskId, attemptId, runFence, now } = input;
    const json = objectJson(input.result);
    const params = [clean(approvalId, 36), clean(taskId), clean(attemptId), clean(runFence, 36)] as const;
    return this.transaction("completeApprovedExecution", () => {
      const ms = sampleTimestamp(now);
      if (isManagedTask(this.db, taskId)) {
        const run = heldRun(this.db, taskId, attemptId, runFence, "running");
        if (!run || Number(run.lease_until) <= ms) return false;
      }
      return Boolean(this.db.prepare(`
        UPDATE approval_requests SET phase = 'done', result_json = ?
        WHERE approval_id = ? AND task_id = ? AND attempt_id = ? AND phase = 'started'
          AND EXISTS (SELECT 1 FROM task_ledger AS t WHERE t.task_id = approval_requests.task_id
            AND t.active_attempt_id = approval_requests.attempt_id AND t.run_fence = ? AND t.status = 'running')
        RETURNING approval_id
      `).get(json, ...params));
    });
  }

  markStartedUncertain({ approvalId, taskId, attemptId, now }: MarkUncertainInput): boolean {
    const params = [clean(approvalId, 36), clean(taskId), clean(attemptId)] as const;
    return this.transaction("markStartedUncertain", () => {
      const ms = sampleTimestamp(now);
      const row = this.db.prepare(`
        UPDATE approval_requests SET phase = 'uncertain'
        WHERE approval_id = ? AND task_id = ? AND attempt_id = ? AND phase = 'started' RETURNING approval_id
      `).get(...params);
      if (!row) return false;
      const failed = this.db.prepare(`
        UPDATE task_ledger SET status = 'failed', run_fence = NULL, updated_at = MAX(updated_at, ?),
          summary = '审批执行期间进程异常，外部副作用状态未知，请人工核对'
        WHERE task_id = ? AND active_attempt_id = ? AND status IN ('queued','running','waiting_approval')
      `).run(ms, taskId, attemptId);
      if (isManagedTask(this.db, taskId)) {
        if (failed.changes !== 1) throw new Error("Uncertain ledger conflict");
        closeManagedAttempt(this.db, taskId, attemptId, ms, "failed");
      }
      return true;
    });
  }

  cancelWaitingTask({ taskId, attemptId, now, summary }: CancelWaitingTaskInput): boolean {
    const params = [summary === undefined ? null : clean(summary), clean(taskId), clean(attemptId)] as const;
    return this.transaction("cancelWaitingTask", () => {
      const ms = sampleTimestamp(now);
      const row = this.db.prepare(`
        UPDATE task_ledger SET status = 'cancelled', run_fence = NULL, updated_at = MAX(updated_at, ?),
          summary = COALESCE(?, summary, '任务已取消')
        WHERE task_id = ? AND active_attempt_id = ?
          AND status IN ('queued','waiting_approval')
          AND NOT EXISTS (
            SELECT 1 FROM approval_requests AS a
            WHERE a.task_id = task_ledger.task_id
              AND a.attempt_id = task_ledger.active_attempt_id
              AND a.phase = 'started'
          )
        RETURNING task_id
      `).get(ms, ...params);
      if (!row) return false;
      invalidateInTx(this.db, taskId, attemptId, ms);
      if (isManagedTask(this.db, taskId)) closeManagedAttempt(this.db, taskId, attemptId, ms, "cancelled");
      return true;
    });
  }
}
