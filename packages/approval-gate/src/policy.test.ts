import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  TASK_STATUS_TRANSITIONS,
  type JsonValue,
  type RiskLevel,
  type SecretGuardResult,
  type ToolHookVerdict,
} from "@holt/contracts";
import {
  canonicalJson,
  computeProposalHash,
  evaluateApprovalPolicy,
  mergeRiskLevel,
  resolveTimeoutPolicy,
  snapshotToolArgs,
} from "./index.js";

test("risk and secret verdicts fail closed", () => {
  const clean = { kind: "clean" } as const;
  const rewrite = { kind: "rewrite", args: {}, reasonCode: "redacted" } as const;
  for (const risk of ["L0_READ", "L1_LOCAL_REVERSIBLE", "L2_EXTERNAL_WRITE", "L3_HIGH_SENSITIVE"] as const) {
    const low = risk === "L0_READ" || risk === "L1_LOCAL_REVERSIBLE";
    assert.equal(evaluateApprovalPolicy(risk, clean), low ? "allow" : "require_human_approval");
    assert.equal(evaluateApprovalPolicy(risk, rewrite),
      low ? "allow_with_modified_args" : "require_human_approval");
    assert.equal(evaluateApprovalPolicy(risk, { kind: "deny", reasonCode: "secret" }), "deny_silent");
    assert.equal(evaluateApprovalPolicy(risk, { kind: "unknown" } as unknown as SecretGuardResult),
      "deny_silent");
  }
  assert.equal(evaluateApprovalPolicy("unknown" as RiskLevel, clean), "deny_silent");
});

test("worker reports can only raise the trusted risk floor", () => {
  assert.equal(mergeRiskLevel("L0_READ", "L3_HIGH_SENSITIVE"), "L3_HIGH_SENSITIVE");
  assert.equal(mergeRiskLevel("L2_EXTERNAL_WRITE", "L1_LOCAL_REVERSIBLE"), "L2_EXTERNAL_WRITE");
  for (const bad of [null, undefined, "constructor", "L4", 0]) {
    assert.throws(() => mergeRiskLevel(bad, "L0_READ"));
    assert.throws(() => mergeRiskLevel("L0_READ", bad));
  }
});

test("timeouts only downgrade supported L2 tools", () => {
  const l2 = "L2_EXTERNAL_WRITE";
  const l3 = "L3_HIGH_SENSITIVE";
  assert.equal(resolveTimeoutPolicy(l2), "auto_cancel");
  assert.equal(resolveTimeoutPolicy(l2, "downgrade", false), "auto_cancel");
  assert.equal(resolveTimeoutPolicy(l2, "downgrade", true), "downgrade");
  assert.equal(resolveTimeoutPolicy(l3, "keep_waiting"), "keep_waiting");
  assert.throws(() => resolveTimeoutPolicy(l3, "downgrade", true), /downgrade/);
  assert.throws(() => resolveTimeoutPolicy(l2, "unknown" as never));
});

test("only modified verdicts carry replacement arguments", () => {
  const verdict: ToolHookVerdict = { action: "allow_with_modified_args", modifiedArgs: { x: 1 } };
  assert.equal(verdict.modifiedArgs.x, 1);
  // @ts-expect-error Replacement arguments are mandatory for this action.
  const missing: ToolHookVerdict = { action: "allow_with_modified_args" };
  // @ts-expect-error Ordinary allow cannot replace arguments.
  const extra: ToolHookVerdict = { action: "allow", modifiedArgs: {} };
});

test("cold recovery can requeue waiting tasks while terminal tasks stay terminal", () => {
  assert.ok(TASK_STATUS_TRANSITIONS.waiting_approval.includes("queued"));
  for (const status of ["done", "failed", "cancelled"] as const) {
    assert.ok(!TASK_STATUS_TRANSITIONS[status].includes("running"));
  }
});

