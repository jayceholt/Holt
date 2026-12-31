import { randomUUID } from "node:crypto";
import {
  makeScopeKey, parseCardCommand, validateRoutingScope, type CardCommand, type CardDelivery,
  type CardId, type CardRef, type CardRouteProjection, type LifecycleCommand, type NodeCapabilityPort,
  type PreparedRoute, type RoutingOutcome, type RoutingScope, type RoutingTx,
} from "@holt/contracts";
import type { UnifiedCommandMessage, UnifiedPromptMessage } from "@holt/ingress-adapter";
import { checkCardDuplicate } from "./card-dedup.js";
import { resolveCardRoutingPolicy, type CardRoutingPolicy } from "./card-intent.js";
import { checkMethod, clean, denseArray, invalid, snapshot, snapshotCard } from "./card-safety.js";
import { deriveIngressRoutingMeta, snapshotIngressMessage } from "./ingress-lane.js";
import type { RouterCategoryHandler } from "./types.js";

export type CommandScopeResolver = (message: UnifiedCommandMessage) => RoutingScope;
export type PromptScopeResolver = (message: UnifiedPromptMessage) => RoutingScope;
export interface CommandCategoryHandlerOptions {
  resolveScope?: CommandScopeResolver;
  resolvePromptScope?: PromptScopeResolver;
  nodeCapabilities?: NodeCapabilityPort;
  policy?: Partial<CardRoutingPolicy>;
}

const WITHDRAW_ERROR_CODES = new Set<string>(["not_found", "too_late", "already_withdrawn", "stale_message_revision"]);
const REROUTE_ERROR_CODES = new Set<string>([...WITHDRAW_ERROR_CODES, "target_unavailable"]);
const MAX_PENDING_CHOICES = 64;

function rejected(code: string, message = "The requested card operation is unavailable."): RoutingOutcome {
  return Object.freeze({ kind: "rejected", code, message });
}

function assertNever(value: never): never {
  return invalid("INVALID_MESSAGE", "command operation");
}

function nonNegativeCount(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) invalid("INVALID_MESSAGE", field);
  return value;
}

function validateCardRefResult(raw: unknown, expectedCardId: CardId, minRevision = 0): CardRef & { readonly cardNo: string } {
  const data = snapshot(raw as Record<string, unknown>, "lifecycle target");
  if (data.cardId !== expectedCardId || typeof data.revision !== "number" || !Number.isSafeInteger(data.revision) ||
      data.revision < minRevision || !clean(data.cardNo)) {
    invalid("INVALID_MESSAGE", "lifecycle target");
  }
  return Object.freeze({ cardId: expectedCardId, revision: data.revision, cardNo: data.cardNo });
}

function validateDeliveryResult(raw: unknown, expectedCardId: CardId, expectedOriginSeq: number,
  expectedRevision?: number): CardDelivery {
  const data = snapshot(raw as Record<string, unknown>, "delivery");
  if (data.cardId !== expectedCardId || data.originSeq !== expectedOriginSeq ||
      typeof data.messageRevision !== "number" || !Number.isSafeInteger(data.messageRevision) ||
      data.messageRevision < 1 || (expectedRevision !== undefined && data.messageRevision !== expectedRevision)) {
    invalid("INVALID_MESSAGE", "delivery");
  }
  return Object.freeze({ cardId: expectedCardId, originSeq: expectedOriginSeq, messageRevision: data.messageRevision });
}

type Result<T> = { ok: true; value: T } | { ok: false; outcome: RoutingOutcome };

