import { randomUUID } from "node:crypto";
import { checkCardDuplicate } from "./card-dedup.js";
import { validateCardDraft, CARD_ROUTING_POLICY, computeStaticPrefixHash, formatTurnId, makeScopeKey, validateRoutingScope,
  type AssembledContext, type CardRouteProjection, type ControlEventSink, type ForegroundLlmPortV1,
  type PreparedRoutePlan, type RoutingScope } from "@holt/contracts";
import { sqliteText, SqliteCardRoutingTxBridge, type HoltStateStore } from "@holt/state-store";
import { DefaultCardRouteResolver } from "./card-route-resolver.js";
import { InvalidForegroundDecision, validateForegroundDecision } from "./foreground-decision.js";
import type { RouterCategoryHandler } from "./types.js";

export interface ForegroundHandlerOptions {
  store: HoltStateStore;
  llm: ForegroundLlmPortV1;
  eventSink: ControlEventSink;
  spaceId?: string;
  canCreateCard?(actor: { principalId: string; actorId: string; scopes: readonly string[] }, scope: RoutingScope): boolean;
  canAccessCard?(actor: { principalId: string; actorId: string; scopes: readonly string[] }, cardId: string): boolean;
}

function history(store: HoltStateStore, sessionId: string, seq: number): AssembledContext["history"] {
  const rows = store.db.prepare(`SELECT json_extract(payload_json,'$.envelope.text') AS question,
    json_extract(result_json,'$.reply.summary') AS answer FROM control_turn_results JOIN ingress_inbox USING(inbox_seq)
    WHERE inbox_seq < ? AND json_extract(result_json,'$.kind')='quick'
    AND json_extract(result_json,'$.sessionId')=? ORDER BY inbox_seq DESC LIMIT 16`).all(seq, sessionId);
  return rows.reverse().flatMap(row => [
    { role: "user" as const, content: String(row.question) },
    { role: "assistant" as const, content: String(row.answer) },
  ]);
}