test("snapshot is detached and deeply frozen", () => {
  const input = { list: [{ value: "😀" }] };
  const copy = snapshotToolArgs(input);
  input.list[0]!.value = "changed";
  assert.deepEqual(copy, { list: [{ value: "😀" }] });
  assert.ok(Object.isFrozen(copy));
  assert.ok(Object.isFrozen(copy.list));
  assert.ok(Object.isFrozen((copy.list as JsonValue[])[0]));
  assert.deepEqual(snapshotToolArgs(Object.create(null)), {});
});

test("unsafe data is rejected without triggering user code", async () => {
  let calls = 0;
  const proxy = new Proxy({}, { ownKeys() { calls++; return []; } });
  const getter = { get secret() { calls++; return 0; } };
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  const bad = [
    proxy, getter, cycle, await import("./index.js"), new Date(), new Map(), Object.create({}),
    Object.defineProperty({}, "hidden", { value: 1 }), { [Symbol()]: 1 },
    { ["__proto__"]: 1 }, { constructor: 1 }, { prototype: 1 }, { toJSON: 1 },
    { ["\0"]: 1 }, { ["\udfff"]: 1 }, NaN, Infinity, -Infinity, "\0", "\ud800", "\udfff",
    undefined, 1n, () => 1, Symbol(), Array(2), Object.assign([], { extra: 1 }),
    Object.defineProperty([0], "0", { get() { calls++; return 1; } }),
  ];
  for (const value of bad) {
    assert.throws(() => snapshotToolArgs({ value }));
    assert.throws(() => canonicalJson(value as JsonValue));
  }
  for (const value of [null, [], 1, proxy]) assert.throws(() => snapshotToolArgs(value));
  assert.equal(calls, 0);
});

test("limits count the root, repeated subtrees and serialized UTF-8 bytes", () => {
  const child = { x: "é" };
  const input = { a: child, b: child };
  const bytes = Buffer.byteLength(JSON.stringify(input));
  assert.deepEqual(snapshotToolArgs(input, { maxDepth: 2, maxNodes: 5, maxBytes: bytes }), input);
  assert.throws(() => snapshotToolArgs(input, { maxDepth: 1 }));
  assert.throws(() => snapshotToolArgs(input, { maxNodes: 4 }));
  assert.throws(() => snapshotToolArgs(input, { maxBytes: bytes - 1 }));
  assert.throws(() => snapshotToolArgs({ x: "a".repeat(65_536) }));
  assert.throws(() => snapshotToolArgs({ x: Array(10_000).fill(0) }));
  let deep = {};
  for (let i = 0; i < 17; i++) deep = { deep };
  assert.throws(() => snapshotToolArgs(deep));
});

test("canonical keys use code unit order including numeric names", () => {
  const a = { z: [2, 1], a: { 2: false, 10: true } };
  assert.equal(canonicalJson(a), '{"a":{"10":true,"2":false},"z":[2,1]}');
  assert.equal(canonicalJson(a), canonicalJson({ a: { 10: true, 2: false }, z: [2, 1] }));
  assert.notEqual(canonicalJson(a), canonicalJson({ ...a, z: [1, 2] }));
});

