import { it } from "node:test";
import assert from "node:assert/strict";
import {
  computeStaticPrefixHash, isCanonicalRepoRelativePath, validateAttemptArtifactRefs,
  validateCardClaimToken, validateCardDeliveryPlan, validateEngineModel, validateIngressFence,
  validateStaticPrefixSpec, validateTaskCardSpec,
  type AttemptPhase, type CardDeliveryPlan, type CardId, type CardInboxRecord,
  type CardInboxStore, type TaskAttempt, type TaskCard, type TaskId, type TaskStatus,
} from "./index.js";

type AssertNever<T extends never> = T;
type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;

function checkTypes(
  card: TaskCard, attempt: TaskAttempt, record: CardInboxRecord, store: CardInboxStore,
  plan: CardDeliveryPlan, phase: AttemptPhase, status: TaskStatus,
): void {
  const _noAttemptPhaseInTaskStatus: AssertNever<Extract<AttemptPhase, TaskStatus>> = undefined as never;
  const _exactAttemptPhase: AssertExact<AttemptPhase, "preparing" | "ready" | "superseded" | "closed"> = true;
  void _noAttemptPhaseInTaskStatus;
  void _exactAttemptPhase;
  const taskId: TaskId = card.cardId;
  const cardId: CardId = taskId;
  const broadcast = (cardIds: Extract<CardDeliveryPlan, { kind: "explicit_broadcast" }>["cardIds"]) =>
    cardIds;
  // @ts-expect-error broadcast requires two targets
  broadcast([]);
  // @ts-expect-error one target requires direct delivery
  broadcast([cardId]);
  // @ts-expect-error attempt phases are separate from task statuses
  phase = status;
  // @ts-expect-error phases cannot become task statuses
  status = phase;
  // @ts-expect-error only handoff can enqueue
  store.enqueue;
  // @ts-expect-error readonly card
  card.revision++;
  // @ts-expect-error readonly attempt
  attempt.phase = "closed";
  // @ts-expect-error readonly inbox record
  record.status = "acted";
  // @ts-expect-error readonly plan
  plan.guidance = "";
}
void checkTypes;

const preferred = { engine: "codex", model: "a" };
const fallback = { engine: "pi", model: "b" };
const prefix = {
  staticPrefixHash: computeStaticPrefixHash(["sys"]),
  promptVersion: "1", toolsetVersion: "2", staticInputsRef: "inputs",
};
const spec = {
  taskKind: "fix", expectedHorizon: "short", scopeSummary: "修复",
  paths: ["src/a.ts"], acceptanceCriteria: ["tests pass"], preferred, fallbacks: [fallback], prefix,
};
const dispatch = {
  taskId: "card", nodeId: "node", sessionId: "session", engine: "agy", goal: "fix",
  constraints: ["local"], workspaceRef: "workspace", memoryHints: ["hint"], createdAt: 0,
};
const create = { kind: "create", guidance: "", spec, dispatch };
const direct = { kind: "direct", guidance: "update", cardId: "card" };
const broadcast = { kind: "explicit_broadcast", guidance: "", cardIds: ["a", "b"] };
const fence = { inboxSeq: 1, sourceEventId: "event", expectedAttempts: 2 };
const token = { cardSeq: 1, cardId: "card", attemptId: "attempt", claimEpoch: 1 };
const refs = ["artifact://node/card/output.txt"];
const validateRefs = (input: unknown) => validateAttemptArtifactRefs(input, "card", "node");

it("accepts valid contracts and strips unrelated fields", () => {
  assert.deepEqual(validateEngineModel(preferred), { ok: true, value: preferred });
  assert.deepEqual(validateStaticPrefixSpec(prefix), { ok: true, value: prefix });
  assert.deepEqual(validateTaskCardSpec(spec), { ok: true, value: spec });
  assert.deepEqual(validateIngressFence(fence), { ok: true, value: fence });
  assert.deepEqual(validateCardClaimToken(token), { ok: true, value: token });
  for (const value of [create, direct, broadcast]) {
    assert.deepEqual(validateCardDeliveryPlan({ ...value, extra: true }), { ok: true, value });
  }
});

