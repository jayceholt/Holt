import assert from "node:assert/strict";
import test from "node:test";
import type { GuardedWorkerDriver } from "./approval.js";
import type { ControlPlaneEvent } from "./control-plane.js";
import type { WorkerDriver } from "./ledger.js";
import { type AttemptWakeReason, validateFencedAttemptReceipt } from "./task-coordinator.js";
import { validateWorkerReceipt } from "./validators.js";
import {
  validateWorkerRunBinding, validateWorkerTokenUsage, toLegacyWorkerReceiptUsage, validateDriverStepResult,
} from "./engine.js";
import {
  validateReceiptIntake, type ReceiptReadyEvent, workerReceiptId, parseWorkerReceiptId, validateAckReceiptRequest, validateWorkerReceiptEnvelope,
} from "./worker-receipt.js";

const attemptId = "ab".repeat(16);
const fence = { taskId: "task", nodeId: "node", attemptId, runEpoch: 2 };
const approvalRunFence = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const binding = { fence, turnNo: 3, approvalRunFence };
const ref = `artifact://node/task/attempts/${attemptId}/output` as const;
const tokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
const step = { phase: "progress", summary: "Built", artifactRefs: [ref], tokenUsage, guidanceApplied: true };
const claim = { cardSeq: 1, cardId: "task", attemptId, claimEpoch: 2 };
const receiptId = `wr1.${attemptId}.2.3`;
const envelope = {
  version: 1, kind: "worker.receipt", receiptId, fence, turnNo: 3, engine: "pi", phase: step.phase,
  summary: step.summary, artifactRefs: [ref], tokenUsage, appliedClaim: claim, finishedAt: 0,
};
const invalid = [-0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1];

test("V1 drivers, activation and receipt notification remain assignable", () => {
  const driver: WorkerDriver = { engine: "pi", async start() {}, async cancel() {} };
  const guarded: GuardedWorkerDriver = { ...driver, supportsPreToolGate: true, bindPreToolGate() {} };
  const compatible: WorkerDriver = guarded;
  assert.equal(compatible.engine, "pi");
  const reason: AttemptWakeReason = "run_confirmed";
  assert.equal(reason, "run_confirmed");
  const event: ReceiptReadyEvent = {
    type: "receipt.ready", eventId: receiptId, taskId: "task", attemptId, sessionId: "session",
    phase: "progress", outcome: "progress", report: "Built", artifactRefs: [ref], tokenUsage, timestamp: 0,
  };
  const notification: ControlPlaneEvent = event;
  assert.equal(notification.eventId, receiptId);
});

test("binding requires hex attempt, positive safe counters and lowercase UUID", () => {
  assert.ok(validateWorkerRunBinding(binding).ok);
  for (const attemptId of ["x".repeat(32), "abc", "A".repeat(32)]) {
    assert.ok(!validateWorkerRunBinding({ ...binding, fence: { ...fence, attemptId } }).ok);
  }
  for (const n of [0, ...invalid]) {
    assert.ok(!validateWorkerRunBinding({ ...binding, turnNo: n }).ok);
    assert.ok(!validateWorkerRunBinding({ ...binding, fence: { ...fence, runEpoch: n } }).ok);
    assert.throws(() => workerReceiptId(fence, n), RangeError);
    assert.throws(() => workerReceiptId({ ...fence, runEpoch: n }, 1), RangeError);
  }
  for (const id of ["", approvalRunFence.toUpperCase(), approvalRunFence + "\n", attemptId]) {
    assert.ok(!validateWorkerRunBinding({ ...binding, approvalRunFence: id }).ok);
  }
  assert.ok(!validateWorkerRunBinding({ ...binding, extra: true }).ok);
});

