import { createDecipheriv, createHash, timingSafeEqual } from "node:crypto";
import type { FeishuBotConfig } from "./config.js";

type SignedBody = {
  headers: Readonly<Record<string, string | string[] | undefined>>;
  rawBody: Buffer;
  nowMs?: number;
  maxSkewSec?: number;
};
export class AuthenticationError extends Error {}
export function nonblank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Invalid object");
  return value as Record<string, unknown>;
}
function digest(value: string) {
  return createHash("sha256").update(value).digest();
}

export function verifyFeishuRequest({ headers, rawBody, encryptKey, nowMs = Date.now(), maxSkewSec = 300 }:
  SignedBody & { encryptKey: string }): boolean {
  const timestamp = headers["x-lark-request-timestamp"], nonce = headers["x-lark-request-nonce"];
  const signature = headers["x-lark-signature"];
  if (typeof timestamp !== "string" || !/^\d+$/.test(timestamp) ||
      !(Math.abs(Math.floor(nowMs / 1000) - Number(timestamp)) <= maxSkewSec) ||
      !nonblank(nonce) || nonce.includes(",") || typeof signature !== "string" || !/^[a-f0-9]{64}$/.test(signature)) return false;
  const hash = createHash("sha256").update(timestamp).update(nonce).update(encryptKey).update(rawBody).digest();
  return timingSafeEqual(hash, Buffer.from(signature, "hex"));
}

function parse(bytes: Buffer): unknown {
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new TypeError("Invalid JSON"); }
}
export function decryptFeishuEnvelope(encrypted: string, encryptKey: string): unknown {
  const bytes = Buffer.from(encrypted, "base64");
  if (bytes.length < 32 || bytes.length % 16 || bytes.toString("base64") !== encrypted) throw new TypeError("Invalid envelope");
  const decipher = createDecipheriv("aes-256-cbc", digest(encryptKey), bytes.subarray(0, 16));
  return parse(Buffer.concat([decipher.update(bytes.subarray(16)), decipher.final()]));
}

export function decodeFeishuWebhookBody(input: SignedBody & {
  config: Pick<FeishuBotConfig, "appId" | "tenantKey" | "verificationToken" | "encryptKey">;
}) {
  const { config, rawBody } = input;
  if (!verifyFeishuRequest({ ...input, encryptKey: config.encryptKey })) throw new AuthenticationError();
  const outer = record(parse(rawBody));
  const encrypted = Object.hasOwn(outer, "encrypt");
  if (!encrypted && outer.type !== "url_verification") throw new AuthenticationError();
  const envelope = encrypted
    ? record(decryptFeishuEnvelope(required(outer.encrypt), config.encryptKey)) : outer;
  const header = record(envelope.header ?? {});
  const token = header.token ?? envelope.token;
  if (!nonblank(token) || !timingSafeEqual(digest(token), digest(config.verificationToken))) throw new AuthenticationError();
  if (envelope.type === "url_verification") return { kind: "challenge", challenge: required(envelope.challenge) } as const;
  if (envelope.schema !== "2.0") throw new TypeError("Invalid schema");
  required(header.event_id);
  if (header.app_id !== config.appId || header.tenant_key !== config.tenantKey) throw new AuthenticationError();
  return { kind: "event", envelope } as const;
}
export function required(value: unknown): string {
  if (!nonblank(value)) throw new TypeError("Missing field");
  return value;
}
