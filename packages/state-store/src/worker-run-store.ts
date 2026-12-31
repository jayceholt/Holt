import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { SqliteTaskCardStore } from "./task-card-store.js";
import { readProposal } from "./approval-store.js";
import { toolCallFingerprint, type TaskId, validateRunFence, type RunFence, isApprovalRunFenceUuid, type AttemptId, type TimestampMs, type WorkerEngine,
  type WorkerRunBinding, type WorkerRunStopReason } from "@holt/contracts";
import { sqliteText } from "./sqlite.js";
import { inImmediateTx } from "./transaction.js";

interface ToolCallIdentity {
  binding: WorkerRunBinding;
  toolCallId: string;
  fingerprint: string;
  now: () => TimestampMs;
}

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

  verifyAndRecordToolCall(input: ToolCallIdentity) {
    return inImmediateTx(this.db, () => this.verifyAndRecordToolCallInTx(input));
  }

  verifyAndRecordToolCallInTx({ binding, toolCallId, fingerprint, now }: ToolCallIdentity):
    "claimed" | "duplicate" | "conflict" | "stale" | "consumed" | "unknown" {
    if (!this.db.isTransaction) throw new Error("Tool identity write requires a transaction");
    const { taskId, attemptId } = binding.fence;
    const nowMs = now();
    const attempt = new SqliteTaskCardStore(this.db).getAttempt(attemptId);
    if (!attempt || !this.isRunFenceActiveInTx(binding, attempt.engine, nowMs)) return "stale";
    if (!sqliteText(toolCallId).trim() || !/^[a-f0-9]{64}$/.test(fingerprint)) return "conflict";
    const key = "worker-tool-call:" + attemptId + ":" + toolCallId;
    // Older approvals predate the identity record. A rewrite can change the persisted args.
    const approval = this.db.prepare(`SELECT tool_name,proposal_json,phase FROM approval_requests
      WHERE task_id=? AND attempt_id=? AND tool_call_id=?`).get(taskId, attemptId, toolCallId);
    const row = this.db.prepare(`SELECT request_hash,task_id,attempt_id FROM task_command_results
      WHERE source_event_id=?`).get(key);
    if (row && (row.request_hash !== fingerprint || row.task_id !== taskId || row.attempt_id !== attemptId)) {
      return "conflict";
    }
    if (!row && approval && toolCallFingerprint(String(approval.tool_name), readProposal(approval.proposal_json).args) !== fingerprint) {
      return "conflict";
    }
    if (approval) return approval.phase === "done" ? "consumed" : "unknown";
    if (row) return "duplicate";
    const inserted = this.db.prepare(`INSERT OR IGNORE INTO task_command_results
      (source_event_id,request_hash,task_id,attempt_id,revision,created_at)
      SELECT ?,?,card_id,attempt_id,card_revision,? FROM task_attempts WHERE card_id=? AND attempt_id=?`)
      .run(key, fingerprint, runNumber(nowMs, 0), taskId, attemptId);
    return inserted.changes === 1 ? "claimed" : "unknown";
  }

  getApprovalRun(input: RunFence, now: () => TimestampMs = Date.now) {
    const checked = validateRunFence(input);
    if (!checked.ok) return;
    const fence = checked.value;
    return inImmediateTx(this.db, () => {
      const row = this.db.prepare(`SELECT a.turn_no,a.status,r.gate_fence,p.approval_id
        FROM task_attempt_schedules a JOIN worker_runs r USING(attempt_id,run_epoch)
        JOIN task_card_schedules c ON c.task_id=a.task_id AND c.current_attempt_id=a.attempt_id
        JOIN task_ledger l ON l.task_id=a.task_id AND l.active_attempt_id=a.attempt_id
        JOIN approval_requests p ON p.task_id=a.task_id AND p.attempt_id=a.attempt_id AND p.phase='ready'
        WHERE a.task_id=? AND a.attempt_id=? AND a.node_id=? AND a.run_epoch=?
          AND a.slot_phase='held' AND a.lease_until>? AND r.stop_reason IS NULL
          AND l.status=a.status AND l.run_fence=r.gate_fence
          AND (a.status='waiting_approval' OR (a.status='running' AND EXISTS (
            SELECT 1 FROM worker_runs old WHERE old.attempt_id=a.attempt_id AND old.run_epoch=a.run_epoch-1
              AND old.stop_reason='approval_park' AND old.parked_approval_id=p.approval_id)))`)
        .get(fence.taskId, fence.attemptId, fence.nodeId, fence.runEpoch, runNumber(now(), 0));
      if (!row) return;
      const attempt = new SqliteTaskCardStore(this.db).getAttempt(fence.attemptId);
      if (!attempt) return;
      return { engine: attempt.engine, prefix: attempt.prefix, approvalId: String(row.approval_id),
        path: row.status === "running" ? "cold" as const : "hot" as const,
        binding: { fence, turnNo: Number(row.turn_no), approvalRunFence: String(row.gate_fence) } };
    });
  }

  getWaitingApprovalId(input: RunFence): string | undefined {
    const checked = validateRunFence(input);
    if (!checked.ok) return;
    const { taskId, attemptId, nodeId, runEpoch } = checked.value;
    const row = this.db.prepare(`SELECT p.approval_id
      FROM task_attempt_schedules a
      JOIN task_card_schedules c ON c.task_id=a.task_id AND c.current_attempt_id=a.attempt_id
      JOIN worker_runs r ON r.attempt_id=a.attempt_id AND r.run_epoch=a.run_epoch
      JOIN task_ledger t ON t.task_id=a.task_id AND t.active_attempt_id=a.attempt_id
      JOIN approval_requests p ON p.task_id=a.task_id AND p.attempt_id=a.attempt_id
      WHERE a.task_id=? AND a.attempt_id=? AND a.node_id=? AND a.run_epoch=?
        AND a.slot_phase='held' AND a.status IN ('waiting_approval','running')
        AND r.stop_reason IS NULL AND t.run_fence=r.gate_fence
        AND p.phase IN ('pending','ready','started')
      LIMIT 1`)
      .get(taskId, attemptId, nodeId, runEpoch);
    if (row) return String(row.approval_id);
  }

  isWaitingApproval(input: RunFence) {
    return this.getWaitingApprovalId(input) !== undefined;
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
      // Only the first turn of this generation can inherit the previous park.
      const previous = fence.runEpoch > 1 && !this.db.prepare(`SELECT 1 FROM worker_receipts
        WHERE attempt_id=? AND run_epoch=? AND turn_no<? AND outcome IN ('progress','continue_card_inbox')`)
        .get(fence.attemptId, fence.runEpoch, binding.turnNo)
        ? this.get(fence.attemptId, fence.runEpoch - 1) : undefined;
      const parked = previous?.stopReason === "approval_park" && this.db.prepare(`SELECT i.card_seq,i.claim_epoch FROM card_inbox i
        JOIN worker_runs r ON r.attempt_id=i.attempt_id AND r.parked_card_seq=i.card_seq
          AND r.parked_claim_epoch=i.claim_epoch AND r.stop_reason='approval_park'
        JOIN approval_requests p ON p.approval_id=r.parked_approval_id AND p.phase='done'
        WHERE i.card_id=? AND i.attempt_id=? AND i.status='claimed' AND i.applying_at IS NOT NULL
          AND r.run_epoch=?`).get(fence.taskId, fence.attemptId, fence.runEpoch - 1);
      return { binding, engine, model, prefix,
        ...(previous?.stopReason === "approval_park" && previous.parkedApprovalId &&
          { parkedApprovalId: previous.parkedApprovalId }),
        ...(parked && { parkedClaim: {
        cardId: fence.taskId, attemptId: fence.attemptId, cardSeq: Number(parked.card_seq), claimEpoch: Number(parked.claim_epoch),
      } }) };
    });
  }

  listOccupiedRuns(nodeId: string) {
    const rows = this.db.prepare(`SELECT a.task_id, a.attempt_id, a.run_epoch, a.slot_phase, r.gate_fence, r.stop_reason
      FROM task_attempt_schedules a LEFT JOIN worker_runs r USING(attempt_id,run_epoch)
      WHERE a.node_id=? AND a.slot_phase<>'free'`).all(sqliteText(nodeId));
    return rows.map(row => {
      if (!row.gate_fence) throw new Error("Occupied worker slot missing generation");
      const fence = { taskId: String(row.task_id), attemptId: String(row.attempt_id),
        nodeId, runEpoch: Number(row.run_epoch) };
      return { fence, slot: String(row.slot_phase), reason: row.stop_reason as WorkerRunStopReason | null };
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