it("counts Unicode code points and validates required fields", () => {
  const scopeSummary = "中🚀".repeat(256);
  assert.ok(validateTaskCardSpec({ ...spec, scopeSummary }).ok);
  for (const patch of [
    { scopeSummary: scopeSummary + "a" }, { scopeSummary: " " }, { taskKind: "\0" },
    { expectedHorizon: "medium" }, { acceptanceCriteria: [] }, { acceptanceCriteria: [" "] },
    { fallbacks: [fallback, { ...fallback }] }, { fallbacks: [preferred] },
  ]) assert.equal(validateTaskCardSpec({ ...spec, ...patch }).ok, false);
  for (const staticPrefixHash of ["a".repeat(63), "A".repeat(64), "g".repeat(64)]) {
    assert.equal(validateStaticPrefixSpec({ ...prefix, staticPrefixHash }).ok, false);
  }
  assert.equal(validateEngineModel({ ...preferred, engine: "bad" }).ok, false);
  assert.equal(validateEngineModel({ ...preferred, model: "\ud800" }).ok, false);
});

it("requires canonical unique paths", () => {
  assert.ok(isCanonicalRepoRelativePath("src/中🚀"));
  for (const path of ["", "/a", "a/", "a//b", "a/../b", ".", "a\\b", "a\0", "CON", "nul.txt", "\udfff"]) {
    assert.equal(isCanonicalRepoRelativePath(path), false);
    assert.equal(validateTaskCardSpec({ ...spec, paths: [path] }).ok, false);
  }
  assert.equal(validateTaskCardSpec({ ...spec, paths: ["a", "a"] }).ok, false);
});

it("checks artifact syntax and ownership even for empty lists with invalid IDs", () => {
  assert.deepEqual(validateRefs(refs), { ok: true, value: refs });
  assert.equal(validateAttemptArtifactRefs(refs, "other", "node").ok, false);
  assert.equal(validateAttemptArtifactRefs(refs, "card", "other").ok, false);
  assert.equal(validateAttemptArtifactRefs([], "..", "node").ok, false);
  assert.equal(validateRefs(["bad"]).ok, false);
  assert.equal(validateRefs(["artifact://node/card/\ud800"]).ok, false);
});

