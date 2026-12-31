import { types } from "node:util";
import type { ArtifactUri, ChannelKind, TimestampMs } from "./primitives.js";
import type { CardId } from "./task-card.js";
import type { InboundEnvelope } from "./channel.js";
import type { ScheduledWake } from "./trigger.js";
import type { ValidationResult } from "./validators.js";
import { CARD_COMMAND_OPS, type CardCommandOp, type CardRef } from "./card-command.js";
import { clean, failure, fields, freezeRecord, integer, only, segment, success } from "./card-validation.js";

export interface RoutingScope {
  readonly spaceId: string;
  readonly principalId: string;
  readonly channel: ChannelKind;
  readonly conversationKey: string;
}

export function validateRoutingScope(input: unknown): ValidationResult<RoutingScope> {
  const data = fields(input);
  if (!data || !only(data, "spaceId", "principalId", "channel", "conversationKey")) {
    return failure("Invalid routing scope");
  }
  const { spaceId, principalId, channel, conversationKey } = data;
  if (!clean(spaceId) || !clean(principalId) || !clean(conversationKey) ||
      (channel !== "web_client" && channel !== "feishu" && channel !== "telegram" && channel !== "cli")) {
    return failure("Invalid routing scope fields");
  }
  return success<RoutingScope>({ spaceId, principalId, channel, conversationKey });
}

// Scope validation excludes unpaired surrogates.
function escapeJsonString(s: string): string {
  return '"' + s.replace(/["\\\x00-\x1f]/g, ch => {
    switch (ch) {
      case '"': return '\\"';
      case '\\': return '\\\\';
      case '\b': return '\\b';
      case '\f': return '\\f';
      case '\n': return '\\n';
      case '\r': return '\\r';
      case '\t': return '\\t';
      default: return '\\u00' + ch.charCodeAt(0).toString(16).padStart(2, "0");
    }
  }) + '"';
}

export function makeScopeKey(scope: RoutingScope): string {
  const result = validateRoutingScope(scope);
  if (!result.ok) throw new RangeError(result.errors.join(", "));
  const v = result.value;
  return "[" + escapeJsonString(v.spaceId) + "," + escapeJsonString(v.principalId) + "," +
    escapeJsonString(v.channel) + "," + escapeJsonString(v.conversationKey) + "]";
}

export type CardRoutingState = "open" | "working" | "waiting" | "archived";
export type CardKind = "interactive" | "inspection";

export interface CardDigest extends CardRef {
  readonly cardNo: string;
  readonly title: string;
  readonly brief: string;
  readonly state: CardRoutingState;
}

export interface CardRouteProjection extends CardDigest {
  readonly kind: CardKind;
  readonly workspaceId: string;
  readonly filePaths: readonly string[];
  readonly artifactNames: readonly string[];
  readonly artifactRefs: readonly ArtifactUri[];
  readonly updatedAt: TimestampMs;
  readonly closedAt?: TimestampMs;
  readonly mergedInto?: CardId;
}

export interface CardCatalogPort {
  getVisible(scope: RoutingScope, cardId: CardId): CardRouteProjection | undefined;
  listActive(scope: RoutingScope): readonly CardRouteProjection[];
  listRecentHistory(scope: RoutingScope, sinceMs: TimestampMs): readonly CardDigest[];
}

export type HardMatchKind = "card_no" | "file_path" | "file_name" | "artifact_name" |
  "artifact_uri" | "thread_anchor" | "reply_anchor";

const HARD_MATCH_KINDS: ReadonlySet<string> = new Set<HardMatchKind>([
  "card_no", "file_path", "file_name", "artifact_name", "artifact_uri", "thread_anchor", "reply_anchor",
]);

export interface MatchEvidence {
  readonly kind: HardMatchKind;
  readonly value: string;
}

export interface MatchedCard extends CardRef {
  readonly cardNo: string;
  readonly title: string;
  readonly evidence: readonly MatchEvidence[];
}

