import { randomUUID } from "node:crypto";
import { types } from "node:util";
import { validateCardCommand, type CardCommand } from "@holt/contracts";
import {
  IngressAdaptationError, isNonEmptyText, isPlainRecord, isRawPacketForSource,
  readOwnDataProperty, readPacketPayload, resolveCorrelationId, resolveTimestamp,
} from "./errors.js";
import type { UnifiedCommandMessage } from "./types.js";

export function normalizeCardCommand(raw: unknown): CardCommand {
  const result = validateCardCommand(raw);
  if (!result.ok) {
    throw new IngressAdaptationError("VALIDATION_FAILED", "Invalid card command", {
      source: "command", details: result.errors,
    });
  }
  return result.value;
}

function invalid(...details: string[]): never {
  throw new IngressAdaptationError("INVALID_PACKET", "Invalid card command packet", {
    source: "command", details,
  });
}

function readFields(value: unknown, keys: string[]): Record<string, unknown> {
  if (types.isProxy(value) || !isPlainRecord(value)) invalid("Expected a plain object");
  const result = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !keys.includes(key)) invalid("Unknown field");
    const field = readOwnDataProperty(value, key);
    if (!field.present || field.accessor || types.isProxy(field.value)) invalid(key);
    result[key] = field.value;
  }
  return result;
}

function clean(value: unknown): value is string {
  return isNonEmptyText(value) && !/[\0\p{Surrogate}]/u.test(value);
}

export function adaptCardCommandPacket(packet: unknown): UnifiedCommandMessage {
  const raw = readFields(packet, ["source", "payload", "correlationId", "receivedAt"]);
  if (!isRawPacketForSource(raw, "command")) invalid("source");
  const errors: string[] = [];
  const payload = readPacketPayload(raw, errors);
  if (!payload) invalid(...errors);
  const data = readFields(payload, [
    "channel", "senderId", "conversationKey", "sessionId", "command", "commandId", "receivedAt",
  ]);
  const { channel, senderId, conversationKey, sessionId, commandId } = data;
  if (channel !== "web_client" && channel !== "feishu" && channel !== "telegram" && channel !== "cli") {
    invalid("channel");
  }
  if (!clean(senderId)) invalid("senderId");
  if (!clean(conversationKey)) invalid("conversationKey");
  if (sessionId !== undefined && !clean(sessionId)) invalid("sessionId");
  if (commandId !== undefined && !clean(commandId)) invalid("commandId");
  const command = normalizeCardCommand(data.command);
  const receivedAt = resolveTimestamp(raw.receivedAt, data.receivedAt, errors);
  const correlationId = resolveCorrelationId(raw, commandId ?? randomUUID(), errors);
  if (!clean(correlationId) || receivedAt === undefined || !Number.isSafeInteger(receivedAt)) {
    invalid(...errors, "Invalid correlationId or receivedAt");
  }
  return Object.freeze(Object.assign(Object.create(null), {
    category: "command", source: "command", channel, senderId, conversationKey, command,
    ...(sessionId === undefined ? {} : { sessionId }), receivedAt, correlationId,
  } satisfies UnifiedCommandMessage));
}
