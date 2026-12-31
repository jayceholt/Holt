import { wakeCardInbox } from "./card-routing-tx-bridge.js";
import { SqliteCoordinatorStore } from "./coordinator-store.js";
import { SqliteWorkerRunStore } from "./worker-run-store.js";
import { validateWorkerRunBinding, type WorkerRunBinding, type WorkerEngine, type WorkerCheckpointPort } from "@holt/contracts";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import {
  isValidSegmentId, validateCardClaimToken, type AttemptId, type CardClaimToken,
  type CardId, type CardInboxRecord, type CardInboxStore, type TimestampMs,
} from "@holt/contracts";
import { sqliteText } from "./sqlite.js";
import { inImmediateTx, registerDbOwner, requireTransaction } from "./transaction.js";

type Row = Record<string, SQLOutputValue>;

function integer(value: unknown, minimum = 1): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    throw new RangeError(`Expected a safe integer >= ${minimum}`);
  }
}

function segment(value: unknown): asserts value is string {
  if (typeof value !== "string" || !isValidSegmentId(value)) throw new RangeError("Invalid segment ID");
}

function deadline(now: number, lease: number) {
  integer(now, 0);
  integer(lease);
  integer(now + lease);
  return now + lease;
}

function checkedToken(input: CardClaimToken) {
  const result = validateCardClaimToken(input);
  if (!result.ok) throw new RangeError(result.errors.join(", "));
  return result.value;
}

function fence(input: CardClaimToken) {
  const token = checkedToken(input);
  return [token.cardSeq, token.cardId, token.attemptId, token.claimEpoch] as const;
}

function claim(row: Row) {
  const result = validateCardClaimToken({
    cardSeq: row.card_seq, cardId: row.card_id, attemptId: row.attempt_id, claimEpoch: row.claim_epoch,
  });
  if (!result.ok) throw new Error("Invalid card_inbox claim");
  return result.value;
}

function receipt(value: unknown): string {
  if (typeof value !== "string" || !sqliteText(value).trim()) throw new RangeError("Invalid receipt ID");
  return value;
}

export function decodeCardInboxRow(row: Row): CardInboxRecord {
  const { card_seq, ingress_seq, card_id, parent_seq, mode, guidance, status, claim_epoch,
    attempt_id, lease_until, applying_at, receipt_id, withdraw_reason, rerouted_to_card_id,
    created_at, updated_at } = row;
  integer(card_seq);
  integer(ingress_seq);
  segment(card_id);
  integer(claim_epoch, 0);
  integer(created_at, 0);
  integer(updated_at, created_at);
  if (parent_seq !== null) integer(parent_seq);
  if (attempt_id !== null) segment(attempt_id);
  if (lease_until !== null) integer(lease_until, 0);
  if (applying_at !== null) integer(applying_at, 0);
  if (rerouted_to_card_id !== null) segment(rerouted_to_card_id);
  if (typeof guidance !== "string" || (mode !== "direct" && mode !== "explicit_broadcast") ||
      (status !== "queued" && status !== "claimed" && status !== "acted" &&
       status !== "withdrawn" && status !== "rerouted") ||
      (withdraw_reason !== null && withdraw_reason !== "user" && withdraw_reason !== "abandoned" &&
       withdraw_reason !== "broadcast_lost" && withdraw_reason !== "task_cancelled")) {
    throw new Error("Invalid card_inbox row");
  }
  const hasClaim = claim_epoch > 0;
  const claimed = status === "claimed";
  const acted = status === "acted";
  if ((status === "rerouted") !== (rerouted_to_card_id !== null) ||
      rerouted_to_card_id === card_id ||
      (status === "withdrawn") !== (withdraw_reason !== null) ||
      acted !== (receipt_id !== null) ||
      hasClaim !== (attempt_id !== null) ||
      (status === "queued" && hasClaim) ||
      (status === "rerouted" && hasClaim) ||
      (status === "withdrawn" && ((withdraw_reason === "abandoned") !== hasClaim)) ||
      ((claimed || acted) && !hasClaim) ||
      (lease_until !== null) !== (claimed && applying_at === null) ||
      (applying_at !== null && !claimed && !acted) ||
      (acted && applying_at === null)) {
    throw new Error("Inconsistent card_inbox row");
  }
  return Object.freeze({
    cardSeq: card_seq, ingressSeq: ingress_seq, cardId: card_id, mode, guidance: sqliteText(guidance),
    status, claimEpoch: claim_epoch, createdAt: created_at, updatedAt: updated_at,
    ...(parent_seq === null ? {} : { parentSeq: parent_seq }),
    ...(attempt_id === null ? {} : { attemptId: attempt_id }),
    ...(lease_until === null ? {} : { leaseUntil: lease_until }),
    ...(applying_at === null ? {} : { applyingAt: applying_at }),
    ...(receipt_id === null ? {} : { receiptId: receipt(receipt_id) }),
    ...(withdraw_reason === null ? {} : { withdrawReason: withdraw_reason }),
    ...(rerouted_to_card_id === null ? {} : { reroutedToCardId: rerouted_to_card_id }),
  });
}

