import { registerDbOwner } from "./transaction.js";
import type { DatabaseSync } from "node:sqlite";
import {
  validateRouteEntry,
  type RouteEntry,
  type RouteTableStore,
  type SessionId,
  type TaskId,
  type TimestampMs,
} from "@holt/contracts";
import { checkTimestamp, selectColumns, sqliteText } from "./sqlite.js";

const columns = selectColumns("route_entries");

function assertValidTimestamp(nowMs: TimestampMs): void {
  if (!Number.isFinite(nowMs) || nowMs < 0) {
    throw new RangeError("nowMs must be a finite non-negative timestamp");
  }
}

function rowToRouteEntry(row: Record<string, unknown>): RouteEntry {
  const validation = validateRouteEntry({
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
  });
  if (row.has_null_byte || !validation.ok) throw new Error("Invalid route_entries row");
  checkTimestamp(validation.value.updatedAt);
  if (validation.value.stickyUntil !== undefined) checkTimestamp(validation.value.stickyUntil);
  return validation.value;
}

export class SqliteRouteTableStore implements RouteTableStore {
  constructor(private readonly db: DatabaseSync) {
    registerDbOwner(this, db);
  }

  getByKey(routeKey: string): RouteEntry | undefined {
    const row = this.db.prepare(`SELECT ${columns} FROM route_entries WHERE route_key = ?`)
      .get(sqliteText(routeKey));
    return row && rowToRouteEntry(row);
  }

  upsert(entry: RouteEntry): void {
    const validation = validateRouteEntry(entry);
    if (!validation.ok) {
      throw new Error(`Invalid RouteEntry: ${validation.errors.join("; ")}`);
    }
    checkTimestamp(entry.updatedAt);
    if (entry.stickyUntil !== undefined) checkTimestamp(entry.stickyUntil);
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
      sqliteText(entry.routeKey), entry.bindingType, entry.channel, sqliteText(entry.sessionId), entry.targetKind,
      entry.nodeId, entry.engine, entry.activeTaskId ?? null, entry.stickyUntil ?? null,
      entry.updatedAt,
    );
  }

  deleteByKey(routeKey: string): boolean {
    const result = this.db.prepare("DELETE FROM route_entries WHERE route_key = ?").run(sqliteText(routeKey));
    return Number(result.changes) > 0;
  }

  listBySession(sessionId: SessionId): RouteEntry[] {
    const rows = this.db.prepare(`
      SELECT ${columns} FROM route_entries WHERE session_id = ?
      ORDER BY updated_at DESC, route_key ASC
    `).all(sqliteText(sessionId));
    return rows.map(rowToRouteEntry);
  }

  findByActiveTaskId(taskId: TaskId, nowMs: TimestampMs): RouteEntry | undefined {
    assertValidTimestamp(nowMs);
    const row = this.db.prepare(`
      SELECT ${columns} FROM route_entries
      WHERE active_task_id = ?
        AND (binding_type != 'sticky_dm' OR (sticky_until IS NOT NULL AND sticky_until >= ?))
      ORDER BY updated_at DESC, route_key ASC LIMIT 1
    `).get(taskId, nowMs);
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
