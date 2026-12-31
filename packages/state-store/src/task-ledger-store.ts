import { registerDbOwner } from "./transaction.js";
import type { DatabaseSync } from "node:sqlite";
import {
  assertValidTaskTransition,
  parseArtifactUri,
  TASK_STATUS_TRANSITIONS,
  validateTaskDispatch,
  type ArtifactUri,
  type SessionId,
  type TaskDispatch,
  type TaskId,
  type TaskLedgerStore,
  type TaskRecord,
  type TaskStatus,
  type TimestampMs,
} from "@holt/contracts";
import { checkTimestamp, parseJson, selectColumns, sqliteText } from "./sqlite.js";

const columns = selectColumns("task_ledger");

function checkStatus(status: unknown): asserts status is TaskStatus {
  if (typeof status !== "string" || !Object.hasOwn(TASK_STATUS_TRANSITIONS, status)) {
    throw new RangeError("Invalid TaskStatus");
  }
}

function checkSummary(summary: unknown): asserts summary is string {
  if (typeof summary !== "string" || summary.trim().length === 0) {
    throw new Error("Task summary must be a non-empty string when provided");
  }
  sqliteText(summary);
}

function checkArtifacts(refs: unknown, task: TaskDispatch): asserts refs is ArtifactUri[] {
  if (!Array.isArray(refs)) throw new Error("artifactRefs must be an array");
  for (const uri of refs) {
    const parsed = parseArtifactUri(uri);
    if (parsed.nodeId !== task.nodeId || parsed.taskId !== task.taskId) {
      throw new Error("artifactRef must match task nodeId and taskId");
    }
  }
}

export function decodeTaskRecord(row: Record<string, unknown>): TaskRecord {
  const dispatch = validateTaskDispatch({
    taskId: row.task_id,
    sessionId: row.session_id,
    nodeId: row.node_id,
    engine: row.engine,
    goal: row.goal,
    constraints: parseJson(row.constraints_json, "task_ledger.constraints_json"),
    workspaceRef: row.workspace_ref,
    memoryHints: parseJson(row.memory_hints_json, "task_ledger.memory_hints_json"),
    createdAt: row.created_at,
  });
  if (row.has_null_byte || !dispatch.ok) throw new Error("Invalid task_ledger row");
  checkTimestamp(dispatch.value.createdAt);
  checkTimestamp(row.updated_at);
  if (row.updated_at < dispatch.value.createdAt) throw new Error("updatedAt precedes createdAt");
  checkStatus(row.status);
  if (row.summary !== null) checkSummary(row.summary);
  const artifactRefs = parseJson(row.artifact_refs_json, "task_ledger.artifact_refs_json");
  checkArtifacts(artifactRefs, dispatch.value);
  return {
    ...dispatch.value,
    status: row.status,
    ...(row.summary === null ? {} : { summary: row.summary }),
    artifactRefs,
    updatedAt: row.updated_at,
  };
}

export class SqliteTaskLedgerStore implements TaskLedgerStore {
  constructor(private readonly db: DatabaseSync) {
    registerDbOwner(this, db);
  }

  create(dispatch: TaskDispatch): TaskRecord {
    const validation = validateTaskDispatch(dispatch);
    if (!validation.ok) {
      throw new Error(`Invalid TaskDispatch: ${validation.errors.join("; ")}`);
    }

    checkTimestamp(dispatch.createdAt);
    const row = this.db.prepare(`
      INSERT INTO task_ledger (
        task_id, session_id, node_id, engine, status, goal, constraints_json,
        workspace_ref, memory_hints_json, summary, artifact_refs_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, NULL, '[]', ?, ?)
      RETURNING ${columns}
    `).get(
      dispatch.taskId, sqliteText(dispatch.sessionId), dispatch.nodeId, dispatch.engine,
      sqliteText(dispatch.goal), JSON.stringify([...dispatch.constraints]), sqliteText(dispatch.workspaceRef),
      JSON.stringify([...dispatch.memoryHints]), dispatch.createdAt, dispatch.createdAt,
    );
    if (!row) throw new Error("Task insert returned no row");
    return decodeTaskRecord(row);
  }