export type FastCardRoute =
  | { readonly kind: "direct"; readonly via: "explicit_card" | "hard_match"; readonly target: MatchedCard }
  | { readonly kind: "ambiguous"; readonly candidates: readonly MatchedCard[] }
  | { readonly kind: "needs_llm" }
  | { readonly kind: "unavailable"; readonly reason: "invalid_target" | "target_unavailable" |
      "stale_anchor" | "legacy_task_unmapped" };

export interface CardRouteResolver {
  resolve(envelope: Readonly<InboundEnvelope>, scope: RoutingScope): FastCardRoute;
}

export interface RouterCardHint {
  readonly cardId: CardId;
  readonly cardNo: string;
  readonly title: string;
  readonly brief: string;
  readonly state: "open" | "working" | "waiting";
}

export interface CardIntentInput {
  readonly userInput: string;
  readonly cards: readonly RouterCardHint[];
}

export interface CardScore {
  readonly cardId: CardId;
  readonly score: number;
}

export interface CardDraft {
  readonly title: string;
  readonly brief: string;
}

export type CardIntentDecision =
  | { readonly kind: "quick_chat"; readonly reply: string }
  | { readonly kind: "deliver_to_card"; readonly scores: readonly CardScore[] }
  | { readonly kind: "disambiguate"; readonly candidates: readonly CardId[] }
  | { readonly kind: "spawn_card"; readonly draft: CardDraft };

export interface CardIntentLlmPort {
  decide(input: CardIntentInput): Promise<unknown>;
}

export const CARD_ROUTING_POLICY = Object.freeze({
  directScore: 90, candidateScore: 65, maxVisibleChoices: 3, pickTtlMs: 5 * 60_000,
  historyWindowMs: 30 * 86_400_000, duplicateThreshold: 0.82,
});

export type CardChoice =
  | {
      readonly kind: "deliver" | "reopen";
      readonly cardId: CardId;
      readonly revision: number;
      readonly cardNo: string;
      readonly title: string;
    }
  | {
      readonly kind: "create";
      readonly cardId: CardId;
      readonly draft: CardDraft;
    };

export type DedupOutcome =
  | { readonly kind: "unique" }
  | { readonly kind: "possible_duplicate"; readonly choices: readonly CardChoice[] };

interface InputSource {
  readonly originSeq: number;
  readonly sourceEventId: string;
}

export type CardInput =
  | (InputSource & { readonly kind: "prompt"; readonly envelope: Readonly<InboundEnvelope> })
  | (InputSource & { readonly kind: "inspection"; readonly wake: Readonly<ScheduledWake> });

export interface CardDelivery {
  readonly cardId: CardId;
  readonly originSeq: number;
  readonly messageRevision: number;
}

export type DeliveryVia = "explicit_card" | "hard_match" | "llm" | "user_pick" | "spawn" | "inspection";

export type RoutingOutcome =
  | {
      readonly kind: "delivered";
      readonly delivery: CardDelivery;
      readonly cardNo: string;
      readonly via: DeliveryVia;
      readonly evidence?: readonly MatchEvidence[];
      readonly score?: number;
    }
  | {
      readonly kind: "pending_disambiguation";
      readonly promptSeq: number;
      readonly choices: readonly CardChoice[];
      readonly expiresAt: TimestampMs;
    }
  | { readonly kind: "quick_chat"; readonly reply: string }
  | {
      readonly kind: "command_result";
      readonly op: CardCommandOp;
      readonly cardId: CardId;
      readonly state: "applied" | "accepted" | "reported";
      readonly summary: string;
    }
  | { readonly kind: "wake_report"; readonly triggerId: string; readonly summary: string }
  | { readonly kind: "rejected"; readonly code: string; readonly message: string };

const MAX_CHOICES = 64;
const MAX_EVIDENCE = 64;