export type FencedClaimResult =
  | { readonly kind: "claimed"; readonly token: CardClaimToken; readonly guidance: string }
  | { readonly kind: "empty" }
  | { readonly kind: "blocked_head"; readonly retryAt?: TimestampMs }
  | { readonly kind: "stale_fence" };

const legacyAttempt = "NOT EXISTS (SELECT 1 FROM main.worker_runs wr WHERE wr.attempt_id = ?)";
const owned = `card_seq = ? AND card_id = ? AND attempt_id = ? AND claim_epoch = ?
  AND status = 'claimed'`;
const eligible = `EXISTS (
  SELECT 1 FROM task_attempts a JOIN task_ledger l ON l.task_id = a.card_id
  WHERE a.card_id = card_inbox.card_id AND a.attempt_id = ?
    AND a.phase IN ('preparing','ready') AND l.status IN ('queued','running')
)`;

export class SqliteCardInboxStore implements CardInboxStore {
  constructor(private readonly db: DatabaseSync) {
    registerDbOwner(this, db);
  }

  get(cardSeq: number) {
    return this.getVersioned(cardSeq)?.record;
  }

  getVersioned(cardSeq: number) {
    integer(cardSeq);
    const row = this.db.prepare("SELECT * FROM card_inbox WHERE card_seq = ?").get(cardSeq);
    return row && { record: decodeCardInboxRow(row), revision: Number(row.message_revision) };
  }

  listByCard(cardId: CardId, limit = Number.MAX_SAFE_INTEGER) {
    segment(cardId);
    integer(limit);
    return this.db.prepare("SELECT * FROM card_inbox WHERE card_id = ? ORDER BY card_seq LIMIT ?")
      .all(cardId, limit).map(decodeCardInboxRow);
  }

  listByIngress(ingressSeq: number) {
    integer(ingressSeq);
    return this.db.prepare("SELECT * FROM card_inbox WHERE ingress_seq = ? ORDER BY card_seq")
      .all(ingressSeq).map(decodeCardInboxRow);
  }

  listExpiredUnstarted(nowMs: TimestampMs, limit = Number.MAX_SAFE_INTEGER) {
    integer(nowMs, 0);
    integer(limit);
    return this.db.prepare(`SELECT * FROM card_inbox
      WHERE status = 'claimed' AND applying_at IS NULL AND lease_until <= ?
      ORDER BY lease_until, card_seq LIMIT ?`).all(nowMs, limit).map(decodeCardInboxRow);
  }

  claimNext(cardId: CardId, attemptId: AttemptId, nowMs: TimestampMs, leaseMs: number) {
    segment(cardId);
    segment(attemptId);
    const until = deadline(nowMs, leaseMs);
    return inImmediateTx(this.db, () => this.isLegacyAttempt(attemptId)
      ? this.claimInTx(cardId, attemptId, nowMs, until)?.token : undefined);
  }

  private isLegacyAttempt(attemptId: AttemptId) {
    return !!this.db.prepare(`SELECT 1 WHERE ${legacyAttempt}`).get(attemptId);
  }

  private claimInTx(cardId: CardId, attemptId: AttemptId, nowMs: number, until: number) {
    // Include claimed rows in the head selection so a busy head blocks later deliveries.
    const row = this.db.prepare(`UPDATE card_inbox SET status = 'claimed', attempt_id = ?,
      claim_epoch = claim_epoch + 1, lease_until = ?, updated_at = max(updated_at, ?)
      WHERE card_seq = (SELECT card_seq FROM card_inbox
        WHERE card_id = ? AND status IN ('queued','claimed') ORDER BY card_seq LIMIT 1)
        AND status = 'queued' AND ${eligible}
      RETURNING card_seq, ingress_seq, card_id, attempt_id, claim_epoch, mode, guidance`)
      .get(attemptId, until, nowMs, cardId, attemptId);
    return this.finishClaim(row, nowMs);
  }

  private finishClaim(row: Row | undefined, nowMs: number) {
    if (!row) return undefined;
    this.db.prepare(`UPDATE card_inbox SET status = 'withdrawn', withdraw_reason = 'broadcast_lost',
      updated_at = max(updated_at, ?) WHERE ingress_seq = ?
      AND status = 'queued'`).run(nowMs, row.ingress_seq!);
    return { token: claim(row), guidance: String(row.guidance) };
  }

