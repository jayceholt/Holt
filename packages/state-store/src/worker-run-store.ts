import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { SqliteTaskCardStore } from "./task-card-store.js";
import { validateRunFence, type RunFence, isApprovalRunFenceUuid, type AttemptId, type TimestampMs, type WorkerEngine,
  type WorkerRunBinding, type WorkerRunStopReason } from "@holt/contracts";
import { sqliteText } from "./sqlite.js";
import { inImmediateTx } from "./transaction.js";

interface RunKey { attemptId: AttemptId; runEpoch: number }
export interface WorkerRunRecord extends RunKey {
  gateFence: string;
  stopReason: WorkerRunStopReason | null;
  parkedApprovalId: string | null;
  parkedCardSeq: number | null;
  parkedClaimEpoch: number | null;
  createdAt: TimestampMs;
  updatedAt: TimestampMs;
}
export interface RecordWorkerRunInput extends RunKey { nowMs: TimestampMs; gateFence?: string }
export interface MarkWorkerRunStoppedInput extends RunKey {
  nowMs: TimestampMs;
  stopReason: WorkerRunStopReason;
  parkedApprovalId?: string | null;
  parkedCardSeq?: number | null;
  parkedClaimEpoch?: number | null;
}

const selectRun = `SELECT attempt_id attemptId, run_epoch runEpoch, gate_fence gateFence,
  stop_reason stopReason, parked_approval_id parkedApprovalId, parked_card_seq parkedCardSeq,
  parked_claim_epoch parkedClaimEpoch, created_at createdAt, updated_at updatedAt FROM main.worker_runs`;

function runNumber(value: number, minimum = 1) {
  if (!Number.isSafeInteger(value) || value < minimum || Object.is(value, -0)) {
    throw new RangeError("Invalid worker run number");
  }
  return value;
}

function checkWrite(db: DatabaseSync, { attemptId, runEpoch, nowMs }: RunKey & { nowMs: number }) {
  if (!db.isTransaction) throw new Error("Worker run write requires a transaction");
  runNumber(runEpoch);
  runNumber(nowMs, 0);
  if (!/^[a-f0-9]{32}$/.test(sqliteText(attemptId))) throw new RangeError("Invalid attempt ID");
}

export class SqliteWorkerRunStore {
  constructor(private readonly db: DatabaseSync) {}

  get(attemptId: AttemptId, runEpoch: number): WorkerRunRecord | undefined {
    const row = this.db.prepare(selectRun + " WHERE attempt_id=? AND run_epoch=?").get(sqliteText(attemptId), runNumber(runEpoch));
    return row && { ...row } as unknown as WorkerRunRecord;
  }

  getActiveRun(input: RunFence, now: () => TimestampMs = Date.now) {
    const checked = validateRunFence(input);
    if (!checked.ok) return;
    const fence = checked.value;
    return inImmediateTx(this.db, () => {
      const time = now();
      const row = this.db.prepare(`SELECT a.turn_no,r.gate_fence FROM task_attempt_schedules a
        JOIN worker_runs r ON r.attempt_id=a.attempt_id AND r.run_epoch=a.run_epoch
        WHERE a.attempt_id=? AND a.run_epoch=? AND a.slot_phase='held' AND r.stop_reason IS NULL`)
        .get(fence.attemptId, fence.runEpoch);
      if (!row) return;
      const binding = { fence, turnNo: Number(row.turn_no), approvalRunFence: String(row.gate_fence) };
      const attempt = new SqliteTaskCardStore(this.db).getAttempt(fence.attemptId);
      if (!attempt || !this.isRunFenceActiveInTx(binding, attempt.engine, time)) return;
      const { engine, model, prefix } = attempt;
      return { binding, engine, model, prefix };
    });
  }

  getActive(attemptId: AttemptId): WorkerRunRecord | undefined {
    const row = this.db.prepare(selectRun + " WHERE attempt_id=? AND stop_reason IS NULL").get(sqliteText(attemptId));
    return row && { ...row } as unknown as WorkerRunRecord;
  }

