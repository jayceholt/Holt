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
  readonly startEventId: string;
}

export type ConfirmStartedResult =
  | { readonly ok: true; readonly turnNo: number; readonly leaseUntil: TimestampMs }
  | { readonly ok: false; readonly reason: "stale_or_expired" };

type Time = TimestampMs | (() => TimestampMs);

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
  constructor(private readonly db: DatabaseSync, private readonly attempts: SqliteAttemptStore) {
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

  reserveNextSlot(now: Time, policy?: Partial<CoordinatorPolicy>): ReservedAttemptSlot | undefined {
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
      return { fence, dispatch, spec, baseOid, ticket, revision, startDeadline, startEventId };
    });
  }

  confirmStarted(fence: RunFence, now: Time, leaseMs = DEFAULT_COORDINATOR_POLICY.leaseMs): ConfirmStartedResult {
    const checked = validateRunFence(fence);
    if (!checked.ok) throw new RangeError(checked.errors.join(", "));
    integer(leaseMs, 1);
    const { taskId, attemptId, nodeId, runEpoch } = checked.value;
    return immediate<ConfirmStartedResult>(this.db, () => {
      const nowMs = sample(now);
      const leaseUntil = integer(nowMs + leaseMs);
      const row = this.db.prepare(`UPDATE task_attempt_schedules
        SET slot_phase = 'held', turn_no = turn_no + 1, lease_until = ?, updated_at = max(updated_at, ?)
        WHERE task_id = ? AND attempt_id = ? AND node_id = ? AND run_epoch = ?
          AND status = 'running' AND slot_phase = 'starting' AND lease_until > ?
          AND EXISTS (SELECT 1 FROM task_card_schedules WHERE task_id = ? AND current_attempt_id = ?)
        RETURNING turn_no`).get(leaseUntil, nowMs, taskId, attemptId, nodeId, runEpoch, nowMs, taskId, attemptId);
      if (!row) {
        // Distinguish an already-confirmed, current, unexpired matching fence (idempotent) from a stale/expired fence.
        const held = this.db.prepare(`SELECT turn_no, lease_until FROM task_attempt_schedules
          WHERE task_id = ? AND attempt_id = ? AND node_id = ? AND run_epoch = ?
            AND status = 'running' AND slot_phase = 'held' AND lease_until > ?
            AND EXISTS (SELECT 1 FROM task_card_schedules WHERE task_id = ? AND current_attempt_id = ?)`)
          .get(taskId, attemptId, nodeId, runEpoch, nowMs, taskId, attemptId);
        if (held) {
          return { ok: true, turnNo: Number(held.turn_no), leaseUntil: Number(held.lease_until) };
        }
        return { ok: false, reason: "stale_or_expired" };
      }
      requireOne(this.db.prepare(`UPDATE task_attempts SET phase = 'ready', updated_at = max(updated_at, ?)
        WHERE attempt_id = ?`).run(nowMs, attemptId));
      return { ok: true, turnNo: Number(row.turn_no), leaseUntil };
    });
  }
}
