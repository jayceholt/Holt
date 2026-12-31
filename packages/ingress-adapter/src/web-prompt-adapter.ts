import { types } from "node:util";
import { isValidSegmentId, validateInboundEnvelope } from "@holt/contracts";
import { IngressAdaptationError, isPlainRecord, readOwnDataProperty, sanitizeAttachments } from "./errors.js";
import type { UnifiedPromptMessage, WebPromptPayload } from "./types.js";

function invalid(): never {
  throw new IngressAdaptationError("VALIDATION_FAILED", "Invalid web prompt", { source: "web_prompt" });
}

// Identity comes from the authenticated transport, never the request body.
export function normalizeWebPrompt(payload: WebPromptPayload, authenticatedSenderId: string,
  receivedAt = Date.now()): UnifiedPromptMessage {
  if (types.isProxy(payload) || !isPlainRecord(payload)) invalid();
  const data = Object.create(null);
  for (const key of Reflect.ownKeys(payload)) {
    if (typeof key !== "string" || !["messageId", "text", "clientSessionId", "explicitEngine",
      "cardId", "explicitCardId", "conversationKey", "attachments", "senderId", "receivedAt"].includes(key)) invalid();
    const field = readOwnDataProperty(payload, key);
    if (!field.present || field.accessor || types.isProxy(field.value)) invalid();
    data[key] = field.value;
  }
  const { messageId, text, clientSessionId, explicitEngine, cardId, explicitCardId = cardId } = data as WebPromptPayload;
  const errors: string[] = [];
  const attachments = sanitizeAttachments(data.attachments, errors);
  if (errors.length) invalid();
  for (const id of [authenticatedSenderId, messageId, explicitCardId, clientSessionId]) {
    if (id !== undefined && (typeof id !== "string" || !isValidSegmentId(id))) invalid();
  }
  if ((cardId !== undefined && cardId !== explicitCardId) || !Number.isSafeInteger(receivedAt) ||
      typeof text !== "string" || !text.trim()) invalid();
  const checked = validateInboundEnvelope({
    messageId, channel: "web_client", senderId: authenticatedSenderId, text, receivedAt,
    conversationKey: explicitCardId === undefined ? data.conversationKey : "card/" + explicitCardId,
    attachments,
    anchor: {
      ...(clientSessionId === undefined ? {} : { clientSessionId }),
      ...(explicitEngine === undefined ? {} : { explicitEngine }),
      ...(explicitCardId === undefined ? {} : { explicitCardId }),
    },
  });
  if (!checked.ok) invalid();
  return { category: "prompt", source: "web_prompt", correlationId: messageId, receivedAt, envelope: checked.value };
}
