import { formatTurnId } from "@holt/contracts";
import { createHash } from "node:crypto";
import { types } from "node:util";
import type { ControlEventInput, CardMessageId, CardMessageRequest, ChatRequest, CommandResult, PickRequest, InboundEnvelope,
  IngressAccepted, PostedResult, RerouteResult } from "@holt/contracts";
import { normalizeWebPrompt } from "@holt/ingress-adapter";
import { deriveIngressRoutingMeta } from "@holt/router";
import { computeCommandRequestHash, inImmediateTx, SqliteCardRoutingTxBridge } from "@holt/state-store";
import { check, fail } from "./errors.js";
import type { Command } from "./http-router.js";
import type { CommandContext, ControlPlaneOptions, Principal } from "./ports.js";
import { EventBridge } from "./event-bridge.js";
import { attemptView, cardView, inboxView, report, scopeFor, visible } from "./workspace.js";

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
  const { store, principal, now, id } = ctx;
  const messageId = createHash("sha256").update(JSON.stringify([principal.actorId, key])).digest("hex");
  let payload, meta;
  try {
    payload = normalizeWebPrompt({ ...body, messageId, attachments: body.attachments?.slice(),
      ...(id ? { explicitCardId: id } : {}) }, principal.principalId, now);
    meta = deriveIngressRoutingMeta(payload);
  } catch { fail("INVALID_REQUEST"); }
  const { record, deduplicated } = store.ingressInbox.enqueueInTx({
    ...meta, category: "prompt", payload: { ...payload }, createdAt: now,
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
        scope.conversationKey !== envelope.conversationKey || !visible(options, principal, cardId)) fail("FORBIDDEN");
    const selected = pending.choices.find(c => c.cardId === cardId);
    if (!selected || !store.cardRouting.pick(inboxSeq, scope, inboxSeq, cardId, now)) fail("VERSION_CONFLICT");
    const tx = bridge.forTxScope(scope);
    if (selected.kind === "create") {
      if (store.tasks.get(cardId)) fail("VERSION_CONFLICT");
      const target = tx.create(cardId, selected.draft, "interactive", inboxSeq);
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
  updates: ControlEventInput[]): CommandResult | SavedPick {
  const { store, principal, now, id } = ctx;
  const { domain } = options;
  const { op, body } = command;
  switch (op) {
    case "chat":
    case "messages":
      if (id) available(options, principal, id);
      return enqueue(ctx, key, body);
    case "pick": return pick(options, ctx, body);
    case "ack": {
      const event = store.mailbox.get(id) ?? fail("NOT_FOUND");
      const view = report(event);
      if (!view || !visible(options, principal, event.taskId)) fail("FORBIDDEN");
      if (!event.consumed) {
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
      const decide = domain?.decide ?? fail("UNAVAILABLE");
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

export function execute(options: ControlPlaneOptions, principal: Principal, route: {
  id: string; canonicalPath: string;
}, key: string, command: Command) {
  const { store } = options;
  let requestHash: string;
  try { requestHash = computeCommandRequestHash({ method: "POST", canonicalPath: route.canonicalPath, normalizedBody: command.body }); }
  catch { fail("INVALID_REQUEST"); }
  const updates: ControlEventInput[] = [];
  const saved = inImmediateTx(store.db, () => {
    const now = Date.now();
    return store.controlCommands.executeInTx({
      actorId: principal.actorId, requestKey: key, requestHash, now,
      apply: () => apply(options, { store, principal, now, id: route.id }, key, command, updates),
    });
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
  return "posted" in result ? result.posted : result;
}
