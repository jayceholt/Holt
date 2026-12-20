import type { AttachmentRef, TimestampMs } from "@holt/contracts";
import type { IngressSource, RawIngressPacket } from "./types.js";

export type IngressErrorCode =
  | "INVALID_PACKET"
  | "UNSUPPORTED_SOURCE"
  | "VALIDATION_FAILED"
  | "DUPLICATE_ADAPTER"
  | "DOWNSTREAM_FAILED";

export class IngressAdaptationError extends Error {
  readonly source?: string;
  readonly details: readonly string[];

  constructor(
    readonly code: IngressErrorCode,
    message: string,
    options: ErrorOptions & { source?: string; details?: readonly string[] } = {},
  ) {
    super(message, options);
    this.name = "IngressAdaptationError";
    this.source = options.source;
    this.details = Object.freeze([...(options.details ?? [])]);
  }
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return (proto === Object.prototype || proto === null) && !Object.hasOwn(value, "__proto__");
}

export function isNonEmptyText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function isValidTimestampMs(value: unknown): value is TimestampMs {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function readOwnDataProperty(obj: object, key: PropertyKey):
  | { present: false }
  | { present: true; accessor: true }
  | { present: true; accessor: false; value: unknown } {
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  if (!desc) return { present: false };
  if (!Object.hasOwn(desc, "value")) return { present: true, accessor: true };
  return { present: true, accessor: false, value: desc.value };
}

export function isRawPacketForSource<TSource extends IngressSource>(
  value: unknown,
  source: TSource,
): value is RawIngressPacket<TSource> {
  if (!isPlainRecord(value)) return false;
  const field = readOwnDataProperty(value, "source");
  return field.present && !field.accessor && field.value === source;
}

export function readPacketPayload(
  packet: RawIngressPacket,
  errors: string[],
): Record<string, unknown> | undefined {
  const field = readOwnDataProperty(packet, "payload");
  if (field.present && !field.accessor && isPlainRecord(field.value)) return field.value;
  errors.push("payload must be a plain object stored as an own data property");
  return undefined;
}

export function resolveTimestamp(
  primary: unknown,
  fallback: unknown,
  errors: string[],
  fieldName = "receivedAt",
): TimestampMs | undefined {
  if (primary === undefined && fallback === undefined) return Date.now();
  if ((primary !== undefined && !isValidTimestampMs(primary)) ||
      (fallback !== undefined && !isValidTimestampMs(fallback))) {
    errors.push(fieldName + " must be a finite non-negative number");
    return undefined;
  }
  return primary ?? fallback!;
}

export function resolveCorrelationId(
  packet: RawIngressPacket,
  fallbackId: string,
  errors: string[],
): string | undefined {
  const field = readOwnDataProperty(packet, "correlationId");
  const id = !field.present || (!field.accessor && field.value === undefined)
    ? fallbackId
    : field.accessor ? undefined : field.value;
  if (isNonEmptyText(id)) return id;
  errors.push("correlationId must be a non-empty string");
  return undefined;
}

export function sanitizeAttachments(raw: unknown, errors: string[]): AttachmentRef[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || Object.getPrototypeOf(raw) !== Array.prototype) {
    errors.push("attachments must be an array");
    return [];
  }

  const result: AttachmentRef[] = [];
  for (let index = 0; index < raw.length; index++) {
    const path = "attachments[" + index + "]";
    const item = readOwnDataProperty(raw, String(index));
    if (!item.present || item.accessor || !isPlainRecord(item.value)) {
      errors.push(path + " must be a plain object");
      continue;
    }
    const entry = item.value;
    const before = errors.length;
    function readText(key: keyof AttachmentRef, required = false): string | undefined {
      const field = readOwnDataProperty(entry, key);
      if ((!field.present || (!field.accessor && field.value === undefined)) && !required) return undefined;
      if (field.present && !field.accessor && isNonEmptyText(field.value)) return field.value;
      errors.push(path + "." + key + " must be a non-empty string data property");
      return undefined;
    }

    const kind = readText("kind", true);
    const uri = readText("uri", true);
    const mimeType = readText("mimeType");
    const name = readText("name");
    if (kind !== "url" && kind !== "image" && kind !== "file" && kind !== "audio_transcript") {
      if (kind !== undefined) errors.push(path + ".kind is invalid");
      continue;
    }
    if (uri === undefined || errors.length !== before) continue;
    result.push({
      kind, uri,
      ...(mimeType === undefined ? {} : { mimeType }),
      ...(name === undefined ? {} : { name }),
    });
  }
  return result;
}
