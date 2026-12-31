import { createHash, randomBytes } from "node:crypto";
import { parkRun } from "./managed-approval.js";
import { invalidateInTx } from "./approval-store.js";
import { SqliteWorkerReceiptStore } from "./worker-receipt-store.js";
import { SqliteWorkerRunStore } from "./worker-run-store.js";
import type { AttemptId, AttemptStatus, TaskId } from "@holt/contracts";
import { checkInboxOwner, SqliteCoordinatorCardInboxTx, type CoordinatorCardInboxTx } from "./attempt-store.js";
import type { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_COORDINATOR_POLICY, isValidSegmentId, validateRunFence,
  type CardSpec, type CoordinatorPolicy, type NodeDescriptor, type NodeId,
  type NodeStatus, type RunFence, type TaskDispatch, type TimestampMs,
} from "@holt/contracts";
import type { SqliteAttemptStore } from "./attempt-store.js";
import { parseJson, sqliteText } from "./sqlite.js";
import { inImmediateTx as immediate, registerDbOwner } from "./transaction.js";

export interface ReservedAttemptSlot {
  readonly fence: RunFence;
  readonly dispatch: TaskDispatch;
  readonly spec: CardSpec;
  readonly baseOid: string;
  readonly ticket: number;
  readonly revision: number;
  readonly startDeadline: TimestampMs;
  readonly gateFence?: string;
  readonly startEventId: string;
}

export type ConfirmStartedResult =
  | { readonly ok: true; readonly gateFence?: string; readonly turnNo: number; readonly leaseUntil: TimestampMs }
  | { readonly ok: false; readonly reason: "stale_or_expired" };

type Time = TimestampMs | (() => TimestampMs);
export type HeartbeatResult = { ok: true; leaseUntil: TimestampMs } | { ok: false; reason: "stale_or_expired" };
export type SweptAttempt = RunFence & { readonly status: AttemptStatus };
export type WorkerRecoveryMode = "resume_approval" | "replace_attempt" | "fail_uncertain" | "finish_terminal";
export type ConfirmStoppedResult =
  | { readonly ok: true; readonly taskId: TaskId; readonly attemptId: AttemptId;
      readonly status: AttemptStatus; readonly requeued: boolean;
      readonly recoveryMode?: WorkerRecoveryMode; readonly replacementAttemptId?: AttemptId }
  | { readonly ok: false; readonly reason: "stale_or_not_draining" };
export interface StartupRepairResult {
  readonly starting: readonly RunFence[];
  readonly held: readonly RunFence[];
  readonly draining: readonly RunFence[];
  readonly repairedQueueCount: number;
  readonly revokedClaimAttempts: number;
}
export interface RecoveryOptions {
  cardInbox?: CoordinatorCardInboxTx;
  queueAgingMs?: number;
}


function integer(value: number, min = 0): number {
  if (!Number.isSafeInteger(value) || value < min) throw new RangeError("Invalid scheduling integer");
  return value;
}

function sample(now: Time) {
  return integer(typeof now === "function" ? now() : now);
}

function checkNode(id: NodeId, status: NodeStatus) {
  if (!isValidSegmentId(id) || !["online", "degraded", "offline"].includes(status)) {
    throw new RangeError("Invalid node ID or status");
  }
}

function requireOne(result: { changes: number | bigint }) {
  if (result.changes !== 1) throw new Error("Scheduling projection conflict");
}

export class SqliteSchedulingStore {
  constructor(private readonly db: DatabaseSync, private readonly attempts: SqliteAttemptStore,
    private readonly defaults: { workerRuntime?: boolean } = {}) {
    registerDbOwner(this, db);
  }

  registerNode(node: NodeDescriptor): void {
    const { nodeId, label, os, status, engines, tags, lastHeartbeatAt } = node;
    checkNode(nodeId, status);
    integer(lastHeartbeatAt);
    if (!sqliteText(label).trim() || !["windows", "macos", "linux"].includes(os) ||
        !Array.isArray(engines) || ![...engines].every(e => ["pi", "agy", "codex"].includes(e)) ||
        !Array.isArray(tags) || ![...tags].every(tag => sqliteText(tag).trim())) {
      throw new RangeError("Invalid node descriptor");
    }
    immediate(this.db, () => {
      this.db.prepare(`INSERT INTO nodes(node_id,label,os,status,engines_json,tags_json,last_heartbeat_at)
        VALUES (?,?,?,?,?,?,?) ON CONFLICT(node_id) DO UPDATE SET
        label=excluded.label, os=excluded.os, status=excluded.status, engines_json=excluded.engines_json,
        tags_json=excluded.tags_json, last_heartbeat_at=excluded.last_heartbeat_at`)
        .run(nodeId, label, os, status, JSON.stringify(engines), JSON.stringify(tags), lastHeartbeatAt);
    });
  }

