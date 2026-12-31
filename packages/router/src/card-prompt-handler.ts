import { randomUUID } from "node:crypto";
import { types } from "node:util";
import {
  makeScopeKey, validateRoutingScope, type CardCatalogPort, type CardChoice, type CardId,
  type CardIntentLlmPort, type CardRouteProjection, type DisambiguationReason, type FastCardRoute,
  type InboundEnvelope, type MatchedCard, type PreparedRoute, type RoutingOutcome, type RoutingScope,
} from "@holt/contracts";
import type { UnifiedPromptMessage } from "@holt/ingress-adapter";
import { checkCardDuplicate } from "./card-dedup.js";
import {
  buildCardIntentInput, buildFallbackDraft, decodeCardIntentDecision, evaluateCardIntent,
  resolveCardRoutingPolicy, type CardRoutingPolicy, type EvaluatedCardIntent,
} from "./card-intent.js";
import { DefaultCardRouteResolver, type CardRouteResolverOptions } from "./card-route-resolver.js";
import { checkMethod, compareIds, denseArray, freshId, invalid, snapshot, snapshotCard } from "./card-safety.js";
import type { RouterClock } from "./ports.js";
import type { RouterCategoryHandler } from "./types.js";

export type CardPromptScopeResolver = (message: UnifiedPromptMessage) => RoutingScope;
export interface CardPromptCategoryHandlerOptions extends CardRouteResolverOptions {
  llm: CardIntentLlmPort;
  resolveScope: CardPromptScopeResolver;
  allocateCardId?: () => CardId;
  now?: RouterClock;
  policy?: Partial<CardRoutingPolicy>;
}

function copyMessage<T>(value: T, depth = 0): T {
  if (depth > 12 || types.isProxy(value) || typeof value === "function") invalid("INVALID_MESSAGE", "prompt");
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return Object.freeze(denseArray(value, "prompt").map(item => copyMessage(item, depth + 1))) as T;
  }
  const data = snapshot(value, "prompt") as Record<string, unknown>;
  for (const key of Reflect.ownKeys(data)) {
    if (typeof key !== "string") invalid("INVALID_MESSAGE", "prompt key");
    data[key] = copyMessage(data[key], depth + 1);
  }
  return Object.freeze(data) as T;
}

function capture(raw: readonly CardRouteProjection[]) {
  const cards = denseArray(raw, "catalog").map(snapshotCard)
    .filter(c => c.kind === "interactive" && c.state !== "archived" && c.mergedInto === undefined)
    .sort((a, b) => compareIds(a.cardId, b.cardId));
  const byId = new Map(cards.map(c => [c.cardId, c]));
  if (byId.size !== cards.length) invalid("INVALID_MESSAGE", "duplicate active ID");
  return { cards, byId, matches(other: readonly CardRouteProjection[]) {
    const current = capture(other).cards;
    return cards.length === current.length && cards.every((c, i) =>
      c.cardId === current[i]!.cardId && c.revision === current[i]!.revision);
  } };
}

type Suggestion =
  | { readonly evaluated: EvaluatedCardIntent; readonly captured: ReturnType<typeof capture> }
  | { readonly invalidReason: string };
const MAX_PENDING_CHOICES = 64;
const reject = (code: string, message = "The requested card is unavailable."): RoutingOutcome =>
  Object.freeze({ kind: "rejected", code, message });
const changed = () => reject("route_changed", "Active card catalog changed during routing; please retry.");

export class CardPromptCategoryHandler implements RouterCategoryHandler<"prompt", PreparedRoute> {
  readonly category = "prompt" as const;
  private readonly resolver: DefaultCardRouteResolver;
  private readonly listActive: CardCatalogPort["listActive"];
  private readonly decide: CardIntentLlmPort["decide"];
  private readonly resolveScope: CardPromptScopeResolver;
  private readonly allocate: () => CardId;
  private readonly policy: Readonly<CardRoutingPolicy>;
  private readonly config: Pick<CardRouteResolverOptions, "workspaces" | "legacyLineage">;

