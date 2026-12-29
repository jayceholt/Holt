import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  toLegacyWorkerReceiptUsage, validateWorkerReceiptEnvelope, type ReceiptOutcome,
  type TimestampMs, type WorkerReceiptEnvelope,
} from "@holt/contracts";
import type { CoordinatorCardInboxTx, SqliteAttemptStore } from "./attempt-store.js";
import { selectColumns, sqliteText } from "./sqlite.js";
import { getDbOwner, inImmediateTx } from "./transaction.js";
import { SqliteWorkerRunStore } from "./worker-run-store.js";

type Clock = TimestampMs | (() => TimestampMs);
type FinalOutcome = Exclude<ReceiptOutcome, "received">;
interface EventInput { eventId: string; now: Clock }
export interface WorkerReceiptRecord {
  eventId: string;
  attemptId: string;
  runEpoch: number;
  turnNo: number;
  payloadHash: string;
  outcome: ReceiptOutcome;
  appliedThrough: number | null;
  settledRevision: number | null;
  reportText: string | null;
  reportOwner: string | null;
  reportLeaseUntil: number | null;
  retryAt: number;
  retryCount: number;
  ackedBy: string | null;
  ackedAt: number | null;
  createdAt: number;
  updatedAt: number;
}
export interface PersistReceiptResult { kind: "persisted" | "duplicate"; eventId: string; payloadHash: string }
export interface SettleReceiptInput extends EventInput {
  expectedPayloadHash?: string;
  artifactStatus: "verified" | "invalid";
  attempts: SqliteAttemptStore;
  cardInbox: CoordinatorCardInboxTx;
}
export type SettleReceiptResult =
  | { kind: "already_settled"; eventId: string; outcome: FinalOutcome; appliedThrough: number | null; settledRevision: number | null }
  | { kind: "stale" | "invalid"; eventId: string }
  | { kind: "progress" | "continue_card_inbox"; eventId: string; nextTurnNo: number; appliedThrough: number }
  | { kind: "settled"; eventId: string; revision: number; status: "done" | "failed"; appliedThrough: number };
interface OwnedReport extends EventInput { leaseToken: string }
export interface ClaimReportGenerationInput extends EventInput { leaseUntil: number }
export type ClaimReportGenerationResult = { claimed: false } | { claimed: true; leaseToken: string; eventId: string; outcome: FinalOutcome };
export interface SaveReportInput extends OwnedReport { reportText: string }
export interface ReleaseReportLeaseInput extends OwnedReport { retryAt: number }
export interface AckWorkerReceiptInput extends EventInput { authorizedSessionId: string; actorId?: string }
export interface AckWorkerReceiptResult { kind: "acked" | "already_acked" | "forbidden_or_not_ready" }
export interface UnackedReportRow {
  eventId: string; taskId: string; nodeId: string; payloadJson: string;
  reportText: string; outcome: FinalOutcome; createdAt: number;
}

export class WorkerReceiptConflictError extends Error {
  override name = "WorkerReceiptConflictError";
}
export class WorkerReceiptSettlementError extends Error {
  override name = "WorkerReceiptSettlementError";
}

function nonNegInt(v: number) {
  if (!Number.isSafeInteger(v) || v < 0 || Object.is(v, -0)) throw new RangeError("Invalid receipt integer");
  return v;
}

function sample(now: Clock) {
  return nonNegInt(typeof now === "function" ? now() : now);
}

function pageSize(n: number) {
  if (nonNegInt(n) === 0) throw new RangeError("Invalid receipt page size");
  return n;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) {
    return "[" + Array.from(value, item => item === undefined ? "null" : canonical(item)).join(",") + "]";
  }
  if (value !== null && typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw new TypeError("Unsupported receipt object");
    const obj = value as Record<string, unknown>;
    const fields: string[] = [];
    for (const key of Object.keys(obj).sort()) {
      const item = obj[key];
      if (item !== undefined) fields.push(JSON.stringify(key) + ":" + canonical(item));
    }
    return "{" + fields.join(",") + "}";
  }
  if (value === null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value)) {
    return JSON.stringify(value);
  }
  throw new TypeError("Unsupported receipt JSON value");
}

export function canonicalReceiptJson(envelope: WorkerReceiptEnvelope): string {
  return canonical(envelope);
}
function sha256(json: string) {
  return createHash("sha256").update(json).digest("hex");
}
export function hashWorkerReceiptEnvelope(envelope: WorkerReceiptEnvelope): string {
  return sha256(canonicalReceiptJson(envelope));
}

