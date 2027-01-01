import { createHash } from "node:crypto";
import type { FeishuIngressRequest } from "@holt/ingress-adapter";
import type { BoundAction } from "./actions.js";
import { computeFeishuScope, type FeishuBotConfig } from "./config.js";
import { nonblank, record, required } from "./verify.js";

type Identity = { scope: string; openId: string };
type Click = { openMessageId: string; chatId: string };
type Prompt = { request: FeishuIngressRequest; idempotencyKey: string };
export type FeishuInboundJobPayload = Identity & (
  | ({ type: "ingress_prompt" } & Prompt)
  | ({ type: "card_action"; cardKind: BoundAction["kind"]; refId: string; action: BoundAction; idempotencyKey: string } & Click)
);
type ParsedEvent =
  | { kind: "ignored"; reason: string } | { kind: "rejected"; reason: string }
  | (Identity & Prompt & { kind: "prompt"; eventId: string })
  | (Identity & Click & { kind: "action"; eventId: string; actionId: string });

function optional(value: unknown) {
  return nonblank(value) ? value : undefined;
}
export function parseFeishuEvent(envelope: unknown, config: Pick<FeishuBotConfig, "appId" | "tenantKey" | "bindings">): ParsedEvent {
  const body = record(envelope), header = record(body.header);
  const click = header.event_type === "card.action.trigger";
  if (!click && header.event_type !== "im.message.receive_v1") return { kind: "ignored", reason: "unsupported_event" };
  const event = record(body.event), eventId = required(header.event_id);
  const sender = click ? undefined : record(event.sender);
  if (sender && sender.sender_type !== "user") return { kind: "ignored", reason: "not_user" };
  const id = record(sender ? sender.sender_id ?? {} : event.operator).open_id;
  const binding = config.bindings.find(row => row.openId === id);
  if (!binding) return { kind: click ? "rejected" : "ignored", reason: "unbound" };
  const { openId, principalId, actorId, allowedChatIds } = binding;
  const { appId, tenantKey } = config;
  const scope = computeFeishuScope({ appId, tenantKey, principalId, actorId });
  const message = record(click ? event.context : event.message);
  const chatId = required(click ? message.open_chat_id : message.chat_id);
  if (allowedChatIds && !allowedChatIds.includes(chatId)) return { kind: "rejected", reason: "chat_not_allowed" };
  if (click) return { kind: "action", eventId, scope, openId, chatId, openMessageId: required(message.open_message_id),
    actionId: required(record(record(event.action).value).actionId) };
  if (message.message_type !== "text") return { kind: "ignored", reason: "unsupported_message" };
  const messageId = required(message.message_id);
  const text = record(JSON.parse(required(message.content))).text;
  if (!nonblank(text)) return { kind: "ignored", reason: "empty_text" };
  const mentions = Array.isArray(message.mentions) ? message.mentions.map(item => {
    const mention = record(item);
    return { key: required(mention.key), name: optional(mention.name) };
  }) : undefined;
  const request = { messageId, chatId, text, mentions, threadId: optional(message.thread_id),
    rootMessageId: optional(message.root_id), replyToMessageId: optional(message.parent_id) };
  const idempotencyKey = createHash("sha256").update(JSON.stringify(["feishu.prompt.v1", appId, tenantKey,
    chatId, messageId])).digest("hex");
  return { kind: "prompt", eventId, scope, openId, request, idempotencyKey };
}
