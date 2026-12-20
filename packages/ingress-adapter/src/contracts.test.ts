import assert from "node:assert/strict";
import test from "node:test";
import {
  type InboundMessageAdapter, type TaskControlAction, type UnifiedWakeMessage,
  readOwnDataProperty, readPacketPayload,
  IngressAdaptationError, isPlainRecord, isRawPacketForSource,
  resolveCorrelationId, resolveTimestamp, sanitizeAttachments,
} from "./index.js";

test("adaptation errors preserve the cause and snapshot details", () => {
  const cause = new Error("offline");
  const details = ["delivery failed"];
  const error = new IngressAdaptationError("DOWNSTREAM_FAILED", "failed", {
    source: "command", details, cause,
  });
  details.length = 0;
  assert.equal(error.name, "IngressAdaptationError");
  assert.equal(error.message, "failed");
  assert.equal(error.code, "DOWNSTREAM_FAILED");
  assert.equal(error.source, "command");
  assert.equal(error.cause, cause);
  assert.ok(Object.isFrozen(error.details));
  assert.deepEqual(error.details, ["delivery failed"]);
});

test("plain records accept null prototypes and reject unsafe shapes", () => {
  class Custom {}
  assert.ok(isPlainRecord({}));
  assert.ok(isPlainRecord(Object.create(null)));
  for (const value of [null, 1, [], new Date(), new Custom(), JSON.parse('{"__proto__":{}}')]) {
    assert.equal(isPlainRecord(value), false);
  }
});

function checkTypes(
  command: InboundMessageAdapter<"command">, wake: UnifiedWakeMessage, action: TaskControlAction,
) {
  // @ts-expect-error command adapters cannot handle web prompts
  const web: InboundMessageAdapter<"web_prompt"> = command;
  // @ts-expect-error command adapters cannot emit wakes
  const adapt: typeof command.adapt = () => wake;
  // @ts-expect-error action discriminants are immutable
  action.op = "status";
  return { web, adapt };
}
void checkTypes;

test("routing leaves payload and metadata diagnostics to the adapter", () => {
  for (const payload of [{}, { payload: [] }, { payload: new Date() }]) {
    const packet: unknown = { source: "command", ...payload, receivedAt: -1, correlationId: " " };
    assert.equal(isRawPacketForSource(packet, "web_prompt"), false);
    assert.ok(isRawPacketForSource(packet, "command"));
    const details: string[] = [];
    assert.equal(readPacketPayload(packet, details), undefined);
    assert.equal(resolveTimestamp(packet.receivedAt, undefined, details), undefined);
    assert.equal(resolveCorrelationId(packet, "fallback", details), undefined);
    const error = new IngressAdaptationError("VALIDATION_FAILED", "invalid packet", { details });
    assert.deepEqual(error.details.map(s => s.split(" ")[0]), ["payload", "receivedAt", "correlationId"]);
  }
  const payload = Object.create(null);
  assert.equal(readPacketPayload({ source: "command", payload }, []), payload);
});

test("inherited fields cannot supply packet or attachment values", () => {
  const errors: string[] = [];
  const packet = { source: "command", payload: {} } as const;
  const fields = { source: "command", payload: {}, correlationId: "bad", kind: "file", name: "bad" };
  const previous = Object.getOwnPropertyDescriptors(Object.prototype);
  try {
    for (const [key, value] of Object.entries(fields)) {
      Object.defineProperty(Object.prototype, key, { configurable: true, writable: true, value });
    }
    assert.equal(isRawPacketForSource({}, "command"), false);
    assert.equal(resolveCorrelationId(packet, "fallback", errors), "fallback");
    assert.deepEqual(readOwnDataProperty({}, "payload"), { present: false });
    const file = { kind: "file", uri: "a" };
    assert.deepEqual(sanitizeAttachments([file, { uri: "b" }], errors), [file]);
  } finally {
    for (const key of Object.keys(fields)) {
      Reflect.deleteProperty(Object.prototype, key);
      if (Object.hasOwn(previous, key)) Object.defineProperty(Object.prototype, key, previous[key]!);
    }
  }
  assert.match(errors[0]!, /^attachments\[1\]\.kind/);
});

