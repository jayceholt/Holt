import { formatTurnId } from "@holt/contracts";
import type { DatabaseSync } from "node:sqlite";
import type {
  CardMessageId, CommittedBatch, ControlEventInput, IngressCompletionOutcome, IngressCompletionPort,
  IngressInboxRecord, PreparedRoutePlan, RoutingOutcome, TurnResult,
} from "@holt/contracts";
import { SqliteRoutingCommitter } from "./card-routing-store.js";
import { SqliteCardRoutingTxBridge } from "./card-routing-tx-bridge.js";
import { SqliteControlResultStore } from "./control-result-store.js";
import { getDbOwner, inImmediateTx } from "./transaction.js";

function batchFor(inboxSeq: number, claimNo: number, result: TurnResult): CommittedBatch {
  const ref = { inboxSeq, claimNo, turnId: formatTurnId(inboxSeq) };
  const receipt = result.kind === "quick" ? { kind: result.kind, sessionId: result.sessionId }
    : result.kind === "choose" ? { kind: result.kind, choiceId: result.choiceId } : result;
  const events: ControlEventInput[] = [
    { type: "route.receipt", data: { ...ref, revision: 1, ...receipt } },
  ];
  if (result.kind === "quick") {
    events.push({ type: "chat.settled", data: { ...ref, ok: true, sessionId: result.sessionId, reply: result.reply } });
  } else if (result.kind === "failed") {
    events.push({ type: "chat.settled", data: { ...ref, ok: false, code: result.code } });
  } else if (result.kind === "choose") {
    events.push({ type: "route.disambiguate", data: { ...ref, revision: 1, ...result } });
  }
  return { result, events };
}

export class SqliteIngressCompletionStore implements IngressCompletionPort {
  private readonly committer: SqliteRoutingCommitter;

  constructor(private readonly db: DatabaseSync,
    private readonly results = new SqliteControlResultStore(db),
    private readonly now = Date.now, bridge = new SqliteCardRoutingTxBridge({ db })) {
    if (getDbOwner(results) !== db) throw new RangeError("Expected shared result connection");
    this.committer = new SqliteRoutingCommitter({ db, cards: bridge, cardInbox: bridge, catalog: bridge });
  }

  private record({ inboxSeq, attempts: claimNo }: IngressInboxRecord, result: TurnResult, now: number): CommittedBatch {
    const stored = this.results.recordResultInTx({ inboxSeq, claimNo, result, now });
    return batchFor(inboxSeq, claimNo, stored.result);
  }

  private convert(outcome: RoutingOutcome, plan: Extract<PreparedRoutePlan, { kind: "posted" }>,
    seq: number, now: number): TurnResult {
    switch (outcome.kind) {
      case "delivered": {
        const { cardId, originSeq } = outcome.delivery;
        const row = this.db.prepare(`SELECT i.card_seq,l.session_id FROM card_inbox i
          JOIN task_ledger l ON l.task_id=i.card_id WHERE i.ingress_seq=? AND i.card_id=?`).get(originSeq, cardId);
        if (!row || originSeq !== seq) throw new Error("Missing claimed delivery");
        return { kind: "posted", sessionId: String(row.session_id), cardId,
          messageId: String(row.card_seq) as CardMessageId, createdCard: outcome.via === "spawn" };
      }
      case "pending_disambiguation":
        return { kind: "choose", choiceId: "choice-" + seq, expiresAt: outcome.expiresAt,
          candidates: outcome.choices.map(c => ({ cardId: c.cardId, title: c.kind === "create" ? c.draft.title : c.title })) };
      case "quick_chat":
        return { kind: "quick", sessionId: plan.scope.conversationKey, reply: {
          channel: plan.scope.channel, conversationKey: plan.scope.conversationKey, replyId: "reply-" + seq,
          mode: "instant_reply", summary: outcome.reply, artifactRefs: [], notifyLevel: "silent", createdAt: now,
        } };
      case "rejected":
        return { kind: "failed", code: "ROUTE_REJECTED", retryable: false };
      default: throw new Error("Unsupported foreground outcome");
    }
  }

  commitProcessed(record: IngressInboxRecord, plan: PreparedRoutePlan): IngressCompletionOutcome {
    const now = this.now();
    if (plan.kind === "failed") return this.commitFailed(record, plan);
    if (plan.kind !== "posted") return this.finish(record, plan, now);
    let batch: CommittedBatch;
    const committed = this.committer.commit(record, plan.scope, plan.route, now, outcome => {
      if (outcome.kind === "rejected") {
        this.db.prepare("UPDATE ingress_inbox SET status='failed',last_error='ROUTE_REJECTED' WHERE inbox_seq=?")
          .run(record.inboxSeq);
      }
      batch = this.record(record, this.convert(outcome, plan, record.inboxSeq, now), now);
    });
    if (committed.kind === "lost_claim") return { status: "stale_claim" };
    return { status: "committed", batch: { ...batch!, routing: committed } };
  }

  commitFailed(record: IngressInboxRecord, _error: unknown): IngressCompletionOutcome {
    let code = "ROUTING_FAILED", retryable = false;
    try {
      const failure = _error as Partial<Extract<TurnResult, { kind: "failed" }>>;
      const candidate = failure?.code;
      if (failure?.kind === "failed" && typeof candidate === "string" &&
          ["PROVIDER_TIMEOUT", "PROVIDER_INVALID_OUTPUT", "PROVIDER_STREAM_TRUNCATED", "PROVIDER_CANCELLED",
            "PROVIDER_UNAVAILABLE", "TARGET_UNAVAILABLE", "ROUTE_REJECTED"].includes(candidate)) {
        code = candidate;
        retryable = failure.retryable === true;
      }
    } catch { /* Untrusted errors use the generic code. */ }
    return this.finish(record, { kind: "failed", code, retryable }, this.now(), code);
  }

  private finish(record: IngressInboxRecord, result: TurnResult, now: number, error: string | null = null): IngressCompletionOutcome {
    return inImmediateTx<IngressCompletionOutcome>(this.db, () => {
      const row = this.db.prepare(`UPDATE ingress_inbox SET status=?,last_error=?,updated_at=max(updated_at,?)
        WHERE inbox_seq=? AND status='processing' AND attempts=? AND source_event_id=?`)
        .run(error === null ? "done" : "failed", error, now,
          record.inboxSeq, record.attempts, record.sourceEventId);
      if (!row.changes) return { status: "stale_claim" };
      return { status: "committed", batch: this.record(record, result, now) };
    });
  }
}
