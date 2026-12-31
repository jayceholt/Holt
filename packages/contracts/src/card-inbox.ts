import { types } from "node:util";
import { isValidSegmentId, type TimestampMs } from "./primitives.js";
import type { TaskDispatch } from "./ledger.js";
import { validateTaskCardSpec, type AttemptId, type CardId, type TaskCardSpec } from "./task-card.js";
import { validateTaskDispatch, type ValidationResult } from "./validators.js";

export type CardInboxStatus = "queued" | "claimed" | "acted" | "withdrawn" | "rerouted";
export type CardDeliveryMode = "direct" | "explicit_broadcast";
export type WithdrawReason = "user" | "broadcast_lost" | "task_cancelled" | "abandoned";

export interface CardInboxRecord {
  readonly cardSeq: number;
  readonly ingressSeq: number;
  readonly cardId: CardId;
  readonly parentSeq?: number;
  readonly mode: CardDeliveryMode;
  readonly guidance: string;
  readonly status: CardInboxStatus;
  readonly claimEpoch: number;
  readonly attemptId?: AttemptId;
  readonly leaseUntil?: TimestampMs;
  readonly applyingAt?: TimestampMs;
  readonly receiptId?: string;
  readonly withdrawReason?: WithdrawReason;
  readonly reroutedToCardId?: CardId;
  readonly createdAt: TimestampMs;
  readonly updatedAt: TimestampMs;
}

export interface CardClaimToken {
  readonly cardSeq: number;
  readonly cardId: CardId;
  readonly attemptId: AttemptId;
  readonly claimEpoch: number;
}

export interface IngressFence {
  readonly inboxSeq: number;
  readonly sourceEventId: string;
  readonly expectedAttempts: number;
}

export type CardDeliveryPlan =
  | {
      readonly kind: "create";
      readonly dispatch: TaskDispatch;
      readonly spec: TaskCardSpec;
      readonly guidance: string;
    }
  | { readonly kind: "direct"; readonly cardId: CardId; readonly guidance: string }
  | {
      readonly kind: "explicit_broadcast";
      readonly cardIds: readonly [CardId, CardId, ...CardId[]];
      readonly guidance: string;
    };

export type CardHandoffResult =
  | { readonly kind: "committed"; readonly deliveries: readonly CardInboxRecord[] }
  | { readonly kind: "stale_claim" };

export interface IngressCardHandoffPort {
  commit(fence: IngressFence, plan: CardDeliveryPlan, nowMs: TimestampMs): CardHandoffResult;
}

export interface CardInboxStore {
  get(cardSeq: number): CardInboxRecord | undefined;
  listByCard(cardId: CardId, limit?: number): readonly CardInboxRecord[];
  claimNext(
    cardId: CardId, attemptId: AttemptId, nowMs: TimestampMs, leaseMs: number,
  ): CardClaimToken | undefined;
  reclaimExpired(token: CardClaimToken, nowMs: TimestampMs, leaseMs: number): CardClaimToken | undefined;
  beginApply(token: CardClaimToken, nowMs: TimestampMs): boolean;
  markActed(token: CardClaimToken, receiptId: string, nowMs: TimestampMs): boolean;
  withdraw(cardSeq: number, cardId: CardId, nowMs: TimestampMs): boolean;
  reroute(cardSeq: number, from: CardId, to: CardId, nowMs: TimestampMs): CardInboxRecord | undefined;
}

function invalid(field: string): ValidationResult<never> {
  return { ok: false, errors: [field + " is invalid"] };
}