  heartbeatNode(nodeId: NodeId, nowMs: TimestampMs, status?: NodeStatus): boolean {
    checkNode(nodeId, status === undefined ? "online" : status);
    integer(nowMs);
    return immediate(this.db, () => this.db.prepare(`UPDATE nodes SET last_heartbeat_at=?,
      status=coalesce(?,status) WHERE node_id=?`).run(nowMs, status ?? null, nodeId).changes === 1);
  }

  recomputeQueuePositions(now: Time, queueAgingMs = DEFAULT_COORDINATOR_POLICY.queueAgingMs) {
    const rank = () => this.attempts.recomputeQueuePositions(sample(now), integer(queueAgingMs, 1));
    return this.db.isTransaction ? rank() : immediate(this.db, rank);
  }

  reserveNextSlot(now: Time, policy?: Partial<CoordinatorPolicy>, options?: { workerRuntime?: boolean }): ReservedAttemptSlot | undefined {
    const effective = { ...DEFAULT_COORDINATOR_POLICY, ...policy };
    for (const [key, value] of Object.entries(effective)) integer(value, key === "nodeFreshMs" ? 0 : 1);

    return immediate(this.db, () => {
      const nowMs = sample(now);
      const freshAfter = Math.max(0, nowMs - effective.nodeFreshMs);
      // Compute aging priority inline without publishing intermediate queue_position mutations.
      const row = this.db.prepare(`
        WITH occupied AS (
          SELECT node_id, COUNT(*) AS used FROM task_attempt_schedules
          WHERE slot_phase <> 'free' GROUP BY node_id
        )
        SELECT q.ticket, a.task_id, a.attempt_id, a.run_epoch, a.engine, a.workspace_ref,
          a.base_oid, n.node_id, l.session_id, l.goal, l.constraints_json, l.memory_hints_json,
          l.created_at AS task_created_at, tc.task_kind, tc.acceptance_json, tc.expected_horizon,
          tc.static_prefix_hash, c.prefix_manifest_ref
        FROM task_queue q
        JOIN task_attempt_schedules a ON a.attempt_id = q.attempt_id
        JOIN task_card_schedules c ON c.task_id = a.task_id AND c.current_attempt_id = a.attempt_id
        JOIN task_cards tc ON tc.card_id = a.task_id
        JOIN task_ledger l ON l.task_id = a.task_id
        JOIN nodes n ON a.node_id IS NULL OR n.node_id = a.node_id
        JOIN scheduler_limits p ON p.scope_id = n.node_id
        JOIN scheduler_limits g ON g.scope_id = '*'
        LEFT JOIN occupied o ON o.node_id = n.node_id
        WHERE a.status = 'queued' AND a.slot_phase = 'free' AND l.status = 'queued'
          AND n.status = 'online' AND n.last_heartbeat_at BETWEEN ? AND ?
          AND EXISTS (SELECT 1 FROM json_each(n.engines_json) WHERE value = a.engine)
          AND EXISTS (SELECT 1 FROM json_each(p.workspace_refs_json) WHERE value = a.workspace_ref)
          AND COALESCE(o.used, 0) < p.max_slots
          AND (SELECT COUNT(*) FROM task_attempt_schedules WHERE slot_phase <> 'free') < g.max_slots
          AND NOT EXISTS (SELECT 1 FROM task_attempt_schedules old
            WHERE old.task_id = a.task_id AND old.slot_phase <> 'free')
        ORDER BY
          CASE WHEN ? - q.enqueued_at >= ? THEN 1 ELSE q.priority END DESC,
          q.ticket ASC,
          (n.node_id = l.node_id) DESC,
          CAST(COALESCE(o.used, 0) AS REAL) / p.max_slots ASC,
          n.node_id ASC
        LIMIT 1`).get(freshAfter, nowMs, nowMs, effective.queueAgingMs);
      if (!row) {
        this.attempts.recomputeQueuePositions(nowMs, effective.queueAgingMs);
        return undefined;
      }

      const taskId = row.task_id as string;
      const attemptId = row.attempt_id as string;
      const nodeId = row.node_id as string;
      const ticket = row.ticket as number;
      const startDeadline = integer(nowMs + effective.startTimeoutMs);
      const claimed = this.db.prepare(`UPDATE task_attempt_schedules
        SET node_id = ?, status = 'running', slot_phase = 'starting', run_epoch = run_epoch + 1,
            lease_until = ?, updated_at = max(updated_at, ?)
        WHERE attempt_id = ? AND task_id = ? AND run_epoch = ?
          AND status = 'queued' AND slot_phase = 'free' AND (node_id IS NULL OR node_id = ?)
          AND EXISTS (SELECT 1 FROM task_card_schedules WHERE task_id = ? AND current_attempt_id = ?)
        RETURNING run_epoch`).get(nodeId, startDeadline, nowMs, attemptId, taskId,
          row.run_epoch!, nodeId, taskId, attemptId);
      if (!claimed) throw new Error("Slot reservation conflict");

      requireOne(this.db.prepare(`UPDATE task_attempts SET node_id = ?, updated_at = max(updated_at, ?)
        WHERE attempt_id = ?`).run(nodeId, nowMs, attemptId));
      requireOne(this.db.prepare("DELETE FROM task_queue WHERE ticket = ? AND attempt_id = ?")
        .run(ticket, attemptId));
      requireOne(this.db.prepare(`UPDATE task_ledger SET status = 'running', node_id = ?,
        updated_at = max(updated_at, ?) WHERE task_id = ? AND status = 'queued'`).run(nodeId, nowMs, taskId));
      const sessionId = row.session_id as string;
      const engine = row.engine as TaskDispatch["engine"];
      this.attempts.updateRouteProjection(taskId, sessionId, nodeId, engine, nowMs);
      const revision = this.attempts.bumpRevision(taskId);
      this.attempts.recomputeQueuePositions(nowMs, effective.queueAgingMs, new Set([taskId]));

      const fence = { taskId, attemptId, nodeId, runEpoch: claimed.run_epoch as number };
      const dispatch: TaskDispatch = {
        taskId, sessionId, nodeId, engine, goal: row.goal as string,
        constraints: parseJson(row.constraints_json, "constraints_json") as string[],
        workspaceRef: row.workspace_ref as string,
        memoryHints: parseJson(row.memory_hints_json, "memory_hints_json") as string[],
        createdAt: row.task_created_at as number,
      };
      const spec: CardSpec = {
        taskKind: row.task_kind as string,
        acceptanceCriteria: parseJson(row.acceptance_json, "acceptance_json") as string[],
        expectedHorizon: row.expected_horizon as CardSpec["expectedHorizon"],
        staticPrefixHash: row.static_prefix_hash as string,
        prefixManifestRef: row.prefix_manifest_ref as string,
      };
      const baseOid = row.base_oid as string;
      const startEventId = JSON.stringify(["attempt.start", attemptId, fence.runEpoch]);
      this.attempts.enqueueMailboxOnce({ eventId: startEventId, direction: "outbound", taskId, nodeId,
        createdAt: nowMs, payload: { kind: "attempt.start", fence, dispatch, spec, baseOid } });
      this.attempts.emitTaskUpdated(taskId, nowMs);
      const priorRun = this.db.prepare("SELECT 1 FROM main.worker_runs WHERE attempt_id = ? LIMIT 1").get(attemptId);
      const run = priorRun || (options?.workerRuntime ?? this.defaults.workerRuntime)
        ? new SqliteWorkerRunStore(this.db).recordRunInTx({ attemptId, runEpoch: fence.runEpoch, nowMs }) : undefined;
      return { fence, dispatch, spec, baseOid, ticket, revision, startDeadline, startEventId,
        ...(run && { gateFence: run.gateFence }) };
    });
  }

