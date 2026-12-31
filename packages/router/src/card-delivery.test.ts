import assert from "node:assert/strict";
import test from "node:test";
import { resolveFastPathRoute, validateInboundEnvelope, type RouteAnchor, type RouteTableStore } from "@holt/contracts";
import type { UnifiedPromptMessage } from "@holt/ingress-adapter";
import { buildCreateCardDeliveryPlan, buildDirectCardDeliveryPlan, buildExplicitBroadcastPlan,
  deriveIngressRoutingMeta, isCardDeliveryPlanOutcome } from "./index.js";

function message(anchor: RouteAnchor): UnifiedPromptMessage {
  return { category: "prompt", source: "web_prompt", correlationId: "c", receivedAt: 1,
    envelope: { channel: "web_client", conversationKey: "dm", senderId: "user", messageId: "msg",
      receivedAt: 1, attachments: [], text: "continue", anchor } };
}

test("broadcast skips ordinary lookup and occupies one session lane", () => {
  const input = message({ clientSessionId: "session", explicitBroadcast: { taskIds: ["A", "B"] } });
  assert.ok(validateInboundEnvelope(input.envelope).ok);
  assert.equal(resolveFastPathRoute(input.envelope, {} as RouteTableStore, 1), null);
  assert.deepEqual(deriveIngressRoutingMeta(input),
    { laneKey: "session:web_client:dm", priority: "normal", sourceEventId: "prompt:web_client:msg" });
});

test("contract and lane reject invalid broadcast IDs and conflicting commands", () => {
  const explicitBroadcast = { taskIds: ["A", "B"] };
  for (const anchor of [
    ...[null, [], {}, { taskIds: ["A"] }, { taskIds: ["A", "A"] }, { taskIds: ["A", "../B"] },
      { taskIds: ["A", 1] }, { taskIds: Array(2) }].map(value => ({ explicitBroadcast: value })),
    { explicitBroadcast, explicitCommand: "new" }, { explicitBroadcast, explicitCommand: "steer" },
    { explicitBroadcast, explicitTaskId: "A" },
  ]) {
    const input = message(anchor as unknown as RouteAnchor);
    assert.equal(validateInboundEnvelope(input.envelope).ok, false);
    assert.throws(() => deriveIngressRoutingMeta(input), { code: "INVALID_MESSAGE" });
  }
});

test("delivery guard checks own data without invoking getters or proxy traps", () => {
  const plan = buildDirectCardDeliveryPlan("A", "hello");
  const kind = "card_delivery_plan";
  const outcome = { kind, plan };
  assert.ok(isCardDeliveryPlanOutcome(outcome));
  for (const value of [null, Object.create(outcome), { kind, plan: {} }, { kind: "other", plan },
    { kind, get plan() { throw new Error(); } }, new Proxy(outcome, { getPrototypeOf() { throw new Error(); } }),
    { kind, plan: new Proxy(plan, {}) }]) assert.equal(isCardDeliveryPlanOutcome(value), false);
  assert.throws(() => buildExplicitBroadcastPlan(["A", "A"], "hello"), RangeError);
});

test("create validates the worker prefix and defaults scope by Unicode code points", () => {
  const input = { taskId: "A", sessionId: "s", nodeId: "local", engine: "pi", model: "m",
    workspaceRef: "ws", taskKind: "code", goal: "😀".repeat(513), constraints: [], acceptanceCriteria: ["green"],
    expectedHorizon: "short", guidance: "start", createdAt: 1, prefix: { staticPrefixHash: "a".repeat(64),
      promptVersion: "v1", toolsetVersion: "v1", staticInputsRef: "ref" } } as const;
  const plan = buildCreateCardDeliveryPlan(input);
  assert.equal(plan.spec.scopeSummary, "😀".repeat(512));
  assert.deepEqual([plan.dispatch.memoryHints, plan.spec.paths, plan.spec.fallbacks], [[], [], []]);
  for (const staticPrefixHash of ["A".repeat(64), "a".repeat(63), "router"]) {
    assert.throws(() => buildCreateCardDeliveryPlan({ ...input, prefix: { ...input.prefix, staticPrefixHash } }), RangeError);
  }
});
