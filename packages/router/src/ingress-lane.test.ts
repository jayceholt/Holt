import assert from "node:assert/strict";
import test from "node:test";
import type { UnifiedIngressMessage } from "@holt/ingress-adapter";
import { deriveIngressRoutingMeta, encodeLaneSegment, snapshotIngressMessage } from "./ingress-lane.js";

const invalid = { code: "INVALID_MESSAGE" };
const base = { correlationId: "id", receivedAt: 0 };
function prompt(channel = "web_client", key = "k", anchor: object = {}) {
  return {
    ...base, category: "prompt", source: "web_prompt",
    envelope: { channel, conversationKey: key, messageId: key, anchor },
  };
}
function command(command: object) {
  return { ...base, category: "command", source: "command", channel: "web_client", conversationKey: "k", command };
}
function route(value: unknown) {
  return deriveIngressRoutingMeta(value as UnifiedIngressMessage);
}

test("segments preserve whitespace and encoded delimiters without collisions", () => {
  const a = route(prompt("a:b", "c"));
  const b = route(prompt("a", "b:c"));
  assert.notEqual(a.laneKey, b.laneKey);
  assert.notEqual(a.sourceEventId, b.sourceEventId);
  assert.equal(a.sourceEventId, "prompt:a%3Ab:c");
  assert.equal(encodeLaneSegment(" %3A ", "key"), "%20%253A%20");
  for (const bad of ["", " ", "\0", "\ud800", "\udfff"]) {
    assert.throws(() => encodeLaneSegment(bad, "key"), invalid);
  }
});

test("prompt anchors select cards only for valid explicit task IDs", () => {
  const meta = route(prompt("web_client", "k", { explicitTaskId: "t" }));
  assert.ok(Object.isFrozen(meta));
  assert.deepEqual(meta, { sourceEventId: "prompt:web_client:k", laneKey: "card:t", priority: "fast" });
  for (const explicitTaskId of [undefined, 42, "../t", ""]) {
    assert.deepEqual(route(prompt("web_client", "k", { explicitTaskId })), {
      sourceEventId: "prompt:web_client:k", laneKey: "session:web_client:k", priority: "normal",
    });
  }
});

test("commands require correct scope and always use fast capacity", () => {
  for (const op of ["steer", "stop", "archive", "reassign"]) {
    assert.throws(() => route(command({ op })), invalid);
    assert.deepEqual(route(command({ op, taskId: "t" })), {
      sourceEventId: "command:web_client:id", laneKey: "card:t", priority: "fast",
    });
  }
  for (const op of ["status", "new_session"]) {
    assert.deepEqual(route(command({ op })), {
      sourceEventId: "command:web_client:id", laneKey: "session:web_client:k", priority: "fast",
    });
    for (const taskId of ["", null, 1, "bad/id"]) {
      assert.throws(() => route(command({ op, taskId })), invalid);
    }
  }
  assert.throws(() => route(command({ op: "other", taskId: "t" })), invalid);
});

test("wake routes by trigger and deduplicates by wake ID", () => {
  const wake = { category: "scheduled_wake", wake: { triggerId: "t", wakeId: "w" } };
  assert.deepEqual(route(wake), { sourceEventId: "wake:w", laneKey: "schedule:t", priority: "normal" });
  assert.throws(() => route({ ...wake, wake: { triggerId: "t" } }), invalid);
});

test("snapshots and routing reject hostile fields without invoking traps or getters", () => {
  let calls = 0;
  const trap = () => { calls++; throw new Error("trap"); };
  const proxy = new Proxy({}, { getPrototypeOf: trap, ownKeys: trap, getOwnPropertyDescriptor: trap });
  const getter = Object.defineProperty({}, "explicitTaskId", { get: trap, enumerable: true });
  for (const value of [proxy, prompt("a", "b", proxy), prompt("a", "b", getter),
    command({ op: "status", ["__proto__"]: {} }), command(Object.create({ op: "status" }))]) {
    assert.throws(() => route(value), invalid);
    assert.throws(() => snapshotIngressMessage(value), invalid);
  }
  assert.throws(() => snapshotIngressMessage({ ...prompt(), data: [[proxy]] }), invalid);
  assert.equal(calls, 0);
});

test("snapshots detach, freeze and round-trip dense JSON trees", () => {
  const data = [{ x: 1 }];
  const copy = snapshotIngressMessage({ ...prompt(), data }) as unknown as { data: typeof data };
  data[0]!.x++;
  assert.equal(copy.data[0]!.x, 1);
  assert.equal(Object.getPrototypeOf(copy.data[0]), null);
  assert.ok([copy, copy.data, copy.data[0]].every(Object.isFrozen));
  assert.equal(Object.getOwnPropertyDescriptor(copy.data, "toJSON")?.enumerable, false);
  assert.deepEqual(snapshotIngressMessage(copy), copy);
});

