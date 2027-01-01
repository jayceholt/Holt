import { formatTurnId, validateRoutingScope, isValidArtifactUri, type CardInboxRecord, type CardInboxView, type CardMessageId,
  type CardView, type MailboxEvent, type MailboxReportView, type RoutingScope, type WorkspaceSnapshot,
  type AttemptView, type TurnView, type InboundEnvelope } from "@holt/contracts";
import type { FeishuAuthPrincipal } from "./feishu-auth.js";
import { SqliteFeishuBotStore, SqliteCardRoutingTxBridge } from "@holt/state-store";
import type { ControlPlaneOptions, Principal } from "./ports.js";
import { fail } from "./errors.js";

export function inboxView({ record: row, revision }: { record: CardInboxRecord; revision: number }): CardInboxView {
  return {
    messageId: String(row.cardSeq) as CardMessageId, cardId: row.cardId, inboxSeq: row.ingressSeq,
    state: row.status === "queued" ? "pending" : row.status === "acted" ? "applied" : row.status,
    revision,
  };
}

export function report(event: MailboxEvent): MailboxReportView | undefined {
  const { payload, taskId, consumed, createdAt, eventId: mailboxId } = event;
  const { status, summary, artifactRefs, attemptId } = payload;
  if (event.direction !== "outbound" || (payload.kind !== "report" && payload.kind !== "mailbox.report") ||
      typeof attemptId !== "string" || !attemptId.trim() || typeof summary !== "string" ||
      (status !== "done" && status !== "blocked" && status !== "failed" && status !== "need_approval") ||
      !Array.isArray(artifactRefs) || !artifactRefs.every(x => typeof x === "string" && isValidArtifactUri(x))) return;
  return { mailboxId, taskId, cardId: taskId, attemptId, status, summary, artifactRefs, consumed, createdAt };
}

// Routing sessions are serialized [space, principal, channel, conversation] tuples.
// Legacy cards belong to the local workspace unless the runtime narrows access.
export function scopeFor(session: string): RoutingScope | undefined {
  if (!session.startsWith("[")) return;
  let tuple: unknown;
  try { tuple = JSON.parse(session); } catch { return; }
  if (!Array.isArray(tuple) || tuple.length !== 4 || !tuple.every(x => typeof x === "string")) return;
  const [spaceId, principalId, channel, conversationKey] = tuple;
  const scope = validateRoutingScope({ spaceId, principalId, channel, conversationKey });
  return scope.ok ? scope.value : undefined;
}

export function turnVisible({ store }: ControlPlaneOptions, actor: Principal, seq: number) {
  const { feishu } = actor as Partial<FeishuAuthPrincipal>;
  if (!feishu?.allowedChatIds) return true;
  const binding = new SqliteFeishuBotStore(store.db).findTurn(feishu.scope, formatTurnId(seq));
  return !binding || feishu.allowedChatIds.includes(binding.chatId);
}

function chatAllowsCard({ store }: ControlPlaneOptions, actor: Principal, id: string, scope?: RoutingScope) {
  const { feishu } = actor as Partial<FeishuAuthPrincipal>;
  if (!feishu?.allowedChatIds) return true;
  // A card may have multiple threads. Every bound chat must be allowed.
  const rows = store.db.prepare("SELECT chat_id FROM feishu_thread_bindings WHERE scope=? AND card_id=?");
  for (const row of rows.iterate(feishu.scope, id))
    if (!feishu.allowedChatIds.includes(String(row.chat_id))) return false;
  if (scope?.channel === "feishu") {
    let found = false;
    const byKey = store.db.prepare("SELECT chat_id FROM feishu_thread_bindings WHERE scope=? AND conversation_key=?");
    for (const row of byKey.iterate(feishu.scope, scope.conversationKey)) {
      found = true;
      if (!feishu.allowedChatIds.includes(String(row.chat_id))) return false;
    }
    if (!found) return false;
  }
  return true;
}

export function domainVisible(options: ControlPlaneOptions, actor: Principal, id: string) {
  const task = options.store.tasks.get(id);
  const scope = task && scopeFor(task.sessionId);
  return chatAllowsCard(options, actor, id, scope) && (!scope || scope.principalId === actor.principalId) &&
    (!options.domain?.canAccessCard || options.domain.canAccessCard(actor, id) === true);
}

export function visible(options: ControlPlaneOptions, actor: Principal, id: string) {
  return domainVisible(options, actor, id) && (options.dispatcher?.canAccessCard(actor, id) ?? true);
}

export function mayCreate({ domain }: ControlPlaneOptions, actor: Principal, scope: RoutingScope, id: string) {
  return domain?.canCreateCard ? domain.canCreateCard(actor, scope) === true :
    !domain?.canAccessCard || domain.canAccessCard(actor, id) === true;
}

export function createVisibility(options: ControlPlaneOptions, actor: Principal, seq: number, id: string) {
  const pending = options.store.cardRouting.get(seq);
  if (!pending?.choices.some(c => c.kind === "create" && c.cardId === id)) return;
  const scope = scopeFor(pending.scopeKey);
  return !!scope && scope.principalId === actor.principalId && mayCreate(options, actor, scope, id);
}

// Revoking an existing card hides the entire choice. A denied create option can be omitted independently.
export function visibleCandidates<T extends { cardId: string }>(items: readonly T[],
  create: (id: string) => boolean | undefined, existing: (id: string) => boolean) {
  const candidates: T[] = [];
  for (const item of items) {
    const allowed = create(item.cardId);
    if (allowed === false) continue;
    if (allowed === undefined && !existing(item.cardId)) return [];
    candidates.push(item);
  }
  return candidates;
}

