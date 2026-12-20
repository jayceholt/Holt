import { isValidSegmentId, type ChannelKind, type WorkerEngine } from "@holt/contracts";
import {
  IngressAdaptationError, isNonEmptyText, isRawPacketForSource, isValidTimestampMs,
  readOwnDataProperty, readPacketPayload, resolveTimestamp,
} from "../errors.js";
import type {
  CommandOp, InboundMessageAdapter, RawIngressPacket, TaskControlAction, UnifiedCommandMessage,
} from "../types.js";
import { frozenRecord } from "./prompt-anchors.js";

const common = ["op", "channel", "senderId", "conversationKey", "sessionId", "commandId", "receivedAt"];
const extras: Record<CommandOp, string[]> = {
  steer: ["taskId", "text", "mode"],
  stop: ["taskId"],
  reassign: ["taskId", "engine", "note"],
  archive: ["taskId"],
  new_session: ["engine"],
  status: ["taskId"],
};
const allExtras = Object.values(extras).flat();

function isOp(value: unknown): value is CommandOp {
  return typeof value === "string" && Object.hasOwn(extras, value);
}

function isChannel(value: unknown): value is ChannelKind {
  return value === "web_client" || value === "feishu" || value === "telegram" || value === "cli";
}

function isEngine(value: unknown): value is WorkerEngine {
  return value === "pi" || value === "codex" || value === "agy";
}

function isTaskId(value: unknown): value is string {
  return typeof value === "string" && isValidSegmentId(value);
}

function isMode(value: unknown): value is "steer" | "followup" {
  return value === "steer" || value === "followup";
}

export class CommandAdapter implements InboundMessageAdapter<"command"> {
  readonly source = "command" as const;
  readonly supports = (packet: unknown): packet is RawIngressPacket<"command"> =>
    isRawPacketForSource(packet, this.source);

  readonly adapt = (packet: RawIngressPacket<"command">): UnifiedCommandMessage => {
    if (!isRawPacketForSource(packet, this.source)) {
      throw new IngressAdaptationError("INVALID_PACKET", "Expected a command packet", { source: this.source });
    }
    const errors: string[] = [];
    const payload = readPacketPayload(packet, errors);
    if (!payload) {
      throw new IngressAdaptationError("VALIDATION_FAILED", "Invalid command", { source: this.source, details: errors });
    }

    function read<T>(obj: object, key: string, valid: (value: unknown) => value is T, required = false) {
      const field = readOwnDataProperty(obj, key);
      if (!field.present && !required) return undefined;
      if (field.present && !field.accessor && valid(field.value)) return field.value;
      errors.push("Invalid or missing " + (obj === packet ? "packet." : "payload.") + key);
      return undefined;
    }

    const op = read(payload, "op", isOp, true);
    const channel = read(payload, "channel", isChannel, true);
    const senderId = read(payload, "senderId", isNonEmptyText, true);
    const conversationKey = read(payload, "conversationKey", isNonEmptyText, true);
    const sessionId = read(payload, "sessionId", isNonEmptyText);
    const commandId = read(payload, "commandId", isNonEmptyText);
    const correlationId = read(packet, "correlationId", isNonEmptyText) ?? commandId;
    if (!correlationId) errors.push("correlationId or commandId required");
    const receivedAt = resolveTimestamp(
      read(payload, "receivedAt", isValidTimestampMs), read(packet, "receivedAt", isValidTimestampMs), errors,
    );

    const allowed = new Set([...common, ...(op ? extras[op] : allExtras)]);
    for (const key of Reflect.ownKeys(payload)) {
      if (typeof key !== "string" || !allowed.has(key)) errors.push("Unexpected payload field: " + String(key));
    }

    let command: TaskControlAction | undefined;
    switch (op) {
      case "steer": {
        const taskId = read(payload, "taskId", isTaskId, true);
        const text = read(payload, "text", isNonEmptyText, true)?.trim();
        const mode = read(payload, "mode", isMode) ?? "steer";
        if (taskId && text) command = { op, taskId, text, mode };
        break;
      }
      case "stop":
      case "archive": {
        const taskId = read(payload, "taskId", isTaskId, true);
        if (taskId) command = { op, taskId };
        break;
      }
      case "reassign": {
        const taskId = read(payload, "taskId", isTaskId, true);
        const engine = read(payload, "engine", isEngine);
        const note = read(payload, "note", isNonEmptyText)?.trim();
        if (taskId) command = {
          op, taskId, ...(engine === undefined ? {} : { engine }), ...(note === undefined ? {} : { note }),
        };
        break;
      }
      case "new_session": {
        const engine = read(payload, "engine", isEngine);
        command = engine === undefined ? { op } : { op, engine };
        break;
      }
      case "status": {
        const taskId = read(payload, "taskId", isTaskId);
        command = taskId === undefined ? { op } : { op, taskId };
        break;
      }
    }

    if (errors.length || receivedAt === undefined || !correlationId || !command ||
        !channel || !senderId || !conversationKey) {
      throw new IngressAdaptationError("VALIDATION_FAILED", "Invalid command", {
        source: this.source, details: Array.from(new Set(errors)),
      });
    }
    return frozenRecord<UnifiedCommandMessage>({
      category: "command", source: this.source, correlationId, channel, senderId, conversationKey,
      ...(sessionId === undefined ? {} : { sessionId }), receivedAt, command: frozenRecord<TaskControlAction>(command),
    });
  };
}