const selectReceipt = `SELECT r.event_id eventId, r.attempt_id attemptId, r.run_epoch runEpoch,
  r.turn_no turnNo, r.payload_hash payloadHash, r.outcome, r.applied_through appliedThrough,
  r.settled_revision settledRevision, r.report_text reportText, r.report_owner reportOwner,
  r.report_lease_until reportLeaseUntil, r.retry_at retryAt, r.retry_count retryCount,
  r.acked_by ackedBy, r.acked_at ackedAt, r.created_at createdAt, r.updated_at updatedAt
  FROM main.worker_receipts r`;

const due = `r.outcome <> 'received' AND r.report_text IS NULL AND r.acked_at IS NULL AND r.retry_at <= :now
  AND (r.report_lease_until IS NULL OR r.report_lease_until <= :now)
  AND (r.outcome <> 'settled' OR EXISTS (SELECT 1 FROM main.task_attempt_schedules a
    WHERE a.attempt_id=r.attempt_id AND a.slot_phase='free'))
  AND EXISTS (SELECT 1 FROM main.mailbox_events m
    WHERE m.event_id=r.event_id AND m.direction='inbound' AND m.consumed=0)`;

function requireChange(changes: number | bigint) {
  if (changes !== 1) throw new WorkerReceiptSettlementError("Expected one receipt settlement update");
}

export class SqliteWorkerReceiptStore {
  private readonly runs: SqliteWorkerRunStore;
  constructor(private readonly db: DatabaseSync) {
    this.runs = new SqliteWorkerRunStore(db);
  }

  get(eventId: string): WorkerReceiptRecord | undefined {
    const row = this.db.prepare(selectReceipt + " WHERE r.event_id=?").get(sqliteText(eventId));
    return row && { ...row } as unknown as WorkerReceiptRecord;
  }

  private mailbox(eventId: string) {
    return this.db.prepare(`SELECT ${selectColumns("mailbox_events")} FROM main.mailbox_events WHERE event_id=?`).get(sqliteText(eventId));
  }

  private readEnvelope(r: Pick<WorkerReceiptRecord, "eventId" | "attemptId" | "runEpoch" | "turnNo" | "payloadHash">,
    m: ReturnType<SqliteWorkerReceiptStore["mailbox"]>) {
    const conflict = new WorkerReceiptConflictError(r.eventId);
    if (!m || m.has_null_byte || m.direction !== "inbound" || typeof m.payload_json !== "string") throw conflict;
    let parsed: unknown;
    try { parsed = JSON.parse(m.payload_json); } catch { throw conflict; }
    const checked = validateWorkerReceiptEnvelope(parsed);
    if (!checked.ok) throw conflict;
    const e = checked.value;
    if (e.receiptId !== r.eventId || e.fence.taskId !== m.task_id || e.fence.nodeId !== m.node_id ||
        e.fence.attemptId !== r.attemptId || e.fence.runEpoch !== r.runEpoch || e.turnNo !== r.turnNo ||
        hashWorkerReceiptEnvelope(e) !== r.payloadHash || sha256(canonical(parsed)) !== r.payloadHash) throw conflict;
    return e;
  }

  private readonly applyingClaimWhere = `card_seq=? AND card_id=? AND attempt_id=? AND claim_epoch=?
    AND status='claimed' AND applying_at IS NOT NULL`;

  hasSettleableReceiptInTx(attemptId: string, runEpoch: number, now: number) {
    const row = this.db.prepare(`SELECT r.event_id FROM worker_receipts r
      JOIN task_attempt_schedules a USING(attempt_id,run_epoch,turn_no)
      WHERE r.attempt_id=? AND r.run_epoch=? AND r.outcome='received'`).get(attemptId, runEpoch);
    if (!row) return false;
    const receipt = this.get(String(row.event_id))!;
    const { fence, engine, turnNo, appliedClaim } = this.readEnvelope(receipt, this.mailbox(receipt.eventId));
    if (appliedClaim && !this.db.prepare(`SELECT 1 FROM main.card_inbox WHERE ${this.applyingClaimWhere}`)
      .get(appliedClaim.cardSeq, appliedClaim.cardId, attemptId, appliedClaim.claimEpoch)) return false;
    const run = this.runs.get(attemptId, runEpoch);
    return !!run && this.runs.isRunFenceActiveInTx({ fence, turnNo, approvalRunFence: run.gateFence }, engine, now);
  }

