import { formatTurnId } from "@holt/contracts";
import { createHash } from "node:crypto";
import { types } from "node:util";
import type { ControlEventInput, CardMessageId, CardMessageRequest, ChatRequest, CommandResult, PickRequest, InboundEnvelope,
  IngressAccepted, PostedResult, RerouteResult } from "@holt/contracts";
import type { FeishuAuthPrincipal } from "./feishu-auth.js";
import { normalizeFeishuPrompt, normalizeWebPrompt, IngressAdaptationError, type FeishuIngressRequest,
  type UnifiedPromptMessage } from "@holt/ingress-adapter";
import { checkCardDuplicate, deriveIngressRoutingMeta } from "@holt/router";
import { computeCommandRequestHash, inImmediateTx, SqliteFeishuBotStore, SqliteCardRoutingTxBridge } from "@holt/state-store";
import { check, fail } from "./errors.js";
import type { Command } from "./http-router.js";
import type { CommandContext, ControlPlaneDomainPorts, ControlPlaneOptions, Principal } from "./ports.js";
import { EventBridge } from "./event-bridge.js";
import { attemptView, cardView, inboxView, report, scopeFor, turnVisible, visible, mayCreate } from "./workspace.js";

type SavedPick = { choiceId: string; posted: PostedResult };

function revision(expected: number, current: number) {
  if (expected !== current) fail("VERSION_CONFLICT", current);
}

function available(options: ControlPlaneOptions, principal: Principal, id: string) {
  if (!visible(options, principal, id)) fail("FORBIDDEN");
  const card = cardView(options, id);
  if (card.state !== "open") fail("CARD_ARCHIVED", card.revision);
  return card;
}

function enqueue(ctx: CommandContext, key: string, body: ChatRequest | CardMessageRequest): IngressAccepted {
  const { principal, now, id } = ctx;
  const messageId = createHash("sha256").update(JSON.stringify([principal.actorId, key])).digest("hex");
  let payload;
  try {
    payload = normalizeWebPrompt({ ...body, messageId, attachments: body.attachments?.slice(),
      ...(id ? { explicitCardId: id } : {}) }, principal.principalId, now);
  } catch { fail("INVALID_REQUEST"); }
  return persistPrompt(ctx, payload);
}

function authorizeChat(principal: Principal, chatId: string) {
  const { feishu } = principal as Partial<FeishuAuthPrincipal>;
  if (!feishu || (feishu.allowedChatIds && !feishu.allowedChatIds.includes(chatId))) fail("FORBIDDEN");
  return feishu;
}

function enqueueFeishu(ctx: CommandContext, body: FeishuIngressRequest): IngressAccepted {
  const { store, principal, now } = ctx;
  const { chatId, messageId, threadId } = body;
  const { scope, appId, tenantKey, openId } = authorizeChat(principal, chatId);
  const bot = new SqliteFeishuBotStore(store.db);
  function lookup(id?: string) {
    const binding = id === undefined ? undefined : bot.findMessage(scope, id);
    if (binding && binding.chatId !== chatId) fail("INVALID_REQUEST");
    return binding;
  }
  const reply = lookup(body.replyToMessageId);
  const root = lookup(body.rootMessageId);
  const thread = threadId === undefined ? undefined : bot.findThread(scope, chatId, threadId);
  const matched = [reply, root, thread].filter(b => b !== undefined);
  const prior = matched[0];
  if (matched.some(b => b.conversationKey !== prior!.conversationKey) ||
      (threadId && matched.some(b => b.threadId && b.threadId !== threadId))) fail("INVALID_REQUEST");
  const threadKey = threadId ?? body.rootMessageId ?? messageId;
  const conversationKey = prior?.conversationKey ?? "fs-" + createHash("sha256")
    .update(JSON.stringify([appId, tenantKey, chatId, threadKey])).digest("hex");
  const rootMessageId = prior?.rootMessageId ?? body.rootMessageId ?? messageId;
  let prompt;
  try {
    prompt = normalizeFeishuPrompt(body, { senderId: principal.principalId, conversationKey, receivedAt: now, openId });
  } catch (error) {
    if (error instanceof IngressAdaptationError) fail("INVALID_REQUEST");
    throw error;
  }
  const accepted = persistPrompt(ctx, prompt);
  bot.bindTurnInTx({ scope, messageId, chatId, threadId: threadId ?? prior?.threadId ?? null, rootMessageId, conversationKey,
    inboxSeq: accepted.inboxSeq, turnId: accepted.turnId, now });
  return accepted;
}