test("proposal digest binds the domain, call identity, risk and every proposal field", () => {
  const proposal = {
    args: { x: 1, y: 2 }, rewritten: false, toolRevision: "1", policyRevision: "2",
    effectScope: "external", proposedAction: "send", impactSummary: "notify",
  };
  const input = {
    taskId: "task", attemptId: "attempt", toolCallId: "call", toolName: "mail",
    riskLevel: "L2_EXTERNAL_WRITE", proposal,
  } as const;
  const hash = computeProposalHash(input);
  assert.throws(() => computeProposalHash(Object.assign(Object.setPrototypeOf(new Map(), null), input)));
  assert.match(hash, /^[a-f0-9]{64}$/);
  assert.equal(hash, createHash("sha256").update(canonicalJson([
    "holt.approval.v1", "task", "attempt", "call", "mail", "L2_EXTERNAL_WRITE", proposal,
  ])).digest("hex"));
  assert.equal(hash, computeProposalHash({ ...input, proposal: { ...proposal, args: { y: 2, x: 1 } } }));
  for (const key of ["taskId", "attemptId", "toolCallId", "toolName"] as const) {
    assert.notEqual(hash, computeProposalHash({ ...input, [key]: "changed" }));
  }
  assert.notEqual(hash, computeProposalHash({ ...input, riskLevel: "L3_HIGH_SENSITIVE" }));
  for (const [key, value] of Object.entries(proposal)) {
    const changed = key === "args" ? { x: 2, y: 2 } : key === "rewritten" ? true : value + "!";
    assert.notEqual(hash, computeProposalHash({ ...input, proposal: { ...proposal, [key]: changed } }));
  }
});

test("stripping a built-in prototype cannot turn it into JSON data", () => {
  const extras: object[] = [
    new Map(), new Set(), new Date(), /a/, Object(NaN), new Uint8Array([1]), new Error(),
    new ArrayBuffer(1), new WeakMap(), new WeakSet(), Promise.resolve(), Object(true),
    new WeakRef({}), new FinalizationRegistry(() => {}),
  ];
  const rawJsonFn = (JSON as unknown as { rawJSON?: (s: string) => object }).rawJSON;
  if (typeof rawJsonFn === "function") {
    extras.push(rawJsonFn("123"));
  }
  for (const value of extras) {
    if (!Object.isFrozen(value)) Object.setPrototypeOf(value, null);
    assert.throws(() => snapshotToolArgs(value));
    assert.throws(() => snapshotToolArgs({ value }));
    assert.throws(() => canonicalJson(value as JsonValue));
  }
});

test("secret verdicts require an own enumerable data kind without invoking user code", () => {
  let calls = 0;
  const clean = () => { calls++; return "clean"; };
  for (const result of [
    null, undefined, 1, {}, Object.create({ kind: "clean" }),
    Object.defineProperty({}, "kind", { value: "clean" }),
    Object.defineProperty({}, "kind", { get: clean, enumerable: true }),
    new Proxy({ kind: "deny", reasonCode: "secret" }, { get: clean }),
    new Proxy({ kind: "clean" }, { getOwnPropertyDescriptor() { calls++; return undefined; } }),
  ]) {
    assert.equal(evaluateApprovalPolicy("L0_READ", result as SecretGuardResult), "deny_silent");
  }
  assert.equal(calls, 0);
});

test("snapshot limits accept only own positive safe integers or undefined", () => {
  let calls = 0;
  const read = () => { calls++; return 1_000_000; };
  assert.throws(() => snapshotToolArgs({}, Object.defineProperty({}, "extra", { get: read })));
  assert.throws(() => snapshotToolArgs({}, new Proxy({}, { get: read })));
  assert.throws(() => snapshotToolArgs({ get [Symbol.toStringTag]() { calls++; return "Object"; } }));
  let deep = {};
  for (let i = 0; i < 17; i++) deep = { deep };
  const oversized = {
    maxDepth: deep, maxNodes: { list: Array(10_000).fill(0) }, maxBytes: { s: "a".repeat(65_536) },
  };
  for (const [key, input] of Object.entries(oversized)) {
    assert.throws(() => snapshotToolArgs(input, Object.create({ [key]: 1_000_000 })));
    assert.throws(() => snapshotToolArgs(input, { [key]: undefined }), /maxDepth|too many nodes|maxBytes/);
    assert.throws(() => snapshotToolArgs({}, Object.defineProperty({}, key, { get: read })));
    for (const invalid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, null, "5"]) {
      assert.throws(() => snapshotToolArgs({}, { [key]: invalid }), RangeError);
    }
  }
  assert.equal(calls, 0);
});
