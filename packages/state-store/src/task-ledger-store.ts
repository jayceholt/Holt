import type { DatabaseSync } from "node:sqlite";
import {
  assertValidTaskTransition,
  parseArtifactUri,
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

function decode(row: Record<string, unknown>): TaskRecord {
  return {
    taskId: row.task_id as TaskId,
    sessionId: row.session_id as SessionId,
    nodeId: row.node_id as TaskRecord["nodeId"],
    engine: row.engine as TaskRecord["engine"],
    status: row.status as TaskStatus,
    goal: row.goal as string,
    constraints: JSON.parse(row.constraints_json as string),
    workspaceRef: row.workspace_ref as string,
    memoryHints: JSON.parse(row.memory_hints_json as string),
    ...(row.summary === null ? {} : { summary: row.summary as string }),
    artifactRefs: JSON.parse(row.artifact_refs_json as string),
    createdAt: row.created_at as TimestampMs,
    updatedAt: row.updated_at as TimestampMs,
  };
}

export class SqliteTaskLedgerStore implements TaskLedgerStore {
  constructor(private readonly db: DatabaseSync) {}

  create(dispatch: TaskDispatch): TaskRecord {
    const validation = validateTaskDispatch(dispatch);
    if (!validation.ok) {
      throw new Error(`Invalid TaskDispatch: ${validation.errors.join("; ")}`);
    }

    const row = this.db.prepare(`
      INSERT INTO task_ledger (
        task_id, session_id, node_id, engine, status, goal, constraints_json,
        workspace_ref, memory_hints_json, summary, artifact_refs_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, NULL, '[]', ?, ?)
      RETURNING *
    `).get(
      dispatch.taskId, dispatch.sessionId, dispatch.nodeId, dispatch.engine,
      dispatch.goal, JSON.stringify(dispatch.constraints), dispatch.workspaceRef,
      JSON.stringify(dispatch.memoryHints), dispatch.createdAt, dispatch.createdAt,
    );
    return decode(row!);
  }

  get(taskId: TaskId): TaskRecord | undefined {
    const row = this.db.prepare("SELECT * FROM task_ledger WHERE task_id = ?").get(taskId);
    return row && decode(row);
  }

  transition(
    taskId: TaskId,
    toStatus: TaskStatus,
    updatedAt: TimestampMs,
    patch?: { summary?: string; artifactRefs?: ArtifactUri[] },
  ): TaskRecord {
    if (!Number.isFinite(updatedAt) || updatedAt < 0) {
      throw new RangeError("updatedAt must be a finite non-negative timestamp");
    }
    if (patch?.summary !== undefined &&
        (typeof patch.summary !== "string" || patch.summary.trim().length === 0)) {
      throw new Error("Task summary must be a non-empty string when provided");
    }
    if (patch?.artifactRefs !== undefined && !Array.isArray(patch.artifactRefs)) {
      throw new Error("artifactRefs must be an array when provided");
    }

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.get(taskId);
      if (!current) throw new Error(`Task not found: ${taskId}`);

      for (const uri of patch?.artifactRefs ?? []) {
        const parsed = parseArtifactUri(uri);
        if (parsed.nodeId !== current.nodeId || parsed.taskId !== current.taskId) {
          throw new Error("artifactRef must match task nodeId and taskId");
        }
      }
      assertValidTaskTransition(current.status, toStatus);

      const nextSummary = patch?.summary ?? current.summary ?? null;
      const nextArtifacts = patch?.artifactRefs !== undefined
        ? [...patch.artifactRefs]
        : current.artifactRefs;
      const result = this.db.prepare(`
        UPDATE task_ledger SET status = ?, updated_at = ?, summary = ?, artifact_refs_json = ?
        WHERE task_id = ? AND status = ?
      `).run(toStatus, updatedAt, nextSummary, JSON.stringify(nextArtifacts), taskId, current.status);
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
        this.db.exec("ROLLBACK");
      } catch {
        // SQLite may already have rolled back. Preserve the original error.
      }
      throw error;
    }
  }

  listBySession(sessionId: SessionId): TaskRecord[] {
    return this.db.prepare(`
      SELECT * FROM task_ledger WHERE session_id = ? ORDER BY created_at ASC, task_id ASC
    `).all(sessionId).map(decode);
  }

  listByStatus(status: TaskStatus): TaskRecord[] {
    return this.db.prepare(`
      SELECT * FROM task_ledger WHERE status = ? ORDER BY updated_at ASC, task_id ASC
    `).all(status).map(decode);
  }
}