function persistPrompt({ store, principal, now }: CommandContext, payload: UnifiedPromptMessage): IngressAccepted {
  let meta;
  try {
    meta = deriveIngressRoutingMeta(payload);
  } catch { fail("INVALID_REQUEST"); }
  if (payload.envelope.channel === "feishu" && store.ingressInbox.getBySourceEventId(meta.sourceEventId))
    fail("IDEMPOTENCY_CONFLICT");
  const { record, deduplicated } = store.ingressInbox.enqueueInTx({
    ...meta, category: "prompt", payload: { ...payload, auth: { principalId: principal.principalId, actorId: principal.actorId, scopes: [...principal.scopes] } }, createdAt: now,
  });
  // A committed V1 ingress always has a replay. Never adopt an unrelated source collision.
  if (deduplicated) fail("IDEMPOTENCY_CONFLICT");
  return { accepted: true, inboxSeq: record.inboxSeq, turnId: formatTurnId(record.inboxSeq),
    sourceEventId: record.sourceEventId, status: record.status, acceptedAt: record.createdAt, deduplicated };
}

function pick(options: ControlPlaneOptions, ctx: CommandContext, body: PickRequest): SavedPick {
  const { store, id: choiceId, principal, now } = ctx;
  const choice = store.controlResults.getByChoiceId(choiceId);
  if (!choice) {
    // Resolving replaces the choice JSON. Keep its identity alongside the durable replay.
    if (store.db.prepare("SELECT 1 FROM control_command_replays WHERE json_extract(response_json,'$.choiceId')=?")
      .get(choiceId)) fail("VERSION_CONFLICT", 2);
    fail("NOT_FOUND");
  }
  const { inboxSeq, result } = choice;
  if (!turnVisible(options, principal, inboxSeq)) fail("FORBIDDEN");
  const original = store.ingressInbox.getBySeq(inboxSeq)!;
  const envelope = original.payload.envelope as InboundEnvelope;
  if (original.category !== "prompt" || envelope?.senderId !== principal.principalId) fail("FORBIDDEN");
  revision(body.expectedRevision, choice.revision);
  if (result.kind !== "choose") fail("VERSION_CONFLICT");
  if (result.expiresAt <= now) fail("CHOICE_EXPIRED");
  const { cardId } = body;
  if (!result.candidates.some(candidate => candidate.cardId === cardId)) fail("VERSION_CONFLICT", 1);
  const pending = store.cardRouting.get(inboxSeq);
  const bridge = new SqliteCardRoutingTxBridge({ db: store.db, now: () => now });
  const input = { kind: "prompt", originSeq: inboxSeq, sourceEventId: original.sourceEventId, envelope } as const;
  let createdCard = false;
  let sessionId: string;
  if (pending) {
    sessionId = pending.scopeKey;
    const scope = scopeFor(sessionId);
    if (!scope || scope.principalId !== principal.principalId || scope.channel !== envelope.channel ||
        scope.conversationKey !== envelope.conversationKey) fail("FORBIDDEN");
    const selected = pending.choices.find(c => c.cardId === cardId);
    if (!selected) fail("VERSION_CONFLICT");
    if (!(selected.kind === "create" ? mayCreate(options, principal, scope, cardId) : visible(options, principal, cardId)))
      fail("FORBIDDEN");
    if (!store.cardRouting.pick(inboxSeq, scope, inboxSeq, cardId, now)) fail("VERSION_CONFLICT");
    const tx = bridge.forTxScope(scope);
    if (selected.kind === "create") {
      if (store.tasks.get(cardId)) fail("VERSION_CONFLICT");
      const allowed = ({ cardId: id }: { cardId: string }) =>
        visible(options, principal, id) && !options.domain?.isArchived?.(id);
      const current = checkCardDuplicate({ scope, draft: selected.draft, nowMs: now, allocateCardId: () => cardId,
        catalog: { listActive: s => bridge.listActive(s).filter(allowed),
          listRecentHistory: (s, since) => bridge.listRecentHistory(s, since).filter(allowed),
          getVisible(s, id) {
            const card = bridge.getVisible(s, id);
            return card && allowed(card) ? card : undefined;
          } } });
      if (current.kind === "possible_duplicate" && current.choices.some(c => {
        if (c.kind === "create") return false;
        const old = pending.choices.find(item => item.cardId === c.cardId);
        return old ? old.kind !== c.kind || old.revision !== c.revision :
          store.tasks.get(c.cardId)!.updatedAt >= pending.createdAt;
      })) fail("VERSION_CONFLICT");
      const target = tx.create(cardId, selected.draft, "interactive", inboxSeq);
      store.db.prepare("UPDATE task_ledger SET goal=? WHERE task_id=?").run(envelope.text, cardId);
      tx.append(target, input);
      createdCard = true;
    } else {
      const card = bridge.getVisible(scope, cardId) ?? fail("FORBIDDEN");
      revision(selected.revision, card.revision);
      const reopen = selected.kind === "reopen";
      if (card.mergedInto || (card.state === "archived") !== reopen ||
          (cardView(options, cardId).state === "archived") !== reopen) fail("VERSION_CONFLICT");
      tx.append(reopen ? tx.reopen(card, inboxSeq) : card, input);
    }
  } else {
    const card = available(options, principal, cardId);
    // Old generated IDs without a revision cannot authorize a delivery after upgrade.
    if (choiceId === "choice-" + inboxSeq || (choiceId.startsWith("choice-" + inboxSeq + "-r") &&
        choiceId !== "choice-" + inboxSeq + "-r" + card.revision)) fail("VERSION_CONFLICT");
    sessionId = card.sessionId;
    bridge.append(card, input);
  }
  const message = store.cardInbox.listByIngress(inboxSeq).find(m => m.cardId === cardId)!;
  const posted: PostedResult = { kind: "posted", cardId, sessionId, createdCard,
    messageId: String(message.cardSeq) as CardMessageId };
  if (!store.controlResults.resolveChoiceInTx({ inboxSeq, choiceId, selectedCardId: cardId,
    nextResult: posted, now }).resolved) fail("VERSION_CONFLICT");
  return { choiceId, posted };
}