  persistReceipt(envelope: WorkerReceiptEnvelope, now: Clock): PersistReceiptResult {
    const checked = validateWorkerReceiptEnvelope(envelope);
    if (!checked.ok) throw new TypeError(checked.errors.join(", "));
    const { fence, receiptId: eventId, turnNo } = checked.value;
    sqliteText(fence.taskId);
    sqliteText(fence.nodeId);
    sqliteText(fence.attemptId);
    const json = canonicalReceiptJson(checked.value);
    const payloadHash = sha256(json);
    return inImmediateTx<PersistReceiptResult>(this.db, () => {
      const time = sample(now);
      const r = this.get(eventId), m = this.mailbox(eventId);
      if (r || m) {
        if (!r || r.payloadHash !== payloadHash) throw new WorkerReceiptConflictError(eventId);
        this.readEnvelope(r, m);
        return { kind: "duplicate", eventId, payloadHash };
      }
      requireChange(this.db.prepare(`INSERT INTO main.mailbox_events
        (event_id,direction,task_id,node_id,payload_json,consumed,created_at) VALUES (?,'inbound',?,?,?,0,?)`)
        .run(eventId, fence.taskId, fence.nodeId, json, time).changes);
      requireChange(this.db.prepare(`INSERT INTO main.worker_receipts
        (event_id,attempt_id,run_epoch,turn_no,payload_hash,created_at,updated_at) VALUES (?,?,?,?,?,?,?)`)
        .run(eventId, fence.attemptId, fence.runEpoch, turnNo, payloadHash, time, time).changes);
      return { kind: "persisted", eventId, payloadHash };
    });
  }

  settleReceipt(input: SettleReceiptInput): SettleReceiptResult {
    return inImmediateTx<SettleReceiptResult>(this.db, () => {
      const { eventId } = input;
      if (input.expectedPayloadHash !== undefined) sqliteText(input.expectedPayloadHash);
      const now = sample(input.now);
      const r = this.get(eventId), m = this.mailbox(eventId);
      if (!r || !m) throw new WorkerReceiptSettlementError("Missing receipt or mailbox event");
      if (input.expectedPayloadHash !== undefined && input.expectedPayloadHash !== r.payloadHash) {
        throw new WorkerReceiptConflictError(eventId);
      }
      const e = this.readEnvelope(r, m);
      if (r.outcome !== "received") return { kind: "already_settled", eventId, outcome: r.outcome,
        appliedThrough: r.appliedThrough, settledRevision: r.settledRevision };
      const { fence, turnNo, engine, appliedClaim, phase, summary, finishedAt } = e;
      const { taskId, attemptId, nodeId, runEpoch } = fence;
      const finish = (outcome: FinalOutcome, through: number | null = null, revision: number | null = null) => {
        requireChange(this.db.prepare(`UPDATE main.worker_receipts SET outcome=?, applied_through=?,
          settled_revision=?, updated_at=max(updated_at,?) WHERE event_id=? AND outcome='received'`)
          .run(outcome, through, revision, now, eventId).changes);
      };
      const run = this.runs.get(attemptId, runEpoch);
      if (!run || !this.runs.isRunFenceActiveInTx({ fence, turnNo, approvalRunFence: run.gateFence }, engine, now)) {
        const ahead = this.db.prepare(`SELECT 1 FROM main.task_attempt_schedules
          WHERE attempt_id=? AND run_epoch=? AND status='running' AND slot_phase='held'
            AND lease_until>? AND turn_no<?`).get(attemptId, runEpoch, now, turnNo);
        if (ahead) throw new WorkerReceiptSettlementError("Receipt turn ahead of active attempt");
        finish("stale");
        return { kind: "stale", eventId };
      }
      if (input.artifactStatus === "invalid") {
        finish("invalid");
        return { kind: "invalid", eventId };
      }
      if (input.artifactStatus !== "verified") throw new WorkerReceiptSettlementError("Unverified artifacts");
      this.db.exec("SAVEPOINT sp_settle_act");
      if (appliedClaim) {
        const { cardSeq, cardId, claimEpoch } = appliedClaim;
        const acted = this.db.prepare(`UPDATE main.card_inbox SET status='acted',receipt_id=?,updated_at=max(updated_at,?)
          WHERE ${this.applyingClaimWhere} RETURNING card_seq`).get(eventId, now, cardSeq, cardId, attemptId, claimEpoch);
        if (!acted) throw new WorkerReceiptSettlementError("Applying claim no longer matches");
      }
      const appliedThrough = this.db.prepare(`SELECT coalesce(max(card_seq),0) n FROM main.card_inbox
        WHERE card_id=? AND status='acted'`).get(taskId)!.n as number;
      if (phase !== "progress") {
        if (getDbOwner(input.attempts) !== this.db) throw new WorkerReceiptSettlementError("Different attempt connection");
        const usage = toLegacyWorkerReceiptUsage(e.tokenUsage);
        const res = input.attempts.settleInTx({ fence, turnNo, appliedThrough, receiptId: eventId,
          receipt: { taskId, nodeId, engine, status: phase, summary, artifactRefs: [...e.artifactRefs],
            finishedAt, ...(usage && { usage }) } }, now, input.cardInbox, false, true);
        if (res.kind === "settled") {
          this.db.exec("RELEASE sp_settle_act");
          finish("settled", appliedThrough, res.revision);
          return { kind: "settled", eventId, revision: res.revision, status: res.status, appliedThrough };
        }
        if (res.kind === "rejected") {
          this.db.exec("ROLLBACK TO sp_settle_act; RELEASE sp_settle_act");
          finish("stale");
          return { kind: "stale", eventId };
        }
      }
      this.db.exec("RELEASE sp_settle_act");
      const kind = phase === "progress" ? "progress" : "continue_card_inbox";
      const refs = JSON.stringify(e.artifactRefs);
      const progress = kind === "progress";
      const next = this.db.prepare(`UPDATE main.task_attempt_schedules SET turn_no=turn_no+1,
        ${progress ? "summary=?,artifact_refs_json=?," : ""} updated_at=max(updated_at,?)
        WHERE attempt_id=? AND task_id=? AND node_id=? AND run_epoch=? AND turn_no=? AND turn_no<9007199254740991
        AND status='running' AND slot_phase='held' AND lease_until>? RETURNING turn_no`)
        .get(...(progress ? [summary, refs] : []), now, attemptId, taskId, nodeId, runEpoch, turnNo, now);
      if (!next) throw new WorkerReceiptSettlementError("Cannot advance worker turn");
      if (progress) {
        requireChange(this.db.prepare(`UPDATE main.task_attempts SET artifact_refs_json=?,updated_at=max(updated_at,?)
          WHERE attempt_id=?`).run(refs, now, attemptId).changes);
        requireChange(this.db.prepare(`UPDATE main.task_ledger SET artifact_refs_json=?,updated_at=max(updated_at,?)
          WHERE task_id=?`).run(refs, now, taskId).changes);
      }
      finish(kind, appliedThrough);
      return { kind, eventId, nextTurnNo: next.turn_no as number, appliedThrough };
    });
  }