test("invalid entry metadata, cycles, sparse arrays and non-JSON values are rejected", () => {
  const cycle: unknown[] = [];
  cycle.push(cycle);
  for (const data of [cycle, Array(2), Object.assign([1], { extra: 1 }), new Date(), undefined,
    Infinity, NaN, 1n, Symbol(), () => 0, { toJSON: 1 }, { [Symbol()]: 0 }]) {
    assert.throws(() => snapshotIngressMessage({ ...prompt(), data }), invalid);
  }
  for (const patch of [{ category: "other" }, { source: "command" }, { correlationId: " " },
    { receivedAt: -1 }, { receivedAt: 0.2 }, { receivedAt: 2 ** 53 }]) {
    assert.throws(() => snapshotIngressMessage({ ...prompt(), ...patch }), invalid);
  }
});

test("snapshot budgets count nodes, depth and exact escaped JSON characters", () => {
  const entry = { ...base, category: "command", source: "command" };
  const check = (data: unknown) => snapshotIngressMessage({ ...entry, data });
  check(Array(4090).fill(false));
  assert.throws(() => check(Array(4091).fill(null)), invalid);
  let deep: unknown = null;
  for (let i = 0; i < 31; i++) deep = [deep];
  check(deep);
  assert.throws(() => check([deep]), invalid);
  const mixed = { '"': [true, false, null, -0.25, "\n"] };
  const space = 1_048_576 - JSON.stringify({ ...entry, data: [mixed, ""] }).length;
  const full = "\n".repeat(Math.floor(space / 2)) + "x".repeat(space % 2);
  check([mixed, full]);
  assert.throws(() => check([mixed, full + "x"]), invalid);
});

test("explicit cards use fast lanes and invalid anchors never fall back to sessions", () => {
  assert.deepEqual(route(prompt("cli", "k", { cardId: "c" })), {
    sourceEventId: "prompt:cli:k", laneKey: "card:c", priority: "fast",
  });
  assert.deepEqual(route(prompt("cli")), {
    sourceEventId: "prompt:cli:k", laneKey: "session:cli:k", priority: "normal",
  });
  for (const anchor of [
    { cardId: "../c" }, { cardId: null }, { cardId: "c", explicitTaskId: "c" },
    { cardId: "c", explicitBroadcast: { taskIds: ["a", "b"] } },
  ]) assert.throws(() => route(prompt("cli", "k", anchor)), invalid);
});

test("all card commands use the source or selected card, never the target", () => {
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
  for (const raw of commands) {
    assert.deepEqual(route(command(raw)), {
      sourceEventId: "command:web_client:id", laneKey: "card:c", priority: "fast",
    });
    assert.throws(() => route(command({ ...raw, extra: true })), invalid);
  }
  assert.throws(() => route(command({ op: "stop", cardId: "c" })), invalid);
});

test("snapshot and routing do not invoke card or command traps", () => {
  let calls = 0;
  const trap = (): never => { calls++; throw new Error(); };
  const proxy = new Proxy({}, { getPrototypeOf: trap });
  const accessor = { get cardId() { return trap(); } };
  for (const raw of [
    prompt("cli", "k", accessor), prompt("cli", "k", { cardId: proxy }),
    command(accessor), command(proxy), { ...command({}), get command() { return trap(); } },
    command({ op: "status", cardId: proxy }),
  ]) {
    assert.throws(() => route(raw), invalid);
    assert.throws(() => snapshotIngressMessage(raw), invalid);
  }
  assert.equal(calls, 0);
});

test("explicitCardId and its alias share a fast lane and reject ambiguous replay", () => {
  for (const anchor of [{ explicitCardId: "a" }, { explicitCardId: "a", cardId: "a" }, { cardId: "a" }]) {
    assert.deepEqual(route(prompt("web_client", "m", anchor)),
      { laneKey: "card:a", priority: "fast", sourceEventId: "prompt:web_client:m" });
  }
  for (const other of [{ cardId: "b" }, { explicitTaskId: "a" }, { explicitBroadcast: { taskIds: ["a", "b"] } },
    { explicitCardId: null }, { explicitCardId: "CON" }, { explicitCardId: "a." }, { explicitCardId: "a/b" }]) {
    assert.throws(() => route(snapshotIngressMessage(prompt("web_client", "m", { explicitCardId: "a", ...other }))), invalid);
  }
});
