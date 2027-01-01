import { types } from "node:util";
import { validateInboundEnvelope } from "@holt/contracts";
import { IngressAdaptationError, isNonEmptyText, isPlainRecord, isRawPacketForSource, readOwnDataProperty } from "./errors.js";
import { extractPromptAnchors } from "./prompt-anchors.js";
import type { InboundMessageAdapter, RawIngressPacket, UnifiedPromptMessage } from "./types.js";

export interface FeishuIngressRequest {
  readonly messageId: string;
  readonly chatId: string;
  readonly text: string;
  readonly mentions?: readonly { readonly key: string; readonly name?: string }[];
  readonly threadId?: string;
  readonly rootMessageId?: string;
  readonly replyToMessageId?: string;
}

interface Context {
  readonly senderId: string;
  readonly conversationKey: string;
  readonly receivedAt: number;
  readonly openId?: string;
}

const source = "feishu_prompt";
function invalid(...details: string[]): never {
  throw new IngressAdaptationError("VALIDATION_FAILED", "Invalid Feishu prompt", { source, details });
}

function field(obj: object, key: string): unknown {
  const prop = readOwnDataProperty(obj, key);
  if (!prop.present) return undefined;
  if (prop.accessor || types.isProxy(prop.value)) invalid(key);
  return prop.value;
}

function optional(obj: object, key: string) {
  const value = field(obj, key);
  if (value !== undefined && !isNonEmptyText(value)) invalid(key);
  return value;
}

function required(obj: object, key: string) {
  return optional(obj, key) ?? invalid(key);
}

function cleanText(text: string, mentions: unknown) {
  const keys = new Set<string>();
  const errors: string[] = [];
  if (mentions !== undefined) {
    if (!Array.isArray(mentions) || Object.getPrototypeOf(mentions) !== Array.prototype ||
        mentions.length > 128) invalid("mentions");
    for (let i = 0; i < mentions.length && errors.length < 16; i++) {
      const item = field(mentions, String(i));
      if (!isPlainRecord(item)) {
        errors.push("mentions[" + i + "]");
        continue;
      }
      const key = field(item, "key");
      if (!isNonEmptyText(key)) errors.push("mentions[" + i + "].key");
      else {
        optional(item, "name");
        keys.add(key);
      }
    }
    if (errors.length) invalid(...errors);
  }
  const sorted = [...keys].sort((a, b) => b.length - a.length);
  let cleaned = "";
  for (let i = 0; i < text.length;) {
    const match = i > 0 && /[\w#.-]/.test(text.charAt(i - 1)) ? undefined :
      sorted.find(key => text.startsWith(key, i) && !/[\w.-]/.test(text.charAt(i + key.length)));
    cleaned += match ? " " : text[i];
    i += match?.length ?? 1;
  }
  return cleaned.replace(/[ \t]+/g, " ").trim();
}

export function normalizeFeishuPrompt(request: FeishuIngressRequest, context: Context): UnifiedPromptMessage {
  if (types.isProxy(request) || !isPlainRecord(request) ||
      types.isProxy(context) || !isPlainRecord(context)) invalid("request or context");
  const messageId = required(request, "messageId");
  required(request, "chatId");
  field(request, "senderId"); // Reject accessors, ignore self-reported identity.
  optional(request, "rootMessageId");
  optional(context, "openId");
  const text = cleanText(required(request, "text"), field(request, "mentions"));
  const receivedAt = field(context, "receivedAt");
  if (!text || typeof receivedAt !== "number" || !Number.isSafeInteger(receivedAt) || receivedAt < 0)
    invalid("text or receivedAt");
  const feishuThreadId = optional(request, "threadId");
  const replyToMessageId = optional(request, "replyToMessageId");
  const anchor = Object.freeze({
    ...extractPromptAnchors(text),
    ...(feishuThreadId && { feishuThreadId }),
    ...(replyToMessageId && { replyToMessageId }),
  });
  const envelope = Object.freeze({
    messageId, channel: "feishu" as const, text, receivedAt, anchor,
    senderId: required(context, "senderId"), conversationKey: required(context, "conversationKey"),
    attachments: [] as UnifiedPromptMessage["envelope"]["attachments"],
  } satisfies UnifiedPromptMessage["envelope"]);
  Object.freeze(envelope.attachments);
  const checked = validateInboundEnvelope(envelope);
  if (!checked.ok) invalid(...checked.errors);
  return Object.freeze({ category: "prompt", source, correlationId: messageId, receivedAt, envelope } as const);
}

// Bind the authenticated context per incoming event, outside the untrusted packet.
export class FeishuPromptAdapter implements InboundMessageAdapter<"feishu_prompt"> {
  readonly source = source;
  constructor(private readonly context: Context) {}
  readonly supports = (packet: unknown): packet is RawIngressPacket<"feishu_prompt"> =>
    !types.isProxy(packet) && isRawPacketForSource(packet, source);

  readonly adapt = (packet: RawIngressPacket<"feishu_prompt">) => {
    if (!this.supports(packet)) invalid("source");
    const payload = field(packet, "payload");
    const prompt = normalizeFeishuPrompt(payload as FeishuIngressRequest, this.context);
    const correlationId = optional(packet, "correlationId") ?? prompt.correlationId;
    return Object.freeze({ ...prompt, correlationId });
  };
}
