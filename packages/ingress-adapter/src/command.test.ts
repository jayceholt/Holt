import assert from "node:assert/strict";
import test from "node:test";
import { adaptCardCommandPacket, IngressAdaptationError, normalizeCardCommand } from "./index.js";

const baseCard = { cardId: "c", expectedRevision: 0 };
const message = { ...baseCard, originSeq: 1, expectedMessageRevision: 1 };
const target = { cardId: "other", revision: 0 };
const commands = [
  { op: "stop", ...baseCard, expectedAttemptId: "a" },
  { op: "withdraw_msg", ...message },
  { op: "reroute_msg", ...message, target },
  { op: "new_attempt", ...baseCard, reason: "retry", engine: "agy" },
  { op: "reassign", ...baseCard, nodeId: "n", engine: "codex" },
  { op: "archive", ...baseCard },
  { op: "status", cardId: "c" },
  { op: "pick_candidate", cardId: "c", promptSeq: 1 },
  { op: "merge_cards", ...baseCard, target, reopenTarget: false },
];

const payload = {
  channel: "cli", senderId: "u", conversationKey: "k", sessionId: "s", commandId: "id",
  command: { op: "status", cardId: "c" }, receivedAt: 1,
};
const packet = { source: "command", payload };

test("command packets normalize all operations and prefer packet metadata", () => {
  for (const command of commands) {
    assert.deepEqual(structuredClone(normalizeCardCommand(command)), command);
    const result = adaptCardCommandPacket({ ...packet, payload: { ...payload, command } });
    assert.deepEqual(structuredClone(result.command), command);
    assert.ok(Object.isFrozen(result) && Object.isFrozen(result.command));
    assert.equal(result.correlationId, "id");
    assert.equal(result.receivedAt, 1);
    assert.equal(result.sessionId, "s");
  }
  const result = adaptCardCommandPacket({ ...packet, receivedAt: 2, correlationId: "packet" });
  assert.equal(result.receivedAt, 2);
  assert.equal(result.correlationId, "packet");
});

test("command packets reject invalid metadata and hostile fields without side effects", () => {
  let calls = 0;
  const trap = (): never => { calls++; throw new Error(); };
  const proxy = new Proxy(payload, { getPrototypeOf: trap });
  for (const raw of [
    proxy, { ...packet, payload: proxy }, { ...packet, get payload() { return trap(); } },
    { ...packet, extra: true }, { ...packet, source: "web_prompt" },
    { ...packet, payload: { ...payload, get senderId() { return trap(); } } },
    ...[{ channel: "web" }, { senderId: " " }, { conversationKey: "\0" }, { sessionId: 1 },
      { commandId: "" }, { receivedAt: -1 }, { extra: true }, { command: proxy },
      { command: { ...payload.command, taskId: "t" } }].map(patch => ({ ...packet, payload: { ...payload, ...patch } })),
  ]) assert.throws(() => adaptCardCommandPacket(raw), IngressAdaptationError);
  assert.throws(() => normalizeCardCommand(proxy), { code: "VALIDATION_FAILED", source: "command" });
  assert.equal(calls, 0);
});

test("command messages never inherit a session", () => {
  const { sessionId, ...withoutSession } = payload;
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, "sessionId");
  for (const desc of [{ value: "evil" }, { get() { throw new Error("inherited session"); } }]) {
    try {
      Object.defineProperty(Object.prototype, "sessionId", { configurable: true, ...desc });
      const msg = adaptCardCommandPacket({ ...packet, payload: withoutSession });
      assert.equal(Object.getPrototypeOf(msg), null);
      assert.equal(msg.sessionId, undefined);
      assert.ok(!Object.hasOwn(msg, "sessionId"));
      assert.ok(!JSON.stringify(msg).includes("sessionId"));
    } finally {
      if (previous) Object.defineProperty(Object.prototype, "sessionId", previous);
      else Reflect.deleteProperty(Object.prototype, "sessionId");
    }
  }
});