  claimReportGeneration(input: ClaimReportGenerationInput): ClaimReportGenerationResult {
    return inImmediateTx<ClaimReportGenerationResult>(this.db, () => {
      const { eventId, leaseUntil } = input;
      const now = sample(input.now);
      if (nonNegInt(leaseUntil) <= now) throw new RangeError("Invalid report lease");
      const leaseToken = randomUUID();
      const row = this.db.prepare(`UPDATE main.worker_receipts AS r SET report_owner=:leaseToken,
        report_lease_until=:until,updated_at=max(updated_at,:now)
        WHERE r.event_id=:event AND ${due} RETURNING event_id,outcome`)
        .get({ leaseToken, until: leaseUntil, now, event: sqliteText(eventId) });
      return row ? { claimed: true, leaseToken, eventId, outcome: row.outcome as FinalOutcome } : { claimed: false };
    });
  }

  saveReport(input: SaveReportInput): boolean {
    return inImmediateTx(this.db, () => {
      const now = sample(input.now);
      return !!this.db.prepare(`UPDATE main.worker_receipts SET report_text=?,report_owner=NULL,
        report_lease_until=NULL,updated_at=max(updated_at,?) WHERE event_id=? AND report_owner=?
        AND report_lease_until>? AND report_text IS NULL RETURNING event_id`)
        .get(sqliteText(input.reportText), now, sqliteText(input.eventId), sqliteText(input.leaseToken), now);
    });
  }

  releaseReportLease(input: ReleaseReportLeaseInput): boolean {
    return inImmediateTx(this.db, () => {
      const now = sample(input.now);
      return !!this.db.prepare(`UPDATE main.worker_receipts SET report_owner=NULL,report_lease_until=NULL,
        retry_at=?,retry_count=min(retry_count + 1, 9007199254740991),updated_at=max(updated_at,?) WHERE event_id=? AND report_owner=?
        AND report_lease_until>? AND report_text IS NULL RETURNING event_id`)
        .get(nonNegInt(input.retryAt), now, sqliteText(input.eventId), sqliteText(input.leaseToken), now);
    });
  }

