import { types } from "node:util";
import { WebPromptAdapter } from "./adapters/web-prompt-adapter.js";
import { FeishuPromptAdapter } from "./adapters/feishu-prompt-adapter.js";
import { CommandAdapter } from "./adapters/command-adapter.js";
import { ScheduledWakeAdapter } from "./adapters/scheduled-wake-adapter.js";
import { isValidSegmentId, validateInboundEnvelope } from "@holt/contracts";
import { frozenRecord, readField, readOptionalStringField, readRequiredStringField } from "./adapters/prompt-anchors.js";
import {
  IngressAdaptationError, isNonEmptyText, isPlainRecord, isValidTimestampMs, readOwnDataProperty,
} from "./errors.js";
import type {
  AnyInboundMessageAdapter, DownstreamIngressPort, InboundMessageAdapter, IngressCategory,
  IngressForwardResult, IngressSource, MessageIngressPort, UnifiedIngressMessage,
} from "./types.js";

const SOURCE_TO_CATEGORY: Record<IngressSource, IngressCategory> = {
  web_prompt: "prompt", feishu_prompt: "prompt", command: "command", scheduled_wake: "scheduled_wake",
};
const VALID_SOURCES = new Set(Object.keys(SOURCE_TO_CATEGORY));

function isIngressAdaptationError(value: unknown): value is IngressAdaptationError {
  try {
    return value instanceof IngressAdaptationError;
  } catch {
    return false;
  }
}

function swallowIfPromise(value: unknown): void {
  try {
    if (types.isPromise(value)) Promise.prototype.catch.call(value, () => {});
  } catch {
    // A hostile proxy must not mask the validation error.
  }
}

function validId(value: unknown): boolean {
  return isNonEmptyText(value) && isValidSegmentId(value);
}

function validateCommand(message: object, errors: string[]) {
  const channel = readField(message, "channel", errors);
  if (channel !== "web_client" && channel !== "feishu" && channel !== "telegram" && channel !== "cli") {
    errors.push("Invalid channel");
  }
  readRequiredStringField(message, "senderId", errors);
  readRequiredStringField(message, "conversationKey", errors);
  readOptionalStringField(message, "sessionId", errors);
  const command = readField(message, "command", errors);
  if (!isPlainRecord(command)) {
    errors.push("Invalid command");
    return;
  }
  const op = readField(command, "op", errors);
  if (op !== "new_session") {
    const id = readField(command, "taskId", errors);
    if (!(op === "status" && id === undefined) && !validId(id)) errors.push("Invalid taskId");
  }
  switch (op) {
    case "steer": {
      const mode = readField(command, "mode", errors);
      if (mode !== "steer" && mode !== "followup") errors.push("Invalid mode");
      if (!isNonEmptyText(readField(command, "text", errors))) errors.push("Invalid text");
      break;
    }
    case "reassign":
    case "new_session": {
      if (op === "reassign") readOptionalStringField(command, "note", errors);
      const engine = readField(command, "engine", errors);
      if (engine !== undefined && engine !== "pi" && engine !== "codex" && engine !== "agy") {
        errors.push("Invalid engine");
      }
      break;
    }
    case "stop":
    case "archive":
    case "status":
      break;
    default:
      errors.push("Invalid command op");
  }
}

function validateOutput(message: unknown, source: IngressSource, errors: string[]) {
  if (!isPlainRecord(message) || typeof readField(message, "then", errors) === "function") {
    errors.push("Expected a synchronous message record");
    return;
  }
  if (readField(message, "source", errors) !== source) errors.push("Unexpected source");
  if (readField(message, "category", errors) !== SOURCE_TO_CATEGORY[source]) errors.push("Unexpected category");
  readRequiredStringField(message, "correlationId", errors);
  const receivedAt = readField(message, "receivedAt", errors);
  if (!isValidTimestampMs(receivedAt)) errors.push("Invalid receivedAt");
  if (source === "command") return validateCommand(message, errors);

  const envelope = readField(message, "envelope", errors);
  if (!isPlainRecord(envelope) || !validateInboundEnvelope(envelope).ok) {
    errors.push("Invalid envelope");
  } else {
    if (readField(envelope, "receivedAt", errors) !== receivedAt) errors.push("Envelope timestamp mismatch");
    if (source !== "scheduled_wake" &&
        readField(envelope, "channel", errors) !== (source === "web_prompt" ? "web_client" : "feishu")) {
      errors.push("Envelope channel mismatch");
    }
  }
  if (source === "scheduled_wake") {
    const wake = readField(message, "wake", errors);
    if (!isPlainRecord(wake)) {
      errors.push("Invalid wake");
      return;
    }
    for (const key of ["wakeId", "eventSummary", "suggestedGoal"]) readRequiredStringField(wake, key, errors);
    if (!validId(readField(wake, "triggerId", errors))) errors.push("Invalid triggerId");
    const createdAt = readField(wake, "createdAt", errors);
    if (!isValidTimestampMs(createdAt) || (isValidTimestampMs(receivedAt) && createdAt > receivedAt)) {
      errors.push("Invalid createdAt");
    }
  }
}

export interface MessageAdaptationGatewayOptions<TResult = void> {
  readonly downstream: DownstreamIngressPort<TResult>;
  readonly adapters?: readonly AnyInboundMessageAdapter[];
}