function isSafeDenseArray(value: unknown, minLen: number, maxLen: number): value is readonly unknown[] {
  if (types.isProxy(value) || !Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype ||
      value.length < minLen || value.length > maxLen) return false;
  const keys = Reflect.ownKeys(value);
  const shadow = Object.getOwnPropertyDescriptor(value, "toJSON");
  if (shadow && (shadow.enumerable || !Object.hasOwn(shadow, "value") || shadow.value !== undefined)) {
    return false;
  }
  return keys.length === value.length + 1 + Number(!!shadow);
}

function freezeSafeArray<T>(items: T[]): readonly T[] {
  const out: T[] = [];
  for (let i = 0; i < items.length; i++) {
    Object.defineProperty(out, i, {
      __proto__: null, value: items[i], enumerable: true, writable: true, configurable: true,
    } as PropertyDescriptor);
  }
  Object.defineProperty(out, "toJSON", {
    __proto__: null, value: undefined, enumerable: false, writable: false, configurable: false,
  } as PropertyDescriptor);
  return Object.freeze(out);
}

export function validateCardDraft(input: unknown): ValidationResult<CardDraft> {
  const data = fields(input);
  if (!data || !only(data, "title", "brief") || !clean(data.title) || !clean(data.brief)) {
    return failure("Invalid card draft");
  }
  const title = data.title.trim();
  const brief = data.brief.trim();
  if (Array.from(title).length > 16 || Array.from(brief).length > 32) return failure("Card draft too long");
  return success({ title, brief });
}

export function validateCardChoice(input: unknown): ValidationResult<CardChoice> {
  const data = fields(input);
  if (!data) return failure("Invalid card choice");
  const { kind, cardId } = data;
  if (!segment(cardId)) return failure("Invalid card choice cardId");
  if (kind === "deliver" || kind === "reopen") {
    const { revision, cardNo, title } = data;
    if (!only(data, "kind", "cardId", "revision", "cardNo", "title") ||
        !integer(revision) || !clean(cardNo) || !clean(title)) {
      return failure("Invalid card choice");
    }
    return success<CardChoice>({ kind, cardId, revision, cardNo, title });
  }
  if (kind === "create") {
    if (!only(data, "kind", "cardId", "draft")) return failure("Invalid card choice");
    const draft = validateCardDraft(data.draft);
    if (!draft.ok) return failure("Invalid card choice draft");
    return success<CardChoice>({ kind, cardId, draft: draft.value });
  }
  return failure("Invalid card choice kind");
}

function readChoices(value: unknown): readonly CardChoice[] | undefined {
  if (!isSafeDenseArray(value, 2, MAX_CHOICES)) return;
  const seen = new Set<string>();
  const choices: CardChoice[] = [];
  for (let i = 0; i < value.length; i++) {
    const desc = Object.getOwnPropertyDescriptor(value, i);
    if (!desc?.enumerable || !Object.hasOwn(desc, "value")) return;
    const choice = validateCardChoice(desc.value);
    if (!choice.ok || seen.has(choice.value.cardId)) return;
    seen.add(choice.value.cardId);
    Object.defineProperty(choices, i, {
      __proto__: null, value: choice.value, enumerable: true, writable: true, configurable: true,
    } as PropertyDescriptor);
  }
  return freezeSafeArray(choices);
}

function readEvidence(value: unknown): readonly MatchEvidence[] | undefined {
  if (!isSafeDenseArray(value, 1, MAX_EVIDENCE)) return;
  const items: MatchEvidence[] = [];
  for (let i = 0; i < value.length; i++) {
    const desc = Object.getOwnPropertyDescriptor(value, i);
    if (!desc?.enumerable || !Object.hasOwn(desc, "value")) return;
    const entry = fields(desc.value);
    if (!entry || !only(entry, "kind", "value") || typeof entry.kind !== "string" ||
        !HARD_MATCH_KINDS.has(entry.kind) || !clean(entry.value)) return;
    Object.defineProperty(items, i, {
      __proto__: null,
      value: freezeRecord<MatchEvidence>({ kind: entry.kind as HardMatchKind, value: entry.value }),
      enumerable: true, writable: true, configurable: true,
    } as PropertyDescriptor);
  }
  return freezeSafeArray(items);
}

