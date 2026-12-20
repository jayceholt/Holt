import assert from "node:assert/strict";
import { test } from "node:test";
import { IngressAdaptationError, isValidTimestampMs } from "../errors.js";
import type { RawIngressPacket } from "../types.js";
import { CommandAdapter } from "./command-adapter.js";

const { adapt, supports } = new CommandAdapter();
const common = { channel: "cli", senderId: " sender ", conversationKey: " key " };
const base = { ...common, op: "status", commandId: " id " };
const taskId = "task-1";
const steer = { op: "steer", taskId, text: "  next\n" };
const reassign = { op: "reassign", taskId };
const packet = (fields: object = {}) => ({ source: "command" as const, payload: { ...base, ...fields } });

function reject(input: unknown, code = "VALIDATION_FAILED") {
  assert.throws(() => adapt(input as RawIngressPacket<"command">), (error: unknown) => {
    assert.ok(error instanceof IngressAdaptationError);
    assert.equal(error.code, code);
    assert.equal(error.source, "command");
    assert.equal(error.message, code === "INVALID_PACKET" ? "Expected a command packet" : "Invalid command");
    if (code === "VALIDATION_FAILED") assert.ok(error.details.length);
    assert.deepEqual(error.details, [...new Set(error.details)]);
    return true;
  });
}

const cases: [object, object][] = [
  [steer, { ...steer, text: "next", mode: "steer" }],
  [{ ...steer, mode: "followup" }, { ...steer, text: "next", mode: "followup" }],
  [{ ...reassign, engine: "codex", note: "  done " }, { ...reassign, engine: "codex", note: "done" }],
  [{ ...reassign, note: " go " }, { ...reassign, note: "go" }],
];
for (const action of [
  { op: "stop", taskId }, reassign, { ...reassign, engine: "agy" }, { op: "archive", taskId },
  { op: "new_session" }, { op: "new_session", engine: "pi" }, { op: "status" }, { op: "status", taskId },
]) cases.push([action, action]);

for (const [input, expected] of cases) {
  test("normalizes " + JSON.stringify(input), () => {
    const raw = Object.freeze(packet(input));
    Object.freeze(raw.payload);
    const before = structuredClone(raw);
    assert.ok(supports(raw));
    const result = adapt(raw);
    assert.deepEqual(raw, before);
    for (const record of [result, result.command]) {
      assert.equal(Object.getPrototypeOf(record), null);
      assert.ok(Object.isFrozen(record));
    }
    assert.deepEqual({ ...result, command: { ...result.command } }, {
      category: "command", source: "command", correlationId: " id ", ...common,
      receivedAt: result.receivedAt, command: expected,
    });
    assert.ok(isValidTimestampMs(result.receivedAt));
  });
}

test("prefers packet identity and payload time, preserving identifiers", () => {
  for (const channel of ["web_client", "feishu", "telegram", "cli"]) {
    const result = adapt({
      ...packet({ channel, sessionId: " session ", receivedAt: 0 }), correlationId: " retry ", receivedAt: 42,
    });
    assert.equal(result.channel, channel);
    assert.equal(result.sessionId, " session ");
    assert.equal(result.correlationId, " retry ");
    assert.equal(result.receivedAt, 0);
  }
  const raw = { source: "command" as const, payload: { ...common, op: "status" } };
  reject(raw);
  assert.equal(adapt({ ...raw, correlationId: "only", receivedAt: 42 }).receivedAt, 42);
  const start = Date.now();
  const time = adapt(packet()).receivedAt;
  assert.ok(time >= start && time <= Date.now());
});

test("validates both copies even when shadowed", () => {
  for (const value of [undefined, null, " ", 12]) {
    reject({ ...packet(), correlationId: value });
    reject({ ...packet({ commandId: value }), correlationId: "valid" });
  }
  for (const value of [undefined, null, -1, NaN, Infinity, "123"]) {
    reject({ ...packet({ receivedAt: 1 }), receivedAt: value });
    reject({ ...packet({ receivedAt: value }), receivedAt: 1 });
  }
});

test("rejects incompatible, hidden, unknown and symbol fields", () => {
  for (const fields of [
    { op: "stop", taskId, text: "x" }, { op: "new_session", taskId },
    { op: "archive", taskId, engine: "pi" }, { other: true }, { [Symbol("op")]: 1 },
    { constructor: "bad" }, { ["__proto__"]: {} },
  ]) reject(packet(fields));
  reject({ ...packet(), payload: Object.defineProperty({ ...base }, "extra", { value: 1 }) });
});

test("rejects missing or malformed fields", () => {
  for (const key of ["senderId", "conversationKey", "channel", "op"]) {
    const payload: Record<string, unknown> = { ...base };
    delete payload[key];
    reject({ ...packet(), payload });
    reject(packet({ [key]: " " }));
  }
  for (const fields of [
    { op: "constructor" }, { channel: "CLI" }, { op: "steer", taskId }, { ...steer, text: " " },
    { ...steer, mode: "later" }, { ...reassign, note: " " }, { ...reassign, engine: "other" },
    { sessionId: " " }, { op: "stop" }, { op: "archive" }, { op: "reassign" }, { op: "steer", text: "x" },
  ]) reject(packet(fields));
  for (const value of ["../x", "CON", "", undefined, null]) {
    for (const action of [steer, reassign, { op: "stop" }, { op: "archive" }, { op: "status" }]) {
      reject(packet({ ...action, taskId: value }));
    }
  }
  for (const value of [undefined, null]) {
    for (const fields of [
      { sessionId: value }, { ...steer, mode: value }, { ...reassign, note: value },
      { ...reassign, engine: value }, { op: "new_session", engine: value },
    ]) reject(packet(fields));
  }
});

test("checks source independently and rejects inherited fields", () => {
  for (const raw of [null, {}, { ...packet(), source: "web_prompt" }, Object.create(packet())]) {
    assert.equal(supports(raw), false);
    reject(raw, "INVALID_PACKET");
  }
  for (const payload of [null, [], Object.create(base), Object.assign(Object.create({ taskId }), base)]) {
    reject({ source: "command", payload });
  }
  assert.equal(adapt({ source: "command", payload: Object.assign(Object.create(null), base) }).command.op, "status");
});

test("never evaluates accessors", () => {
  let calls = 0;
  const trap = { get() { calls++; throw new Error("getter"); } };
  for (const key of ["source", "payload", "receivedAt", "correlationId"]) {
    const raw = Object.defineProperty(packet({ receivedAt: 1 }), key, trap);
    assert.equal(supports(raw), key !== "source");
    reject(raw, key === "source" ? "INVALID_PACKET" : "VALIDATION_FAILED");
  }
  for (const key of [...Object.keys(base), "sessionId", "receivedAt", "taskId", "text", "mode", "engine", "note"]) {
    const raw = packet(["engine", "note"].includes(key) ? reassign : steer);
    Object.defineProperty(raw.payload, key, trap);
    reject({ ...raw, correlationId: "valid", receivedAt: 1 });
  }
  assert.equal(calls, 0);
});