  claimNextFenced(binding: WorkerRunBinding, engine: WorkerEngine, now: Clock, leaseMs: number): FencedClaimResult {
    const checked = validateWorkerRunBinding(binding);
    if (!checked.ok) throw new RangeError(checked.errors.join(", "));
    return inImmediateTx(this.db, () => {
      const time = typeof now === "function" ? now() : now;
      if (!new SqliteWorkerRunStore(this.db).isRunFenceActiveInTx(checked.value, engine, time)) return { kind: "stale_fence" };
      const { taskId, attemptId } = checked.value.fence;
      const head = this.db.prepare(`SELECT card_seq, status, applying_at, lease_until FROM card_inbox WHERE card_id = ?
        AND status IN ('queued','claimed') ORDER BY card_seq LIMIT 1`).get(taskId);
      if (!head) return { kind: "empty" };
      if (head.status === "claimed") {
        const row = this.db.prepare(`UPDATE card_inbox SET attempt_id = ?, claim_epoch = claim_epoch + 1,
          lease_until = ?, updated_at = max(updated_at, ?)
          WHERE card_seq = ? AND card_id = ? AND status = 'claimed' AND applying_at IS NULL
            AND lease_until <= ? AND claim_epoch < 9007199254740991 AND ${eligible}
          RETURNING card_seq, ingress_seq, card_id, attempt_id, claim_epoch, mode, guidance`)
          .get(attemptId, deadline(time, leaseMs), time, head.card_seq!, taskId, time, attemptId);
        const result = this.finishClaim(row, time);
        if (result) return { kind: "claimed", ...result };
        if (head.applying_at === null && typeof head.lease_until === "number") {
          return { kind: "blocked_head", retryAt: head.lease_until };
        }
        return { kind: "blocked_head" };
      }
      const result = this.claimInTx(taskId, attemptId, time, deadline(time, leaseMs));
      return result ? { kind: "claimed", ...result } : { kind: "stale_fence" };
    });
  }

  beginApplyFenced(binding: WorkerRunBinding, engine: WorkerEngine, token: CardClaimToken, now: Clock) {
    const checked = validateWorkerRunBinding(binding);
    if (!checked.ok) throw new RangeError(checked.errors.join(", "));
    return inImmediateTx(this.db, () => {
      const time = typeof now === "function" ? now() : now;
      if (!new SqliteWorkerRunStore(this.db).isRunFenceActiveInTx(checked.value, engine, time)) return false;
      const key = fence(token);
      return key[1] === checked.value.fence.taskId && key[2] === checked.value.fence.attemptId &&
        this.applyInTx(key, time);
    });
  }

  reclaimExpired(token: CardClaimToken, nowMs: TimestampMs, leaseMs: number) {
    const key = fence(token);
    const until = deadline(nowMs, leaseMs);
    return inImmediateTx(this.db, () => {
      const row = this.db.prepare(`UPDATE card_inbox SET claim_epoch = claim_epoch + 1,
        lease_until = ?, updated_at = max(updated_at, ?) WHERE ${owned}
        AND applying_at IS NULL AND lease_until <= ? AND claim_epoch < 9007199254740991
        AND ${eligible} AND ${legacyAttempt} RETURNING card_seq, card_id, attempt_id, claim_epoch`)
        .get(until, nowMs, ...key, nowMs, key[2], key[2]);
      return row && claim(row);
    });
  }

  beginApply(token: CardClaimToken, nowMs: TimestampMs) {
    const key = fence(token);
    integer(nowMs, 0);
    return inImmediateTx(this.db, () => this.isLegacyAttempt(key[2]) && this.applyInTx(key, nowMs));
  }

  private applyInTx(key: ReturnType<typeof fence>, nowMs: number) {
    return !!this.db.prepare(`UPDATE card_inbox
      SET applying_at = ?, lease_until = NULL, updated_at = max(updated_at, ?)
      WHERE ${owned} AND applying_at IS NULL AND lease_until > ?
        AND EXISTS (SELECT 1 FROM task_attempts a JOIN task_ledger l ON l.task_id = a.card_id
          WHERE a.card_id = card_inbox.card_id AND a.attempt_id = card_inbox.attempt_id
            AND a.phase = 'ready' AND l.status = 'running')
      RETURNING card_seq`).get(nowMs, nowMs, ...key, nowMs);
  }