  confirmStarted(fence: RunFence, now: Time, leaseMs = DEFAULT_COORDINATOR_POLICY.leaseMs,
    options?: { workerRuntime?: boolean }): ConfirmStartedResult {
    const checked = validateRunFence(fence);
    if (!checked.ok) throw new RangeError(checked.errors.join(", "));
    integer(leaseMs, 1);
    const { taskId, attemptId, nodeId, runEpoch } = checked.value;
    return immediate<ConfirmStartedResult>(this.db, () => {
      const nowMs = sample(now);
      const run = new SqliteWorkerRunStore(this.db).get(attemptId, runEpoch);
      if (run ? run.stopReason !== null : (options?.workerRuntime ?? this.defaults.workerRuntime)) {
        return { ok: false, reason: "stale_or_expired" };
      }
      const leaseUntil = integer(nowMs + leaseMs);
      const row = this.db.prepare(`UPDATE task_attempt_schedules
        SET slot_phase = 'held', turn_no = turn_no + 1, lease_until = ?, updated_at = max(updated_at, ?)
        WHERE task_id = ? AND attempt_id = ? AND node_id = ? AND run_epoch = ?
          AND status = 'running' AND slot_phase = 'starting' AND lease_until > ?
          AND EXISTS (SELECT 1 FROM task_card_schedules WHERE task_id = ? AND current_attempt_id = ?)
        RETURNING turn_no`).get(leaseUntil, nowMs, taskId, attemptId, nodeId, runEpoch, nowMs, taskId, attemptId);
      if (!row) {
        // Distinguish an already-confirmed, current, unexpired matching fence (including hot approval waits) from stale/expired.
        const held = this.db.prepare(`SELECT turn_no, lease_until FROM task_attempt_schedules
          WHERE task_id = ? AND attempt_id = ? AND node_id = ? AND run_epoch = ?
            AND status IN ('running', 'waiting_approval') AND slot_phase = 'held' AND lease_until > ?
            AND EXISTS (SELECT 1 FROM task_card_schedules WHERE task_id = ? AND current_attempt_id = ?)`)
          .get(taskId, attemptId, nodeId, runEpoch, nowMs, taskId, attemptId);
        if (held && (!run || this.db.prepare(`SELECT 1 FROM task_ledger
          WHERE task_id=? AND active_attempt_id=? AND run_fence=?`).get(taskId, attemptId, run.gateFence))) {
          return { ok: true, turnNo: Number(held.turn_no), ...(run && { gateFence: run.gateFence }), leaseUntil: Number(held.lease_until) };
        }
        return { ok: false, reason: "stale_or_expired" };
      }
      requireOne(this.db.prepare(`UPDATE task_attempts SET phase = 'ready', updated_at = max(updated_at, ?)
        WHERE attempt_id = ?`).run(nowMs, attemptId));
      const turnNo = Number(row.turn_no);
      if (run) {
        requireOne(this.db.prepare(`UPDATE task_ledger SET active_attempt_id=?,run_fence=?,updated_at=max(updated_at,?)
          WHERE task_id=? AND status='running' AND EXISTS (
            SELECT 1 FROM task_card_schedules c JOIN worker_runs r ON r.attempt_id=c.current_attempt_id
            WHERE c.task_id=? AND c.current_attempt_id=? AND r.run_epoch=? AND r.gate_fence=? AND r.stop_reason IS NULL)`)
          .run(attemptId, run.gateFence, nowMs, taskId, taskId, attemptId, runEpoch, run.gateFence));
        this.attempts.enqueueMailboxOnce({
          eventId: JSON.stringify(["attempt.wake", attemptId, runEpoch, "run_confirmed"]),
          direction: "outbound", taskId, nodeId, createdAt: nowMs,
          payload: { kind: "attempt.wake", fence: checked.value, reason: "run_confirmed", turnNo },
        });
      }
      return { ok: true, turnNo, leaseUntil, ...(run && { gateFence: run.gateFence }) };
    });
  }