  get(taskId: TaskId): TaskRecord | undefined {
    const row = this.db.prepare(`SELECT ${columns} FROM task_ledger WHERE task_id = ?`).get(taskId);
    return row && decodeTaskRecord(row);
  }

  transition(
    taskId: TaskId,
    toStatus: TaskStatus,
    updatedAt: TimestampMs,
    patch?: { summary?: string; artifactRefs?: ArtifactUri[] },
  ): TaskRecord {
    checkTimestamp(updatedAt);
    const { summary, artifactRefs } = patch ?? {};
    if (summary !== undefined) checkSummary(summary);
    if (artifactRefs !== undefined && !Array.isArray(artifactRefs)) {
      throw new Error("artifactRefs must be an array when provided");
    }
    const refs = artifactRefs === undefined ? undefined : [...artifactRefs];

    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.db.prepare(`
        SELECT 1 FROM task_ledger WHERE task_id = ? AND (active_attempt_id IS NOT NULL OR run_fence IS NOT NULL)
        UNION ALL
        SELECT 1 FROM approval_requests WHERE task_id = ? AND phase IN ('pending','ready','started')
      `).get(taskId, taskId)) {
        throw new Error(`Execution-fenced task ${taskId} must transition via fenced approval/coordinator store`);
      }
      if (this.db.prepare("SELECT 1 FROM task_card_schedules WHERE task_id = ?").get(taskId)) {
        throw new Error(`Coordinator-managed task ${taskId} must transition via the task coordinator`);
      }
      if (this.db.prepare("SELECT 1 FROM task_cards WHERE card_id = ?").get(taskId)) {
        throw new Error(`Managed task ${taskId} must transition via SqliteTaskCardStore with Attempt fencing`);
      }
      const current = this.get(taskId);
      if (!current) throw new Error(`Task not found: ${taskId}`);

      assertValidTaskTransition(current.status, toStatus);
      if (updatedAt < current.updatedAt) throw new RangeError("updatedAt cannot move backwards");
      if (refs !== undefined) checkArtifacts(refs, current);

      const nextSummary = summary ?? current.summary ?? null;
      const nextArtifacts = refs ?? current.artifactRefs;
      const result = this.db.prepare(`
        UPDATE task_ledger SET status = ?, updated_at = ?, summary = ?, artifact_refs_json = ?
        WHERE task_id = ? AND status = ? AND active_attempt_id IS NULL AND run_fence IS NULL
          AND NOT EXISTS (SELECT 1 FROM task_cards WHERE card_id = ?)
      `).run(toStatus, updatedAt, nextSummary, JSON.stringify(nextArtifacts), taskId, current.status, taskId);
      if (Number(result.changes) !== 1) {
        throw new Error(`Concurrent state conflict transitioning task ${taskId} from ${current.status} to ${toStatus}`);
      }

      this.db.exec("COMMIT");
      return {
        ...current,
        status: toStatus,
        updatedAt,
        ...(nextSummary === null ? {} : { summary: nextSummary }),
        artifactRefs: nextArtifacts,
      };
    } catch (error) {
      try {
        if (this.db.isTransaction) this.db.exec("ROLLBACK");
      } catch {
        // SQLite may already have rolled back. Preserve the original error.
      }
      throw error;
    }
  }

  listBySession(sessionId: SessionId): TaskRecord[] {
    return this.db.prepare(`
      SELECT ${columns} FROM task_ledger WHERE session_id = ? ORDER BY created_at ASC, task_id ASC
    `).all(sqliteText(sessionId)).map(decodeTaskRecord);
  }

  listByStatus(status: TaskStatus): TaskRecord[] {
    checkStatus(status);
    return this.db.prepare(`
      SELECT ${columns} FROM task_ledger WHERE status = ? ORDER BY updated_at ASC, task_id ASC
    `).all(status).map(decodeTaskRecord);
  }
}
