import { isRawPacketForSource, readPacketPayload, isPlainRecord } from "../errors.js";
import type { InboundMessageAdapter, RawIngressPacket, UnifiedPromptMessage } from "../types.js";
import {
  extractPromptAnchors, finishPrompt, frozenRecord, readField, readOptionalStringField, readRequiredStringField,
} from "./prompt-anchors.js";

const MAX_MENTIONS = 128;
const MAX_MENTION_ERRORS = 16;

function cleanText(text: string, mentions: unknown, errors: string[]): string {
  const keys = new Set<string>();
  if (mentions !== undefined) {
    if (!Array.isArray(mentions) || Object.getPrototypeOf(mentions) !== Array.prototype) {
      errors.push("mentions must be an array");
    } else {
      const length = readField(mentions, "length", errors);
      if (typeof length !== "number") return text.trim();
      if (length > MAX_MENTIONS) {
        errors.push("mentions exceeds maximum length of " + MAX_MENTIONS);
        return text;
      }
      const limit = errors.length + MAX_MENTION_ERRORS;
      for (let i = 0; i < length && errors.length < limit; i++) {
        const item = readField(mentions, String(i), errors);
        const path = "mentions[" + i + "]";
        if (!isPlainRecord(item)) {
          if (errors.length < limit) errors.push(path + " must be a plain record");
          continue;
        }
        const key = readRequiredStringField(item, "key", errors, path + ".");
        if (errors.length < limit) readOptionalStringField(item, "name", errors, path + ".");
        if (key) keys.add(key);
      }
    }
  }
  if (keys.size) {
    const sorted = [...keys].sort((a, b) => b.length - a.length);
    let cleaned = "";
    for (let i = 0; i < text.length;) {
      const match = sorted.find(key => text.startsWith(key, i));
      cleaned += match ? " " : text[i];
      i += match?.length ?? 1;
    }
    text = cleaned;
  }
  return text.replace(/[ \t]+/g, " ").trim();
}

export class FeishuPromptAdapter implements InboundMessageAdapter<"feishu_prompt"> {
  readonly source = "feishu_prompt" as const;
  readonly supports = (packet: unknown): packet is RawIngressPacket<"feishu_prompt"> =>
    isRawPacketForSource(packet, this.source);

  readonly adapt = (packet: RawIngressPacket<"feishu_prompt">): UnifiedPromptMessage => {
    const errors: string[] = [];
    const payload = readPacketPayload(packet, errors) ?? {};
    const text = cleanText(
      readRequiredStringField(payload, "text", errors), readField(payload, "mentions", errors), errors,
    );
    const senderId = readRequiredStringField(payload, "openId", errors);
    const conversationKey = readRequiredStringField(payload, "chatId", errors);
    const feishuThreadId = readOptionalStringField(payload, "threadId", errors);
    const replyToMessageId = readOptionalStringField(payload, "replyToMessageId", errors);
    const anchor = frozenRecord({
      ...extractPromptAnchors(text),
      ...(feishuThreadId && { feishuThreadId }),
      ...(replyToMessageId && { replyToMessageId }),
    });
    return finishPrompt(this.source, packet, payload, { text, senderId, conversationKey, anchor }, errors);
  };
}
