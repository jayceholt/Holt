import { types } from "node:util";
import { isExplicitBroadcastAnchor, isValidSegmentId, validateCardCommand, type IngressInboxPriority } from "@holt/contracts";
import {
  isNonEmptyText, isPlainRecord, readOwnDataProperty, type UnifiedIngressMessage,
} from "@holt/ingress-adapter";
import { RouterDispatchError } from "./errors.js";

export interface IngressRoutingMeta {
  readonly sourceEventId: string;
  readonly laneKey: string;
  readonly priority: IngressInboxPriority;
}

const MAX_DEPTH = 32;
const MAX_NODES = 4096;
const MAX_SERIALIZED_CHARS = 1_048_576;

function invalid(): never {
  throw new RouterDispatchError("INVALID_MESSAGE", "Invalid ingress message");
}

export function encodeLaneSegment(value: string, fieldName: string): string {
  if (!isNonEmptyText(value) || /[\0\p{Surrogate}]/u.test(value)) {
    throw new RouterDispatchError("INVALID_MESSAGE", "Invalid ingress routing segment", {
      details: [fieldName],
    });
  }
  return encodeURIComponent(value);
}

function plain(value: unknown) {
  if (types.isProxy(value) || !isPlainRecord(value) || Object.hasOwn(value, "toJSON")) invalid();
  return value;
}

function read(obj: object, key: string) {
  const field = readOwnDataProperty(obj, key);
  if (!field.present) return undefined;
  if (field.accessor || types.isProxy(field.value)) invalid();
  return field.value;
}

export function snapshotIngressMessage(message: unknown): UnifiedIngressMessage {
  let remaining = MAX_SERIALIZED_CHARS;
  let nodes = 0;
  const ancestors = new Set<object>();

  function charge(size: number) {
    remaining -= size;
    if (remaining < 0) invalid();
  }

  function chargeString(value: string) {
    if (value.length > remaining) invalid();
    charge(JSON.stringify(value).length);
  }

  function copy(value: unknown, depth: number): unknown {
    if (types.isProxy(value) || depth > MAX_DEPTH || ++nodes > MAX_NODES) invalid();
    if (typeof value === "string") chargeString(value);
    else if (typeof value === "number" && Number.isFinite(value)) charge(String(value).length);
    else if (value === null || typeof value === "boolean") charge(value === false ? 5 : 4);
    else if (typeof value === "object" && value !== null) {
      if (ancestors.has(value)) invalid();
      ancestors.add(value);
      const array = Array.isArray(value);
      const output = array ? [] : Object.create(null);
      const keys = Reflect.ownKeys(value);
      let count = keys.length;
      if (array) {
        if (Object.getPrototypeOf(value) !== Array.prototype) invalid();
        const shadow = Object.getOwnPropertyDescriptor(value, "toJSON");
        if (shadow && (shadow.enumerable || !Object.hasOwn(shadow, "value") ||
            shadow.value !== undefined)) invalid();
        count = value.length;
        if (keys.length !== count + 1 + Number(!!shadow)) invalid();
        Object.defineProperty(output, "toJSON", { __proto__: null, value: undefined } as PropertyDescriptor);
      } else {
        plain(value);
      }
      if (count > MAX_NODES - nodes) invalid();
      charge(2 + Math.max(0, count - 1));
      for (let i = 0; i < count; i++) {
        const key = array ? String(i) : keys[i];
        if (typeof key !== "string") invalid();
        const desc = Object.getOwnPropertyDescriptor(value, key);
        if (!desc || !Object.hasOwn(desc, "value") || (!array && !desc.enumerable)) invalid();
        if (!array) {
          chargeString(key);
          charge(1);
        }
        Object.defineProperty(output, key, {
          __proto__: null, value: copy(desc.value, depth + 1), enumerable: true,
        } as PropertyDescriptor);
      }
      ancestors.delete(value);
      return Object.freeze(output);
    } else invalid();
    return value;
  }

  const result = plain(copy(message, 0));
  const { category, source, correlationId, receivedAt } = result;
  const matches = category === "prompt" ? source === "web_prompt" || source === "feishu_prompt"
    : (category === "command" || category === "scheduled_wake") && source === category;
  if (!matches || !isNonEmptyText(correlationId) || typeof receivedAt !== "number" ||
      !Number.isSafeInteger(receivedAt) || receivedAt < 0) invalid();
  return result as unknown as UnifiedIngressMessage;
}