  constructor(options: CardPromptCategoryHandlerOptions) {
    const { catalog, anchors, llm, resolveScope, workspaces, legacyLineage, policy,
      allocateCardId = () => "card-" + randomUUID(), now = Date.now } = snapshot(options, "options", true);
    for (const fn of [resolveScope, allocateCardId, now]) {
      if (typeof fn !== "function" || types.isProxy(fn)) invalid("INVALID_CONFIG", "callback");
    }
    this.config = {
      workspaces: workspaces === undefined ? undefined : copyMessage(workspaces),
      legacyLineage: legacyLineage === undefined ? undefined : { resolveCardId: checkMethod(legacyLineage, "resolveCardId") },
    };
    this.resolver = new DefaultCardRouteResolver({ catalog, anchors, ...this.config });
    this.listActive = checkMethod(catalog, "listActive");
    this.decide = checkMethod(llm, "decide");
    this.resolveScope = message => resolveScope(message);
    this.allocate = () => allocateCardId();
    this.policy = resolveCardRoutingPolicy(policy);
  }

  async handle(message: UnifiedPromptMessage): Promise<PreparedRoute> {
    const prompt = copyMessage(message);
    if (prompt.category !== "prompt" || typeof prompt.envelope?.text !== "string") invalid("INVALID_MESSAGE", "prompt");
    const { envelope } = prompt;
    const checked = validateRoutingScope(this.resolveScope(prompt));
    if (!checked.ok) invalid("INVALID_MESSAGE", "scope");
    const scope = checked.value;
    for (let attempt = 0; ; attempt++) {
      const fast = this.resolver.resolve(envelope, scope);
      if (fast.kind !== "needs_llm") return this.prepare(envelope, scope, fast);
      const captured = capture(this.listActive(scope));
      const input = buildCardIntentInput(envelope.text, captured.cards);
      const decoded = decodeCardIntentDecision(await this.decide(input), new Set(captured.byId.keys()));
      if (!decoded.ok) return this.prepare(envelope, scope, fast, { invalidReason: decoded.reason });
      const evaluated = evaluateCardIntent(decoded.value, captured.byId, buildFallbackDraft(envelope.text),
        this.allocate, this.policy);
      if (evaluated.kind !== "spawn_card" && !captured.matches(this.listActive(scope)) && attempt === 0) continue;
      return this.prepare(envelope, scope, fast, { captured, evaluated });
    }
  }