test("accessors are rejected without executing them", () => {
  const getter = { get(): never { throw new Error("unexpected getter"); } };
  assert.equal(isRawPacketForSource(Object.defineProperty({}, "source", getter), "command"), false);
  const packet: unknown = Object.defineProperties({ source: "command" }, {
    payload: getter, correlationId: getter,
  });
  assert.ok(isRawPacketForSource(packet, "command"));
  const errors: string[] = [];
  assert.equal(readPacketPayload(packet, errors), undefined);
  assert.equal(resolveCorrelationId(packet, "fallback", errors), undefined);
  const item = Object.defineProperties({}, {
    kind: getter, uri: getter, mimeType: getter, name: { set() {} },
  });
  assert.deepEqual(readOwnDataProperty(item, "name"), { present: true, accessor: true });
  const items = Object.defineProperty([item], "1", getter);
  assert.deepEqual(sanitizeAttachments(items, errors), []);
  assert.deepEqual(errors.map(s => s.split(" ")[0]), [
    "payload", "correlationId", "attachments[0].kind", "attachments[0].uri",
    "attachments[0].mimeType", "attachments[0].name", "attachments[1]",
  ]);
});

test("attachments use own indices and collect every invalid field", () => {
  const file = { kind: "file", uri: "a" };
  const items = [file, , { kind: "bad", uri: " ", mimeType: 2, name: null }, file];
  Object.defineProperty(items, "entries", { value() { throw new Error("unexpected entries"); } });
  const errors: string[] = [];
  assert.deepEqual(sanitizeAttachments(items, errors), [file, file]);
  assert.deepEqual(errors.map(s => s.split(" ")[0]).sort(), [
    "attachments[1]", "attachments[2].kind", "attachments[2].mimeType",
    "attachments[2].name", "attachments[2].uri",
  ]);
  const issues: string[] = [];
  assert.deepEqual(sanitizeAttachments(Object.setPrototypeOf([file], null), issues), []);
  assert.equal(issues.length, 1);
});

test("correlation IDs default only when omitted", () => {
  const packet = { source: "command", payload: {} } as const;
  const errors: string[] = [];
  assert.equal(resolveCorrelationId(packet, "fallback", errors), "fallback");
  assert.equal(resolveCorrelationId({ ...packet, correlationId: "abc" }, "fallback", errors), "abc");
  assert.deepEqual(errors, []);
  assert.equal(resolveCorrelationId({ ...packet, correlationId: " " }, "fallback", errors), undefined);
  assert.equal(errors.length, 1);
});

test("attachments retain only contract fields and reject malformed inputs", () => {
  const file = { kind: "file", uri: "file.txt", name: "file", mimeType: "text/plain" };
  const errors: string[] = [];
  assert.deepEqual(sanitizeAttachments([{ ...file, extra: true }], errors), [file]);
  assert.deepEqual(sanitizeAttachments(undefined, errors), []);
  assert.deepEqual(errors, []);
  for (const raw of [file, [new Date()], [{ ...file, kind: "bad" }], [{ ...file, uri: " " }],
    [{ ...file, name: 1 }], [{ ...file, mimeType: "" }]]) {
    const issues: string[] = [];
    assert.deepEqual(sanitizeAttachments(raw, issues), []);
    assert.equal(issues.length, 1);
  }
});

test("timestamps default only when absent and validate both inputs", () => {
  const errors: string[] = [];
  assert.equal(resolveTimestamp(0, 1, errors), 0);
  assert.equal(resolveTimestamp(undefined, 1, errors), 1);
  assert.equal(typeof resolveTimestamp(undefined, undefined, errors), "number");
  assert.deepEqual(errors, []);
  for (const bad of [-1, NaN, Infinity, "1", null]) {
    for (const [primary, fallback] of [[bad, 1], [undefined, bad], [1, bad]]) {
      const issues: string[] = [];
      assert.equal(resolveTimestamp(primary, fallback, issues), undefined);
      assert.equal(issues.length, 1);
    }
  }
});
