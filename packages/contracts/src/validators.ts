import { types } from "node:util";
import { isSafePathSegment, isValidSegmentId, parseArtifactUri } from "./primitives.js";
import type { ExplicitBroadcastAnchor, InboundEnvelope } from "./channel.js";
import type { CreateSessionRequest, SubmitApprovalRequest } from "./control-plane.js";
import type { RouteAnchorKind, RouteEntry } from "./routing.js";
import type { TaskDispatch, WorkerReceipt } from "./ledger.js";
import type { MailboxEnqueueInput } from "./mailbox.js";
import type {
  IngressInboxCategory,
  IngressInboxEnqueueInput,
  IngressInboxPriority,
} from "./ingress-inbox.js";
import type { MemoryIngestBatch } from "./memory.js";
import type { EvalTrace, SkillProposal } from "./eval.js";

/** Discriminated result returned by all runtime contract validators. */
export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: string[] };

const MAILBOX_DIRECTIONS = new Set(["inbound", "outbound"]);
const INGRESS_INBOX_PRIORITIES = new Set<string>(
  ["fast", "normal"] satisfies IngressInboxPriority[],
);
const INGRESS_INBOX_CATEGORIES = new Set<string>(
  ["prompt", "command", "scheduled_wake"] satisfies IngressInboxCategory[],
);
const CHANNEL_KINDS: ReadonlySet<string> = new Set([
  "web_client",
  "feishu",
  "telegram",
  "cli",
] as const satisfies readonly InboundEnvelope["channel"][]);

const WORKER_ENGINES: ReadonlySet<string> = new Set([
  "pi",
  "codex",
  "agy",
] as const satisfies readonly TaskDispatch["engine"][]);

const ATTACHMENT_KINDS: ReadonlySet<string> = new Set([
  "url",
  "image",
  "file",
  "audio_transcript",
] as const satisfies readonly InboundEnvelope["attachments"][number]["kind"][]);

const EXPLICIT_COMMANDS: ReadonlySet<string> = new Set([
  "new",
  "steer",
  "status",
  "cancel",
] as const satisfies readonly NonNullable<InboundEnvelope["anchor"]["explicitCommand"]>[]);

const ROUTE_BINDING_TYPES: ReadonlySet<string> = new Set([
  "permanent_session",
  "permanent_thread",
  "sticky_dm",
] as const satisfies readonly RouteEntry["bindingType"][]);

const ROUTE_TARGET_KINDS: ReadonlySet<string> = new Set([
  "router_session",
  "worker_task",
] as const satisfies readonly RouteEntry["targetKind"][]);

const ROUTE_BINDINGS = {
  client_session: "permanent_session",
  thread: "permanent_thread",
  reply: "permanent_thread",
  dm: "sticky_dm",
} satisfies Record<RouteAnchorKind, RouteEntry["bindingType"]>;

const ROUTE_MODES = new Set<string>(["fast_table", "llm_slow"] satisfies EvalTrace["routeMode"][]);
const EVAL_OUTCOMES = new Set<string>([
  "success", "retry", "human_fixed", "badcase",
] satisfies EvalTrace["outcome"][]);

const WORKER_RECEIPT_STATUSES: ReadonlySet<string> = new Set([
  "done",
  "blocked",
  "need_approval",
  "failed",
] as const satisfies readonly WorkerReceipt["status"][]);

const MEMORY_RECORD_KINDS: ReadonlySet<string> = new Set([
  "episode",
  "receipt",
  "note",
] as const satisfies readonly MemoryIngestBatch["records"][number]["kind"][]);

const APPROVAL_DECISIONS: ReadonlySet<string> = new Set([
  "approve",
  "edit_args",
  "reject",
] as const satisfies readonly SubmitApprovalRequest["decision"][]);

/** Returns true when `v` is a non-null, non-array plain object record. */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return (proto === Object.prototype || proto === null) && !Object.hasOwn(v, "__proto__");
}