  recordRun(input: RecordWorkerRunInput) {
    return inImmediateTx(this.db, () => this.recordRunInTx(input));
  }

  recordRunInTx(input: RecordWorkerRunInput): WorkerRunRecord {
    checkWrite(this.db, input);
    const { attemptId, runEpoch, gateFence, nowMs } = input;
    if (gateFence !== undefined && !isApprovalRunFenceUuid(sqliteText(gateFence))) {
      throw new RangeError("Invalid worker gate fence");
    }
    const existing = this.get(attemptId, runEpoch);
    if (existing) {
      if (gateFence !== undefined && gateFence !== existing.gateFence) throw new Error("Worker gate fence conflict");
      return existing;
    }
    this.db.prepare(`INSERT INTO main.worker_runs(attempt_id,run_epoch,gate_fence,created_at,updated_at)
      VALUES (?,?,?,?,?)`).run(attemptId, runEpoch, gateFence ?? randomUUID(), nowMs, nowMs);
    return this.get(attemptId, runEpoch)!;
  }

  markStopped(input: MarkWorkerRunStoppedInput) {
    return inImmediateTx(this.db, () => this.markStoppedInTx(input));
  }

  markStoppedInTx(input: MarkWorkerRunStoppedInput): boolean {
    checkWrite(this.db, input);
    if (!input.stopReason) throw new Error("Missing stop reason");
    if (input.parkedCardSeq != null) runNumber(input.parkedCardSeq);
    if (input.parkedClaimEpoch != null) runNumber(input.parkedClaimEpoch);
    return this.db.prepare(`UPDATE main.worker_runs SET stop_reason=?,parked_approval_id=?,parked_card_seq=?,
      parked_claim_epoch=?,updated_at=max(updated_at,?) WHERE attempt_id=? AND run_epoch=? AND stop_reason IS NULL`)
      .run(sqliteText(input.stopReason), input.parkedApprovalId == null ? null : sqliteText(input.parkedApprovalId),
        input.parkedCardSeq ?? null,
        input.parkedClaimEpoch ?? null, input.nowMs, input.attemptId, input.runEpoch).changes === 1;
  }

  isRunFenceActiveInTx(binding: WorkerRunBinding, engine: WorkerEngine, nowMs: TimestampMs,
    options?: { allowActiveApproval?: boolean }): boolean {
    if (!this.db.isTransaction) throw new Error("Worker fence check requires a transaction");

    const { taskId, attemptId, nodeId, runEpoch } = binding.fence;
    const approval = options?.allowActiveApproval === true ? "" : `AND NOT EXISTS (
      SELECT 1 FROM main.approval_requests x WHERE x.task_id=a.task_id AND x.phase IN ('pending','ready','started'))`;
    return !!this.db.prepare(`SELECT 1 FROM main.task_attempt_schedules a
      JOIN main.task_card_schedules c ON c.task_id=a.task_id AND c.current_attempt_id=a.attempt_id
      JOIN main.task_attempts p ON p.card_id=a.task_id AND p.attempt_id=a.attempt_id
      JOIN main.task_ledger l ON l.task_id=a.task_id
      JOIN main.worker_runs r ON r.attempt_id=a.attempt_id AND r.run_epoch=a.run_epoch
      WHERE a.task_id=? AND a.attempt_id=? AND a.node_id=? AND a.engine=? AND a.run_epoch=? AND a.turn_no=?
        AND a.status='running' AND a.slot_phase='held' AND a.lease_until>?
        AND p.phase='ready' AND l.status='running' AND l.active_attempt_id=a.attempt_id
        AND l.run_fence=r.gate_fence AND r.gate_fence=? AND r.stop_reason IS NULL ${approval}`)
      .get(sqliteText(taskId), sqliteText(attemptId), sqliteText(nodeId), sqliteText(engine),
        runNumber(runEpoch), runNumber(binding.turnNo), runNumber(nowMs, 0), sqliteText(binding.approvalRunFence));
  }
}
