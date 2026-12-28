import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import {
  isAttemptIdHex, isValidSegmentId, type AttemptId, type CoordinatorAttempt, type CoordinatorResult,
  type CoordinatorTaskCard, type NodeId, type SchedulerLimit, type TaskId, type TimestampMs,
} from "@holt/contracts";
import { inImmediateTx, registerDbOwner } from "./transaction.js";
import { parseJson, selectColumns, sqliteText } from "./sqlite.js";
import { decodeTaskRecord } from "./task-ledger-store.js";

export function immediate<T>(db: DatabaseSync, action: () => T extends PromiseLike<unknown> ? never : T): T {
  return inImmediateTx<T>(db, action);
}

type Row = Record<string, SQLOutputValue>;

function attempt(row: Row): CoordinatorAttempt {
  return {
    attemptId: row.attempt_id, taskId: row.task_id, attemptNo: row.attempt_no,
    engine: row.engine, nodeId: row.node_id, workspaceRef: row.workspace_ref,
    baseOid: row.base_oid, status: row.status, slotPhase: row.slot_phase,
    runEpoch: row.run_epoch, turnNo: row.turn_no, leaseUntil: row.lease_until,
    hotUntil: row.hot_until, summary: row.summary,
    artifactRefs: parseJson(row.artifact_refs_json, "artifact_refs_json"),
    createdAt: row.created_at, updatedAt: row.updated_at,
  } as CoordinatorAttempt;
}

function decodeLimit(row: Row): SchedulerLimit {
  return {
    scopeId: row.scope_id as string, maxSlots: row.max_slots as number,
    workspaceRefs: parseJson(row.workspace_refs_json, "workspace_refs_json") as string[],
  };
}

export class SqliteCoordinatorStore {
  constructor(private readonly db: DatabaseSync) {
    registerDbOwner(this, db);
  }

  isManagedCard(taskId: TaskId): boolean {
    if (!isValidSegmentId(taskId)) throw new RangeError("Invalid taskId");
    return !!this.db.prepare("SELECT 1 FROM task_card_schedules WHERE task_id=?").get(taskId);
  }

  getCard(taskId: TaskId): CoordinatorTaskCard | undefined {
    if (!isValidSegmentId(taskId)) throw new RangeError("Invalid taskId");
    const row = this.db.prepare(`
      SELECT l.*, c.revision, c.task_kind, c.expected_horizon, c.acceptance_json, c.static_prefix_hash,
             s.prefix_manifest_ref, s.current_attempt_id, q.queue_position, q.priority
      FROM task_card_schedules s
      JOIN task_cards c ON c.card_id=s.task_id
      JOIN (SELECT ${selectColumns("task_ledger")} FROM task_ledger) l ON l.task_id=s.task_id
      JOIN task_attempt_schedules a ON a.task_id=s.task_id AND a.attempt_id=s.current_attempt_id
      LEFT JOIN task_queue q ON q.attempt_id=a.attempt_id
      WHERE s.task_id=?`).get(taskId);
    if (!row) return undefined;
    return {
      ...decodeTaskRecord(row),
      currentAttemptId: row.current_attempt_id as AttemptId,
      revision: row.revision as number,
      spec: {
        taskKind: row.task_kind as string,
        expectedHorizon: row.expected_horizon as "short" | "long",
        acceptanceCriteria: parseJson(row.acceptance_json, "acceptance_json") as string[],
        prefixManifestRef: row.prefix_manifest_ref as string,
        staticPrefixHash: row.static_prefix_hash as string,
      },
      queuePosition: row.queue_position as number | null,
      ...(row.priority === null ? {} : { queuePriority: row.priority === 1 ? "approval_resume" : "normal" }),
    };
  }

  getAttempt(attemptId: AttemptId): CoordinatorAttempt | undefined {
    if (!isAttemptIdHex(attemptId)) throw new RangeError("Invalid attemptId");
    const row = this.db.prepare("SELECT * FROM task_attempt_schedules WHERE attempt_id=?").get(attemptId);
    return row && attempt(row);
  }

  getCurrentAttempt(taskId: TaskId): CoordinatorAttempt | undefined {
    if (!isValidSegmentId(taskId)) throw new RangeError("Invalid taskId");
    const row = this.db.prepare(`SELECT a.* FROM task_card_schedules s JOIN task_attempt_schedules a
      ON s.task_id=a.task_id AND s.current_attempt_id=a.attempt_id WHERE s.task_id=?`).get(taskId);
    return row && attempt(row);
  }

  listAttempts(taskId: TaskId): readonly CoordinatorAttempt[] {
    if (!isValidSegmentId(taskId)) throw new RangeError("Invalid taskId");
    return this.db.prepare("SELECT * FROM task_attempt_schedules WHERE task_id=? ORDER BY attempt_no")
      .all(taskId).map(attempt);
  }

  getLimit(scopeId: string): SchedulerLimit | undefined {
    if (scopeId !== "*" && !isValidSegmentId(scopeId)) throw new RangeError("Invalid scopeId");
    const row = this.db.prepare("SELECT * FROM scheduler_limits WHERE scope_id=?").get(scopeId);
    return row && decodeLimit(row);
  }

  listLimits(): readonly SchedulerLimit[] {
    return this.db.prepare("SELECT * FROM scheduler_limits ORDER BY scope_id").all().map(decodeLimit);
  }

  setLimit({ scopeId, maxSlots, workspaceRefs }: SchedulerLimit): SchedulerLimit {
    if (scopeId !== "*" && !isValidSegmentId(scopeId)) throw new RangeError("Invalid scopeId");
    if (!Number.isSafeInteger(maxSlots) || maxSlots < 0) throw new RangeError("Invalid maxSlots");
    if (!Array.isArray(workspaceRefs)) throw new TypeError("Invalid workspaceRefs");
    const refs = [...workspaceRefs];
    if (refs.some(ref => !sqliteText(ref).trim()) || new Set(refs).size !== refs.length) {
      throw new RangeError("Invalid workspaceRefs");
    }
    return immediate(this.db, () => decodeLimit(this.db.prepare(`
      INSERT INTO scheduler_limits(scope_id,max_slots,workspace_refs_json) VALUES (?,?,?)
      ON CONFLICT(scope_id) DO UPDATE SET max_slots=excluded.max_slots,
        workspace_refs_json=excluded.workspace_refs_json RETURNING *`).get(scopeId, maxSlots, JSON.stringify(refs))!));
  }

  countOccupiedSlots(nodeId?: NodeId): number {
    if (nodeId !== undefined && !isValidSegmentId(nodeId)) throw new RangeError("Invalid nodeId");
    const query = "SELECT count(*) AS n FROM task_attempt_schedules WHERE slot_phase <> 'free'";
    const row = nodeId === undefined ? this.db.prepare(query).get()
      : this.db.prepare(query + " AND node_id=?").get(nodeId);
    return row!.n as number;
  }

  getCommandResult(sourceEventId: string): (CoordinatorResult & {
    readonly requestHash: string; readonly createdAt: TimestampMs;
  }) | undefined {
    if (!sqliteText(sourceEventId).trim()) throw new RangeError("Invalid sourceEventId");
    const row = this.db.prepare("SELECT * FROM task_command_results WHERE source_event_id=?").get(sourceEventId);
    return row && {
      taskId: row.task_id as TaskId, attemptId: row.attempt_id as AttemptId,
      revision: row.revision as number, deduplicated: true,
      requestHash: row.request_hash as string, createdAt: row.created_at as TimestampMs,
    };
  }
}