/** Returns true when `v` is a string with at least one non-whitespace character. */
function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

/** Returns true when `v` is a finite non-negative timestamp in milliseconds. */
function isTimestampMs(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

/** Returns true when `v` is a non-negative integer. */
function isNonNegativeInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

/** Returns true when `v` is a finite non-negative number. */
function isNonNegativeNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

function fieldPath(prefix: string, field: string): string {
  return prefix.length > 0 ? `${prefix}.${field}` : field;
}

function requireNonEmptyString(
  obj: Record<string, unknown>,
  field: string,
  errors: string[],
  prefix = "",
): void {
  if (!isNonEmptyString(obj[field])) {
    errors.push(`${fieldPath(prefix, field)} must be a non-empty string`);
  }
}

function requireSegmentId(
  obj: Record<string, unknown>,
  field: string,
  errors: string[],
  prefix = "",
): void {
  const value = obj[field];
  if (typeof value !== "string" || !isValidSegmentId(value)) {
    errors.push(
      `${fieldPath(prefix, field)} must be a valid safe identifier segment (alphanumeric, '.', '_', '-')`,
    );
  }
}

function optionalNonEmptyString(
  obj: Record<string, unknown>,
  field: string,
  errors: string[],
  prefix = "",
): void {
  const value = obj[field];
  if (value !== undefined && !isNonEmptyString(value)) {
    errors.push(`${fieldPath(prefix, field)} must be a non-empty string when provided`);
  }
}

function requireEnum(
  obj: Record<string, unknown>,
  field: string,
  allowedSet: ReadonlySet<string>,
  label: string,
  errors: string[],
  prefix = "",
): void {
  const value = obj[field];
  if (typeof value !== "string" || !allowedSet.has(value)) {
    errors.push(`${fieldPath(prefix, field)} must be a valid ${label}`);
  }
}

function requireTimestamp(
  obj: Record<string, unknown>,
  field: string,
  errors: string[],
  prefix = "",
): void {
  if (!isTimestampMs(obj[field])) {
    errors.push(`${fieldPath(prefix, field)} must be a finite non-negative TimestampMs`);
  }
}

function requireStringArray(
  obj: Record<string, unknown>,
  field: string,
  errors: string[],
  requireNonEmptyItems = false,
  prefix = "",
): unknown[] | undefined {
  const path = fieldPath(prefix, field);
  const value = obj[field];
  if (!Array.isArray(value)) {
    errors.push(`${path} must be an array of strings`);
    return undefined;
  }
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    const valid = requireNonEmptyItems ? isNonEmptyString(item) : typeof item === "string";
    if (!valid) {
      errors.push(
        `${path}[${i}] must be a ${requireNonEmptyItems ? "non-empty string" : "string"}`,
      );
    }
  }
  return value;
}

function toResult<T>(input: unknown, errors: string[]): ValidationResult<T> {
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, value: input as T };
}

// JSON.stringify silently drops undefined properties, fills array holes and
// converts non-finite numbers to null. Accept only plain JSON data properties.
function isJsonData(value: unknown, ancestors = new Set<object>()): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object" || ancestors.has(value)) return false;

  const array = Array.isArray(value);
  const keys = Reflect.ownKeys(value);
  if (array) {
    if (Object.getPrototypeOf(value) !== Array.prototype || keys.length !== value.length + 1) {
      return false;
    }
  } else if (!isPlainObject(value)) {
    return false;
  }

  ancestors.add(value);
  for (const [index, key] of keys.entries()) {
    if (array && key === "length") continue;
    if (typeof key !== "string" || (array && key !== String(index))) return false;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !("value" in descriptor) ||
        !isJsonData(descriptor.value, ancestors)) return false;
  }
  ancestors.delete(value);
  return true;
}

