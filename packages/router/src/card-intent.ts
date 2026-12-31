import { types } from "node:util";
import {
  CARD_ROUTING_POLICY, isValidSegmentId, validateCardDraft, type CardChoice, type CardDraft,
  type CardId, type CardIntentDecision, type CardIntentInput, type CardRouteProjection, type RouterCardHint,
} from "@holt/contracts";
import { clean, compareIds, denseArray, freshId, invalid, snapshot, snapshotCard } from "./card-safety.js";

export interface CardRoutingPolicy {
  directScore: number;
  candidateScore: number;
  maxVisibleChoices: number;
  pickTtlMs: number;
  historyWindowMs: number;
  duplicateThreshold: number;
}

export function resolveCardRoutingPolicy(overrides: Partial<CardRoutingPolicy> = {}): Readonly<CardRoutingPolicy> {
  const data = snapshot(overrides, "policy", true);
  for (const key of Reflect.ownKeys(data)) {
    if (!Object.hasOwn(CARD_ROUTING_POLICY, key)) invalid("INVALID_CONFIG", "policy key");
  }
  const p: CardRoutingPolicy = Object.assign(Object.create(null), CARD_ROUTING_POLICY, data);
  if (![p.directScore, p.candidateScore].every(Number.isSafeInteger) || !Number.isFinite(p.duplicateThreshold) ||
      p.candidateScore !== CARD_ROUTING_POLICY.candidateScore ||
      p.directScore < CARD_ROUTING_POLICY.directScore || p.directScore > 100 ||
      p.duplicateThreshold <= 0 || p.duplicateThreshold > 1 ||
      ![p.maxVisibleChoices, p.pickTtlMs, p.historyWindowMs].every(n => Number.isSafeInteger(n) && n > 0)) {
    invalid("INVALID_CONFIG", "policy");
  }
  return Object.freeze(p);
}

const clip = (text: string, max: number) => Array.from(text.trim()).slice(0, max).join("").trimEnd();

export function buildFallbackDraft(userInput: string): CardDraft {
  if (typeof userInput !== "string") invalid("INVALID_MESSAGE", "text");
  const text = userInput.replace(/[\p{Cc}\p{Surrogate}]/gu, " ").trim() || "New task";
  return Object.freeze({ title: clip(text, 16), brief: clip(text, 32) });
}

export function buildCardIntentInput(userInput: string, activeCards: readonly CardRouteProjection[]): CardIntentInput {
  if (typeof userInput !== "string" || /[\p{Cc}\p{Surrogate}]/u.test(userInput)) invalid("INVALID_MESSAGE", "text");
  const cards: RouterCardHint[] = [];
  const seen = new Set<CardId>();
  for (const raw of denseArray(activeCards, "cards")) {
    const { kind, state, mergedInto, cardId, cardNo, title, brief } = snapshotCard(raw);
    if (kind !== "interactive" || state === "archived" || mergedInto !== undefined) continue;
    if (seen.has(cardId)) invalid("INVALID_MESSAGE", "duplicate card");
    seen.add(cardId);
    cards.push(Object.freeze({ cardId, cardNo, state, title: clip(title, 16), brief: clip(brief, 32) }));
  }
  cards.sort((a, b) => compareIds(a.cardId, b.cardId));
  return Object.freeze({ userInput, cards: Object.freeze(cards) });
}

export type CardIntentDecodeResult =
  | { readonly ok: true; readonly value: CardIntentDecision }
  | { readonly ok: false; readonly reason: string };

function record(raw: unknown) {
  const data = snapshot(raw as Record<string, unknown>, "decision");
  if (Reflect.ownKeys(data).length !== 2 ||
      Object.keys(data).some(key => !Object.prototype.propertyIsEnumerable.call(raw, key))) {
    throw new TypeError("Unexpected fields");
  }
  return data;
}

function items(raw: unknown, min: number, max: number) {
  if (types.isProxy(raw) || !Array.isArray(raw) || raw.length < min || raw.length > max ||
      Object.hasOwn(raw, "toJSON")) throw new TypeError("Invalid list");
  return denseArray<unknown>(raw, "decision list");
}