  markActed(token: CardClaimToken, receiptId: string, nowMs: TimestampMs) {
    integer(nowMs, 0);
    const key = fence(token);
    // Worker claims may reuse an epoch after recovery. Only fenced receipt settlement
    // can mark those rows acted, since an M1 token alone cannot identify the run.
    return !!this.db.prepare(`UPDATE card_inbox SET status = 'acted', receipt_id = ?,
      updated_at = max(updated_at, ?) WHERE ${owned} AND applying_at IS NOT NULL
        AND ${legacyAttempt}
      RETURNING card_seq`).get(receipt(receiptId), nowMs, ...key, key[2]);
  }

  withdraw(cardSeq: number, cardId: CardId, nowMs: TimestampMs, expectedRevision?: number) {
    integer(cardSeq);
    segment(cardId);
    integer(nowMs, 0);
    return !!this.db.prepare(`UPDATE card_inbox SET status = 'withdrawn', withdraw_reason = 'user',
      updated_at = max(updated_at, ?) WHERE card_seq = ? AND card_id = ? AND status = 'queued'
      AND message_revision = coalesce(?, message_revision) RETURNING card_seq`).get(nowMs, cardSeq, cardId, expectedRevision ?? null);
  }

  abandonUnstarted(token: CardClaimToken, nowMs: TimestampMs) {
    const key = fence(token);
    integer(nowMs, 0);
    return !!this.db.prepare(`UPDATE card_inbox SET status = 'withdrawn', withdraw_reason = 'abandoned',
      lease_until = NULL, updated_at = max(updated_at, ?)
      WHERE ${owned} AND applying_at IS NULL AND lease_until > ?
        AND ${legacyAttempt}
      RETURNING card_seq`).get(nowMs, ...key, nowMs, key[2]);
  }

  reroute(cardSeq: number, from: CardId, to: CardId, nowMs: TimestampMs) {
    return inImmediateTx(this.db, () => this.rerouteInTx(cardSeq, from, to, nowMs));
  }

  rerouteInTx(cardSeq: number, from: CardId, to: CardId, nowMs: TimestampMs, expectedRevision?: number) {
    requireTransaction(this.db);
    integer(cardSeq);
    segment(from);
    segment(to);
    integer(nowMs, 0);
    const old = this.db.prepare(`UPDATE card_inbox SET status = 'rerouted',
      rerouted_to_card_id = ?, updated_at = max(updated_at, ?)
      WHERE card_seq = ? AND card_id = ? AND card_id <> ? AND status = 'queued'
        AND message_revision = coalesce(?, message_revision)
        AND EXISTS (SELECT 1 FROM task_cards c JOIN task_ledger dest ON dest.task_id = c.card_id
          JOIN task_ledger src ON src.task_id = card_inbox.card_id
          WHERE c.card_id = ? AND dest.status IN ('queued','running','waiting_approval')
            AND dest.session_id = src.session_id)
      RETURNING card_seq`).get(to, nowMs, cardSeq, from, to, expectedRevision ?? null, to);
    if (!old) return undefined;
    const next = this.db.prepare(`INSERT INTO card_inbox
      (ingress_seq, card_id, parent_seq, mode, guidance, created_at, updated_at)
      SELECT ingress_seq, rerouted_to_card_id, card_seq, mode, guidance, ?, ?
      FROM card_inbox WHERE card_seq = ? AND status = 'rerouted' AND rerouted_to_card_id = ?
      RETURNING *`).get(nowMs, nowMs, cardSeq, to);
    if (!next) throw new Error("Missing reroute successor");
    const row = decodeCardInboxRow(next);
    wakeCardInbox(new SqliteCoordinatorStore(this.db), to, row.cardSeq, nowMs);
    return row;
  }
}

type Clock = TimestampMs | (() => TimestampMs);

export class SqliteWorkerCheckpointStore {
  private readonly inbox: SqliteCardInboxStore;

  constructor(db: DatabaseSync, private readonly now: Clock = Date.now) {
    this.inbox = new SqliteCardInboxStore(db);
  }

  claimWithGuidance(binding: WorkerRunBinding, engine: WorkerEngine, leaseMs: number) {
    return this.inbox.claimNextFenced(binding, engine, this.now, leaseMs);
  }

  beginApply(binding: WorkerRunBinding, engine: WorkerEngine, token: CardClaimToken) {
    return this.inbox.beginApplyFenced(binding, engine, token, this.now);
  }

  forEngine(engine: WorkerEngine): WorkerCheckpointPort {
    return {
      claim: (binding, leaseMs) => {
        const result = this.claimWithGuidance(binding, engine, leaseMs);
        return result.kind === "claimed" ? result.token : undefined;
      },
      beginApply: (binding, token) => this.beginApply(binding, engine, token),
    };
  }
}