export function createForegroundHandler({ store, llm, eventSink, spaceId = "local", canCreateCard, canAccessCard }:
  ForegroundHandlerOptions): RouterCategoryHandler<"prompt", PreparedRoutePlan> {
  const bridge = new SqliteCardRoutingTxBridge({ db: store.db });
  return { category: "prompt", async handle(message, claim) {
    const { envelope } = message;
    if (!claim) throw new Error("MISSING_CLAIM");
    const { inboxSeq, signal, claimNo, sourceEventId } = claim;
    const { senderId: principalId, channel, conversationKey, anchor, text } = envelope;
    const explicit = anchor.explicitCardId ?? anchor.cardId;
    const scope = { spaceId, principalId, channel, conversationKey };
    const denied = { kind: "failed", code: "TARGET_UNAVAILABLE", retryable: false } as const;
    const actor = (message as typeof message & { auth?: Parameters<NonNullable<typeof canAccessCard>>[0] }).auth;
    if (!actor || actor.principalId !== principalId || typeof actor.actorId !== "string" || !actor.actorId.trim() ||
        !Array.isArray(actor.scopes) || !actor.scopes.every(s => typeof s === "string")) return denied;
    const allowed = (id: string) => !canAccessCard || canAccessCard(actor, id);
    const session = explicit && store.tasks.get(explicit)?.sessionId;
    const legacy = session && !session.startsWith("[");
    if (session && !legacy) {
      const [space, owner, kind, key] = JSON.parse(session);
      const checked = validateRoutingScope({ spaceId: space, principalId: owner, channel: kind, conversationKey: key });
      if (!checked.ok || space !== spaceId || principalId !== owner || channel !== kind) return denied;
      scope.conversationKey = checked.value.conversationKey;
    }
    const catalog = {
      getVisible: (s: RoutingScope, id: string) => !store.tasks.get(id) || !allowed(id) ? undefined :
        legacy && id === explicit ? bridge.getBySession(session, id) : bridge.getVisible(s, id),
      listActive: (s: RoutingScope) => bridge.listActive(s).filter(c => allowed(c.cardId)),
      listRecentHistory: (s: RoutingScope, since: number) => bridge.listRecentHistory(s, since).filter(c => allowed(c.cardId)),
    };
    const resolver = new DefaultCardRouteResolver({ catalog, anchors: store.cardRouting });
    const fast = resolver.resolve(envelope, scope);
    const input = { kind: "prompt", envelope, originSeq: inboxSeq, sourceEventId } as const;
    function post(target: { cardId: string; revision: number; cardNo: string },
      via: "explicit_card" | "hard_match" | "llm"): PreparedRoutePlan {
      return { kind: "posted", scope, route(tx) {
        const current = catalog.getVisible(scope, target.cardId);
        if (!current || current.revision !== target.revision || current.state === "archived" || current.mergedInto)
          return { kind: "rejected", code: "STALE_TARGET", message: "Target changed" };
        const delivery = (legacy ? bridge : tx.cardInbox).append(target, input);
        return { kind: "delivered", delivery, via, cardNo: target.cardNo };
      } };
    }
    if (fast.kind === "direct") return post(fast.target, fast.via);
    if (fast.kind === "unavailable") return denied;

    const active = catalog.listActive(scope).filter(c => c.kind === "interactive" && !c.mergedInto);
    const failed = { kind: "failed", code: "PROVIDER_UNAVAILABLE", retryable: true } as const;
    function choose(items: readonly CardRouteProjection[]): PreparedRoutePlan {
      const choices = items.slice(0, 8).map(({ cardId, title, revision, cardNo }) =>
        ({ kind: "deliver" as const, cardId, title, revision, cardNo }));
      if (!choices.length) return failed;
      const expiresAt = Date.now() + CARD_ROUTING_POLICY.pickTtlMs;
      // V1 supports single-card confirmation. M2 pending_disambiguations requires two.
      if (choices.length === 1) return { kind: "choose", choiceId: "choice-" + inboxSeq + "-r" + choices[0]!.revision, expiresAt,
        candidates: choices.map(({ cardId, title }) => ({ cardId, title })) };
      return { kind: "posted", scope, route(tx, _, createdAt) {
        tx.pending.create({ scope, promptSeq: inboxSeq, choices, reason: "llm_ambiguous", createdAt, expiresAt });
        return { kind: "pending_disambiguation", promptSeq: inboxSeq, choices, expiresAt };
      } };
    }
    if (fast.kind === "ambiguous") return choose(active.filter(c => fast.candidates.some(x => x.cardId === c.cardId)));
    const sessionId = makeScopeKey(scope);
    const context: AssembledContext = { scope: "foreground_router", systemStatic: [], staticPrefixHash: computeStaticPrefixHash([]),
      history: history(store, sessionId, inboxSeq), latestUserDynamic: {
        recalledMemory: [], activeTaskSummaries: [], spilledFileRefs: [], userInput: text,
      } };
    const cards = Object.freeze(active.map(({ cardId, title, brief, updatedAt, state }) =>
      Object.freeze({ cardId, title, goal: store.tasks.get(cardId)?.goal ?? brief, progress: state, updatedAt })));
    function failure(error: unknown) {
      const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code :
        error instanceof RangeError ? "PROVIDER_INVALID_OUTPUT" : failed.code;
      return { ...failed, code };
    }
    let decision;
    try { decision = validateForegroundDecision(await llm.routeByCardSummaries({ context, cards, signal }), cards); }
    catch (error) {
      if (error instanceof InvalidForegroundDecision) return active.length ? choose(active) : { ...failed, code: "PROVIDER_INVALID_OUTPUT" };
      return failure(error);
    }
    const find = (id: string) => active.find(c => c.cardId === id)!;
    if (decision.kind === "choose") return choose(decision.cardIds.map(find));
    if (decision.kind === "post") return post(find(decision.cardId), "llm");
    if (decision.kind === "create") {
      const preview = (s: string, n: number) => Array.from(s.replace(/[\p{Cc}\p{Cf}\p{Surrogate}\s]+/gu, " ").trim()).slice(0,n).join("");
      const draft = validateCardDraft({ title: preview(decision.title, 16), brief: preview(text, 32) });
      if (!draft.ok) return { ...failed, code: "PROVIDER_INVALID_OUTPUT" };
      return { kind: "posted", scope, route(tx, _, createdAt) {
        const duplicate = checkCardDuplicate({ scope, draft: draft.value, catalog, nowMs: createdAt, allocateCardId: randomUUID });
        if (duplicate.kind === "possible_duplicate") {
          const choices = [...duplicate.choices.slice(0, -1).slice(0, 7), duplicate.choices.at(-1)!];
          const expiresAt = createdAt + CARD_ROUTING_POLICY.pickTtlMs;
          tx.pending.create({ scope, promptSeq: inboxSeq, choices, reason: "possible_duplicate", createdAt, expiresAt });
          return { kind: "pending_disambiguation", promptSeq: inboxSeq, choices, expiresAt };
        }
        const id = randomUUID();
        if (!(canCreateCard ? canCreateCard(actor, scope) === true : allowed(id)))
          return { kind: "rejected", code: "TARGET_UNAVAILABLE", message: "Creation denied" };
        const target = tx.cards.create(id, draft.value, "interactive", inboxSeq);
        store.db.prepare("UPDATE task_ledger SET goal=? WHERE task_id=?").run(text, target.cardId);
        return { kind: "delivered", via: "spawn", delivery: tx.cardInbox.append(target, input), cardNo: target.cardNo };
      } };
    }
    let summary = "", index = 0;
    const turnId = formatTurnId(inboxSeq);
    try {
      for await (const delta of llm.streamQuickReply({ context, signal })) {
        const row = store.ingressInbox.getBySeq(inboxSeq);
        if (signal.aborted || row?.status !== "processing" || row.attempts !== claimNo) return failed;
        sqliteText(delta);
        if (!delta) continue;
        eventSink.publish({ type: "chat.delta", data: { turnId, inboxSeq, claimNo, sessionId, index: index++, delta } });
        summary += delta;
      }
      if (!sqliteText(summary).trim()) return { ...failed, code: "PROVIDER_INVALID_OUTPUT" };
    } catch (error) { return failure(error); }
    return { kind: "quick", sessionId, reply: { channel, conversationKey, summary, replyId: turnId,
      mode: "instant_reply", artifactRefs: [], notifyLevel: "silent", createdAt: Date.now() } };
  } };
}
