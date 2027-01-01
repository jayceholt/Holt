import { registerDbOwner, requireTransaction } from "./transaction.js";
import type { DatabaseSync } from "node:sqlite";
import {
  validateIngressInboxEnqueueInput,
  type IngressInboxClaimOptions,
  type IngressInboxEnqueueInput,
  type IngressInboxEnqueueResult,
  type IngressInboxListOptions,
  type IngressInboxRecord,
  type IngressInboxRecoveryOptions,
  type IngressInboxRecoveryResult,
  type IngressInboxStatus,
  type IngressInboxStore,
} from "@holt/contracts";
import { checkTimestamp, parseJson, selectColumns, sqliteText } from "./sqlite.js";

const columns = selectColumns("ingress_inbox");

function inImmediateTx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* Preserve the original error. */ }
    throw error;
  }
}

function positive(value: unknown): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new RangeError("Expected a positive safe integer");
  }
}

function nonnegative(value: unknown): asserts value is number {
  checkTimestamp(value);
  if (!Number.isSafeInteger(value)) throw new RangeError("Expected a nonnegative safe integer");
}

function isStatus(value: unknown): value is IngressInboxStatus {
  return value === "pending" || value === "processing" || value === "done" || value === "failed";
}

function toRecord(row: Record<string, unknown>): IngressInboxRecord {
  try {
    const { inbox_seq: inboxSeq, attempts, created_at: createdAt, updated_at: updatedAt,
      status, last_error: lastError } = row;
    positive(inboxSeq);
    nonnegative(attempts);
    nonnegative(createdAt);
    nonnegative(updatedAt);
    if (row.has_null_byte || updatedAt < createdAt || !isStatus(status) ||
        (status === "processing" && attempts < 1) ||
        (lastError !== null && typeof lastError !== "string")) throw new Error();
    if (lastError !== null) sqliteText(lastError);
    const result = validateIngressInboxEnqueueInput({
      sourceEventId: row.source_event_id,
      laneKey: row.lane_key,
      priority: row.priority,
      category: row.category,
      payload: parseJson(row.payload_json, "ingress_inbox.payload_json"),
      createdAt,
    });
    if (!result.ok) throw new Error();
    return { ...result.value, inboxSeq, status, attempts, updatedAt,
      ...(lastError === null ? {} : { lastError }) };
  } catch {
    throw new Error("Invalid ingress_inbox row");
  }
}

const webFilter = `AND category='prompt' AND json_extract(payload_json,'$.source')='web_prompt'
  AND json_extract(payload_json,'$.envelope.channel')='web_client'`;

export class SqliteIngressInboxStore implements IngressInboxStore {
  private readonly predicate: (alias: "p" | "h", webOnly?: boolean) => string;
  private readonly params: readonly string[];

  constructor(private readonly db: DatabaseSync, { webOnly, scheduledWakeSpaceId: spaceId }:
    { webOnly?: boolean; scheduledWakeSpaceId?: string } = {}) {
    if (spaceId !== undefined && (webOnly !== undefined || !sqliteText(spaceId).trim()))
      throw new RangeError("Invalid ingress inbox filter");
    this.params = spaceId === undefined ? [] : [spaceId];
    this.predicate = (alias, onlyWeb) => (spaceId === undefined ? "" :
      `AND ${alias}.category='scheduled_wake' AND EXISTS (
        SELECT 1 FROM trigger_runs r JOIN triggers t USING(trigger_id)
        WHERE r.inbox_seq=${alias}.inbox_seq AND r.status='enqueued' AND t.space_id=?
      )`) + (webOnly || onlyWeb ? webFilter : "");
    registerDbOwner(this, db);
  }

  enqueue(input: IngressInboxEnqueueInput): IngressInboxEnqueueResult {
    return inImmediateTx(this.db, () => this.enqueueInTx(input));
  }