function apply(options: ControlPlaneOptions, ctx: CommandContext, key: string, command: Command,
  updates: ControlEventInput[], preparedDecision?: ControlPlaneDomainPorts["decide"]): CommandResult | SavedPick {
  const { store, principal, now, id } = ctx;
  const { domain } = options;
  const { op, body } = command;
  switch (op) {
    case "feishu": return enqueueFeishu(ctx, body);
    case "chat":
    case "messages":
      if (id) available(options, principal, id);
      return enqueue(ctx, key, body);
    case "pick": return pick(options, ctx, body);
    case "ack": {
      const event = store.mailbox.get(id) ?? fail("NOT_FOUND");
      const view = report(event);
      if (!view || (event.payload.ownerPrincipalId !== undefined && event.payload.ownerPrincipalId !== principal.principalId) ||
          !visible(options, principal, event.taskId)) fail("FORBIDDEN");
      if (!event.consumed) {
        const receipt = event.payload.receiptId;
        if (typeof receipt === "string" && id === "report-" + receipt) {
          const task = store.tasks.get(event.taskId) ?? fail("NOT_FOUND");
          if (store.workerReceipts.ackReceiptInTx({ eventId: receipt, actorId: principal.actorId,
            authorizedSessionId: task.sessionId, now }).kind === "forbidden_or_not_ready") fail("VERSION_CONFLICT");
        }
        if (!store.mailbox.ack(id)) fail("VERSION_CONFLICT");
        updates.push({ type: "mailbox.report", data: { ...view, consumed: true } });
      }
      return { mailboxId: id, consumed: true };
    }
    case "withdraw":
    case "reroute": {
      check(/^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)));
      const seq = Number(id);
      const versioned = store.cardInbox.getVersioned(seq) ?? fail("NOT_FOUND");
      const row = versioned.record;
      if (!visible(options, principal, row.cardId)) fail("FORBIDDEN");
      const current = inboxView(versioned);
      if (row.status !== "queued") fail("MESSAGE_NOT_PENDING", current.revision);
      revision(body.expectedRevision, current.revision);
      if (op === "withdraw") {
        if (!store.cardInbox.withdraw(seq, row.cardId, now, body.expectedRevision)) fail("MESSAGE_NOT_PENDING");
        return inboxView(store.cardInbox.getVersioned(seq)!);
      }
      const target = available(options, principal, body.targetCardId);
      const next = store.cardInbox.rerouteInTx(seq, row.cardId, target.cardId, now, body.expectedRevision) ?? fail("VERSION_CONFLICT");
      const replacement = inboxView(store.cardInbox.getVersioned(next.cardSeq)!);
      return { previous: { ...inboxView(store.cardInbox.getVersioned(seq)!), replacedBy: replacement.messageId },
        replacement } satisfies RerouteResult;
    }
    case "decide": {
      const decide = preparedDecision ?? (options.requireApprovalGate ? undefined : domain?.decide) ?? fail("UNAVAILABLE");
      if (types.isAsyncFunction(decide)) fail("UNAVAILABLE");
      const approval = store.approvals.get(id) ?? fail("NOT_FOUND");
      if (!visible(options, principal, approval.taskId)) fail("FORBIDDEN");
      revision(body.expectedRevision, approval.phase === "pending" ? 1 : 2);
      if (approval.phase !== "pending") fail("VERSION_CONFLICT", 2);
      return decide.call(domain, ctx, { ...body, decidedBy: principal.actorId, decidedAt: now });
    }
    case "stop": case "archive": case "newAttempt": case "reassign": {
      const card = available(options, principal, id);
      revision(body.expectedRevision, card.revision);
      if (card.currentAttemptId !== body.expectedAttemptId) fail("ATTEMPT_CHANGED", card.revision);
      if (!domain?.[op] || types.isAsyncFunction(domain[op])) fail("UNAVAILABLE");
      switch (op) {
        case "stop": return domain.stop!(ctx, body);
        case "newAttempt": return domain.newAttempt!(ctx, body);
        case "archive": return domain.archive!(ctx, body);
        case "reassign": return domain.reassign!(ctx, body);
      }
    }
    default: fail("INVALID_REQUEST");
  }
}

