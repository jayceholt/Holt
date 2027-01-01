import { createHash } from "node:crypto";
import type { CardBinding, SqliteFeishuBotStore } from "@holt/state-store";
import { nonblank, record } from "./verify.js";

export type BoundAction =
  | { kind: "approval"; approvalId: string; expectedRevision: 1; decision: "approve" | "reject" }
  | { kind: "choice"; choiceId: string; expectedRevision: 1; cardId: string; expiresAt: number };
export type ActionResolution =
  | { status: "ok"; card: CardBinding; action: BoundAction }
  | { status: "not_found" | "inactive" | "chat_mismatch" | "invalid_action" | "expired" };

function readAction(card: CardBinding, actionId: string): BoundAction | undefined {
  try {
    const map = record(JSON.parse(card.actionsJson));
    if (!Object.hasOwn(map, actionId)) return;
    const { kind, expectedRevision, approvalId, decision, choiceId, cardId, expiresAt } = record(map[actionId]);
    if (kind !== card.kind || expectedRevision !== 1) return;
    if (kind === "approval" && approvalId === card.refId && (decision === "approve" || decision === "reject"))
      return { kind, expectedRevision, approvalId, decision };
    if (kind === "choice" && choiceId === card.refId && nonblank(cardId) &&
        typeof expiresAt === "number" && Number.isSafeInteger(expiresAt))
      return { kind, expectedRevision, choiceId, cardId, expiresAt };
  } catch { return; }
}

export function resolveBoundAction(store: SqliteFeishuBotStore, input: {
  scope: string; openMessageId: string; chatId: string; actionId: string; nowMs: number;
}): ActionResolution {
  const { scope, openMessageId, chatId, actionId, nowMs } = input;
  const card = store.findCallback(scope, openMessageId);
  if (!card) return { status: "not_found" };
  if (card.state !== "active") return { status: "inactive" };
  if (store.findMessage(scope, card.originMessageId)?.chatId !== chatId) return { status: "chat_mismatch" };
  const action = readAction(card, actionId);
  if (!action) return { status: "invalid_action" };
  if ((card.expiresAt !== undefined && card.expiresAt <= nowMs) ||
      (action.kind === "choice" && action.expiresAt <= nowMs)) return { status: "expired" };
  return { status: "ok", card, action };
}

export function buildActionIdempotencyKey(scope: string, action: BoundAction): string {
  const [ref, target] = action.kind === "approval" ? [action.approvalId, action.decision] : [action.choiceId, action.cardId];
  return createHash("sha256").update(JSON.stringify(["feishu.action.v1", scope, action.kind, ref,
    action.expectedRevision, target])).digest("hex");
}