test("usage distinguishes zero from unknown and permits fractional costs", () => {
  for (const key of ["inputTokens", "outputTokens", "cacheReadTokens"] as const) {
    const unknown = { ...tokenUsage, [key]: null };
    const result = validateWorkerTokenUsage(unknown);
    assert.ok(result.ok);
    assert.equal(result.value[key], null);
    assert.equal(toLegacyWorkerReceiptUsage(result.value), undefined);
    for (const n of [...invalid, undefined]) {
      const usage = { ...tokenUsage, [key]: n };
      assert.ok(!validateWorkerTokenUsage(usage).ok);
      assert.equal(toLegacyWorkerReceiptUsage(usage), undefined);
    }
  }
  for (const costUsd of [-0, -1, NaN, Infinity]) {
    const usage = { ...tokenUsage, costUsd };
    assert.ok(!validateWorkerTokenUsage(usage).ok);
    assert.equal(toLegacyWorkerReceiptUsage(usage), undefined);
  }
  assert.ok(!validateWorkerTokenUsage({ ...tokenUsage, extra: 0 }).ok);
  assert.deepEqual(toLegacyWorkerReceiptUsage({ ...tokenUsage, costUsd: undefined }), tokenUsage);
  const paid = { ...tokenUsage, costUsd: 0.01 };
  assert.deepEqual(toLegacyWorkerReceiptUsage(paid), paid);
  assert.ok(Object.isFrozen(toLegacyWorkerReceiptUsage(paid)));
});

test("receipt IDs and acknowledgements require canonical decimal counters", () => {
  assert.equal(workerReceiptId(fence, 3), receiptId);
  assert.deepEqual(parseWorkerReceiptId(receiptId), { attemptId, runEpoch: 2, turnNo: 3 });
  assert.ok(validateAckReceiptRequest({ eventId: receiptId }).ok);
  assert.ok(!validateAckReceiptRequest({ eventId: receiptId, extra: true }).ok);
  const max = Number.MAX_SAFE_INTEGER;
  assert.ok(parseWorkerReceiptId(`wr1.${attemptId}.${max}.${max}`));
  for (const eventId of [null, "", receiptId.toUpperCase(), receiptId + "\n", "wr1.ab.2.3",
    ...["0", "01", "-1", "1.5", String(max + 1)].flatMap(n => [`wr1.${attemptId}.${n}.3`, `wr1.${attemptId}.2.${n}`])]) {
    assert.equal(parseWorkerReceiptId(eventId), undefined);
    assert.ok(!validateAckReceiptRequest({ eventId }).ok);
  }
});

test("envelopes bind claims and identifiers to a detached frozen run snapshot", () => {
  for (const phase of ["progress", "done", "blocked", "failed"]) {
    assert.ok(validateWorkerReceiptEnvelope({ ...envelope, phase, appliedClaim: null }).ok);
  }
  const input = structuredClone(envelope);
  const result = validateWorkerReceiptEnvelope(input);
  assert.ok(result.ok);
  const value = result.value;
  assert.ok(Object.isFrozen(value));
  for (const key of ["artifactRefs", "fence", "tokenUsage", "appliedClaim"] as const) {
    assert.notEqual(value[key], input[key]);
    assert.ok(Object.isFrozen(value[key]));
  }
  input.artifactRefs.pop();
  assert.deepEqual(value.artifactRefs, [ref]);
  for (const change of [{ cardId: "other" }, { attemptId: "c".repeat(32) }, { cardSeq: 0 }, { claimEpoch: 0 },
    { cardSeq: -0 }, { claimEpoch: -0 }, { extra: true }]) {
    assert.ok(!validateWorkerReceiptEnvelope({ ...envelope, appliedClaim: { ...claim, ...change } }).ok);
  }
  for (const change of [{ finishedAt: -0 }, { turnNo: -0 }, { turnNo: 4 }, { fence: { ...fence, runEpoch: 3 } }, { receiptId: "wrong" },
    { version: 2 }, { kind: "receipt" }, { engine: "other" }, { phase: "pending" }, { finishedAt: -1 },
    { summary: " " }, { summary: "x\0" }, { summary: "\ud800" }, { tokenUsage: undefined }, { appliedClaim: undefined }]) {
    assert.ok(!validateWorkerReceiptEnvelope({ ...envelope, ...change }).ok);
  }
});

