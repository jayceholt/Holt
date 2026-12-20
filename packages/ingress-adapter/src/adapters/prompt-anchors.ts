import { isValidSegmentId, validateInboundEnvelope, type InboundEnvelope, type RouteAnchor } from "@holt/contracts";
import {
  IngressAdaptationError, isNonEmptyText, readOwnDataProperty,
  resolveTimestamp, sanitizeAttachments,
} from "../errors.js";
import type { RawIngressPacket, UnifiedPromptMessage } from "../types.js";

export function extractPromptAnchors(text: string): Pick<RouteAnchor, "explicitCommand" | "explicitTaskId"> {
  const [first, second] = text.trim().split(/\s+/, 2);
  switch (first) {
    case "/new": return { explicitCommand: "new" };
    case "/status": return { explicitCommand: "status" };
    case "/cancel": return { explicitCommand: "cancel" };
  }
  const token = first === "/steer" ? second : first;
  if (!token?.startsWith("#")) return {};
  const id = token.slice(1);
  if (!isValidSegmentId(id)) return {};
  return first === "/steer"
    ? { explicitCommand: "steer", explicitTaskId: id }
    : { explicitTaskId: id };
}

export function readField(obj: object, key: string, errors: string[]): unknown {
  const field = readOwnDataProperty(obj, key);
  if (!field.present) return undefined;
  if (!field.accessor) return field.value;
  errors.push(key + " must be a data property");
  return undefined;
}

export function readOptionalStringField(obj: object, key: string, errors: string[], prefix = "") {
  const field = readOwnDataProperty(obj, key);
  if (!field.present || (!field.accessor && field.value === undefined)) return undefined;
  if (!field.accessor && isNonEmptyText(field.value)) return field.value;
  errors.push(prefix + key + " must be a non-empty string data property");
  return undefined;
}

export function readRequiredStringField(obj: object, key: string, errors: string[], prefix = "") {
  const field = readOwnDataProperty(obj, key);
  if (field.present && !field.accessor && typeof field.value === "string" &&
      (key === "text" || isNonEmptyText(field.value))) return field.value;
  errors.push(prefix + key + (key === "text" ? " must be a string" : " must be a non-empty string"));
  return "";
}

export function readOptionalEngineField(payload: object, errors: string[]): RouteAnchor["explicitEngine"] {
  const engine = readField(payload, "explicitEngine", errors);
  if (engine === "pi" || engine === "codex" || engine === "agy") return engine;
  if (engine !== undefined) errors.push("explicitEngine must be pi, codex or agy");
  return undefined;
}

export function frozenRecord<T extends object>(fields: T): Readonly<T> {
  return Object.freeze(Object.assign(Object.create(null) as object, fields));
}

export function finishPrompt(
  source: UnifiedPromptMessage["source"],
  packet: RawIngressPacket,
  payload: object,
  fields: Pick<InboundEnvelope, "senderId" | "conversationKey" | "text" | "anchor">,
  errors: string[],
): UnifiedPromptMessage {
  const messageId = readRequiredStringField(payload, "messageId", errors);
  const correlationId = readOptionalStringField(packet, "correlationId", errors) ?? messageId;
  const receivedAt = resolveTimestamp(
    readField(payload, "receivedAt", errors), readField(packet, "receivedAt", errors), errors,
  );
  const attachments = sanitizeAttachments(readField(payload, "attachments", errors), errors);
  if (!fields.text && !attachments.length) errors.push("text or attachments required");
  if (errors.length || receivedAt === undefined) {
    throw new IngressAdaptationError("VALIDATION_FAILED", "Invalid prompt", { source, details: errors });
  }

  for (const [index, item] of attachments.entries()) {
    attachments[index] = frozenRecord(item);
  }
  Object.freeze(attachments);
  const envelope = frozenRecord<InboundEnvelope>({
    ...fields, messageId, channel: source === "web_prompt" ? "web_client" : "feishu",
    attachments, receivedAt,
  });
  const result = validateInboundEnvelope(envelope);
  if (!result.ok) {
    throw new IngressAdaptationError("VALIDATION_FAILED", "Invalid prompt", { source, details: result.errors });
  }
  return Object.freeze({ category: "prompt", source, correlationId, receivedAt, envelope });
}
