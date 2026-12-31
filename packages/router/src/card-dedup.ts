import { types } from "node:util";
import {
  isValidSegmentId, validateCardDraft, validateRoutingScope, type CardCatalogPort, type CardChoice,
  type CardDigest, type CardDraft, type CardId, type CardRouteProjection, type DedupOutcome,
  type RoutingScope, type TimestampMs,
} from "@holt/contracts";
import { resolveCardRoutingPolicy, type CardRoutingPolicy } from "./card-intent.js";
import { checkMethod, clean, compareIds, denseArray, freshId, invalid, snapshot, snapshotCard, timestamp } from "./card-safety.js";

export function normalizeSummary(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
}

function bigrams(value: string) {
  const chars = Array.from(value);
  const pairs = new Set<string>();
  for (let i = 1; i < chars.length; i++) pairs.add(chars[i - 1]! + chars[i]!);
  return pairs;
}

export function summarySimilarity(a: string, b: string): number {
  const left = normalizeSummary(a);
  const right = normalizeSummary(b);
  if (!left || !right) return 0;
  if (left === right) return 1;
  const x = bigrams(left);
  const y = bigrams(right);
  if (!x.size || !y.size) return 0;
  let count = 0;
  for (const pair of x) if (y.has(pair)) count++;
  return 2 * count / (x.size + y.size);
}

export interface CheckCardDuplicateInput {
  scope: RoutingScope;
  draft: CardDraft;
  catalog: CardCatalogPort;
  nowMs: TimestampMs;
  allocateCardId: () => CardId;
  policy?: Partial<CardRoutingPolicy>;
}

export function checkCardDuplicate(input: CheckCardDuplicateInput): DedupOutcome {
  const data = snapshot(input, "dedup");
  const { nowMs, catalog, allocateCardId } = data;
  const validated = validateRoutingScope(data.scope);
  const draft = validateCardDraft(data.draft);
  if (!validated.ok || !draft.ok || !timestamp(nowMs) || typeof allocateCardId !== "function" ||
      types.isProxy(allocateCardId)) invalid("INVALID_MESSAGE", "duplicate check");
  const scope = validated.value;
  const policy = resolveCardRoutingPolicy(data.policy);
  const since = Math.max(0, nowMs - policy.historyWindowMs);
  const active: CardCatalogPort["listActive"] = checkMethod(catalog, "listActive");
  const history: CardCatalogPort["listRecentHistory"] = checkMethod(catalog, "listRecentHistory");
  const visible: CardCatalogPort["getVisible"] = checkMethod(catalog, "getVisible");
  const roots = new Map<CardId, CardDigest>();
  const usedIds = new Set<CardId>();

  function lookup(id: CardId) {
    const raw = visible(scope, id);
    if (raw === undefined) return;
    const card = snapshotCard(raw);
    if (card.cardId !== id) invalid("INVALID_MESSAGE", "catalog identity");
    return card;
  }

  function collect(card: CardRouteProjection) {
    const seen = new Set<CardId>();
    while (true) {
      usedIds.add(card.cardId);
      if (card.kind === "inspection" || seen.has(card.cardId)) return;
      if (card.mergedInto === undefined) {
        if (card.state === "archived" && (card.closedAt === undefined || card.closedAt < since || card.closedAt > nowMs)) {
          return;
        }
        roots.set(card.cardId, card);
        return;
      }
      if (seen.size >= 16 || !isValidSegmentId(card.mergedInto)) return;
      seen.add(card.cardId);
      const next = lookup(card.mergedInto);
      if (!next) return;
      card = next;
    }
  }

  for (const raw of denseArray(active(scope), "active cards")) {
    const card = snapshotCard(raw);
    usedIds.add(card.cardId);
    collect(card);
  }
  for (const raw of denseArray(history(scope, since), "history")) {
    const card = snapshot(raw, "history card") as CardDigest & Partial<CardRouteProjection>;
    if (!isValidSegmentId(card.cardId) || !Number.isSafeInteger(card.revision) || card.revision < 0 ||
        ![card.cardNo, card.title, card.brief].every(clean) ||
        (card.closedAt !== undefined && !timestamp(card.closedAt))) invalid("INVALID_MESSAGE", "history card");
    usedIds.add(card.cardId);
    if (card.kind === "inspection" || (card.closedAt !== undefined && (card.closedAt < since || card.closedAt > nowMs))) {
      continue;
    }
    const current = lookup(card.cardId);
    if (current) collect(current);
  }
  const { title, brief } = draft.value;
  const matches = Array.from(roots.values(), card => ({
    card, score: Math.max(summarySimilarity(title, card.title),
      summarySimilarity(title + " " + brief, card.title + " " + card.brief)),
  })).filter(m => m.score >= policy.duplicateThreshold)
    .sort((a, b) => b.score - a.score || compareIds(a.card.cardId, b.card.cardId));
  if (!matches.length) return Object.freeze({ kind: "unique" });
  const choices: CardChoice[] = matches.map(({ card: { cardId, revision, cardNo, title, state } }) =>
    Object.freeze({ kind: state === "archived" ? "reopen" : "deliver", cardId, revision, cardNo, title }));
  const createId = freshId(allocateCardId, usedIds);
  if (lookup(createId) !== undefined) invalid("INVALID_CONFIG", "allocated card ID");
  choices.push(Object.freeze({ kind: "create", cardId: createId, draft: draft.value }));
  return Object.freeze({ kind: "possible_duplicate", choices: Object.freeze(choices) });
}