test("untrusted records and arrays cannot trigger user code", () => {
  let called = false;
  const get = () => { called = true; return "Built"; };
  const accessor = { enumerable: true, get };
  for (const input of [
    new Proxy(envelope, { getPrototypeOf() { called = true; return null; } }),
    Object.defineProperty({ ...envelope }, "summary", accessor),
    { ...envelope, toJSON: get }, { ...envelope, ["__proto__"]: null },
    Object.setPrototypeOf({ ...envelope }, {}), { ...envelope, extra: 1 },
    { ...envelope, appliedClaim: Object.defineProperty({ ...claim }, "cardId", accessor) },
    { ...envelope, tokenUsage: new Proxy(tokenUsage, {}) },
    { ...envelope, artifactRefs: Object.defineProperty([ref], 0, accessor) },
  ]) assert.ok(!validateWorkerReceiptEnvelope(input).ok);
  assert.equal(called, false);
});

test("step validation rejects unsafe scopes without reading properties", () => {
  let reads = 0;
  function unexpectedRead(): never {
    reads++;
    throw new Error("Unexpected scope read");
  }
  for (const scope of [null, undefined, new Proxy(fence, { get: unexpectedRead }),
    Object.create(fence), { ...fence, extra: true }]) {
    assert.equal(validateDriverStepResult(step, scope).ok, false);
  }
  for (const key of ["taskId", "nodeId", "attemptId"]) {
    const scope = Object.defineProperty({ ...fence }, key, { get: unexpectedRead });
    assert.equal(validateDriverStepResult(step, scope).ok, false);
  }
  assert.equal(reads, 0);
});

test("steps cannot supply authority or escape the attempt artifact scope", () => {
  assert.ok(validateDriverStepResult(step, fence).ok);
  for (const key of ["fence", "taskId", "approvalRunFence", "status"]) {
    assert.ok(!validateDriverStepResult({ ...step, [key]: "extra" }, fence).ok);
  }
  for (const uri of [ref.replace("task", "other"), ref.replace("node", "other"),
    ref.replace(attemptId, "c".repeat(32)), ref + "/../secret"]) {
    assert.ok(!validateDriverStepResult({ ...step, artifactRefs: [uri] }, fence).ok);
    assert.ok(!validateWorkerReceiptEnvelope({ ...envelope, artifactRefs: [uri] }).ok);
  }
});

test("V1 rejects progress and enforces the field whitelist at the fenced boundary", () => {
  const receipt = { taskId: "task", nodeId: "node", engine: "pi", status: "done", summary: "Built", artifactRefs: [ref], finishedAt: 1 };
  const fenced = { fence, turnNo: 3, appliedThrough: 0, receiptId, receipt };
  assert.ok(validateWorkerReceipt(receipt).ok);
  assert.ok(validateFencedAttemptReceipt(fenced).ok);
  assert.ok(!validateWorkerReceipt({ ...receipt, status: "progress" }).ok);
  assert.ok(!validateFencedAttemptReceipt({ ...fenced, tokenUsage }).ok);
  for (const change of [{ status: "progress" }, { tokenUsage }, { phase: "done" }]) {
    assert.ok(!validateFencedAttemptReceipt({ ...fenced, receipt: { ...receipt, ...change } }).ok);
  }
});

test("intake preserves isolation evidence without accepting extra fields or active properties", () => {
  const unsafe = { ...envelope, artifactRefs: [ref + "/%2e%2e"] };
  assert.ok(validateReceiptIntake(unsafe).ok);
  assert.equal(validateWorkerReceiptEnvelope(unsafe).ok, false);
  assert.equal(validateReceiptIntake({ ...unsafe, approvalToken: "secret" }).ok, false);
  assert.equal(validateReceiptIntake({ ...unsafe, get summary() { throw new Error(); } }).ok, false);
});
