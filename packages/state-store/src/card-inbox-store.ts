import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import {
  isValidSegmentId, validateCardClaimToken, type AttemptId, type CardClaimToken,
  type CardId, type CardInboxRecord, type CardInboxStore, type TimestampMs,
} from "@holt/contracts";
import { sqliteText } from "./sqlite.js";
import { inImmediateTx, registerDbOwner } from "./transaction.js";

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
    integer(cardSeq);
    const row = this.db.prepare("SELECT * FROM card_inbox WHERE card_seq = ?").get(cardSeq);
    return row && decodeCardInboxRow(row);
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
    return inImmediateTx(this.db, () => {
      // Include claimed rows in the head selection so a busy head blocks later deliveries.
      const row = this.db.prepare(`UPDATE card_inbox SET status = 'claimed', attempt_id = ?,
        claim_epoch = claim_epoch + 1, lease_until = ?, updated_at = max(updated_at, ?)
        WHERE card_seq = (SELECT card_seq FROM card_inbox
          WHERE card_id = ? AND status IN ('queued','claimed') ORDER BY card_seq LIMIT 1)
          AND status = 'queued' AND ${eligible}
        RETURNING card_seq, ingress_seq, card_id, attempt_id, claim_epoch, mode`)
        .get(attemptId, until, nowMs, cardId, attemptId);
      if (!row) return undefined;
      this.db.prepare(`UPDATE card_inbox SET status = 'withdrawn', withdraw_reason = 'broadcast_lost',
        updated_at = max(updated_at, ?) WHERE ingress_seq = ?
        AND status = 'queued'`).run(nowMs, row.ingress_seq!);
      return claim(row);
    });
  }

  reclaimExpired(token: CardClaimToken, nowMs: TimestampMs, leaseMs: number) {
    const key = fence(token);
    const until = deadline(nowMs, leaseMs);
    return inImmediateTx(this.db, () => {
      const row = this.db.prepare(`UPDATE card_inbox SET claim_epoch = claim_epoch + 1,
        lease_until = ?, updated_at = max(updated_at, ?) WHERE ${owned}
        AND applying_at IS NULL AND lease_until <= ? AND claim_epoch < 9007199254740991
        AND ${eligible} RETURNING card_seq, card_id, attempt_id, claim_epoch`)
        .get(until, nowMs, ...key, nowMs, key[2]);
      return row && claim(row);
    });
  }

  beginApply(token: CardClaimToken, nowMs: TimestampMs) {
    const key = fence(token);
    integer(nowMs, 0);
    return inImmediateTx(this.db, () => !!this.db.prepare(`UPDATE card_inbox
      SET applying_at = ?, lease_until = NULL, updated_at = max(updated_at, ?)
      WHERE ${owned} AND applying_at IS NULL AND lease_until > ?
        AND EXISTS (SELECT 1 FROM task_attempts a JOIN task_ledger l ON l.task_id = a.card_id
          WHERE a.card_id = card_inbox.card_id AND a.attempt_id = card_inbox.attempt_id
            AND a.phase = 'ready' AND l.status = 'running')
      RETURNING card_seq`).get(nowMs, nowMs, ...key, nowMs));
  }

  markActed(token: CardClaimToken, receiptId: string, nowMs: TimestampMs) {
    integer(nowMs, 0);
    return !!this.db.prepare(`UPDATE card_inbox SET status = 'acted', receipt_id = ?,
      updated_at = max(updated_at, ?) WHERE ${owned} AND applying_at IS NOT NULL
      RETURNING card_seq`).get(receipt(receiptId), nowMs, ...fence(token));
  }

  withdraw(cardSeq: number, cardId: CardId, nowMs: TimestampMs) {
    integer(cardSeq);
    segment(cardId);
    integer(nowMs, 0);
    return !!this.db.prepare(`UPDATE card_inbox SET status = 'withdrawn', withdraw_reason = 'user',
      updated_at = max(updated_at, ?) WHERE card_seq = ? AND card_id = ? AND status = 'queued'
      RETURNING card_seq`).get(nowMs, cardSeq, cardId);
  }

  abandonUnstarted(token: CardClaimToken, nowMs: TimestampMs) {
    integer(nowMs, 0);
    return !!this.db.prepare(`UPDATE card_inbox SET status = 'withdrawn', withdraw_reason = 'abandoned',
      lease_until = NULL, updated_at = max(updated_at, ?)
      WHERE ${owned} AND applying_at IS NULL AND lease_until > ?
      RETURNING card_seq`).get(nowMs, ...fence(token), nowMs);
  }

  reroute(cardSeq: number, from: CardId, to: CardId, nowMs: TimestampMs) {
    integer(cardSeq);
    segment(from);
    segment(to);
    integer(nowMs, 0);
    return inImmediateTx(this.db, () => {
      const old = this.db.prepare(`UPDATE card_inbox SET status = 'rerouted',
        rerouted_to_card_id = ?, updated_at = max(updated_at, ?)
        WHERE card_seq = ? AND card_id = ? AND card_id <> ? AND status = 'queued'
          AND EXISTS (SELECT 1 FROM task_cards c JOIN task_ledger dest ON dest.task_id = c.card_id
            JOIN task_ledger src ON src.task_id = card_inbox.card_id
            WHERE c.card_id = ? AND dest.status IN ('queued','running','waiting_approval')
              AND dest.session_id = src.session_id)
        RETURNING card_seq`).get(to, nowMs, cardSeq, from, to, to);
      if (!old) return undefined;
      const next = this.db.prepare(`INSERT INTO card_inbox
        (ingress_seq, card_id, parent_seq, mode, guidance, created_at, updated_at)
        SELECT ingress_seq, rerouted_to_card_id, card_seq, mode, guidance, ?, ?
        FROM card_inbox WHERE card_seq = ? AND status = 'rerouted' AND rerouted_to_card_id = ?
        RETURNING *`).get(nowMs, nowMs, cardSeq, to);
      if (!next) throw new Error("Missing reroute successor");
      return decodeCardInboxRow(next);
    });
  }
}
