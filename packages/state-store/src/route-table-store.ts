import type { DatabaseSync } from "node:sqlite";
import {
  validateRouteEntry,
  type RouteEntry,
  type RouteTableStore,
  type SessionId,
  type TaskId,
  type TimestampMs,
} from "@holt/contracts";

type RouteEntryRow = {
  route_key: string;
  binding_type: RouteEntry["bindingType"];
  channel: RouteEntry["channel"];
  session_id: SessionId;
  target_kind: RouteEntry["targetKind"];
  node_id: RouteEntry["nodeId"];
  engine: RouteEntry["engine"];
  active_task_id: TaskId | null;
  sticky_until: TimestampMs | null;
  updated_at: TimestampMs;
};

function assertValidTimestamp(nowMs: TimestampMs): void {
  if (!Number.isFinite(nowMs) || nowMs < 0) {
    throw new RangeError("nowMs must be a finite non-negative timestamp");
  }
}

function rowToRouteEntry(row: RouteEntryRow): RouteEntry {
  return {
    routeKey: row.route_key,
    bindingType: row.binding_type,
    channel: row.channel,
    sessionId: row.session_id,
    targetKind: row.target_kind,
    nodeId: row.node_id,
    engine: row.engine,
    ...(row.active_task_id !== null ? { activeTaskId: row.active_task_id } : {}),
    ...(row.sticky_until !== null ? { stickyUntil: row.sticky_until } : {}),
    updatedAt: row.updated_at,
  };
}

export class SqliteRouteTableStore implements RouteTableStore {
  constructor(private readonly db: DatabaseSync) {}

  getByKey(routeKey: string): RouteEntry | undefined {
    const row = this.db.prepare("SELECT * FROM route_entries WHERE route_key = ?")
      .get(routeKey) as RouteEntryRow | undefined;
    return row && rowToRouteEntry(row);
  }

  upsert(entry: RouteEntry): void {
    const validation = validateRouteEntry(entry);
    if (!validation.ok) {
      throw new Error(`Invalid RouteEntry: ${validation.errors.join("; ")}`);
    }
    this.db.prepare(`
      INSERT INTO route_entries (
        route_key, binding_type, channel, session_id, target_kind,
        node_id, engine, active_task_id, sticky_until, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(route_key) DO UPDATE SET
        binding_type = excluded.binding_type,
        channel = excluded.channel,
        session_id = excluded.session_id,
        target_kind = excluded.target_kind,
        node_id = excluded.node_id,
        engine = excluded.engine,
        active_task_id = excluded.active_task_id,
        sticky_until = excluded.sticky_until,
        updated_at = excluded.updated_at
    `).run(
      entry.routeKey, entry.bindingType, entry.channel, entry.sessionId, entry.targetKind,
      entry.nodeId, entry.engine, entry.activeTaskId ?? null, entry.stickyUntil ?? null,
      entry.updatedAt,
    );
  }

  deleteByKey(routeKey: string): boolean {
    const result = this.db.prepare("DELETE FROM route_entries WHERE route_key = ?").run(routeKey);
    return Number(result.changes) > 0;
  }

  listBySession(sessionId: SessionId): RouteEntry[] {
    const rows = this.db.prepare(`
      SELECT * FROM route_entries WHERE session_id = ?
      ORDER BY updated_at DESC, route_key ASC
    `).all(sessionId) as RouteEntryRow[];
    return rows.map(rowToRouteEntry);
  }

  findByActiveTaskId(taskId: TaskId, nowMs: TimestampMs): RouteEntry | undefined {
    assertValidTimestamp(nowMs);
    const row = this.db.prepare(`
      SELECT * FROM route_entries
      WHERE active_task_id = ?
        AND (binding_type != 'sticky_dm' OR (sticky_until IS NOT NULL AND sticky_until >= ?))
      ORDER BY updated_at DESC, route_key ASC LIMIT 1
    `).get(taskId, nowMs) as RouteEntryRow | undefined;
    return row && rowToRouteEntry(row);
  }

  pruneExpired(nowMs: TimestampMs): number {
    assertValidTimestamp(nowMs);
    const result = this.db.prepare(`
      DELETE FROM route_entries WHERE binding_type = 'sticky_dm' AND sticky_until < ?
    `).run(nowMs);
    return Number(result.changes);
  }
}
