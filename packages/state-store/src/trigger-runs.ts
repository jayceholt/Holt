import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { TriggerClaim, TriggerRecord, TriggerRunRecord, TriggerSettlement } from "@holt/contracts";
import type { SqliteIngressInboxStore } from "./ingress-inbox-store.js";
import { inImmediateTx } from "./transaction.js";
import { checkTimestamp, sqliteText } from "./sqlite.js";

export function checkMillis(value: number) {
  checkTimestamp(value);
  if (!Number.isSafeInteger(value)) throw new RangeError("Expected integer milliseconds");
}

export function checkPositive(value: number) {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError("Expected a positive safe integer");
}

function checkFireTime(value: number) {
  checkMillis(value);
  if (value > 8640000000000000) throw new RangeError("Fire time exceeds Date range");
}

const codes = new Set(["gate_failed", "gate_timeout", "gate_invalid_output", "gate_unavailable",
  "lease_expired", "source_conflict", "max_attempts"]);

function runRecord(row: Record<string, SQLOutputValue>): TriggerRunRecord {
  return {
    wakeId: row.wake_id as string, triggerId: row.trigger_id as string,
    scheduledAt: row.scheduled_at as number, triggerRevision: row.trigger_revision as number,
    status: row.status as TriggerRunRecord["status"], attempts: row.attempts as number,
    retryAt: row.retry_at as number, leaseUntil: row.lease_until as number | null,
    inboxSeq: row.inbox_seq as number | null, errorCode: row.error_code as string | null,
    createdAt: row.created_at as number, updatedAt: row.updated_at as number,
  };
}

export abstract class TriggerRuns {
  constructor(protected readonly db: DatabaseSync, private readonly inbox: SqliteIngressInboxStore) {}

  abstract get(id: string): TriggerRecord | undefined;

  listRuns(triggerId: string, before: number | undefined, limit: number) {
    checkPositive(limit);
    if (before !== undefined) checkMillis(before);
    return this.db.prepare(`SELECT * FROM trigger_runs WHERE trigger_id=? AND scheduled_at<?
      ORDER BY scheduled_at DESC LIMIT ?`).all(sqliteText(triggerId), before ?? Number.MAX_SAFE_INTEGER, limit).map(runRecord);
  }

  getRunByWakeId(wakeId: string) {
    const row = this.db.prepare("SELECT * FROM trigger_runs WHERE wake_id=?").get(sqliteText(wakeId));
    return row && runRecord(row);
  }

  materialize(expected: TriggerRecord, scheduledTimes: readonly number[], nextFireAt: number | null, now: number) {
    checkMillis(now);
    const triggerId = sqliteText(expected.triggerId);
    const times = [...scheduledTimes];
    for (const at of times) checkFireTime(at);
    if (nextFireAt !== null) checkFireTime(nextFireAt);
    if (expected.cron !== undefined &&
        (nextFireAt === null || (expected.nextFireAt !== null && !(nextFireAt > expected.nextFireAt)))) {
      throw new RangeError("Cron cursor must advance");
    }
    if (expected.runAt !== undefined && nextFireAt !== null) throw new RangeError("One-shot cursor must clear");
    return inImmediateTx(this.db, () => {
      const updated = this.db.prepare(`UPDATE triggers SET next_fire_at=?, updated_at=max(updated_at,created_at,?)
        WHERE trigger_id=? AND enabled=1 AND revision=? AND next_fire_at=?`)
        .run(nextFireAt, now, triggerId, expected.revision, expected.nextFireAt);
      if (!updated.changes) return false;
      const insert = this.db.prepare(`INSERT INTO trigger_runs
        (wake_id,trigger_id,scheduled_at,trigger_revision,status,created_at,updated_at)
        VALUES (?,?,?,?,'ready',?,?) ON CONFLICT(trigger_id, scheduled_at) DO NOTHING`);
      for (const at of times) {
        insert.run(`tw-${triggerId}-${at}`, triggerId, at, expected.revision, now, now);
      }
      return true;
    });
  }