export async function execute(options: ControlPlaneOptions, principal: Principal, route: {
  id: string; canonicalPath: string;
}, key: string, command: Command) {
  const { store } = options;
  let requestHash: string;
  try { requestHash = computeCommandRequestHash({ method: "POST", canonicalPath: route.canonicalPath, normalizedBody: command.body }); }
  catch { fail("INVALID_REQUEST"); }
  let preparedDecision: ControlPlaneDomainPorts["decide"];
  let afterCommit: (() => Promise<void>) | undefined;
  if (command.op === "decide" && (principal as Partial<FeishuAuthPrincipal>).feishu?.allowedChatIds) {
    const approval = store.approvals.get(route.id);
    if (approval && !visible(options, principal, approval.taskId)) fail("FORBIDDEN");
  }
  if (command.op === "decide" && options.approvalGate) {
    const prepared = await options.approvalGate.prepareDecision({
      authenticatedActorId: principal.actorId,
      request: { ...command.body, approvalId: route.id, decidedBy: principal.actorId, decidedAt: Date.now() },
    }, store.approvals);
    if (prepared.kind === "unavailable") fail("FORBIDDEN");
    if (prepared.kind === "invalid") fail("INVALID_REQUEST");
    preparedDecision = (ctx, body) => {
      const result = prepared.commit();
      afterCommit = prepared.afterCommit;
      if (result.kind === "invalid") fail("INVALID_REQUEST");
      if (result.kind !== "applied" && result.kind !== "expired") fail("VERSION_CONFLICT");
      const { taskId, attemptId, decidedAt } = result.resolution;
      const ref = { approvalId: ctx.id, cardId: taskId, attemptId, resolvedAt: decidedAt, revision: 2 };
      return result.kind === "expired" ? { ...ref, outcome: "expired" } :
        { ...ref, outcome: "decided", decision: body.decision, decidedBy: body.decidedBy,
          ...(body.reason === undefined ? {} : { reason: body.reason }) };
    };
  }
  const updates: ControlEventInput[] = [];
  const saved = inImmediateTx(store.db, () => {
    const now = Date.now();
    const entry = store.controlCommands.executeInTx({
      actorId: principal.actorId, requestKey: key, requestHash, now,
      apply: () => apply(options, { store, principal, now, id: route.id }, key, command, updates, preparedDecision),
    });
    if (entry.replayed) {
      // Recheck access against current resources without repeating CAS or pending-state checks.
      const result = entry.response;
      const requireCard = (id: string) => {
        if (!store.tasks.get(id)) fail("NOT_FOUND");
        if (!visible(options, principal, id)) fail("FORBIDDEN");
      };
      const requireSender = (seq: number) => {
        const original = store.ingressInbox.getBySeq(seq) ?? fail("NOT_FOUND");
        if ((original.payload.envelope as InboundEnvelope)?.senderId !== principal.principalId) fail("FORBIDDEN");
      };
      if ("accepted" in result) {
        if (command.op === "feishu") authorizeChat(principal, command.body.chatId);
        requireSender(result.inboxSeq);
        if (route.id) requireCard(route.id);
      } else if ("posted" in result) {
        requireCard(result.posted.cardId);
        const message = store.cardInbox.getVersioned(Number(result.posted.messageId)) ?? fail("NOT_FOUND");
        if (!turnVisible(options, principal, message.record.ingressSeq)) fail("FORBIDDEN");
        requireSender(message.record.ingressSeq);
      } else if ("approvalId" in result) {
        if (!preparedDecision && (options.requireApprovalGate || !options.domain?.decide)) fail("FORBIDDEN");
        const approval = store.approvals.get(route.id) ?? fail("NOT_FOUND");
        requireCard(approval.taskId);
      } else if ("mailboxId" in result) {
        const event = store.mailbox.get(route.id) ?? fail("NOT_FOUND");
        if (event.payload.ownerPrincipalId !== undefined && event.payload.ownerPrincipalId !== principal.principalId)
          fail("FORBIDDEN");
        requireCard(event.taskId);
      } else if ("previous" in result) {
        requireCard(result.previous.cardId);
        requireCard(result.replacement.cardId);
      } else requireCard(result.cardId);
    }
    return entry;
  });
  const result = saved.response;
  if (!saved.replayed && options.dispatcher) {
    const bridge = new EventBridge(options.dispatcher, () => ({ principalId: principal.principalId }));
    bridge.committed(() => {
      if ("posted" in result) {
        const { posted } = result;
        const row = store.cardInbox.getVersioned(Number(posted.messageId))!;
        const inboxSeq = row.record.ingressSeq;
        const { revision, claimNo } = store.controlResults.getByInboxSeq(inboxSeq)!;
        return [
          { type: "route.receipt", data: { ...posted, inboxSeq, turnId: formatTurnId(inboxSeq), revision, claimNo } },
          { type: "card.updated", data: cardView(options, posted.cardId) },
          { type: "card.inbox.updated", data: inboxView(row) },
        ];
      }
      if ("previous" in result) return [
        { type: "card.inbox.updated", data: result.previous },
        { type: "card.inbox.updated", data: result.replacement },
      ];
      if ("approvalId" in result) return [{ type: "approval.resolved", data: result }];
      if ("currentAttemptId" in result) {
        const attempt = attemptView(options, result);
        return attempt ? [{ type: "card.updated", data: result }, { type: "attempt.updated", data: attempt }]
          : [{ type: "card.updated", data: result }];
      }
      if ("inboxSeq" in result && "messageId" in result) return [{ type: "card.inbox.updated", data: result }];
      return updates;
    });
  }
  if ("accepted" in result && !saved.replayed && options.scheduleDrain) {
    const drain = options.scheduleDrain;
    setImmediate(async () => {
      try { await drain(); }
      catch { /* The committed pending row remains available for recovery. */ }
    });
  }
  if (!saved.replayed) await afterCommit?.();
  else if (command.op === "decide") await options.approvalGate?.replayReady(route.id, store.approvals);
  return "posted" in result ? result.posted : result;
}