  ackReceipt(input: AckWorkerReceiptInput): AckWorkerReceiptResult {
    return inImmediateTx<AckWorkerReceiptResult>(this.db, () => {
      const { eventId, authorizedSessionId, actorId = authorizedSessionId } = input;
      const now = sample(input.now);
      sqliteText(eventId);
      sqliteText(actorId);
      sqliteText(authorizedSessionId);
      const authorized = `SELECT 1 FROM main.task_attempt_schedules a
        JOIN main.task_ledger l ON l.task_id=a.task_id
        JOIN main.mailbox_events m ON m.event_id=r.event_id AND m.task_id=a.task_id
        WHERE a.attempt_id=r.attempt_id AND m.node_id=a.node_id
          AND m.direction='inbound' AND l.session_id=?`;
      const updated = this.db.prepare(`UPDATE main.worker_receipts AS r SET acked_by=?,acked_at=?,updated_at=max(updated_at,?)
        WHERE r.event_id=? AND report_text IS NOT NULL AND acked_at IS NULL
          AND EXISTS (${authorized} AND m.consumed=0)
        RETURNING event_id`).get(actorId, now, now, eventId, authorizedSessionId);
      if (!updated) {
        const acked = this.db.prepare(`SELECT 1 FROM main.worker_receipts r
          WHERE r.event_id=? AND r.acked_at IS NOT NULL AND EXISTS (${authorized} AND m.consumed=1)`)
          .get(eventId, authorizedSessionId);
        return { kind: acked ? "already_acked" : "forbidden_or_not_ready" };
      }
      const consumed = this.db.prepare(`UPDATE main.mailbox_events SET consumed=1
        WHERE event_id=? AND direction='inbound' AND consumed=0 AND EXISTS (
          SELECT 1 FROM main.worker_receipts r WHERE r.event_id=? AND r.acked_by=? AND r.acked_at=?)
        RETURNING event_id`).get(eventId, eventId, actorId, now);
      if (!consumed) throw new WorkerReceiptSettlementError("Mailbox ACK failed");
      return { kind: "acked" };
    });
  }

  listUnackedReports({ cursorTime = 0, cursorId = "", limit }: {
    cursorTime?: number; cursorId?: string; limit: number;
  }): UnackedReportRow[] {
    const rows = this.db.prepare(`SELECT r.event_id eventId,r.attempt_id attemptId,r.run_epoch runEpoch,
      r.turn_no turnNo,r.payload_hash payloadHash,r.report_text reportText,r.outcome,r.created_at createdAt,m.*
      FROM main.worker_receipts r
      JOIN main.task_attempt_schedules a ON a.attempt_id=r.attempt_id
      JOIN (SELECT ${selectColumns("mailbox_events")} FROM main.mailbox_events) m
        ON m.event_id=r.event_id AND m.task_id=a.task_id AND m.node_id=a.node_id
      WHERE m.direction='inbound' AND m.consumed=0
      AND r.report_text IS NOT NULL AND r.acked_at IS NULL AND (r.created_at,r.event_id)>(?,?)
      ORDER BY r.created_at,r.event_id LIMIT ?`).all(nonNegInt(cursorTime), sqliteText(cursorId), pageSize(limit));
    return rows.map(row => {
      const receipt = row as unknown as WorkerReceiptRecord;
      const { fence } = this.readEnvelope(receipt, row);
      return { eventId: receipt.eventId, taskId: fence.taskId, nodeId: fence.nodeId,
        payloadJson: row.payload_json as string, reportText: row.reportText as string,
        outcome: row.outcome as FinalOutcome, createdAt: receipt.createdAt };
    });
  }

  listPendingReceived(limit: number): WorkerReceiptRecord[] {
    return this.db.prepare(selectReceipt + " WHERE r.outcome='received' ORDER BY r.created_at,r.event_id LIMIT ?")
      .all(pageSize(limit)).map(row => ({ ...row })) as unknown as WorkerReceiptRecord[];
  }

  listReportDue(nowMs: number, limit: number): WorkerReceiptRecord[] {
    return this.db.prepare(selectReceipt + ` WHERE ${due} ORDER BY r.retry_at,r.event_id LIMIT :limit`)
      .all({ now: sample(nowMs), limit: pageSize(limit) }).map(row => ({ ...row })) as unknown as WorkerReceiptRecord[];
  }
}