  enqueueInTx(input: IngressInboxEnqueueInput): IngressInboxEnqueueResult {
    requireTransaction(this.db);
    const result = validateIngressInboxEnqueueInput(input);
    if (!result.ok) throw new RangeError("Invalid IngressInboxEnqueueInput: " + result.errors.join(", "));
    const v = result.value;
    const payloadJson = sqliteText(JSON.stringify(v.payload));
    const [inserted] = this.db.prepare(`
      INSERT INTO ingress_inbox (source_event_id, lane_key, priority, category, payload_json,
                                 status, attempts, last_error, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'pending', 0, NULL, ?, ?)
      ON CONFLICT(source_event_id) DO NOTHING RETURNING ${columns}
    `).all(v.sourceEventId, v.laneKey, v.priority, v.category, payloadJson, v.createdAt, v.createdAt);
    if (inserted) return { record: toRecord(inserted), deduplicated: false };
    const existing = this.getBySourceEventId(v.sourceEventId);
    if (!existing) throw new Error("Invalid ingress_inbox row");
    if (existing.laneKey !== v.laneKey || existing.category !== v.category) {
      throw new Error("Conflicting ingress_inbox source_event_id for different lane or category");
    }
    return { record: existing, deduplicated: true };
  }

  getBySeq(inboxSeq: number) {
    positive(inboxSeq);
    const row = this.db.prepare(`SELECT ${columns} FROM ingress_inbox WHERE inbox_seq = ?`).get(inboxSeq);
    return row ? toRecord(row) : undefined;
  }

  getBySourceEventId(sourceEventId: string) {
    const row = this.db.prepare(`SELECT ${columns} FROM ingress_inbox WHERE source_event_id = ?`)
      .get(sqliteText(sourceEventId));
    return row ? toRecord(row) : undefined;
  }