  heartbeatAttempt(fence: RunFence, now: Time, leaseMs = DEFAULT_COORDINATOR_POLICY.leaseMs): HeartbeatResult {
    const { taskId, attemptId, nodeId, runEpoch } = checkedFence(fence);
    return immediate<HeartbeatResult>(this.db, () => {
      const time = sample(now);
      const leaseUntil = integer(time + integer(leaseMs, 1));
      const row = this.db.prepare(`UPDATE task_attempt_schedules SET lease_until=max(lease_until,?),updated_at=max(updated_at,?)
        WHERE task_id=? AND attempt_id=? AND node_id=? AND run_epoch=? AND slot_phase='held'
          AND status IN ('running','waiting_approval') AND lease_until>? AND (hot_until IS NULL OR hot_until>?)
          AND EXISTS (SELECT 1 FROM task_card_schedules WHERE task_id=? AND current_attempt_id=?) RETURNING lease_until`)
        .get(leaseUntil, time, taskId, attemptId, nodeId, runEpoch, time, time, taskId, attemptId);
      return row ? { ok: true, leaseUntil: Number(row.lease_until) } : { ok: false, reason: "stale_or_expired" };
    });
  }

  sweepExpiredLeasesAndHot(now: Time): readonly SweptAttempt[] {
    return immediate(this.db, () => {
      const time = sample(now);
      // Capture deadline order before draining clears both timestamps.
      const graceExpired = new Set(this.db.prepare(`SELECT attempt_id FROM task_attempt_schedules
        WHERE status='waiting_approval' AND slot_phase='held' AND hot_until<=? AND hot_until<=lease_until`)
        .all(time).map(row => row.attempt_id));
      const rows = this.db.prepare(`UPDATE task_attempt_schedules SET slot_phase='draining',
        lease_until=NULL,hot_until=NULL,updated_at=max(updated_at,?)
        WHERE slot_phase IN ('starting','held') AND (lease_until<=? OR hot_until<=?)
        RETURNING task_id,attempt_id,node_id,run_epoch,status`).all(time, time, time);
      return rows.map(row => {
        const fence = decodeFence(row);
        const runs = new SqliteWorkerRunStore(this.db);
        if (runs.getActive(fence.attemptId)?.runEpoch === fence.runEpoch) {
          const approval = graceExpired.has(fence.attemptId) && this.db.prepare(`SELECT approval_id FROM approval_requests
            WHERE task_id=? AND attempt_id=? AND phase IN ('pending','ready')`).get(fence.taskId, fence.attemptId);
          if (approval) parkRun(this.db, fence, String(approval.approval_id), time);
          else runs.markStoppedInTx({ ...fence, stopReason: "lease_expired", nowMs: time });
          this.clearFence(fence, time);
        }
        this.attempts.emitStop(fence, time);
        return { ...fence, status: row.status as AttemptStatus };
      });
    });
  }