export function decodeCardIntentDecision(raw: unknown, allowedCardIds: ReadonlySet<CardId>): CardIntentDecodeResult {
  const failure = Object.freeze({ ok: false, reason: "Invalid card intent decision" } as const);
  const success = (value: CardIntentDecision) => Object.freeze({ ok: true, value: Object.freeze(value) } as const);
  try {
    const data = record(raw);
    const { kind, reply } = data;
    const seen = new Set<CardId>();
    function candidate(id: unknown) {
      if (typeof id !== "string" || !isValidSegmentId(id) || !allowedCardIds.has(id) || seen.has(id)) {
        throw new TypeError("Invalid candidate");
      }
      seen.add(id);
      return id;
    }
    switch (kind) {
      case "quick_chat":
        if (clean(reply)) return success({ kind, reply });
        break;
      case "spawn_card": {
        const draft = validateCardDraft(data.draft);
        if (draft.ok) return success({ kind, draft: draft.value });
        break;
      }
      case "disambiguate":
        return success({ kind, candidates: Object.freeze(items(data.candidates, 2, 3).map(candidate)) });
      case "deliver_to_card": {
        const n = allowedCardIds.size;
        if (!n) return failure;
        const scores = items(data.scores, n, n).map(item => {
          const { cardId, score } = record(item);
          if (typeof score !== "number" || !Number.isSafeInteger(score) || score < 0 || score > 100) {
            throw new TypeError("Invalid score");
          }
          return Object.freeze({ cardId: candidate(cardId), score });
        });
        return success({ kind, scores: Object.freeze(scores) });
      }
    }
  } catch {
    return failure;
  }
  return failure;
}

export type EvaluatedCardIntent =
  | Extract<CardIntentDecision, { kind: "quick_chat" | "spawn_card" }>
  | { readonly kind: "direct"; readonly target: CardRouteProjection; readonly score: number }
  | { readonly kind: "disambiguate"; readonly reason: "llm_ambiguous" | "low_confidence"; readonly choices: readonly CardChoice[] }
  | { readonly kind: "clarify"; readonly code: "low_confidence"; readonly message: string };

export function evaluateCardIntent(decision: CardIntentDecision, activeById: ReadonlyMap<CardId, CardRouteProjection>,
    fallbackDraft: CardDraft, allocateCardId: () => CardId, policy?: Partial<CardRoutingPolicy>): EvaluatedCardIntent {
  const p = resolveCardRoutingPolicy(policy);
  const decoded = decodeCardIntentDecision(decision, new Set(activeById.keys()));
  if (!decoded.ok) invalid("INVALID_MESSAGE", "decision");
  const value = decoded.value;
  function target(id: CardId) {
    const card = snapshotCard(activeById.get(id)!);
    if (card.cardId !== id || card.kind !== "interactive" || card.state === "archived" ||
        card.mergedInto !== undefined) invalid("INVALID_MESSAGE", "target");
    return card;
  }
  function deliver(id: CardId): CardChoice {
    const { cardId, revision, cardNo, title } = target(id);
    return Object.freeze({ kind: "deliver", cardId, revision, cardNo, title });
  }
  function ambiguous(ids: readonly CardId[]): EvaluatedCardIntent {
    return Object.freeze({ kind: "disambiguate", reason: "llm_ambiguous", choices: Object.freeze(ids.map(deliver)) });
  }
  if (value.kind === "disambiguate") return ambiguous(value.candidates);
  if (value.kind !== "deliver_to_card") return value;
  const qualified = value.scores.filter(s => s.score >= p.candidateScore)
    .sort((a, b) => b.score - a.score || compareIds(a.cardId, b.cardId));
  const best = qualified[0];
  if (!best) return Object.freeze({ kind: "clarify", code: "low_confidence",
    message: "Unable to determine a confident target card; please specify a target." });
  if (qualified.length > 1) return ambiguous(qualified.map(s => s.cardId));
  if (best.score >= p.directScore) return Object.freeze({ kind: "direct", target: target(best.cardId), score: best.score });
  const draft = validateCardDraft(fallbackDraft);
  if (!draft.ok) invalid("INVALID_MESSAGE", "fallback draft");
  const create: CardChoice = Object.freeze({ kind: "create", cardId: freshId(allocateCardId, new Set(activeById.keys())),
    draft: draft.value });
  return Object.freeze({ kind: "disambiguate", reason: "low_confidence", choices: Object.freeze([deliver(best.cardId), create]) });
}