  claimNext(options: IngressInboxClaimOptions) {
    if (!options || typeof options !== "object" ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(options))) {
      throw new RangeError("Expected plain claim options");
    }
    const { nowMs, priority, excludeLanes = [] } = options;
    nonnegative(nowMs);
    if (priority !== undefined && priority !== "fast" && priority !== "normal") {
      throw new RangeError("Invalid priority");
    }
    if (!Array.isArray(excludeLanes)) throw new RangeError("Invalid excluded lanes");
    const excluded = JSON.stringify(Array.from(excludeLanes, sqliteText));
    return inImmediateTx(this.db, () => {
      const candidate = this.db.prepare(`
        SELECT ${columns} FROM ingress_inbox AS p
        WHERE p.status = 'pending' ${this.predicate("p", options.webOnly)}
          AND (? IS NULL OR p.priority = ?)
          AND NOT EXISTS (SELECT 1 FROM json_each(?) AS e WHERE e.value = p.lane_key)
          AND NOT EXISTS (SELECT 1 FROM ingress_inbox AS a
                          WHERE a.lane_key = p.lane_key AND a.status = 'processing')
          AND NOT EXISTS (SELECT 1 FROM ingress_inbox AS h
                          WHERE h.lane_key = p.lane_key AND h.status = 'pending'
                            AND h.inbox_seq < p.inbox_seq ${this.predicate("h", options.webOnly)})
        ORDER BY p.priority ASC, p.inbox_seq ASC LIMIT 1
      `).get(...this.params, priority ?? null, priority ?? null, excluded, ...this.params);
      if (!candidate) return undefined;
      // Validate before mutating so corrupted pending rows fail closed instead of being silently repaired.
      const decoded = toRecord(candidate);
      const [row] = this.db.prepare(`
        UPDATE ingress_inbox
        SET status = 'processing', attempts = attempts + 1,
            updated_at = CASE WHEN ? >= updated_at THEN ? ELSE updated_at END
        WHERE inbox_seq = ? AND status = 'pending'
        RETURNING ${columns}
      `).all(nowMs, nowMs, decoded.inboxSeq);
      return row ? toRecord(row) : undefined;
    });
  }

  markDone(inboxSeq: number, expectedAttempts: number, nowMs: number) {
    return this.finish(inboxSeq, expectedAttempts, nowMs, "done", null);
  }

  markFailed(inboxSeq: number, expectedAttempts: number, lastError: string, nowMs: number) {
    sqliteText(lastError);
    if (lastError.length > 512) {
      const unit = lastError.charCodeAt(511);
      lastError = lastError.slice(0, unit >= 0xd800 && unit <= 0xdbff ? 511 : 512);
    }
    if (!lastError.trim()) throw new RangeError("Expected a nonblank error");
    return this.finish(inboxSeq, expectedAttempts, nowMs, "failed", lastError);
  }

  private finish(inboxSeq: number, expectedAttempts: number, nowMs: number,
                 status: "done" | "failed", lastError: string | null) {
    positive(inboxSeq);
    positive(expectedAttempts);
    nonnegative(nowMs);
    return inImmediateTx(this.db, () => {
      const existing = this.db.prepare(
        `SELECT ${columns} FROM ingress_inbox WHERE inbox_seq = ? AND status = 'processing' AND attempts = ?`,
      ).get(inboxSeq, expectedAttempts);
      if (!existing) return false;
      toRecord(existing);
      const result = this.db.prepare(`
        UPDATE ingress_inbox SET status = ?, last_error = ?,
          updated_at = CASE WHEN ? >= updated_at THEN ? ELSE updated_at END
        WHERE inbox_seq = ? AND status = 'processing' AND attempts = ?
      `).run(status, lastError, nowMs, nowMs, inboxSeq, expectedAttempts);
      return Number(result.changes) === 1;
    });
  }

  recoverProcessing(nowMs: number, options?: IngressInboxRecoveryOptions): IngressInboxRecoveryResult {
    const olderThanMs = options?.olderThanMs ?? 0;
    const maxAttempts = options?.maxAttempts ?? 3;
    nonnegative(nowMs);
    nonnegative(olderThanMs);
    positive(maxAttempts);
    const cutoff = Math.max(-1, nowMs - olderThanMs);
    return inImmediateTx(this.db, () => {
      const candidates = this.db.prepare(`
        SELECT ${columns} FROM ingress_inbox AS p
        WHERE status = 'processing' AND (? = 0 OR updated_at <= ?) ${this.predicate("p", options?.webOnly)}
      `).all(olderThanMs, cutoff, ...this.params);
      for (const candidate of candidates) {
        toRecord(candidate);
      }
      const rows = this.db.prepare(`
        UPDATE ingress_inbox AS p
        SET status = CASE WHEN attempts >= ? THEN 'failed' ELSE 'pending' END,
            last_error = CASE WHEN attempts >= ? THEN 'Recovered crash-loop exceeded max attempts' ELSE NULL END,
            updated_at = CASE WHEN ? >= updated_at THEN ? ELSE updated_at END
        WHERE status = 'processing' AND (? = 0 OR updated_at <= ?) ${this.predicate("p", options?.webOnly)}
        RETURNING status
      `).all(maxAttempts, maxAttempts, nowMs, nowMs, olderThanMs, cutoff, ...this.params);
      const failed = rows.filter(row => row.status === "failed").length;
      return { requeued: rows.length - failed, failed };
    });
  }

  listByLane(laneKey: string, options: IngressInboxListOptions = {}) {
    if (!sqliteText(laneKey).trim()) throw new RangeError("Expected a nonblank lane");
    const { limit, statuses } = options;
    if (limit !== undefined) positive(limit);
    if (statuses !== undefined) {
      if (!Array.isArray(statuses)) throw new RangeError("Invalid statuses");
      for (const status of statuses) {
        if (!isStatus(status)) throw new RangeError("Invalid status");
      }
      if (!statuses.length) return [];
    }
    const filter = statuses === undefined ? null : JSON.stringify(statuses);
    return this.db.prepare(`
      SELECT ${columns} FROM ingress_inbox WHERE lane_key = ?
        AND (? IS NULL OR status IN (SELECT value FROM json_each(?)))
      ORDER BY inbox_seq ASC LIMIT ?
    `).all(laneKey, filter, filter, limit ?? -1).map(toRecord);
  }

  listPending(limit?: number, options?: { webOnly?: boolean }) {
    if (limit !== undefined) positive(limit);
    return this.db.prepare(`
      SELECT ${columns} FROM ingress_inbox AS p WHERE status = 'pending' ${this.predicate("p", options?.webOnly)}
      ORDER BY priority ASC, inbox_seq ASC LIMIT ?
    `).all(...this.params, limit ?? -1).map(toRecord);
  }
}