function isVia(value: unknown): value is DeliveryVia {
  return value === "explicit_card" || value === "hard_match" || value === "llm" ||
    value === "user_pick" || value === "spawn" || value === "inspection";
}

export function validateRoutingOutcome(input: unknown): ValidationResult<RoutingOutcome> {
  const data = fields(input);
  if (!data) return failure("Invalid routing outcome");
  const { kind, via, cardNo, promptSeq, expiresAt, reply, cardId, state, summary, triggerId, code, message } = data;
  switch (kind) {
    case "delivered": {
      const d = fields(data.delivery);
      if (only(data, "kind", "delivery", "cardNo", "via", "evidence", "score") &&
          isVia(via) && clean(cardNo) && d &&
          only(d, "cardId", "originSeq", "messageRevision") && segment(d.cardId) &&
          integer(d.originSeq, 1) && integer(d.messageRevision, 1)) {
        const evidence = data.evidence === undefined ? undefined : readEvidence(data.evidence);
        if (data.evidence !== undefined && !evidence) break;
        const score = data.score;
        if (score !== undefined && (!integer(score, 0) || score > 100)) break;
        const { cardId: deliveryCardId, originSeq, messageRevision } = d;
        return success<RoutingOutcome>({
          kind, cardNo, via,
          delivery: freezeRecord({ cardId: deliveryCardId, originSeq, messageRevision }),
          ...(evidence === undefined ? {} : { evidence }),
          ...(score === undefined ? {} : { score }),
        });
      }
      break;
    }
    case "pending_disambiguation": {
      const choices = readChoices(data.choices);
      if (only(data, "kind", "promptSeq", "expiresAt", "choices") && choices &&
          integer(promptSeq, 1) && integer(expiresAt)) {
        return success<RoutingOutcome>({ kind, choices, promptSeq, expiresAt });
      }
      break;
    }
    case "quick_chat":
      if (only(data, "kind", "reply") && clean(reply)) return success<RoutingOutcome>({ kind, reply });
      break;
    case "command_result": {
      const op = CARD_COMMAND_OPS.find(op => op === data.op);
      if (only(data, "kind", "op", "cardId", "state", "summary") && op && segment(cardId) &&
          (state === "applied" || state === "accepted" || state === "reported") && clean(summary)) {
        return success<RoutingOutcome>({ kind, op, cardId, state, summary });
      }
      break;
    }
    case "wake_report":
      if (only(data, "kind", "triggerId", "summary") && clean(triggerId) && clean(summary)) {
        return success<RoutingOutcome>({ kind, triggerId, summary });
      }
      break;
    case "rejected":
      if (only(data, "kind", "code", "message") && clean(code) && clean(message)) {
        return success<RoutingOutcome>({ kind, code, message });
      }
      break;
  }
  return failure("Invalid routing outcome fields");
}

export type WakePolicy =
  | { readonly mode: "report"; readonly scope: RoutingScope }
  | { readonly mode: "inspection"; readonly scope: RoutingScope; readonly suppressActiveDuplicate: boolean };

export interface WakePolicyPort {
  getEnabledPolicy(triggerId: string): WakePolicy | undefined;
}

export function validateWakePolicy(input: unknown): ValidationResult<WakePolicy> {
  const data = fields(input);
  if (!data) return failure("Invalid wake policy");
  const scope = validateRoutingScope(data.scope);
  if (!scope.ok) return failure("Invalid wake scope");
  const { mode, suppressActiveDuplicate } = data;
  if (mode === "report" && only(data, "mode", "scope")) {
    return success<WakePolicy>({ mode, scope: scope.value });
  }
  if (mode === "inspection" && only(data, "mode", "scope", "suppressActiveDuplicate") &&
      typeof suppressActiveDuplicate === "boolean") {
    return success<WakePolicy>({ mode, scope: scope.value, suppressActiveDuplicate });
  }
  return failure("Invalid wake policy");
}
