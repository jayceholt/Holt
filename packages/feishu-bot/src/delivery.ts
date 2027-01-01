import { createHash } from "node:crypto";
import { getDbOwner, inImmediateTx, type FeishuCardKind, type FeishuJob, type SqliteFeishuBotStore } from "@holt/state-store";
import { computeFeishuScope, type FeishuBotConfig } from "./config.js";
import type { ControlPlaneClient } from "./control-client.js";
import type { FeishuInboundJobPayload } from "./events.js";
import { FeishuApiError, type FeishuClient } from "./feishu-client.js";

export interface FeishuOutboundJobPayload {
  type: "outbound_card"; scope: string; mode: "send" | "reply" | "patch";
  chatId?: string; targetMessageId?: string; replyInThread?: boolean;
  cardKind?: FeishuCardKind; refId?: string; revision?: number; card: unknown; uuid?: string;
}
export interface DeliveryContext {
  config: Pick<FeishuBotConfig, "appId" | "tenantKey" | "bindings">;
  store: SqliteFeishuBotStore;
  controlClient: Pick<ControlPlaneClient, "submitFeishuPrompt" | "decideApproval" | "pickDisambiguation">;
  feishuClient: Pick<FeishuClient, "sendCard" | "replyCard" | "patchCard">;
  now?: () => number;
}
export type DeliveryOutcome = "done" | "retry" | "dead";

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
function messageUuid(key: string) {
  const h = sha256(key);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

async function outbound({ store, feishuClient, now = Date.now }: DeliveryContext,
  p: FeishuOutboundJobPayload, eventKey: string): Promise<DeliveryOutcome> {
  const { mode, chatId, targetMessageId, card, replyInThread, scope, cardKind, refId } = p;
  if (mode === "patch" && targetMessageId) {
    await feishuClient.patchCard({ messageId: targetMessageId, card });
    return "done";
  }
  if (cardKind && refId) {
    const existing = store.findCard(scope, cardKind, refId);
    if (existing && (existing.openMessageId || existing.state !== "sending")) return "done";
  }
  const uuid = p.uuid ?? messageUuid(scope + ":" + eventKey);
  let sent;
  if (mode === "send" && chatId) sent = await feishuClient.sendCard({ chatId, card, uuid });
  else if (mode === "reply" && targetMessageId)
    sent = await feishuClient.replyCard({ messageId: targetMessageId, card, uuid, replyInThread });
  else return "dead";
  if (cardKind && refId) store.transitionCard({ scope, kind: cardKind, refId, expectedState: "sending",
    expectedRevision: p.revision, state: "active", openMessageId: sent.messageId, updatedAt: now() });
  return "done";
}

export async function deliverJob(ctx: DeliveryContext, job: FeishuJob): Promise<DeliveryOutcome> {
  const { config, controlClient, store, now = Date.now } = ctx;
  try {
    const p: FeishuInboundJobPayload | FeishuOutboundJobPayload = JSON.parse(job.payloadJson);
    if (p.scope !== job.scope) return "dead";
    if (p.type === "outbound_card") return await outbound(ctx, p, job.eventKey);
    const { scope, idempotencyKey } = p;
    const token = config.bindings.find(b => computeFeishuScope({ ...config, ...b }) === scope)?.bearerToken;
    if (!token || !idempotencyKey) return "dead";
    if (p.type === "ingress_prompt") {
      const result = await controlClient.submitFeishuPrompt(token, p.request, idempotencyKey);
      return result.status === "ok" ? "done" : result.status === "retryable" ? "retry" : "dead";
    }
    if (p.type !== "card_action") return "dead";
    const { action, openMessageId, cardKind, refId } = p;
    const result = action.kind === "approval"
      ? await controlClient.decideApproval(token, action.approvalId, { expectedRevision: 1, decision: action.decision }, idempotencyKey)
      : await controlClient.pickDisambiguation(token, action.choiceId, { expectedRevision: 1, cardId: action.cardId }, idempotencyKey);
    let state: "resolved" | "expired" | "stale" = "resolved";
    let content: string;
    if (result.status === "card_archived") {
      state = "stale";
      content = "目标任务已归档，按钮已失效";
    } else if (result.status === "version_conflict") {
      state = "stale";
      content = "状态已变化，按钮已失效";
    } else if (result.status === "choice_expired") {
      state = "expired";
      content = "选择已过期，请重新发送消息";
    } else if (result.status !== "ok") return result.status === "retryable" ? "retry" : "dead";
    else if ("outcome" in result.data && action.kind === "approval") {
      switch (result.data.outcome) {
        case "expired": state = "expired"; content = "审批已过期"; break;
        case "superseded": state = "stale"; content = "审批已失效"; break;
        case "decided": content = result.data.decision === "approve" ? "已批准" : "已拒绝"; break;
        default: return "dead";
      }
    } else if ("kind" in result.data && result.data.kind === "posted" && action.kind === "choice") {
      content = "已选择任务";
    } else return "dead";
    try {
      inImmediateTx(getDbOwner(store)!, () => {
        const updatedAt = now(), current = store.findCard(scope, cardKind, refId);
        const revision = (current?.revision ?? action.expectedRevision) + 1;
        if (state === "resolved" && action.kind === "choice" && current?.openMessageId === openMessageId) {
          const turn = store.findMessage(scope, current.originMessageId);
          if (turn) store.bindCard(scope, turn.turnId, action.cardId, updatedAt);
        }
        if (!store.transitionCard({ scope, kind: cardKind, refId, expectedState: "active", state, revision, updatedAt })) return;
        const payloadJson = JSON.stringify({ type: "outbound_card", scope, mode: "patch", targetMessageId: openMessageId,
          card: { elements: [{ tag: "markdown", content }] } } satisfies FeishuOutboundJobPayload);
        const eventKey = `out:patch:${cardKind}:${refId}:${revision}`;
        if (store.acceptEvent({ scope, eventKey, kind: "outbound", now: updatedAt, payloadJson,
          bodyHash: sha256(payloadJson) }) === "conflict") throw new Error("Conflicting card patch");
      });
      return "done";
    } catch { return "retry"; }
  } catch (error) {
    return error instanceof FeishuApiError && error.retryable ? "retry" : "dead";
  }
}
