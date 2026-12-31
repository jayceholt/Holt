import type { NodeId, TimestampMs } from "./primitives.js";
import type { WorkerEngine } from "./node.js";
import type { CardId } from "./task-card.js";
import type { CardCommand, CardRef, LifecycleCommand } from "./card-command.js";
import type { CardCatalogPort, CardChoice, CardDelivery, CardDraft, CardInput, CardKind, RoutingOutcome, RoutingScope } from "./card-routing.js";
import type { IngressInboxCategory, IngressInboxPayload, IngressInboxRecord } from "./ingress-inbox.js";

export type CardAnchorKind = "thread" | "reply";
export interface CardAnchorRecord {
  readonly scopeKey: string;
  readonly anchorKind: CardAnchorKind;
  readonly anchorId: string;
  readonly cardId: CardId;
  readonly bindingToken: string;
  readonly updatedAt: TimestampMs;
}
export interface CardAnchorStore {
  get(scope: RoutingScope, anchorKind: CardAnchorKind, anchorId: string): CardAnchorRecord | undefined;
  create(scope: RoutingScope, anchorKind: CardAnchorKind, anchorId: string, cardId: CardId, nowMs: TimestampMs): CardAnchorRecord | undefined;
  rebind(scope: RoutingScope, anchorKind: CardAnchorKind, anchorId: string, expectedToken: string, newCardId: CardId, nowMs: TimestampMs): CardAnchorRecord | undefined;
  delete(scope: RoutingScope, anchorKind: CardAnchorKind, anchorId: string, expectedToken: string): boolean;
  listByCard(cardId: CardId): readonly CardAnchorRecord[];
  migrateCard(sourceCardId: CardId, targetCardId: CardId, nowMs: TimestampMs): number;
  deleteByCard(cardId: CardId): number;
}

export type DisambiguationReason = "hard_conflict" | "llm_ambiguous" | "low_confidence" | "possible_duplicate";
export type DisambiguationState = "open" | "picked" | "expired";
interface Prompt {
  readonly promptSeq: number;
  readonly choices: readonly CardChoice[];
  readonly reason: DisambiguationReason;
  readonly createdAt: TimestampMs;
  readonly expiresAt: TimestampMs;
}
export interface PendingDisambiguationRecord extends Prompt {
  readonly scopeKey: string;
  readonly state: DisambiguationState;
  readonly pickedSeq?: number;
  readonly pickedCardId?: CardId;
  readonly resolvedAt?: TimestampMs;
}
export interface CreateDisambiguationInput extends Prompt {
  readonly scope: RoutingScope;
}
export interface DisambiguationStore {
  create(input: CreateDisambiguationInput): PendingDisambiguationRecord;
  get(promptSeq: number): PendingDisambiguationRecord | undefined;
  listOpenByScope(scope: RoutingScope, limit?: number): readonly PendingDisambiguationRecord[];
  pick(promptSeq: number, scope: RoutingScope, commandSeq: number, cardId: CardId, nowMs: TimestampMs): PendingDisambiguationRecord | undefined;
  expireOne(promptSeq: number, nowMs: TimestampMs): { readonly promptSeq: number; readonly scopeKey: string } | undefined;
  expireBatch(nowMs: TimestampMs, limit?: number): readonly RoutingEventRecord[];
}

export type RoutingEventKind = "result" | "expired";
export interface RoutingExpiredPayload {
  readonly promptSeq: number;
  readonly expiredAt: TimestampMs;
}
interface Receipt {
  readonly eventSeq: number;
  readonly inboxSeq: number;
  readonly scopeKey: string;
  readonly createdAt: TimestampMs;
  readonly deliveredAt?: TimestampMs;
}
export type RoutingEventRecord =
  | (Receipt & { readonly eventKind: "result"; readonly payload: RoutingOutcome })
  | (Receipt & { readonly eventKind: "expired"; readonly payload: RoutingExpiredPayload });
export interface RoutingReceiptStore {
  appendResult(inboxSeq: number, scope: RoutingScope, outcome: RoutingOutcome, nowMs: TimestampMs): RoutingEventRecord;
  appendExpired(promptSeq: number, scopeKey: string, nowMs: TimestampMs): RoutingEventRecord;
  getByEventSeq(eventSeq: number): RoutingEventRecord | undefined;
  getByInboxSeq(inboxSeq: number, eventKind?: RoutingEventKind): RoutingEventRecord | undefined;
  listByScopeAfter(scope: RoutingScope, afterEventSeq: number, limit?: number): readonly RoutingEventRecord[];
  listUndelivered(limit?: number): readonly RoutingEventRecord[];
  markDelivered(eventSeq: number, nowMs: TimestampMs): boolean;
}

type WithdrawError = "not_found" | "too_late" | "already_withdrawn" | "stale_message_revision";
export type WithdrawTxResult = { readonly ok: true } | { readonly ok: false; readonly code: WithdrawError };
export type RerouteTxResult = { readonly ok: true; readonly delivery: CardDelivery }
  | { readonly ok: false; readonly code: WithdrawError | "target_unavailable" };
export interface CardInboxTx {
  append(target: CardRef, input: CardInput): CardDelivery;
  withdrawQueued(command: Extract<CardCommand, { op: "withdraw_msg" }>): WithdrawTxResult;
  rerouteQueued(command: Extract<CardCommand, { op: "reroute_msg" }>): RerouteTxResult;
  moveQueuedForMerge(source: CardRef, target: CardRef): number;
}
export type LifecycleApplyResult =
  | { readonly ok?: true; readonly state: "applied" | "accepted"; readonly revision: number; readonly summary?: string }
  | { readonly ok: false; readonly code: string; readonly message: string };

export interface NodeCapabilityPort {
  supports(nodeId: NodeId, engine: WorkerEngine): boolean;
}

export interface CardLifecycleTx {
  create(cardId: CardId, draft: CardDraft, kind: CardKind, operationSeq: number): CardRef & { readonly cardNo: string };
  reopen(target: CardRef, operationSeq: number): CardRef & { readonly cardNo: string };
  apply(command: LifecycleCommand, operationSeq: number): LifecycleApplyResult;
}
export interface IngressClaim {
  readonly inboxSeq: number;
  readonly sourceEventId: string;
  readonly attempts: number;
  readonly category: IngressInboxCategory;
  readonly payload: IngressInboxPayload;
}
export interface RoutingTx {
  readonly scope: RoutingScope;
  readonly cards: CardLifecycleTx;
  readonly cardInbox: CardInboxTx;
  readonly catalog: CardCatalogPort;
  readonly anchors: CardAnchorStore;
  readonly pending: DisambiguationStore;
  readonly getOriginalInbox: (inboxSeq: number) => IngressInboxRecord | undefined;
  readonly withSavepoint: <T>(fn: () => T) => T;
}
export type PreparedRoute = (tx: RoutingTx, claim: IngressClaim, nowMs: TimestampMs) => RoutingOutcome;
export type RoutingCommitResult =
  | { readonly kind: "committed"; readonly outcome: RoutingOutcome; readonly event: RoutingEventRecord }
  | { readonly kind: "lost_claim" };
export interface RoutingCommitPort {
  commit(claim: Pick<IngressClaim, "inboxSeq" | "sourceEventId" | "attempts">, scope: RoutingScope,
    apply: PreparedRoute, nowMs: TimestampMs): RoutingCommitResult;
}