  private prepare(envelope: InboundEnvelope, scope: RoutingScope, fast: FastCardRoute, suggestion?: Suggestion): PreparedRoute {
    return (tx, claim, nowMs) => {
      if (claim.category !== "prompt") invalid("INVALID_MESSAGE", "claim");
      if (makeScopeKey(scope) !== makeScopeKey(tx.scope)) return changed();
      const promptSeq = claim.inboxSeq;
      const append = ({ cardId, revision }: Pick<MatchedCard, "cardId" | "revision">) =>
        tx.cardInbox.append({ cardId, revision }, { kind: "prompt", originSeq: promptSeq,
          sourceEventId: claim.sourceEventId, envelope });
      const pending = (reason: DisambiguationReason, choices: readonly CardChoice[]): RoutingOutcome => {
        if (!Number.isSafeInteger(nowMs) || nowMs < 0) invalid("INVALID_MESSAGE", "timestamp");
        const expiresAt = nowMs + this.policy.pickTtlMs;
        if (!Number.isSafeInteger(expiresAt) || expiresAt <= nowMs) invalid("INVALID_MESSAGE", "timestamp");
        if (choices.length > MAX_PENDING_CHOICES) {
          return reject("too_many_candidates",
            "Too many matching cards to disambiguate; please specify a card number or exact path.");
        }
        const seen = new Set<CardId>();
        for (const choice of choices) {
          if (seen.has(choice.cardId)) invalid("INVALID_MESSAGE", "duplicate choice");
          seen.add(choice.cardId);
        }
        if (choices.length < 2) invalid("INVALID_MESSAGE", "choices");
        tx.pending.create({ promptSeq, scope: tx.scope, choices, reason, createdAt: nowMs, expiresAt });
        return Object.freeze({ kind: "pending_disambiguation", promptSeq, choices, expiresAt });
      };
      const visible = (id: CardId) => {
        const raw = tx.catalog.getVisible(tx.scope, id);
        if (!raw) return;
        const card = snapshotCard(raw);
        if (card.cardId === id && card.kind === "interactive") return card;
      };
      const stale = (card?: CardRouteProjection) => {
        if (!card) return reject("target_unavailable");
        if (card.mergedInto !== undefined) return reject("target_merged");
        return card.state === "archived" ? reject("target_unavailable") : changed();
      };

      // Deterministic evidence wins over model output, but never redirect a previously direct fast route.
      const current = new DefaultCardRouteResolver({ catalog: tx.catalog, anchors: tx.anchors, ...this.config })
        .resolve(envelope, tx.scope);
      if (current.kind === "unavailable") {
        if (fast.kind === "direct" && fast.via === "hard_match") return stale(visible(fast.target.cardId));
        return reject(current.reason);
      }
      if (current.kind === "ambiguous") {
        const choices = current.candidates.map(({ cardId, revision, cardNo, title }) =>
          Object.freeze({ kind: "deliver" as const, cardId, revision, cardNo, title }));
        return pending("hard_conflict", Object.freeze(choices));
      }
      if (fast.kind === "direct" && (current.kind !== "direct" || current.target.cardId !== fast.target.cardId)) {
        return stale(visible(fast.target.cardId));
      }
      if (current.kind === "direct") {
        const { target, via } = current;
        const result = { kind: "delivered", via, delivery: append(target), cardNo: target.cardNo } as const;
        return Object.freeze(target.evidence.length ? { ...result, evidence: target.evidence } : result);
      }
      if (!suggestion) return changed();
      if ("invalidReason" in suggestion) return reject("invalid_llm_decision", suggestion.invalidReason);
      const { captured, evaluated } = suggestion;
      if (evaluated.kind === "spawn_card") {
        const duplicate = checkCardDuplicate({ scope: tx.scope, draft: evaluated.draft, catalog: tx.catalog,
          nowMs, allocateCardId: this.allocate, policy: this.policy });
        if (duplicate.kind === "possible_duplicate") return pending("possible_duplicate", duplicate.choices);
        const used = new Set(captured.byId.keys());
        for (const raw of denseArray(tx.catalog.listActive(tx.scope), "catalog")) {
          used.add(snapshotCard(raw).cardId);
        }
        const id = freshId(this.allocate, used);
        if (tx.catalog.getVisible(tx.scope, id) !== undefined) invalid("INVALID_CONFIG", "allocated card ID");
        const created = tx.cards.create(id, evaluated.draft, "interactive", promptSeq);
        return Object.freeze({ kind: "delivered", via: "spawn", cardNo: created.cardNo, delivery: append(created) });
      }
      if (!captured.matches(tx.catalog.listActive(tx.scope))) {
        return evaluated.kind === "direct" ? stale(visible(evaluated.target.cardId)) : changed();
      }
      switch (evaluated.kind) {
        case "quick_chat": return evaluated;
        case "clarify": return reject(evaluated.code, evaluated.message);
        case "disambiguate": return pending(evaluated.reason, evaluated.choices);
        case "direct": {
          const card = visible(evaluated.target.cardId);
          if (!card || card.state === "archived" || card.mergedInto !== undefined ||
              card.revision !== evaluated.target.revision) return stale(card);
          return Object.freeze({ kind: "delivered", via: "llm", score: evaluated.score,
            cardNo: card.cardNo, delivery: append(card) });
        }
      }
    };
  }
}
