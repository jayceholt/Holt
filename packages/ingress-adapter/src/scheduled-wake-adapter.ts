import { types } from "node:util";
import {
  isValidSegmentId, validateInboundEnvelope, type AttachmentRef, type ChannelKind,
  type InboundEnvelope, type RouteAnchor, type ScheduledWake,
} from "@holt/contracts";
import {
  IngressAdaptationError, isNonEmptyText, isRawPacketForSource, isPlainRecord,
  readOwnDataProperty,
} from "./errors.js";
import type { InboundMessageAdapter, RawIngressPacket, UnifiedWakeMessage } from "./types.js";

function frozenRecord<T extends object>(fields: T): T {
  return Object.freeze(Object.assign(Object.create(null), fields));
}

function isTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

const allowedFields = new Set<PropertyKey>([
  "wakeId", "triggerId", "eventSummary", "suggestedGoal", "createdAt",
  "channel", "senderId", "conversationKey",
]);

export class ScheduledWakeAdapter implements InboundMessageAdapter<"scheduled_wake"> {
  readonly source = "scheduled_wake" as const;
  readonly supports = (packet: unknown): packet is RawIngressPacket<"scheduled_wake"> =>
    !types.isProxy(packet) && isRawPacketForSource(packet, this.source);

  readonly adapt = (packet: RawIngressPacket<"scheduled_wake">): UnifiedWakeMessage => {
    if (!this.supports(packet)) {
      throw new IngressAdaptationError("INVALID_PACKET", "Expected a scheduled_wake packet", { source: this.source });
    }
    const invalid = (details: readonly string[]) =>
      new IngressAdaptationError("VALIDATION_FAILED", "Invalid scheduled_wake", { source: this.source, details });
    const errors: string[] = [];
    for (const key of Reflect.ownKeys(packet)) {
      const field = readOwnDataProperty(packet, key);
      if (key === "constructor" || key === "prototype" || !field.present || field.accessor || types.isProxy(field.value)) {
        errors.push("Invalid packet field: " + String(key));
      }
    }
    const data = readOwnDataProperty(packet, "payload");
    if (!data.present || data.accessor || types.isProxy(data.value) || !isPlainRecord(data.value)) {
      throw invalid(["payload must be a plain object stored as an own data property"]);
    }
    const payload = data.value;

    for (const key of Reflect.ownKeys(payload)) {
      if (!allowedFields.has(key)) errors.push(`Unexpected payload field: ${String(key)}`);
    }

    function readText(obj: object, key: string, fallback?: string): string {
      const field = readOwnDataProperty(obj, key);
      if (!field.present && fallback !== undefined) return fallback;
      if (field.present && !field.accessor && isNonEmptyText(field.value)) return field.value;
      errors.push(key + " must be a non-empty string data property");
      return "";
    }

    const wakeId = readText(payload, "wakeId");
    const triggerId = readText(payload, "triggerId");
    if (triggerId && !isValidSegmentId(triggerId)) errors.push("triggerId must be a valid segment ID");
    const eventSummary = readText(payload, "eventSummary").trim();
    const suggestedGoal = readText(payload, "suggestedGoal").trim();

    const correlationId = readText(packet, "correlationId", wakeId);
    const ids = Object.hasOwn(packet, "correlationId") ? { wakeId, correlationId } : { wakeId };
    for (const [key, value] of Object.entries({ ...ids, eventSummary, suggestedGoal })) {
      if (/[\p{Cc}\p{Cs}]/u.test(value)) errors.push(key + " contains invalid Unicode or control characters");
    }

    const created = readOwnDataProperty(payload, "createdAt");
    const createdAt = created.present && !created.accessor && isTimestamp(created.value)
      ? created.value : undefined;
    if (createdAt === undefined) errors.push("createdAt must be a non-negative safe integer");

    const route = readOwnDataProperty(payload, "channel");
    let channel: ChannelKind = "cli";
    if (route.present) {
      const value = route.accessor ? undefined : route.value;
      if (value === "web_client" || value === "feishu" || value === "telegram" || value === "cli") {
        channel = value;
      } else {
        errors.push("channel must be web_client, feishu, telegram or cli");
      }
    }
    const senderId = readText(payload, "senderId", "system:trigger");
    const conversationKey = readText(payload, "conversationKey", `trigger:${triggerId}`);
    const received = readOwnDataProperty(packet, "receivedAt");
    let receivedAt = createdAt;
    if (received.present) {
      if (received.accessor || !isTimestamp(received.value)) {
        errors.push("receivedAt must be a non-negative safe integer");
      } else {
        receivedAt = received.value;
        if (createdAt !== undefined && receivedAt < createdAt) errors.push("receivedAt cannot precede createdAt");
      }
    }
    if (errors.length > 0 || receivedAt === undefined || createdAt === undefined) {
      throw invalid(Array.from(new Set(errors)));
    }

    const wake = frozenRecord<ScheduledWake>({ wakeId, triggerId, eventSummary, suggestedGoal, createdAt });
    const attachments: AttachmentRef[] = [];
    Object.freeze(attachments);
    const anchor = frozenRecord<RouteAnchor>({});
    const text = `[trigger:${triggerId}] ${eventSummary}\nGoal: ${suggestedGoal}`;
    const envelope = frozenRecord<InboundEnvelope>({
      messageId: wakeId, channel, senderId, conversationKey, text, attachments, anchor, receivedAt,
    });
    const result = validateInboundEnvelope(envelope);
    if (!result.ok) throw invalid(result.errors);
    return frozenRecord<UnifiedWakeMessage>({
      category: "scheduled_wake", source: "scheduled_wake", correlationId, receivedAt, wake, envelope,
    });
  };
}