  claimNext(spaceId: string, now: number, leaseMs: number): TriggerClaim | undefined {
    checkMillis(now);
    checkPositive(leaseMs);
    return inImmediateTx(this.db, () => {
      const candidate = this.db.prepare(`SELECT r.wake_id, r.attempts, r.created_at, r.updated_at FROM trigger_runs r
        JOIN triggers t USING(trigger_id)
        WHERE t.space_id=? AND t.enabled=1 AND t.revision=r.trigger_revision
          AND r.status='ready' AND r.retry_at<=?
          AND NOT EXISTS (SELECT 1 FROM trigger_runs other WHERE other.trigger_id=r.trigger_id
            AND (other.status='running' OR (other.status='ready' AND other.scheduled_at<r.scheduled_at)))
        ORDER BY r.scheduled_at, r.trigger_id LIMIT 1`).get(sqliteText(spaceId), now);
      if (!candidate) return undefined;
      const updatedAt = Math.max(now, candidate.created_at as number, candidate.updated_at as number);
      const leaseUntil = updatedAt + leaseMs;
      checkMillis(leaseUntil);
      const row = this.db.prepare(`UPDATE trigger_runs SET status='running', attempts=attempts+1,
        lease_until=?, updated_at=? WHERE wake_id=? AND status='ready' AND attempts=? AND attempts<3
        RETURNING *`).get(leaseUntil, updatedAt, sqliteText(candidate.wake_id as string), candidate.attempts as number);
      if (!row) return undefined;
      const run = runRecord(row);
      const trigger = this.get(run.triggerId);
      if (!trigger || run.leaseUntil === null) throw new Error("Invalid trigger claim");
      return { trigger, wakeId: run.wakeId, scheduledAt: run.scheduledAt,
        attempts: run.attempts, leaseUntil: run.leaseUntil };
    });
  }

  recoverExpired(spaceId: string, now: number, limit: number): number {
    checkMillis(now);
    checkPositive(limit);
    return inImmediateTx(this.db, () => {
      const result = this.db.prepare(`WITH expired AS MATERIALIZED (
        SELECT r.wake_id, CASE
          WHEN t.enabled=0 OR t.revision<>r.trigger_revision THEN 'cancelled'
          WHEN r.attempts<3 THEN 'ready' ELSE 'failed' END AS outcome
        FROM trigger_runs r JOIN triggers t USING(trigger_id)
        WHERE t.space_id=? AND r.status='running' AND r.lease_until<=?
        ORDER BY r.lease_until, r.wake_id LIMIT ?
      )
      UPDATE trigger_runs SET status=outcome, lease_until=NULL, updated_at=max(updated_at,created_at,?),
        retry_at=CASE WHEN outcome='ready' THEN ? ELSE retry_at END,
        error_code=CASE WHEN outcome='failed' THEN 'lease_expired' END
      FROM expired WHERE trigger_runs.wake_id=expired.wake_id`).run(sqliteText(spaceId), now, limit, now, now);
      return Number(result.changes);
    });
  }

  settle(claim: TriggerClaim, result: TriggerSettlement, now: number): boolean {
    checkMillis(now);
    return inImmediateTx(this.db, () => {
      const fence = `wake_id=? AND trigger_id=? AND status='running' AND attempts=? AND lease_until>?
        AND trigger_revision=? AND EXISTS (SELECT 1 FROM triggers t
          WHERE t.trigger_id=trigger_runs.trigger_id AND t.enabled=1 AND t.revision=trigger_runs.trigger_revision)`;
      const args = [sqliteText(claim.wakeId), sqliteText(claim.trigger.triggerId), claim.attempts, now, claim.trigger.revision];
      if (!this.db.prepare(`SELECT 1 FROM trigger_runs WHERE ${fence}`).get(...args)) return false;

      let status: TriggerRunRecord["status"] = "suppressed";
      let error: string | null = null;
      let seq: number | null = null;
      let retryAt: number | null = null;
      if (result.kind === "enqueue") {
        const queued = this.inbox.enqueueInTx(result.input);
        if (queued.deduplicated) {
          status = "failed";
          error = "source_conflict";
        } else {
          status = "enqueued";
          seq = queued.record.inboxSeq;
        }
      } else if (result.kind === "failed") {
        if (result.retryable && claim.attempts < 3) {
          status = "ready";
          retryAt = Math.min(Number.MAX_SAFE_INTEGER, now + (claim.attempts === 1 ? 1000 : 5000));
        } else {
          status = "failed";
          error = codes.has(result.code) ? result.code : "gate_failed";
        }
      }
      const updated = this.db.prepare(`UPDATE trigger_runs SET status=?, lease_until=NULL, updated_at=max(updated_at,created_at,?),
        retry_at=coalesce(?,retry_at), error_code=?, inbox_seq=? WHERE ${fence}`)
        .run(status, now, retryAt, error, seq, ...args);
      if (!updated.changes) throw new Error("Trigger settlement lost its claim");
      return true;
    });
  }
}
