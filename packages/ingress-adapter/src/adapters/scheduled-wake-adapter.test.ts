import assert from "node:assert/strict";
import test from "node:test";
import { validateInboundEnvelope } from "@holt/contracts";
import { IngressAdaptationError } from "../errors.js";
import type { RawIngressPacket } from "../types.js";
import { ScheduledWakeAdapter } from "./scheduled-wake-adapter.js";

const adapter = new ScheduledWakeAdapter();
const source = "scheduled_wake" as const;
const payload = Object.freeze({
  wakeId: " wake ", triggerId: "daily", eventSummary: "  Update\n", suggestedGoal: "\tReview ", createdAt: 10,
});
const packet = Object.freeze({ source, payload });

function reject(input: unknown, detail?: string, code = "VALIDATION_FAILED") {
  assert.throws(() => adapter.adapt(input as RawIngressPacket<typeof source>), (error: unknown) => {
    assert.ok(error instanceof IngressAdaptationError);
    assert.equal(error.code, code);
    assert.equal(error.source, source);
    assert.equal(error.message, code === "INVALID_PACKET" ? "Expected a scheduled_wake packet" : "Invalid scheduled_wake");
    if (detail) assert.ok(error.details.some(entry => entry.includes(detail)), error.details.join(", "));
    assert.equal(new Set(error.details).size, error.details.length);
    return true;
  });
}

test("defaults routing and metadata, trims only summary and goal, and freezes the entire result", () => {
  assert.ok(adapter.supports(packet));
  const result = adapter.adapt(packet);
  const { wake, envelope } = result;
  assert.deepEqual({ ...result }, {
    category: source, source, correlationId: payload.wakeId, receivedAt: 10, wake, envelope,
  });
  assert.deepEqual({ ...wake }, { ...payload, eventSummary: "Update", suggestedGoal: "Review" });
  assert.deepEqual({ ...envelope }, {
    messageId: payload.wakeId, channel: "cli", senderId: "system:trigger", conversationKey: "trigger:daily",
    text: "[trigger:daily] Update\nGoal: Review", attachments: [], anchor: Object.create(null), receivedAt: 10,
  });
  assert.equal(validateInboundEnvelope(envelope).ok, true);
  for (const record of [result, wake, envelope, envelope.anchor]) {
    assert.ok(Object.isFrozen(record));
    assert.equal(Object.getPrototypeOf(record), null);
  }
  assert.ok(Object.isFrozen(envelope.attachments));
});

test("honors explicit routing and packet metadata without changing inputs", () => {
  for (const channel of ["feishu", "telegram", "web_client", "cli"]) {
    const input = { source, payload: { ...payload, channel, senderId: "bot", conversationKey: "room" },
      receivedAt: channel === "feishu" ? 12 : 10, correlationId: "corr" };
    const before = structuredClone(input);
    const result = adapter.adapt(input);
    assert.equal(result.envelope.channel, channel);
    assert.equal(result.envelope.senderId, "bot");
    assert.equal(result.envelope.conversationKey, "room");
    assert.equal(result.receivedAt, input.receivedAt);
    assert.equal(result.envelope.receivedAt, input.receivedAt);
    assert.equal(result.wake.createdAt, 10);
    assert.equal(result.correlationId, "corr");
    assert.deepEqual(input, before);
    assert.ok(!Object.isFrozen(input) && !Object.isFrozen(input.payload));
  }
});

test("checks source independently and requires a plain own payload", () => {
  for (const input of [null, {}, { source: "command", payload }, Object.create(packet)]) {
    assert.equal(adapter.supports(input), false);
    reject(input, undefined, "INVALID_PACKET");
  }
  reject({ source }, "payload");
  for (const value of [null, [], Object.create(payload), { ...payload, ["__proto__"]: {} }]) {
    reject({ source, payload: value }, "payload");
  }
});

test("rejects invalid fields and impossible timestamps", () => {
  reject({ ...packet, receivedAt: 9 }, "receivedAt cannot precede createdAt");
  for (const triggerId of ["../etc", "CON", "NUL", "two words", "", 1]) {
    reject({ source, payload: { ...payload, triggerId } }, "triggerId");
  }
  for (const key of ["wakeId", "eventSummary", "suggestedGoal", "senderId", "conversationKey", "channel"]) {
    for (const value of [" ", null, undefined, 1]) reject({ source, payload: { ...payload, [key]: value } }, key);
  }
  reject({ source, payload: { ...payload, channel: "Feishu" } }, "channel");
  for (const value of [-1, NaN, Infinity, null, undefined, "10"]) {
    reject({ source, payload: { ...payload, createdAt: value } }, "createdAt");
    reject({ ...packet, receivedAt: value }, "receivedAt");
  }
  for (const correlationId of [" ", null, undefined, 1]) reject({ ...packet, correlationId }, "correlationId");
});

test("missing wakeId produces no secondary correlationId error", () => {
  const { wakeId, ...rest } = payload;
  assert.throws(() => adapter.adapt({ source, payload: rest }), (error: unknown) =>
    error instanceof IngressAdaptationError && error.details.length === 1 && error.details[0]!.includes("wakeId"));
});

test("rejects even hidden and symbolic extra fields", () => {
  for (const key of ["receivedAt", "attachments", "anchor", "envelope", "text", "extra", Symbol("wakeId")]) {
    const value = Object.defineProperty({ ...payload }, key, { value: undefined });
    reject({ source, payload: value }, "Unexpected payload field: " + String(key));
  }
});

test("never evaluates getters on packet or payload", () => {
  let calls = 0;
  const trap = { get() { calls++; throw new Error("getter invoked"); } };
  for (const key of ["source", "payload", "receivedAt", "correlationId"]) {
    const input = Object.defineProperty({ ...packet }, key, trap);
    if (key === "source") {
      assert.equal(adapter.supports(input), false);
      reject(input, undefined, "INVALID_PACKET");
    } else reject(input, key);
  }
  for (const key of [...Object.keys(payload), "channel", "senderId", "conversationKey", "extra"]) {
    reject({ source, payload: Object.defineProperty({ ...payload }, key, trap) }, key);
  }
  assert.equal(calls, 0);
});