function runWithRollback<T>(tx: RoutingTx, fn: () => Result<T>): Result<T> {
  const rollback = new Error("Command rejected");
  let failure: Result<T> | undefined;
  try {
    return tx.withSavepoint(() => {
      const result = fn();
      if (result.ok) return result;
      failure = result;
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback || !failure) throw error;
    return failure;
  }
}

// Keep the rejection receipt in the outer transaction.
function atomic(tx: RoutingTx, fn: () => RoutingOutcome): RoutingOutcome {
  const result = runWithRollback<RoutingOutcome>(tx, () => {
    const outcome = fn();
    return outcome.kind === "rejected" ? { ok: false, outcome } : { ok: true, value: outcome };
  });
  return result.ok ? result.value : result.outcome;
}

function visible(tx: RoutingTx, id: CardId) {
  const raw = tx.catalog.getVisible(tx.scope, id);
  if (raw === undefined) return undefined;
  const card = snapshotCard(raw);
  if (card.cardId !== id) invalid("INVALID_MESSAGE", "catalog identity");
  return card;
}

export class CommandCategoryHandler implements RouterCategoryHandler<"command", PreparedRoute> {
  readonly category = "command" as const;
  private readonly resolveScope?: CommandScopeResolver;
  private readonly resolvePromptScope?: PromptScopeResolver;
  private readonly supportsCapability?: NodeCapabilityPort["supports"];
  private readonly policy: Readonly<CardRoutingPolicy>;

  constructor(options: CommandCategoryHandlerOptions = {}) {
    const { resolveScope, resolvePromptScope, nodeCapabilities, policy } = snapshot(options, "options", true);
    for (const fn of [resolveScope, resolvePromptScope]) {
      if (fn !== undefined && typeof fn !== "function") invalid("INVALID_CONFIG", "scope resolver");
    }
    if (resolveScope) this.resolveScope = message => resolveScope(message);
    if (resolvePromptScope) this.resolvePromptScope = message => resolvePromptScope(message);
    if (nodeCapabilities !== undefined) this.supportsCapability = checkMethod(nodeCapabilities, "supports");
    this.policy = resolveCardRoutingPolicy(policy);
  }

  async handle(message: UnifiedCommandMessage): Promise<PreparedRoute> {
    const input = snapshotIngressMessage(message);
    if (input.category !== "command") invalid("INVALID_MESSAGE", "command");
    let command: CardCommand;
    try {
      command = parseCardCommand(input.command);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      return invalid("INVALID_MESSAGE", "command");
    }
    const expected = this.resolveScope && validateRoutingScope(this.resolveScope(input));
    if (expected && !expected.ok) invalid("INVALID_MESSAGE", "scope");

    return (tx, claim, nowMs) => {
      if (claim.category !== "command" || !Number.isSafeInteger(nowMs) || nowMs < 0) {
        invalid("INVALID_MESSAGE", "command claim or timestamp");
      }
      if (expected && makeScopeKey(expected.value) !== makeScopeKey(tx.scope)) {
        return rejected("unauthorized", "Command scope mismatch.");
      }
      const seq = claim.inboxSeq;
      if (command.op === "pick_candidate") return atomic(tx, () => this.pick(tx, command, seq, nowMs));
      const card = visible(tx, command.cardId);
      if (!card) return rejected("unauthorized_or_not_found");
      const { cardId, cardNo, revision, state } = card;
      const { op } = command;
      if (op === "status") return { kind: "command_result", op, cardId, state: "reported",
        summary: `${cardNo} [${state}] rev=${revision}: ${card.title}` };
      if (op === "merge_cards") return this.merge(tx, command, card, seq, nowMs);

      switch (op) {
        case "withdraw_msg":
        case "reroute_msg":
        case "archive":
          if (card.mergedInto !== undefined) return rejected("target_merged");
          if (op === "archive" && state === "archived") return rejected("already_archived");
          break;
        case "stop":
        case "new_attempt":
        case "reassign":
          if (state === "archived" || card.mergedInto !== undefined ||
              (op !== "stop" && card.kind !== "interactive")) return rejected("target_unavailable");
          break;
        default: return assertNever(op);
      }
      if (revision !== command.expectedRevision) return rejected("revision_conflict");

      switch (op) {
        case "withdraw_msg": {
          const res = snapshot(tx.cardInbox.withdrawQueued(command) as Record<string, unknown>, "withdraw result");
          if (res.ok === false) {
            if (typeof res.code !== "string" || !WITHDRAW_ERROR_CODES.has(res.code)) {
              invalid("INVALID_MESSAGE", "withdraw error code");
            }
            return rejected(res.code);
          }
          if (res.ok !== true) invalid("INVALID_MESSAGE", "withdraw result");
          return Object.freeze({ kind: "command_result", op, cardId, state: "applied",
            summary: `Withdrew message #${command.originSeq} from ${cardNo}` });
        }
        case "reroute_msg": {
          const target = visible(tx, command.target.cardId);
          if (!target) return rejected("unauthorized_or_not_found");
          if (target.kind !== "interactive" || target.state === "archived" || target.mergedInto !== undefined) {
            return rejected("target_unavailable");
          }
          if (target.revision !== command.target.revision) return rejected("revision_conflict");
          const res = snapshot(tx.cardInbox.rerouteQueued(command) as Record<string, unknown>, "reroute result");
          if (res.ok === false) {
            if (typeof res.code !== "string" || !REROUTE_ERROR_CODES.has(res.code)) {
              invalid("INVALID_MESSAGE", "reroute error code");
            }
            return rejected(res.code);
          }
          if (res.ok !== true) invalid("INVALID_MESSAGE", "reroute result");
          const delivery = validateDeliveryResult(res.delivery, command.target.cardId, command.originSeq,
            command.expectedMessageRevision + 1);
          return Object.freeze({ kind: "command_result", op, cardId: delivery.cardId, state: "applied",
            summary: `Rerouted message #${delivery.originSeq} (rev ${delivery.messageRevision}) to ${target.cardNo}` });
        }
        case "archive":
          if (state === "working") return rejected("card_busy");
          return atomic(tx, () => {
            const result = apply(tx, command, seq, cardId, rev => `Archived ${cardNo} (rev ${rev})`);
            if (result.kind === "command_result") nonNegativeCount(tx.anchors.deleteByCard(cardId), "anchor delete count");
            return result;
          });
        case "stop":
          return apply(tx, command, seq, cardId, rev => `Stop requested for ${cardNo} (rev ${rev})`);
        case "new_attempt":
          return apply(tx, command, seq, cardId, rev => `New attempt requested for ${cardNo} (rev ${rev})`);
        case "reassign":
          if (this.supportsCapability && this.supportsCapability(command.nodeId, command.engine) !== true) {
            return rejected("unsupported_node_capability");
          }
          return apply(tx, command, seq, cardId,
            rev => `Reassigned ${cardNo} to ${command.nodeId}/${command.engine} (rev ${rev})`);
        default: return assertNever(op);
      }
    };
  }

  private merge(tx: RoutingTx, command: Extract<CardCommand, { op: "merge_cards" }>,
    source: CardRouteProjection, seq: number, nowMs: number): RoutingOutcome {
    const target = visible(tx, command.target.cardId);
    if (!target) return rejected("unauthorized_or_not_found");
    if (source.cardId === target.cardId) return rejected("invalid_merge");
    if (source.kind !== "interactive" || target.kind !== "interactive") return rejected("target_unavailable");
    if (source.mergedInto !== undefined || target.mergedInto !== undefined) return rejected("merge_cycle_or_non_root");
    if (source.revision !== command.expectedRevision || target.revision !== command.target.revision) {
      return rejected("revision_conflict");
    }
    if (source.state === "archived") return rejected("target_unavailable");
    if (source.state === "working") return rejected("source_busy");
    if (target.state === "archived" && !command.reopenTarget) return rejected("target_archived");
    return atomic(tx, () => {
      const moved = nonNegativeCount(
        tx.cardInbox.moveQueuedForMerge({ cardId: source.cardId, revision: source.revision }, command.target),
        "merged queue count",
      );
      const migrated = nonNegativeCount(tx.anchors.migrateCard(source.cardId, target.cardId, nowMs), "migrated anchor count");
      return apply(tx, command, seq, target.cardId,
        () => `Merged ${source.cardNo} into ${target.cardNo} (moved=${moved}, anchors=${migrated})`);
    });
  }

  private pick(tx: RoutingTx, command: Extract<CardCommand, { op: "pick_candidate" }>,
    seq: number, nowMs: number): RoutingOutcome {
    const { cardId, promptSeq } = command;
    const { scope, catalog } = tx;
    const key = makeScopeKey(scope);
    const unauthorized = () => rejected("unauthorized", "Not authorized to pick this disambiguation.");
    const picked = tx.pending.pick(promptSeq, scope, seq, cardId, nowMs);
    if (!picked) {
      const existing = tx.pending.get(promptSeq);
      if (!existing || existing.scopeKey !== key) return rejected("unauthorized_or_not_found");
      if (existing.state === "picked") return rejected("already_picked");
      if (existing.state === "expired" || nowMs >= existing.expiresAt) return rejected("pending_expired");
      return rejected("invalid_candidate");
    }
    if (picked.scopeKey !== key) return rejected("unauthorized_or_not_found");
    const choice = picked.choices.find(c => c.cardId === cardId);
    if (!choice) return rejected("invalid_candidate");
    const orig = tx.getOriginalInbox(promptSeq);
    if (!orig || orig.inboxSeq !== promptSeq || orig.category !== "prompt" || !clean(orig.sourceEventId)) {
      return rejected("unauthorized_or_not_found");
    }
    let prompt: ReturnType<typeof snapshotIngressMessage>;
    let origMeta: ReturnType<typeof deriveIngressRoutingMeta>;
    try {
      prompt = snapshotIngressMessage(orig.payload);
      origMeta = deriveIngressRoutingMeta(prompt);
    } catch {
      return unauthorized();
    }
    if (prompt.category !== "prompt" || !prompt.envelope || origMeta.sourceEventId !== orig.sourceEventId) {
      return unauthorized();
    }
    const { envelope } = prompt;
    if (this.resolvePromptScope) {
      const checked = validateRoutingScope(this.resolvePromptScope(prompt));
      if (!checked.ok || makeScopeKey(checked.value) !== key) return unauthorized();
    } else if (envelope.channel !== scope.channel || envelope.conversationKey !== scope.conversationKey ||
        envelope.senderId !== scope.principalId) {
      return unauthorized();
    }

    const card = visible(tx, cardId);
    let target: CardRef & { readonly cardNo: string };
    switch (choice.kind) {
      case "create": {
        if (card || denseArray(catalog.listActive(scope), "catalog").some(c => snapshotCard(c).cardId === cardId)) {
          return rejected("target_unavailable");
        }
        const dup = checkCardDuplicate({ scope, draft: choice.draft, catalog, nowMs,
          allocateCardId: () => "dup-probe-" + randomUUID(), policy: this.policy });
        const known = new Set(picked.choices.filter(c => c.kind !== "create").map(c => c.cardId));
        if (dup.kind === "possible_duplicate") {
          if (dup.choices.length > MAX_PENDING_CHOICES ||
              dup.choices.some(c => c.kind !== "create" && !known.has(c.cardId))) {
            return rejected("duplicate_appeared", "A similar card was created while awaiting your selection; please retry.");
          }
        } else if (dup.kind !== "unique") {
          return assertNever(dup);
        }
        target = validateCardRefResult(tx.cards.create(cardId, choice.draft, "interactive", seq), cardId, 0);
        break;
      }
      case "deliver":
      case "reopen":
        if (!card || card.kind !== "interactive" || card.mergedInto !== undefined ||
            (card.state === "archived") !== (choice.kind === "reopen")) return rejected("target_unavailable");
        if (card.revision !== choice.revision) return rejected("revision_conflict");
        target = choice.kind === "deliver"
          ? card
          : validateCardRefResult(tx.cards.reopen({ cardId, revision: card.revision }, seq), cardId, card.revision);
        break;
      default: return assertNever(choice);
    }
    const delivery = validateDeliveryResult(
      tx.cardInbox.append({ cardId: target.cardId, revision: target.revision },
        { kind: "prompt", originSeq: promptSeq, sourceEventId: orig.sourceEventId, envelope }),
      target.cardId,
      promptSeq,
    );
    return Object.freeze({ kind: "delivered", delivery, cardNo: target.cardNo, via: "user_pick" });
  }
}

function apply(tx: RoutingTx, command: LifecycleCommand, seq: number, cardId: CardId,
  summary: (revision: number) => string): RoutingOutcome {
  const result = snapshot(tx.cards.apply(command, seq) as Record<string, unknown>, "lifecycle result");
  if (result.ok === false) {
    if (!clean(result.code) || !clean(result.message)) invalid("INVALID_MESSAGE", "lifecycle rejection");
    return rejected(result.code, result.message);
  }
  if (result.ok !== undefined && result.ok !== true) invalid("INVALID_MESSAGE", "lifecycle result");
  if ((result.state !== "applied" && result.state !== "accepted") ||
      typeof result.revision !== "number" || !Number.isSafeInteger(result.revision) || result.revision < 0 ||
      (result.summary !== undefined && !clean(result.summary))) {
    invalid("INVALID_MESSAGE", "lifecycle result");
  }
  const text = result.summary ?? summary(result.revision);
  if (!clean(text)) invalid("INVALID_MESSAGE", "lifecycle summary");
  return Object.freeze({ kind: "command_result", op: command.op, cardId, state: result.state, summary: text });
}