  private clearFence({ taskId, attemptId }: RunFence, time: number) {
    this.db.prepare(`UPDATE task_ledger SET run_fence=NULL,updated_at=max(updated_at,?)
      WHERE task_id=? AND active_attempt_id=?`).run(time, taskId, attemptId);
  }

  markDrainingForSessionLost(fence: RunFence, now: Time,
    stopReason: "session_lost" | "protocol_fault" = "session_lost"): boolean {
    const { taskId, attemptId, nodeId, runEpoch } = checkedFence(fence);
    return immediate(this.db, () => {
      const time = sample(now);
      // Keep settlement possible until the receipt consumer acts or the lease expires.
      if (new SqliteWorkerReceiptStore(this.db).hasSettleableReceiptInTx(attemptId, runEpoch, time)) return false;
      const result = this.db.prepare(`UPDATE task_attempt_schedules SET slot_phase='draining',
        lease_until=NULL,hot_until=NULL,updated_at=max(updated_at,?)
        WHERE task_id=? AND attempt_id=? AND node_id=? AND run_epoch=? AND slot_phase='held'`)
        .run(time, taskId, attemptId, nodeId, runEpoch);
      if (result.changes !== 1) return false;
      if (new SqliteWorkerRunStore(this.db).markStoppedInTx({ attemptId, runEpoch, stopReason, nowMs: time })) {
        this.clearFence(fence, time);
      }
      this.attempts.emitStop(fence, time);
      return true;
    });
  }