export class MessageAdaptationGateway<TResult = void> implements MessageIngressPort<TResult> {
  private readonly adapters = new Map<IngressSource, AnyInboundMessageAdapter>();
  private readonly downstream: DownstreamIngressPort<TResult>;

  constructor(options: MessageAdaptationGatewayOptions<TResult>) {
    let downstream: DownstreamIngressPort<TResult> | false;
    let deliver: unknown;
    let adapters: readonly AnyInboundMessageAdapter[] | undefined;
    try {
      downstream = options && typeof options === "object" && options.downstream;
      deliver = downstream && (typeof downstream === "object" || typeof downstream === "function")
        ? downstream.deliver : undefined;
      adapters = options && typeof options === "object" ? options.adapters : undefined;
    } catch (cause) {
      throw new IngressAdaptationError("VALIDATION_FAILED", "Invalid gateway configuration", { cause });
    }
    if (!downstream || typeof deliver !== "function") {
      throw new IngressAdaptationError("VALIDATION_FAILED", "Invalid gateway downstream port");
    }
    this.downstream = downstream;
    if (adapters !== undefined) {
      if (!Array.isArray(adapters) || Object.getPrototypeOf(adapters) !== Array.prototype) {
        throw new IngressAdaptationError("VALIDATION_FAILED", "Invalid gateway adapters");
      }
      for (const adapter of adapters) this.register(adapter);
    }
  }

  register(adapter: AnyInboundMessageAdapter): void {
    let source: IngressSource;
    let supports: unknown;
    let adapt: unknown;
    try {
      source = adapter?.source;
      supports = adapter && typeof adapter === "object" ? adapter.supports : undefined;
      adapt = adapter && typeof adapter === "object" ? adapter.adapt : undefined;
    } catch (cause) {
      throw new IngressAdaptationError("VALIDATION_FAILED", "Invalid message adapter", { cause });
    }
    if (!adapter || typeof adapter !== "object" || !VALID_SOURCES.has(source) ||
        typeof supports !== "function" || typeof adapt !== "function") {
      throw new IngressAdaptationError("VALIDATION_FAILED", "Invalid message adapter");
    }
    if (this.adapters.has(source)) {
      throw new IngressAdaptationError("DUPLICATE_ADAPTER", "Adapter already registered for source", { source });
    }
    this.adapters.set(source, adapter);
  }

  hasAdapter(source: IngressSource): boolean {
    return this.adapters.has(source);
  }

  listSources(): readonly IngressSource[] {
    return Object.freeze([...this.adapters.keys()]);
  }

  async ingest(packet: unknown): Promise<IngressForwardResult<TResult>> {
    if (!isPlainRecord(packet)) {
      throw new IngressAdaptationError("INVALID_PACKET", "Ingress packet must be a plain object");
    }
    const field = readOwnDataProperty(packet, "source");
    if (!field.present || field.accessor || !isNonEmptyText(field.value)) {
      throw new IngressAdaptationError("INVALID_PACKET", "Ingress packet source must be a non-empty string data property");
    }
    const source = field.value as IngressSource;
    const adapter = VALID_SOURCES.has(source) && this.adapters.get(source);
    if (!adapter) {
      throw new IngressAdaptationError("UNSUPPORTED_SOURCE", "No adapter registered for ingress source", { source });
    }
    // Keep the type guard and normalization on the same source-specific adapter.
    const selected = adapter as InboundMessageAdapter;
    let message: UnifiedIngressMessage;
    let failure = "Adapter supports check failed";
    try {
      const supported = selected.supports(packet);
      if (supported !== true) {
        swallowIfPromise(supported);
        throw new IngressAdaptationError("INVALID_PACKET", "Adapter rejected packet", { source });
      }
      failure = "Adapter failed to normalize packet";
      message = selected.adapt(packet);
    } catch (cause) {
      if (isIngressAdaptationError(cause)) throw cause;
      throw new IngressAdaptationError("VALIDATION_FAILED", failure, { source, cause });
    }
    const details: string[] = [];
    try {
      if (adapter.source !== source) details.push("Registered source changed");
      validateOutput(message, source, details);
    } catch {
      details.push("Unable to inspect message");
    }
    if (details.length) {
      swallowIfPromise(message);
      throw new IngressAdaptationError("VALIDATION_FAILED", "Adapter produced an invalid unified message", { source, details });
    }

    let downstreamResult: TResult;
    try {
      downstreamResult = await this.downstream.deliver(message);
    } catch (cause) {
      throw new IngressAdaptationError("DOWNSTREAM_FAILED", "Downstream delivery failed", { source, cause });
    }
    return frozenRecord<IngressForwardResult<TResult>>({ message, downstreamResult });
  }
}

export function createDefaultMessageAdaptationGateway<TResult = void>(
  downstream: DownstreamIngressPort<TResult>,
): MessageAdaptationGateway<TResult> {
  return new MessageAdaptationGateway({
    downstream,
    adapters: [
      new WebPromptAdapter(),
      new FeishuPromptAdapter(),
      new CommandAdapter(),
      new ScheduledWakeAdapter(),
    ],
  });
}
