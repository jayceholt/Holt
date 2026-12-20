import { isRawPacketForSource, readPacketPayload } from "../errors.js";
import type { InboundMessageAdapter, RawIngressPacket, UnifiedPromptMessage } from "../types.js";
import {
  extractPromptAnchors, finishPrompt, frozenRecord, readOptionalEngineField, readOptionalStringField, readRequiredStringField,
} from "./prompt-anchors.js";

export class WebPromptAdapter implements InboundMessageAdapter<"web_prompt"> {
  readonly source = "web_prompt" as const;
  readonly supports = (packet: unknown): packet is RawIngressPacket<"web_prompt"> =>
    isRawPacketForSource(packet, this.source);

  readonly adapt = (packet: RawIngressPacket<"web_prompt">): UnifiedPromptMessage => {
    const errors: string[] = [];
    const payload = readPacketPayload(packet, errors) ?? {};
    const text = readRequiredStringField(payload, "text", errors).trim();
    const senderId = readOptionalStringField(payload, "senderId", errors) ?? "web_user";
    const clientSessionId = readOptionalStringField(payload, "clientSessionId", errors);
    const conversationKey = readOptionalStringField(payload, "conversationKey", errors)
      ?? clientSessionId ?? "web:default";
    const explicitEngine = readOptionalEngineField(payload, errors);
    const anchor = frozenRecord({
      ...extractPromptAnchors(text),
      ...(clientSessionId && { clientSessionId }),
      ...(explicitEngine && { explicitEngine }),
    });
    return finishPrompt(this.source, packet, payload, { text, senderId, conversationKey, anchor }, errors);
  };
}