  confirmStopped(fence: RunFence, now: Time, opts: RecoveryOptions & {
    recoveryStatus?: "queued" | "failed";
  } = {}): ConfirmStoppedResult {
    const { taskId, attemptId, nodeId, runEpoch } = checkedFence(fence);
    return immediate<ConfirmStoppedResult>(this.db, () => {
      const time = sample(now);
      const match = "task_id=? AND attempt_id=? AND node_id=? AND run_epoch=? AND slot_phase='draining'";
      const args = [taskId, attemptId, nodeId, runEpoch];
      const row = this.db.prepare(`SELECT status FROM task_attempt_schedules WHERE ${match}`).get(...args);
      if (!row) return { ok: false, reason: "stale_or_not_draining" };
      // Only execution confirmation makes a user stop terminal. Other drains retain their recovery policy.
      const userStop = (row.status === "running" || row.status === "waiting_approval") &&
        !!this.db.prepare(`SELECT 1 FROM mailbox_events WHERE event_id=? AND task_id=? AND node_id=?
          AND direction='outbound' AND json_extract(payload_json,'$.reason')='user'`)
          .get(JSON.stringify(["attempt.stop", attemptId, runEpoch]), taskId, nodeId);
      // Release the active-run uniqueness constraint before a recovery reservation.
      const runs = new SqliteWorkerRunStore(this.db);
      const workerRun = runs.get(attemptId, runEpoch);
      if (workerRun?.stopReason === null) {
        const stopReason = userStop ? "cancelled" : row.status === "cancelled" || row.status === "superseded" ? row.status :
          row.status === "running" || row.status === "waiting_approval" ? "session_lost" : "terminal";
        if (!runs.markStoppedInTx({ attemptId, runEpoch, stopReason, nowMs: time })) {
          throw new Error("Worker run stop conflict");
        }
      }
      const has = (state: string) => !!this.db.prepare(
        "SELECT 1 FROM task_approval_bindings WHERE attempt_id=? AND state=?").get(attemptId, state);
      // Execution may already have committed an external side effect.
      const started = has("executing") || !!this.db.prepare(
        "SELECT 1 FROM approval_requests WHERE attempt_id=? AND phase='started'").get(attemptId);
      const unsafe = started && (row.status === "running" || row.status === "waiting_approval" || row.status === "queued");
      const current = this.db.prepare("SELECT 1 FROM task_card_schedules WHERE task_id=? AND current_attempt_id=?")
        .get(taskId, attemptId);
      if (opts.cardInbox) checkInboxOwner(this.db, opts.cardInbox);
      if (workerRun) this.clearFence(fence, time);
      const parked = !unsafe && current && workerRun?.stopReason === "approval_park" &&
        row.status === "waiting_approval" && this.db.prepare(`SELECT phase FROM approval_requests
          WHERE approval_id=? AND task_id=? AND attempt_id=? AND phase IN ('pending','ready')`)
          .get(workerRun.parkedApprovalId, taskId, attemptId);
      const ready = parked && parked.phase === "ready";
      if (unsafe) {
        this.db.prepare("UPDATE approval_requests SET phase='uncertain' WHERE attempt_id=? AND phase='started'")
          .run(attemptId);
      } else if (!userStop && workerRun && current && !parked && (row.status === "running" || row.status === "waiting_approval")) {
        return this.replaceAttempt(fence, time, opts.queueAgingMs);
      }
      const recoveryMode: WorkerRecoveryMode = unsafe ? "fail_uncertain" : parked ? "resume_approval" : "finish_terminal";
      const status: AttemptStatus = unsafe ? "failed" : userStop ? "cancelled" : ready ? "queued" :
        row.status === "running" ? opts.recoveryStatus ?? "queued" : row.status as AttemptStatus;
      const changed = status !== row.status;
      requireOne(this.db.prepare(`UPDATE task_attempt_schedules SET slot_phase='free',status=?,
        lease_until=NULL,hot_until=NULL,updated_at=max(updated_at,?) WHERE ${match}`)
        .run(status, time, ...args));
      if (userStop) {
        this.db.prepare("UPDATE task_ledger SET active_attempt_id=NULL,run_fence=NULL WHERE task_id=? AND active_attempt_id=?")
          .run(taskId, attemptId);
      }
      if (changed && (status === "failed" || status === "cancelled")) {
        invalidateInTx(this.db, taskId, attemptId, time);
        this.db.prepare("DELETE FROM task_queue WHERE attempt_id=?").run(attemptId);
        this.db.prepare("UPDATE task_attempts SET phase='closed',updated_at=max(updated_at,?) WHERE attempt_id=?")
          .run(time, attemptId);
        this.db.prepare("UPDATE task_approval_bindings SET state='void' WHERE attempt_id=? AND state IN ('pending','ready')")
          .run(attemptId);
      }
      if (parked) new SqliteCoordinatorCardInboxTx(this.db).revokeAttemptClaims(fence, { runEpoch });
      else (opts.cardInbox ?? (workerRun || userStop ? new SqliteCoordinatorCardInboxTx(this.db) : undefined))?.revokeClaims(fence);
      let requeued = false;
      if (current) {
        if (changed) {
          requireOne(this.db.prepare("UPDATE task_ledger SET status=?,updated_at=max(updated_at,?) WHERE task_id=?")
            .run(status, time, taskId));
        }
        if (status === "queued") {
          requeued = this.db.prepare("INSERT OR IGNORE INTO task_queue(attempt_id,priority,enqueued_at) VALUES (?,?,?)")
            .run(attemptId, ready || has("ready") ? 1 : 0, time).changes === 1;
        }
        if (changed || requeued) this.attempts.recomputeQueuePositions(time,
          integer(opts.queueAgingMs ?? DEFAULT_COORDINATOR_POLICY.queueAgingMs, 1), changed ? new Set([taskId]) : undefined);
        if (changed) {
          this.attempts.bumpRevision(taskId);
          this.attempts.emitTaskUpdated(taskId, time);
        }
      }
      return { ok: true, taskId, attemptId, status, requeued, ...(workerRun && { recoveryMode }) };
    });
  }