it("requires positive safe counters and valid identifiers", () => {
  for (const n of [0, -1, 1.1, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(validateIngressFence({ ...fence, inboxSeq: n }).ok, false);
    assert.equal(validateIngressFence({ ...fence, expectedAttempts: n }).ok, false);
    assert.equal(validateCardClaimToken({ ...token, cardSeq: n }).ok, false);
    assert.equal(validateCardClaimToken({ ...token, claimEpoch: n }).ok, false);
  }
  assert.equal(validateIngressFence({ ...fence, sourceEventId: " " }).ok, false);
  assert.equal(validateCardClaimToken({ ...token, attemptId: "/" }).ok, false);
  assert.equal(validateCardDeliveryPlan({ ...direct, cardId: ".." }).ok, false);
});

it("rejects invalid delivery targets, guidance and dispatch data", () => {
  for (const cardIds of [[], ["a"], ["a", "a"], ["a", "/"]]) {
    assert.equal(validateCardDeliveryPlan({ ...broadcast, cardIds }).ok, false);
  }
  for (const guidance of [null, "\0", "\udfff"]) {
    assert.equal(validateCardDeliveryPlan({ ...direct, guidance }).ok, false);
  }
  for (const patch of [
    { goal: "\0" }, { memoryHints: ["\udfff"] }, { constraints: ["\0"] }, { engine: "bad" },
    { createdAt: -1 }, { createdAt: 0.5 }, { createdAt: Number.MAX_SAFE_INTEGER + 1 },
  ]) assert.equal(validateCardDeliveryPlan({ ...create, dispatch: { ...dispatch, ...patch } }).ok, false);
});

it("rejects proxies and accessors without triggering traps", () => {
  let calls = 0;
  const trap = (): never => { calls++; throw new Error("trap"); };
  const proxy = new Proxy([], { get: trap, getPrototypeOf: trap, ownKeys: trap, getOwnPropertyDescriptor: trap });
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  for (const validate of [
    validateCardDeliveryPlan, validateEngineModel, validateStaticPrefixSpec, validateTaskCardSpec,
    validateRefs, validateIngressFence, validateCardClaimToken,
  ]) {
    assert.equal(validate(proxy).ok, false);
    assert.equal(validate(revoked.proxy).ok, false);
  }
  const paths = Object.defineProperty(["a"], 0, { get: trap });
  for (const value of [paths, proxy, Array(1), Object.assign(["a"], { extra: true })]) {
    assert.equal(validateTaskCardSpec({ ...spec, paths: value }).ok, false);
  }
  for (const value of [proxy, { ...dispatch, get goal() { return trap(); } }, { ...dispatch, constraints: proxy }]) {
    assert.equal(validateCardDeliveryPlan({ ...create, dispatch: value }).ok, false);
  }
  assert.equal(validateTaskCardSpec({ ...spec, preferred: Object.create(preferred) }).ok, false);
  assert.equal(validateIngressFence({ ...fence, ["__proto__"]: {} }).ok, false);
  assert.equal(calls, 0);
});

it("ignores inherited fields and bypasses array setters", () => {
  let calls = 0;
  const trap = () => { calls++; };
  Object.defineProperty(Object.prototype, "model", { configurable: true, get: trap });
  Object.defineProperty(Array.prototype, "0", { configurable: true, set: trap });
  try {
    const missing = validateEngineModel({ engine: "pi" });
    const result = validateCardDeliveryPlan(create);
    assert.equal(missing.ok, false);
    assert.ok(result.ok);
  } finally {
    Reflect.deleteProperty(Array.prototype, "0");
    Reflect.deleteProperty(Object.prototype, "model");
  }
  assert.equal(calls, 0);
});

it("detaches nested snapshots from later mutations", () => {
  const input = structuredClone(create);
  const result = validateCardDeliveryPlan(input);
  input.dispatch.constraints[0] = input.dispatch.memoryHints[0] = "changed";
  input.spec.paths[0] = input.spec.acceptanceCriteria[0] = "changed";
  input.spec.preferred.model = input.spec.fallbacks[0]!.model = input.spec.prefix.promptVersion = "changed";
  assert.deepEqual(result, { ok: true, value: create });
  const targets = structuredClone(broadcast);
  const plan = validateCardDeliveryPlan(targets);
  targets.cardIds.pop();
  assert.deepEqual(plan, { ok: true, value: broadcast });
  const artifacts = [...refs];
  const snapshot = validateRefs(artifacts);
  artifacts.pop();
  assert.deepEqual(snapshot, { ok: true, value: refs });
});

it("freezes every snapshot record and array while leaving inputs mutable", () => {
  function check(snapshot: object, input: object): void {
    assert.notEqual(snapshot, input);
    assert.ok(Object.isFrozen(snapshot));
    assert.ok(!Object.isFrozen(input));
    for (const [key, value] of Object.entries(snapshot)) {
      assert.equal(Reflect.set(snapshot, key, "changed"), false);
      assert.equal(Reflect.deleteProperty(snapshot, key), false);
      if (value && typeof value === "object") check(value, Reflect.get(input, key));
    }
  }

  for (const [validate, input] of [
    [validateCardDeliveryPlan, create], [validateCardDeliveryPlan, direct],
    [validateCardDeliveryPlan, broadcast], [validateIngressFence, fence],
    [validateCardClaimToken, token], [validateRefs, refs],
  ] as const) {
    const result = validate(input);
    assert.ok(result.ok);
    check(result.value, input);
  }
});

it("rejects surrounding whitespace in summaries and individual criteria", () => {
  for (const space of [" ", "\t", "\n", "\u00A0", "\u3000"]) {
    for (const text of [space + "fix", "fix" + space]) {
      assert.equal(validateTaskCardSpec({ ...spec, scopeSummary: text }).ok, false);
      assert.equal(validateTaskCardSpec({ ...spec, acceptanceCriteria: ["valid", text] }).ok, false);
    }
  }
});

it("bounds large summaries and accepts up to 512 supplementary code points", () => {
  const accepts = (scopeSummary: string) => validateTaskCardSpec({ ...spec, scopeSummary }).ok;
  assert.equal(accepts("a".repeat(100_000)), false);
  assert.equal(accepts("🚀".repeat(512)), true);
  assert.equal(accepts("🚀".repeat(513)), false);
});

it("rejects module namespaces before reading fields", async () => {
  const namespace = await import("./index.js");
  for (const [validate, name] of [
    [validateEngineModel, "EngineModel"], [validateStaticPrefixSpec, "StaticPrefixSpec"],
    [validateTaskCardSpec, "TaskCardSpec"], [validateCardDeliveryPlan, "CardDeliveryPlan"],
    [validateIngressFence, "IngressFence"], [validateCardClaimToken, "CardClaimToken"],
  ] as const) {
    assert.deepEqual(validate(namespace), { ok: false, errors: [name + " is invalid"] });
  }
});
