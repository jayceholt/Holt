import type { DatabaseSync } from "node:sqlite";
import {
  validateIngressFence, validateCardDeliveryPlan, type CardDeliveryPlan, type CardHandoffResult,
  type CardId, type CardInboxRecord, type IngressCardHandoffPort, type IngressFence, type TimestampMs,
} from "@holt/contracts";
import { decodeCardInboxRow, SqliteCardInboxStore } from "./card-inbox-store.js";
import { checkTimestamp } from "./sqlite.js";
import { SqliteTaskLedgerStore } from "./task-ledger-store.js";
import { inImmediateTx } from "./transaction.js";

export type HandoffFaultStage = "before_cas" | "after_cas" | "after_ledger_insert" |
  "after_card_insert" | "before_broadcast_second_target" | "before_commit" | "after_commit";

export type CardHandoffErrorCode = "TARGET_NOT_FOUND" | "TARGET_UNMANAGED" | "TARGET_TERMINAL" |
  "TARGET_SESSION_MISMATCH" | "DUPLICATE_DELIVERY";

export class CardHandoffError extends Error {
  constructor(readonly code: CardHandoffErrorCode, readonly cardId?: CardId) {
    super(cardId === undefined ? code : `${code}: ${cardId}`);
    this.name = "CardHandoffError";
  }
}

export interface SqliteIngressCardHandoffOptions {
  readonly faultInjector?: (stage: HandoffFaultStage) => void;
}

const staleClaim = Symbol("stale claim");
const active = "l.status IN ('queued','running','waiting_approval')";

export class SqliteIngressCardHandoff implements IngressCardHandoffPort {
  private readonly faultInjector: SqliteIngressCardHandoffOptions["faultInjector"];

  constructor(private readonly db: DatabaseSync, options?: SqliteIngressCardHandoffOptions) {
    this.faultInjector = options?.faultInjector;
  }

  commit(fence: IngressFence, plan: CardDeliveryPlan, nowMs: TimestampMs): CardHandoffResult {
    const checked = validateIngressFence(fence);
    if (!checked.ok) throw new RangeError(checked.errors.join(", "));
    const delivery = validateCardDeliveryPlan(plan);
    if (!delivery.ok) throw new RangeError(delivery.errors.join(", "));
    checkTimestamp(nowMs);
    if (!Number.isSafeInteger(nowMs)) throw new RangeError("Expected integer milliseconds");

    const { inboxSeq, sourceEventId, expectedAttempts } = checked.value;
    let deliveries: CardInboxRecord[];
    try {
      deliveries = inImmediateTx<CardInboxRecord[]>(this.db, () => {
        this.faultInjector?.("before_cas");
        const result = this.db.prepare(`
          UPDATE ingress_inbox SET status = 'done', last_error = NULL,
            updated_at = CASE WHEN ? >= updated_at THEN ? ELSE updated_at END
          WHERE inbox_seq = ? AND source_event_id = ? AND status = 'processing' AND attempts = ?
        `).run(nowMs, nowMs, inboxSeq, sourceEventId, expectedAttempts);
        // Signal rollback through inImmediateTx before translating a lost fence.
        if (Number(result.changes) !== 1) throw staleClaim;
        this.faultInjector?.("after_cas");
        const rows = this.deliver(inboxSeq, delivery.value, nowMs);
        this.faultInjector?.("before_commit");
        return rows;
      });
    } catch (error) {
      if (error === staleClaim) return { kind: "stale_claim" };
      throw error;
    }
    this.faultInjector?.("after_commit");
    return Object.freeze({ kind: "committed", deliveries: Object.freeze(deliveries) });
  }

  private deliver(seq: number, plan: CardDeliveryPlan, now: number): CardInboxRecord[] {
    if (plan.kind === "create") {
      const { dispatch, spec } = plan;
      new SqliteTaskLedgerStore(this.db).create(dispatch);
      this.faultInjector?.("after_ledger_insert");
      this.db.prepare(`
        INSERT INTO task_cards (card_id, revision, task_kind, expected_horizon, scope_summary,
          paths_json, acceptance_json, preferred_engine, preferred_model, fallbacks_json,
          static_prefix_hash, prompt_version, toolset_version, static_inputs_ref)
        VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(dispatch.taskId, spec.taskKind, spec.expectedHorizon, spec.scopeSummary,
        JSON.stringify(spec.paths), JSON.stringify(spec.acceptanceCriteria),
        spec.preferred.engine, spec.preferred.model, JSON.stringify(spec.fallbacks),
        spec.prefix.staticPrefixHash, spec.prefix.promptVersion, spec.prefix.toolsetVersion,
        spec.prefix.staticInputsRef);
      this.faultInjector?.("after_card_insert");
    }

    const ids = plan.kind === "explicit_broadcast" ? plan.cardIds :
      [plan.kind === "create" ? plan.dispatch.taskId : plan.cardId];
    const mode = plan.kind === "explicit_broadcast" ? plan.kind : "direct";
    const target = this.db.prepare(`
      SELECT l.session_id, c.card_id, ${active} AS active
      FROM task_ledger l LEFT JOIN task_cards c ON c.card_id = l.task_id WHERE l.task_id = ?
    `);
    let session: string | undefined;
    for (const id of ids) {
      const row = target.get(id);
      if (!row) throw new CardHandoffError("TARGET_NOT_FOUND", id);
      if (row.card_id === null) throw new CardHandoffError("TARGET_UNMANAGED", id);
      if (!row.active) throw new CardHandoffError("TARGET_TERMINAL", id);
      session ??= row.session_id as string;
      if (row.session_id !== session) throw new CardHandoffError("TARGET_SESSION_MISMATCH", id);
    }

    const insert = this.db.prepare(`
      INSERT INTO card_inbox (ingress_seq, card_id, mode, guidance, created_at, updated_at)
      SELECT ?, c.card_id, ?, ?, ?, ? FROM task_cards c JOIN task_ledger l ON l.task_id = c.card_id
      WHERE c.card_id = ? AND ${active}
      ON CONFLICT DO NOTHING RETURNING *
    `);
    const deliveries = [];
    for (const [index, id] of ids.entries()) {
      if (index === 1) this.faultInjector?.("before_broadcast_second_target");
      const row = insert.get(seq, mode, plan.guidance, now, now, id);
      if (!row) throw new CardHandoffError("DUPLICATE_DELIVERY", id);
      deliveries.push(decodeCardInboxRow(row));
    }
    if (deliveries.length !== ids.length) throw new Error("Incomplete handoff");
    return deliveries;
  }

  findCommittedDeliveries(ingressSeq: number): readonly CardInboxRecord[] {
    return new SqliteCardInboxStore(this.db).listByIngress(ingressSeq);
  }
}