  private replaceAttempt(fence: RunFence, time: number,
    agingMs = DEFAULT_COORDINATOR_POLICY.queueAgingMs): ConfirmStoppedResult {
    const { taskId, attemptId, runEpoch } = fence;
    const replacementAttemptId = randomBytes(16).toString("hex");
    invalidateInTx(this.db, taskId, attemptId, time);
    this.db.prepare("UPDATE task_approval_bindings SET state='void' WHERE attempt_id=? AND state IN ('pending','ready')")
      .run(attemptId);
    new SqliteCoordinatorCardInboxTx(this.db).revokeAttemptClaims(fence);
    requireOne(this.db.prepare(`UPDATE task_attempt_schedules SET status='superseded',slot_phase='free',
      lease_until=NULL,hot_until=NULL,updated_at=max(updated_at,?) WHERE attempt_id=? AND slot_phase='draining'`)
      .run(time, attemptId));
    requireOne(this.db.prepare("UPDATE task_attempts SET phase='superseded',updated_at=max(updated_at,?) WHERE attempt_id=?")
      .run(time, attemptId));
    this.db.prepare("DELETE FROM task_queue WHERE attempt_id=?").run(attemptId);
    requireOne(this.db.prepare(`INSERT INTO task_attempts (attempt_id,card_id,card_revision,node_id,engine,model,
      worktree_ref,phase,prefix_json,created_at,updated_at)
      SELECT ?,card_id,card_revision,node_id,engine,model,?,'preparing',prefix_json,?,?
      FROM task_attempts WHERE attempt_id=?`).run(replacementAttemptId, "a-" + replacementAttemptId, time, time, attemptId));
    requireOne(this.db.prepare(`INSERT INTO task_attempt_schedules
      (attempt_id,task_id,attempt_no,engine,workspace_ref,base_oid,status,created_at,updated_at)
      SELECT ?,task_id,attempt_no+1,engine,workspace_ref,base_oid,'queued',?,?
      FROM task_attempt_schedules WHERE attempt_id=?`).run(replacementAttemptId, time, time, attemptId));
    requireOne(this.db.prepare(`UPDATE task_card_schedules SET current_attempt_id=?
      WHERE task_id=? AND current_attempt_id=?`).run(replacementAttemptId, taskId, attemptId));
    requireOne(this.db.prepare(`UPDATE task_ledger SET status='queued',active_attempt_id=NULL,run_fence=NULL,
      summary=NULL,artifact_refs_json='[]',updated_at=max(updated_at,?) WHERE task_id=?`).run(time, taskId));
    this.db.prepare("INSERT INTO task_queue(attempt_id,priority,enqueued_at) VALUES (?,0,?)")
      .run(replacementAttemptId, time);
    this.attempts.recomputeQueuePositions(time, integer(agingMs, 1), new Set([taskId]));
    const revision = this.attempts.bumpRevision(taskId);
    this.attempts.emitTaskUpdated(taskId, time);
    const eventId = `worker-recovery:${attemptId}:${runEpoch}`;
    this.db.prepare(`INSERT OR IGNORE INTO task_command_results
      (source_event_id,request_hash,task_id,attempt_id,revision,created_at) VALUES (?,?,?,?,?,?)`)
      .run(eventId, createHash("sha256").update(eventId).digest("hex"), taskId, replacementAttemptId, revision, time);
    return { ok: true, taskId, attemptId, status: "superseded", requeued: true,
      recoveryMode: "replace_attempt", replacementAttemptId };
  }