function segment(obj: object, key: string) {
  const value = read(obj, key);
  if (typeof value !== "string") invalid();
  return encodeLaneSegment(value, key);
}

export function deriveIngressRoutingMeta(message: UnifiedIngressMessage): IngressRoutingMeta {
  const root = plain(message);
  let sourceEventId: string;
  let laneKey: string;
  let priority: IngressInboxPriority = "normal";
  switch (read(root, "category")) {
    case "prompt": {
      const envelope = plain(read(root, "envelope"));
      const channel = segment(envelope, "channel");
      const conversation = segment(envelope, "conversationKey");
      sourceEventId = "prompt:" + channel + ":" + segment(envelope, "messageId");
      const anchor = plain(read(envelope, "anchor"));
      const legacy = read(anchor, "cardId");
      const explicit = read(anchor, "explicitCardId");
      if (legacy !== undefined && explicit !== undefined && legacy !== explicit) invalid();
      const cardId = explicit === undefined ? legacy : explicit;
      const task = read(anchor, "explicitTaskId");
      const broadcast = read(anchor, "explicitBroadcast");
      if (cardId !== undefined) {
        if (task !== undefined || broadcast !== undefined || typeof cardId !== "string" || !isValidSegmentId(cardId)) invalid();
        laneKey = "card:" + encodeLaneSegment(cardId, "explicitCardId");
        priority = "fast";
        break;
      }
      if (broadcast !== undefined) {
        const command = read(anchor, "explicitCommand");
        if (task !== undefined || command === "new" || command === "steer" || !isExplicitBroadcastAnchor(broadcast)) invalid();
      }
      if (typeof task === "string" && isValidSegmentId(task)) {
        laneKey = "card:" + encodeLaneSegment(task, "explicitTaskId");
        priority = "fast";
      } else laneKey = "session:" + channel + ":" + conversation;
      break;
    }
    case "command": {
      const channel = segment(root, "channel");
      const conversation = segment(root, "conversationKey");
      sourceEventId = "command:" + channel + ":" + segment(root, "correlationId");
      const command = plain(read(root, "command"));
      const op = read(command, "op");
      const hasCardId = read(command, "cardId") !== undefined;
      if (hasCardId || op === "withdraw_msg" || op === "reroute_msg" || op === "new_attempt" ||
          op === "pick_candidate" || op === "merge_cards") {
        const parsed = validateCardCommand(command);
        if (!parsed.ok) invalid();
        laneKey = "card:" + encodeLaneSegment(parsed.value.cardId, "cardId");
        priority = "fast";
        break;
      }
      if (typeof op !== "string" ||
          !["steer", "stop", "reassign", "archive", "new_session", "status"].includes(op)) invalid();
      const task = read(command, "taskId");
      if (task !== undefined) {
        if (typeof task !== "string" || !isValidSegmentId(task)) invalid();
        laneKey = "card:" + encodeLaneSegment(task, "taskId");
      } else {
        if (op !== "new_session" && op !== "status") invalid();
        laneKey = "session:" + channel + ":" + conversation;
      }
      priority = "fast";
      break;
    }
    case "scheduled_wake": {
      const wake = plain(read(root, "wake"));
      sourceEventId = "wake:" + segment(wake, "wakeId");
      laneKey = "schedule:" + segment(wake, "triggerId");
      break;
    }
    default: invalid();
  }
  return Object.freeze({ sourceEventId, laneKey, priority });
}