function plain(value: unknown): value is object {
  if (!value || typeof value !== "object" || types.isProxy(value) ||
      types.isModuleNamespaceObject(value) || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return (proto === null || proto === Object.prototype) && !Object.hasOwn(value, "__proto__");
}

function own(input: object, key: string | number): unknown {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

function clean(value: unknown): value is string {
  return typeof value === "string" && !/[\0\p{Surrogate}]/u.test(value);
}

function nonblank(value: unknown): value is string {
  return clean(value) && value.trim().length > 0;
}

function snapshotArray<T>(input: unknown, read: (item: unknown) => T | undefined): readonly T[] | undefined {
  if (types.isProxy(input) || !Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype ||
      Reflect.ownKeys(input).length !== input.length + 1) return undefined;
  const result: T[] = [];
  for (let i = 0; i < input.length; i++) {
    const value = read(own(input, i));
    if (value === undefined) return undefined;
    // Define indices directly to bypass inherited setters.
    Object.defineProperty(result, i, {
      __proto__: null, value, enumerable: true, writable: true, configurable: true,
    } as PropertyDescriptor);
  }
  return Object.freeze(result);
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function segment(value: unknown): value is string {
  return typeof value === "string" && isValidSegmentId(value);
}

export function validateIngressFence(input: unknown): ValidationResult<IngressFence> {
  if (!plain(input)) return invalid("IngressFence");
  const inboxSeq = own(input, "inboxSeq");
  const sourceEventId = own(input, "sourceEventId");
  const expectedAttempts = own(input, "expectedAttempts");
  if (!positive(inboxSeq)) return invalid("inboxSeq");
  if (!nonblank(sourceEventId)) return invalid("sourceEventId");
  if (!positive(expectedAttempts)) return invalid("expectedAttempts");
  return { ok: true, value: Object.freeze({ inboxSeq, sourceEventId, expectedAttempts }) };
}

export function validateCardClaimToken(input: unknown): ValidationResult<CardClaimToken> {
  if (!plain(input)) return invalid("CardClaimToken");
  const cardSeq = own(input, "cardSeq");
  const cardId = own(input, "cardId");
  const attemptId = own(input, "attemptId");
  const claimEpoch = own(input, "claimEpoch");
  if (!positive(cardSeq)) return invalid("cardSeq");
  if (!segment(cardId)) return invalid("cardId");
  if (!segment(attemptId)) return invalid("attemptId");
  if (!positive(claimEpoch)) return invalid("claimEpoch");
  return { ok: true, value: Object.freeze({ cardSeq, cardId, attemptId, claimEpoch }) };
}

function readString(value: unknown): string | undefined {
  return clean(value) ? value : undefined;
}

function validateDispatch(input: unknown): ValidationResult<TaskDispatch> {
  if (!plain(input)) return invalid("dispatch");
  const taskId = own(input, "taskId");
  const sessionId = own(input, "sessionId");
  const nodeId = own(input, "nodeId");
  const engine = own(input, "engine");
  const goal = own(input, "goal");
  const workspaceRef = own(input, "workspaceRef");
  const createdAt = own(input, "createdAt");
  if (!segment(taskId) || !nonblank(sessionId) || !segment(nodeId) ||
      !clean(engine) || !nonblank(goal) || !nonblank(workspaceRef) ||
      typeof createdAt !== "number" || !Number.isSafeInteger(createdAt) || createdAt < 0) {
    return invalid("dispatch");
  }
  const constraints = snapshotArray(own(input, "constraints"), readString);
  const memoryHints = snapshotArray(own(input, "memoryHints"), readString);
  if (!constraints || !memoryHints) return invalid("dispatch");
  return validateTaskDispatch(Object.freeze({
    taskId, sessionId, nodeId, engine, goal, constraints, workspaceRef, memoryHints, createdAt,
  }));
}

export function validateCardDeliveryPlan(input: unknown): ValidationResult<CardDeliveryPlan> {
  if (!plain(input)) return invalid("CardDeliveryPlan");
  const guidance = own(input, "guidance");
  if (!clean(guidance)) return invalid("guidance");
  const kind = own(input, "kind");
  switch (kind) {
    case "create": {
      const dispatch = validateDispatch(own(input, "dispatch"));
      if (!dispatch.ok) return dispatch;
      const spec = validateTaskCardSpec(own(input, "spec"));
      if (!spec.ok) return spec;
      return { ok: true, value: Object.freeze({ kind, dispatch: dispatch.value, spec: spec.value, guidance }) };
    }
    case "direct": {
      const cardId = own(input, "cardId");
      if (!segment(cardId)) return invalid("cardId");
      return { ok: true, value: Object.freeze({ kind, cardId, guidance }) };
    }
    case "explicit_broadcast": {
      const ids = snapshotArray(own(input, "cardIds"), item => segment(item) ? item : undefined);
      if (!ids || ids.length < 2 || new Set(ids).size !== ids.length) return invalid("cardIds");
      const cardIds = ids as readonly [CardId, CardId, ...CardId[]];
      return { ok: true, value: Object.freeze({ kind, cardIds, guidance }) };
    }
    default:
      return invalid("kind");
  }
}