  verifyAndRepairOnStartup(now: Time, opts: RecoveryOptions = {}): StartupRepairResult {
    return immediate(this.db, () => {
      const time = sample(now);
      const checks = [
        `SELECT task_id FROM task_attempt_schedules WHERE status IN ('queued','running','waiting_approval')
          GROUP BY task_id HAVING count(*)>1`,
        "SELECT task_id FROM task_attempt_schedules WHERE slot_phase<>'free' GROUP BY task_id HAVING count(*)>1",
        `SELECT c.task_id FROM task_card_schedules c LEFT JOIN task_ledger l USING(task_id)
          LEFT JOIN task_attempt_schedules a ON a.attempt_id=c.current_attempt_id AND a.task_id=c.task_id
          WHERE a.status IS NULL OR l.status IS NOT a.status OR a.status='superseded'`,
      ];
      checks.forEach((sql, i) => {
        if (this.db.prepare(sql).get()) throw new Error("Coordinator invariant violated: " + (i + 1));
      });
      if (opts.cardInbox) checkInboxOwner(this.db, opts.cardInbox);
      const stale = this.db.prepare(`SELECT a.* FROM task_attempt_schedules a
        WHERE EXISTS (SELECT 1 FROM card_inbox i WHERE i.attempt_id=a.attempt_id AND i.status='claimed'
          AND NOT EXISTS (SELECT 1 FROM worker_runs r WHERE r.attempt_id=a.attempt_id AND r.stop_reason='approval_park'
            AND i.applying_at IS NOT NULL AND r.parked_card_seq=i.card_seq AND r.parked_claim_epoch=i.claim_epoch
            AND a.status IN ('waiting_approval','queued')))
          AND NOT EXISTS (SELECT 1 FROM task_card_schedules c WHERE c.task_id=a.task_id
            AND c.current_attempt_id=a.attempt_id AND a.status IN ('running','waiting_approval') AND a.slot_phase IN ('starting','held')
            AND a.node_id IS NOT NULL AND a.run_epoch>0
            AND (a.lease_until>? OR (a.status='waiting_approval' AND a.slot_phase='held'
              AND a.hot_until IS NOT NULL AND a.hot_until<=a.lease_until
              AND EXISTS (SELECT 1 FROM approval_requests p WHERE p.task_id=a.task_id
                AND p.attempt_id=a.attempt_id AND p.phase IN ('pending','ready')))))`).all(time);
      const inbox = new SqliteCoordinatorCardInboxTx(this.db);
      for (const row of stale) {
        if (row.status === "waiting_approval" || row.status === "queued") {
          inbox.revokeAttemptClaims({ taskId: String(row.task_id), attemptId: String(row.attempt_id) }, {});
        } else if (row.node_id === null || row.run_epoch === 0) {
          inbox.revokeAttemptClaims({ taskId: String(row.task_id), attemptId: String(row.attempt_id) });
        } else (opts.cardInbox ?? inbox).revokeClaims(decodeFence(row));
      }
      const revokedClaimAttempts = stale.length;
      const queued = `SELECT a.attempt_id FROM task_attempt_schedules a JOIN task_card_schedules c USING(task_id)
        WHERE a.status='queued' AND c.current_attempt_id=a.attempt_id`;
      const removed = this.db.prepare(`DELETE FROM task_queue WHERE attempt_id NOT IN (${queued})`).run();
      const added = this.db.prepare(`INSERT INTO task_queue(attempt_id,priority,enqueued_at)
        SELECT q.attempt_id,EXISTS(SELECT 1 FROM task_approval_bindings b WHERE b.attempt_id=q.attempt_id AND state='ready')
          OR EXISTS(SELECT 1 FROM approval_requests p WHERE p.attempt_id=q.attempt_id AND phase='ready'),?
        FROM (${queued}) q WHERE NOT EXISTS (SELECT 1 FROM task_queue t WHERE t.attempt_id=q.attempt_id)
        ORDER BY q.attempt_id`).run(time);
      this.attempts.recomputeQueuePositions(time, integer(opts.queueAgingMs ?? DEFAULT_COORDINATOR_POLICY.queueAgingMs, 1));
      const slots = { starting: [] as RunFence[], held: [] as RunFence[], draining: [] as RunFence[] };
      for (const row of this.db.prepare("SELECT * FROM task_attempt_schedules WHERE slot_phase<>'free'").all()) {
        slots[row.slot_phase as keyof typeof slots].push(decodeFence(row));
      }
      return { ...slots, repairedQueueCount: Number(removed.changes) + Number(added.changes), revokedClaimAttempts };
    });
  }
}

function checkedFence(fence: RunFence) {
  const checked = validateRunFence(fence);
  if (!checked.ok) throw new RangeError(checked.errors.join(", "));
  return { ...checked.value };
}

function decodeFence(row: Record<string, unknown>): RunFence {
  return checkedFence({ taskId: row.task_id as string, attemptId: row.attempt_id as string,
    nodeId: row.node_id as string, runEpoch: Number(row.run_epoch) });
}