export function cardView(options: ControlPlaneOptions, id: string): CardView {
  const { store, domain } = options;
  const card = store.cards.get(id) ?? fail("NOT_FOUND");
  const scope = scopeFor(card.sessionId);
  const projection = scope && new SqliteCardRoutingTxBridge({ db: store.db }).getVisible(scope, id);
  const archived = domain?.isArchived?.(id) ?? ["done","failed","cancelled"].includes(card.status);
  return { cardId: id, title: projection?.title ?? card.goal, sessionId: card.sessionId,
    revision: card.revision, currentAttemptId: store.coordinator.getCurrentAttempt(id)?.attemptId ?? card.activeAttemptId ?? null,
    state: archived ? "archived" : "open" };
}

export function attemptView({ store, domain }: ControlPlaneOptions, card: CardView): AttemptView | undefined {
  const id = card.cardId;
  const attemptId = card.currentAttemptId;
  if (!attemptId) return;
  const task = store.tasks.get(id)!;
  const attempt = store.coordinator.getCurrentAttempt(id) ?? store.cards.getAttempt(attemptId)!;
  const summary = "summary" in attempt ? attempt.summary : task.summary;
  return { attemptId, cardId: id, taskId: id, nodeId: attempt.nodeId ?? task.nodeId,
    engine: attempt.engine, status: task.status, stopRequested: domain?.stopRequested?.(attemptId) ?? false,
    superseded: false, revision: card.revision, artifactRefs: attempt.artifactRefs,
    ...(summary == null ? {} : { summary }) };
}

export function workspace(options: ControlPlaneOptions, actor: Principal): WorkspaceSnapshot {
  const { store } = options;
  const { db } = store;
  db.exec("BEGIN");
  try {
    const cards: CardView[] = [];
    const attempts: AttemptView[] = [];
    for (const row of db.prepare("SELECT card_id FROM task_cards ORDER BY card_id").all()) {
      const id = String(row.card_id);
      if (!visible(options, actor, id)) continue;
      const card = cardView(options, id);
      if (card.state === "archived") continue;
      cards.push(card);
      const attempt = attemptView(options, card);
      if (attempt) attempts.push(attempt);
    }
    const open = new Set(cards.map(c => c.cardId));
    const cardInbox = db.prepare("SELECT card_seq FROM card_inbox WHERE status IN ('queued','claimed') ORDER BY card_seq")
      .all().map(r => store.cardInbox.getVersioned(Number(r.card_seq))!).filter(r => open.has(r.record.cardId) &&
        turnVisible(options, actor, r.record.ingressSeq)).map(inboxView);
    const approvals = store.approvals.listPending(Number.MAX_SAFE_INTEGER).filter(a => open.has(a.taskId))
      .map(({ approvalId, taskId, attemptId, nodeId, requestedAt, expiresAt, riskLevel, proposal }) => ({
        approvalId, taskId, cardId: taskId, attemptId, nodeId, requestedAt, expiresAt, revision: 1, riskLevel,
        proposedAction: proposal.proposedAction, impactSummary: proposal.impactSummary,
      }));
    const reports = store.mailbox.listPending("outbound")
      .filter(e => e.payload.ownerPrincipalId === undefined || e.payload.ownerPrincipalId === actor.principalId).map(report)
      .filter((r): r is MailboxReportView => !!r && visible(options, actor, r.cardId));
    const turns: TurnView[] = [];
    const rows = db.prepare(`WITH mine AS (SELECT inbox_seq,status,updated_at FROM ingress_inbox
      WHERE category='prompt' AND json_extract(payload_json,'$.envelope.senderId')=?)
      SELECT inbox_seq FROM mine WHERE status IN ('pending','processing')
      UNION SELECT inbox_seq FROM mine JOIN control_turn_results USING(inbox_seq)
        WHERE revision=1 AND json_extract(result_json,'$.kind')='choose' AND json_extract(result_json,'$.expiresAt')>?
      UNION SELECT inbox_seq FROM (SELECT inbox_seq FROM mine WHERE status IN ('done','failed')
        ORDER BY updated_at DESC,inbox_seq DESC LIMIT 100) ORDER BY inbox_seq`).all(actor.principalId, Date.now());
    for (const row of rows) {
      const inboxSeq = Number(row.inbox_seq);
      if (!turnVisible(options, actor, inboxSeq)) continue;
      const ingress = store.ingressInbox.getBySeq(inboxSeq)!;
      const result = store.controlResults.getByInboxSeq(inboxSeq);
      let outcome = result?.result;
      if (outcome?.kind === "posted" && !visible(options, actor, outcome.cardId)) continue;
      if (outcome?.kind === "choose") {
        const candidates = visibleCandidates(outcome.candidates, id => createVisibility(options, actor, inboxSeq, id),
          id => visible(options, actor, id));
        if (!candidates.length) continue;
        outcome = { ...outcome, candidates };
      }
      turns.push({ inboxSeq, turnId: formatTurnId(inboxSeq), claimNo: result?.claimNo ?? ingress.attempts,
        text: (ingress.payload.envelope as InboundEnvelope).text, status: ingress.status,
        revision: result?.revision ?? 1, result: outcome ?? null });
    }
    const { cursor, drafts } = options.snapshot?.(actor) ??
      options.dispatcher?.snapshot(actor, (principal, id) => domainVisible(options, principal, id)) ??
      { cursor: "0", drafts: [] };
    if (!Array.isArray(drafts) || typeof cursor !== "string") fail("INTERNAL_ERROR");
    const snapshot = { cards, cardInbox, attempts, approvals, reports, turns, cursor,
      drafts: drafts.filter(d => turnVisible(options, actor, d.inboxSeq)), generatedAt: Date.now() };
    db.exec("COMMIT");
    return snapshot;
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
  }
}