export function validateMailboxEnqueueInput(
  value: unknown,
): ValidationResult<MailboxEnqueueInput> {
  if (!isPlainObject(value)) {
    return { ok: false, errors: ["MailboxEnqueueInput must be a plain object"] };
  }
  const input = { ...value };
  const errors: string[] = [];
  requireNonEmptyString(input, "eventId", errors);
  if (typeof input.eventId === "string" && /[\0\p{Surrogate}]/u.test(input.eventId)) {
    errors.push("eventId must be well-formed Unicode without null bytes");
  }
  requireEnum(input, "direction", MAILBOX_DIRECTIONS, "MailboxDirection", errors);
  requireSegmentId(input, "taskId", errors);
  requireSegmentId(input, "nodeId", errors);
  if (!isPlainObject(input.payload)) {
    errors.push("payload must be a plain object");
  } else {
    const message = "payload must be JSON-serializable";
    try {
      if (!isJsonData(input.payload)) errors.push(message);
    } catch {
      errors.push(message);
    }
  }
  requireTimestamp(input, "createdAt", errors);
  return toResult<MailboxEnqueueInput>(input, errors);
}


function clonePlainJsonObject(raw: Record<string, unknown>): Record<string, unknown> {
  const MAX_DEPTH = 32;
  const MAX_NODES = 4096;
  const MAX_SERIALIZED_CHARS = 1_048_576;
  const ancestors = new Set<object>();
  let nodes = 0;
  let chars = 0;

  function invalid(): never {
    throw new TypeError("Invalid or oversized JSON payload");
  }

  function charge(amount: number): void {
    chars += amount;
    if (chars > MAX_SERIALIZED_CHARS) invalid();
  }

  function chargeJsonString(str: string): void {
    if (str.length + 2 > MAX_SERIALIZED_CHARS - chars) invalid();
    charge(JSON.stringify(str).length);
  }

  function readData(obj: object, key: string): unknown {
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (!desc?.enumerable || !Object.hasOwn(desc, "value")) invalid();
    return desc.value;
  }

  function hasOnlyExpectedArrayKeys(arr: unknown[], length: number): boolean {
    const ownKeys = Reflect.ownKeys(arr);
    if (ownKeys.length === length + 1) return true;
    if (ownKeys.length === length + 2) {
      const toJsonDesc = Object.getOwnPropertyDescriptor(arr, "toJSON");
      return (
        toJsonDesc !== undefined &&
        !toJsonDesc.enumerable &&
        Object.hasOwn(toJsonDesc, "value") &&
        toJsonDesc.value === undefined
      );
    }
    return false;
  }

  function clone(value: unknown, depth: number): unknown {
    // Count shared subtrees again each time they expand in the snapshot.
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) invalid();
    if (value === null || typeof value === "boolean") {
      charge(value === false ? 5 : 4);
      return value;
    }
    if (typeof value === "string") {
      chargeJsonString(value);
      return value;
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      charge(String(value).length);
      return value;
    }
    if (typeof value !== "object" || ancestors.has(value)) invalid();

    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        const length = Object.getOwnPropertyDescriptor(value, "length")?.value;
        if (Object.getPrototypeOf(value) !== Array.prototype ||
            !isNonNegativeInt(length) || length > MAX_NODES - nodes ||
            !hasOnlyExpectedArrayKeys(value, length)) invalid();
        charge(2 + (length > 1 ? length - 1 : 0));
        const out: unknown[] = new Array(length);
        Object.defineProperty(out, "toJSON", {
          value: undefined,
          enumerable: false,
          writable: false,
          configurable: false,
        });
        for (let i = 0; i < length; i++) {
          Object.defineProperty(out, i, {
            value: clone(readData(value, String(i)), depth + 1),
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        return out;
      }

      if (!isPlainObject(value)) invalid();
      const keys = Reflect.ownKeys(value);
      if (keys.length > MAX_NODES - nodes) invalid();
      charge(2 + (keys.length > 1 ? keys.length - 1 : 0));
      const out = Object.create(null) as Record<string, unknown>;
      for (const key of keys) {
        if (typeof key !== "string" || key === "__proto__" || key === "toJSON") invalid();
        chargeJsonString(key);
        charge(1);
        Object.defineProperty(out, key, {
          value: clone(readData(value, key), depth + 1),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return out;
    } finally {
      ancestors.delete(value);
    }
  }

  return clone(raw, 0) as Record<string, unknown>;
}

function appendSafeError(errors: string[], message: string): void {
  Object.defineProperty(errors, errors.length, {
    value: message,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

export function validateIngressInboxEnqueueInput(
  value: unknown,
): ValidationResult<IngressInboxEnqueueInput> {
  const payloadError = "payload must be JSON-serializable";
  const input: Record<string, unknown> = Object.create(null);
  const errors: string[] = [];
  const failSingle = (msg: string): ValidationResult<IngressInboxEnqueueInput> => {
    const out: string[] = [];
    appendSafeError(out, msg);
    return { ok: false, errors: out };
  };
  try {
    if (!isPlainObject(value)) {
      return failSingle("IngressInboxEnqueueInput must be a plain object");
    }
    for (const key of ["sourceEventId", "laneKey", "priority", "category", "payload", "createdAt"]) {
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc) continue;
      if (!Object.hasOwn(desc, "value")) {
        appendSafeError(errors, key === "payload" ? payloadError : key + " must be a data property");
        continue;
      }
      input[key] = desc.value;
    }
  } catch {
    return failSingle("IngressInboxEnqueueInput could not be inspected");
  }
  for (const field of ["sourceEventId", "laneKey"]) {
    const id = input[field];
    if (!isNonEmptyString(id)) {
      appendSafeError(errors, field + " must be a non-empty string");
    } else if (/[\0\p{Surrogate}]/u.test(id)) {
      appendSafeError(errors, field + " must be well-formed Unicode without null bytes");
    }
  }
  const { sourceEventId, laneKey, priority, category, createdAt } = input;
  if (typeof priority !== "string" || !INGRESS_INBOX_PRIORITIES.has(priority)) {
    appendSafeError(errors, "priority must be a valid IngressInboxPriority");
  }
  if (typeof category !== "string" || !INGRESS_INBOX_CATEGORIES.has(category)) {
    appendSafeError(errors, "category must be a valid IngressInboxCategory");
  }
  if (!isNonNegativeInt(createdAt)) {
    appendSafeError(errors, "createdAt must be a non-negative safe integer");
  }
  let payload;
  try {
    if (!isPlainObject(input.payload)) {
      appendSafeError(errors, "payload must be a plain object");
    } else {
      payload = clonePlainJsonObject(input.payload);
    }
  } catch {
    appendSafeError(errors, payloadError);
  }
  return errors.length === 0
    ? {
        ok: true,
        value: {
          sourceEventId,
          laneKey,
          priority,
          category,
          payload,
          createdAt,
        } as IngressInboxEnqueueInput,
      }
    : { ok: false, errors };
}

/** Validate session preferences before selecting an execution node. */
export function validateCreateSessionRequest(input: unknown): ValidationResult<CreateSessionRequest> {
  if (!isPlainObject(input)) {
    return { ok: false, errors: ["CreateSessionRequest must be a plain object"] };
  }
  const errors: string[] = [];
  requireEnum(input, "channel", CHANNEL_KINDS, "ChannelKind", errors);
  requireNonEmptyString(input, "senderId", errors);
  requireNonEmptyString(input, "conversationKey", errors);
  if (input.preferredNodeId !== undefined) requireSegmentId(input, "preferredNodeId", errors);
  if (input.preferredEngine !== undefined) {
    requireEnum(input, "preferredEngine", WORKER_ENGINES, "WorkerEngine", errors);
  }
  optionalNonEmptyString(input, "title", errors);
  return toResult<CreateSessionRequest>(input, errors);
}

/** Validates an inbound channel message envelope before routing. */
export function validateInboundEnvelope(input: unknown): ValidationResult<InboundEnvelope> {
  if (!isPlainObject(input)) {
    return { ok: false, errors: ["InboundEnvelope must be a plain object"] };
  }
  const errors: string[] = [];

  requireNonEmptyString(input, "messageId", errors);
  requireEnum(input, "channel", CHANNEL_KINDS, "ChannelKind", errors);
  requireNonEmptyString(input, "senderId", errors);
  requireNonEmptyString(input, "conversationKey", errors);

  if (typeof input.text !== "string") {
    errors.push("text must be a string");
  }

  if (!Array.isArray(input.attachments)) {
    errors.push("attachments must be an array");
  } else {
    for (let i = 0; i < input.attachments.length; i += 1) {
      const prefix = `attachments[${i}]`;
      const attachment = input.attachments[i];
      if (!isPlainObject(attachment)) {
        errors.push(`${prefix} must be a plain object`);
        continue;
      }
      requireEnum(attachment, "kind", ATTACHMENT_KINDS, "AttachmentRef.kind", errors, prefix);
      requireNonEmptyString(attachment, "uri", errors, prefix);
      optionalNonEmptyString(attachment, "mimeType", errors, prefix);
      optionalNonEmptyString(attachment, "name", errors, prefix);
    }
  }

  const anchor = input.anchor;
  if (types.isProxy(anchor) || !isPlainObject(anchor)) {
    appendSafeError(errors, "anchor must be a plain object");
  } else {
    const readAnchor = (key: string): unknown => {
      const desc = Object.getOwnPropertyDescriptor(anchor, key);
      if (!desc) return undefined;
      if (!Object.hasOwn(desc, "value")) {
        appendSafeError(errors, "anchor." + key + " must be a data property");
        return undefined;
      }
      return desc.value;
    };
    const legacy = readAnchor("cardId");
    const explicit = readAnchor("explicitCardId");
    if (legacy !== undefined && explicit !== undefined && legacy !== explicit) {
      appendSafeError(errors, "Conflicting anchor.cardId and anchor.explicitCardId");
    }
    const cardId = explicit === undefined ? legacy : explicit;
    const explicitTaskId = readAnchor("explicitTaskId");
    const explicitBroadcast = readAnchor("explicitBroadcast");
    const explicitCommand = readAnchor("explicitCommand");
    if (cardId !== undefined) {
      if (typeof cardId !== "string" || !isValidSegmentId(cardId)) {
        appendSafeError(errors, "anchor.cardId must be a valid safe identifier segment (alphanumeric, '.', '_', '-')");
      }
      if (explicitTaskId !== undefined || explicitBroadcast !== undefined) {
        appendSafeError(errors, "anchor.cardId cannot be combined with explicitTaskId or explicitBroadcast");
      }
    }
    optionalNonEmptyString(anchor, "clientSessionId", errors, "anchor");
    optionalNonEmptyString(anchor, "feishuThreadId", errors, "anchor");
    optionalNonEmptyString(anchor, "replyToMessageId", errors, "anchor");
    if (explicitBroadcast !== undefined && (!isExplicitBroadcastAnchor(explicitBroadcast) ||
        explicitTaskId !== undefined || explicitCommand === "new" || explicitCommand === "steer")) {
      appendSafeError(errors, "Invalid or conflicting anchor.explicitBroadcast");
    }
    if (explicitTaskId !== undefined) {
      requireSegmentId({ explicitTaskId }, "explicitTaskId", errors, "anchor");
    }
    if (explicitCommand !== undefined) {
      requireEnum(
        { explicitCommand },
        "explicitCommand",
        EXPLICIT_COMMANDS,
        "RouteAnchor.explicitCommand",
        errors,
        "anchor",
      );
    }
    if (anchor.explicitEngine !== undefined) {
      requireEnum(anchor, "explicitEngine", WORKER_ENGINES, "WorkerEngine", errors, "anchor");
    }
  }

  requireTimestamp(input, "receivedAt", errors);
  return toResult<InboundEnvelope>(input, errors);
}

/** Validates a worker task dispatch payload prior to ledger creation and execution. */
export function validateTaskDispatch(input: unknown): ValidationResult<TaskDispatch> {
  if (!isPlainObject(input)) {
    return { ok: false, errors: ["TaskDispatch must be a plain object"] };
  }
  const errors: string[] = [];

  requireSegmentId(input, "taskId", errors);
  requireNonEmptyString(input, "sessionId", errors);
  requireSegmentId(input, "nodeId", errors);
  requireEnum(input, "engine", WORKER_ENGINES, "WorkerEngine", errors);
  requireNonEmptyString(input, "goal", errors);
  requireStringArray(input, "constraints", errors, false);
  requireNonEmptyString(input, "workspaceRef", errors);
  requireStringArray(input, "memoryHints", errors, false);
  requireTimestamp(input, "createdAt", errors);

  return toResult<TaskDispatch>(input, errors);
}

/** Validates a worker completion or progress receipt, including artifact URIs and usage metrics. */
export function validateWorkerReceipt(input: unknown): ValidationResult<WorkerReceipt> {
  if (!isPlainObject(input)) {
    return { ok: false, errors: ["WorkerReceipt must be a plain object"] };
  }
  const errors: string[] = [];

  requireSegmentId(input, "taskId", errors);
  requireSegmentId(input, "nodeId", errors);
  requireEnum(input, "engine", WORKER_ENGINES, "WorkerEngine", errors);
  requireEnum(input, "status", WORKER_RECEIPT_STATUSES, "WorkerReceipt.status", errors);
  requireNonEmptyString(input, "summary", errors);

  if (!Array.isArray(input.artifactRefs)) {
    errors.push("artifactRefs must be an array");
  } else {
    for (let i = 0; i < input.artifactRefs.length; i += 1) {
      const ref = input.artifactRefs[i];
      try {
        const { nodeId, taskId } = parseArtifactUri(ref);
        if (nodeId !== input.nodeId || taskId !== input.taskId) {
          errors.push(`artifactRefs[${i}] must match the receipt nodeId and taskId`);
        }
      } catch {
        errors.push(`artifactRefs[${i}] must be a valid ArtifactUri`);
      }
    }
  }

  if (input.usage !== undefined) {
    if (!isPlainObject(input.usage)) {
      errors.push("usage must be a plain object when provided");
    } else {
      const usage = input.usage;
      if (!isNonNegativeInt(usage.inputTokens)) {
        errors.push("usage.inputTokens must be a non-negative integer");
      }
      if (!isNonNegativeInt(usage.outputTokens)) {
        errors.push("usage.outputTokens must be a non-negative integer");
      }
      if (!isNonNegativeInt(usage.cacheReadTokens)) {
        errors.push("usage.cacheReadTokens must be a non-negative integer");
      }
      if (usage.costUsd !== undefined && !isNonNegativeNumber(usage.costUsd)) {
        errors.push("usage.costUsd must be a finite non-negative number when provided");
      }
    }
  }

  requireTimestamp(input, "finishedAt", errors);
  return toResult<WorkerReceipt>(input, errors);
}

/** Validates a persistent or sticky route binding entry. */
export function validateRouteEntry(input: unknown): ValidationResult<RouteEntry> {
  if (!isPlainObject(input)) {
    return { ok: false, errors: ["RouteEntry must be a plain object"] };
  }
  const errors: string[] = [];

  if (isNonEmptyString(input.routeKey)) {
    const [channel, kind, ...rawId] = input.routeKey.split(":");
    if (channel !== input.channel || !kind || !Object.hasOwn(ROUTE_BINDINGS, kind) ||
        ROUTE_BINDINGS[kind as RouteAnchorKind] !== input.bindingType ||
        !isNonEmptyString(rawId.join(":"))) {
      errors.push("routeKey must match channel, bindingType and a non-empty anchor ID");
    }
  } else {
    errors.push("routeKey must be a non-empty string");
  }
  requireEnum(input, "bindingType", ROUTE_BINDING_TYPES, "RouteBindingType", errors);
  requireEnum(input, "channel", CHANNEL_KINDS, "ChannelKind", errors);
  requireEnum(input, "targetKind", ROUTE_TARGET_KINDS, "RouteTargetKind", errors);
  requireNonEmptyString(input, "sessionId", errors);
  if (input.targetKind === "worker_task" || input.activeTaskId !== undefined) {
    requireSegmentId(input, "activeTaskId", errors);
  }
  requireSegmentId(input, "nodeId", errors);
  requireEnum(input, "engine", WORKER_ENGINES, "WorkerEngine", errors);
  if (input.bindingType === "sticky_dm") {
    if (!isTimestampMs(input.stickyUntil)) {
      errors.push("stickyUntil must be a finite non-negative TimestampMs when bindingType is sticky_dm");
    } else if (isTimestampMs(input.updatedAt) && input.stickyUntil < input.updatedAt) {
      errors.push("stickyUntil cannot precede updatedAt");
    }
  } else if (input.stickyUntil !== undefined) {
    errors.push("stickyUntil is only valid for sticky_dm bindings");
  }
  requireTimestamp(input, "updatedAt", errors);

  return toResult<RouteEntry>(input, errors);
}

/**
 * Validates a memory ingest batch and enforces the strict invariant that every record
 * is pre-sanitized (`sanitized === true`).
 */
export function validateMemoryIngestBatch(input: unknown): ValidationResult<MemoryIngestBatch> {
  if (!isPlainObject(input)) {
    return { ok: false, errors: ["MemoryIngestBatch must be a plain object"] };
  }
  const errors: string[] = [];

  requireNonEmptyString(input, "batchId", errors);

  if (!Array.isArray(input.records)) {
    errors.push("records must be an array");
  } else {
    for (let i = 0; i < input.records.length; i += 1) {
      const prefix = `records[${i}]`;
      const record = input.records[i];
      if (!isPlainObject(record)) {
        errors.push(`${prefix} must be a plain object`);
        continue;
      }
      requireNonEmptyString(record, "recordId", errors, prefix);
      requireSegmentId(record, "sourceNodeId", errors, prefix);
      requireEnum(record, "engine", WORKER_ENGINES, "WorkerEngine", errors, prefix);
      requireEnum(record, "kind", MEMORY_RECORD_KINDS, "MemoryIngestRecord.kind", errors, prefix);
      requireNonEmptyString(record, "content", errors, prefix);
      if (record.sanitized !== true) {
        errors.push(
          `${prefix}.sanitized must be strictly true (unsanitized memory ingest is rejected)`,
        );
      }
      requireTimestamp(record, "createdAt", errors, prefix);
    }
  }

  return toResult<MemoryIngestBatch>(input, errors);
}

/**
 * Validates a skill evolution proposal, enforcing non-empty trace provenance,
 * safe relative target skill paths, and mandatory human merge gating.
 */
export function validateSkillProposal(input: unknown): ValidationResult<SkillProposal> {
  if (!isPlainObject(input)) {
    return { ok: false, errors: ["SkillProposal must be a plain object"] };
  }
  const errors: string[] = [];

  requireNonEmptyString(input, "proposalId", errors);
  requireNonEmptyString(input, "targetSkillPath", errors);

  if (isNonEmptyString(input.targetSkillPath) &&
      !input.targetSkillPath.split("/").every(isSafePathSegment)) {
    errors.push("targetSkillPath must be a safe, normalized relative path");
  }

  requireNonEmptyString(input, "diffSummary", errors);

  const traceIds = requireStringArray(input, "sourceTraceIds", errors, true);
  if (traceIds !== undefined && traceIds.length === 0) {
    errors.push("sourceTraceIds must be a non-empty array");
  }

  if (typeof input.regressionEvalPassed !== "boolean") {
    errors.push("regressionEvalPassed must be a boolean");
  }

  if (input.requiresHumanMerge !== true) {
    errors.push("requiresHumanMerge must be strictly true");
  }

  requireTimestamp(input, "createdAt", errors);
  return toResult<SkillProposal>(input, errors);
}

/**
 * Validates a human approval submission sent to the Control Plane.
 * Enforces that `edit_args` decisions supply a plain-object `editedArgs` payload.
 */
export function validateSubmitApprovalRequest(
  input: unknown,
): ValidationResult<SubmitApprovalRequest> {
  if (!isPlainObject(input)) {
    return { ok: false, errors: ["SubmitApprovalRequest must be a plain object"] };
  }
  const errors: string[] = [];

  requireNonEmptyString(input, "approvalId", errors);
  requireEnum(input, "decision", APPROVAL_DECISIONS, "ApprovalDecision", errors);
  requireNonEmptyString(input, "decidedBy", errors);
  optionalNonEmptyString(input, "reason", errors);
  requireTimestamp(input, "decidedAt", errors);

  if (input.decision === "edit_args") {
    if (!isPlainObject(input.editedArgs)) {
      errors.push("editedArgs must be a plain object when decision is edit_args");
    }
  } else if (input.editedArgs !== undefined) {
    errors.push("editedArgs is only valid for edit_args decisions");
  }

  return toResult<SubmitApprovalRequest>(input, errors);
}

/** Enforce trace identity and metric bounds before persistence or skill evaluation. */
export function validateEvalTrace(input: unknown): ValidationResult<EvalTrace> {
  if (!isPlainObject(input)) {
    return { ok: false, errors: ["EvalTrace must be a plain object"] };
  }
  const errors: string[] = [];
  requireNonEmptyString(input, "traceId", errors);
  requireNonEmptyString(input, "sessionId", errors);
  if (input.taskId !== undefined) requireSegmentId(input, "taskId", errors);
  requireSegmentId(input, "nodeId", errors);
  requireEnum(input, "engine", WORKER_ENGINES, "WorkerEngine", errors);
  requireEnum(input, "routeMode", ROUTE_MODES, "RouteMode", errors);
  requireEnum(input, "outcome", EVAL_OUTCOMES, "EvalTrace.outcome", errors);
  if (!isNonNegativeNumber(input.cacheHitRatio) || input.cacheHitRatio > 1) {
    errors.push("cacheHitRatio must be between 0 and 1");
  }
  for (const field of ["inputTokens", "outputTokens", "cacheReadTokens", "hookBlocks", "humanSteers"]) {
    if (!isNonNegativeInt(input[field])) errors.push(`${field} must be a non-negative safe integer`);
  }
  if (!isNonNegativeNumber(input.costUsd)) errors.push("costUsd must be finite and non-negative");
  requireTimestamp(input, "recordedAt", errors);
  return toResult<EvalTrace>(input, errors);
}

export function isExplicitBroadcastAnchor(value: unknown): value is ExplicitBroadcastAnchor {
  if (types.isProxy(value) || !isPlainObject(value)) return false;
  const ids = Object.getOwnPropertyDescriptor(value, "taskIds")?.value;
  if (types.isProxy(ids) || !Array.isArray(ids) || ids.length < 2 ||
      Object.getPrototypeOf(ids) !== Array.prototype || Object.hasOwn(ids, Symbol.iterator)) return false;
  const seen = new Set<string>();
  for (let i = 0; i < ids.length; i++) {
    const id = Object.getOwnPropertyDescriptor(ids, i)?.value;
    if (typeof id !== "string" || !isValidSegmentId(id) || seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}
