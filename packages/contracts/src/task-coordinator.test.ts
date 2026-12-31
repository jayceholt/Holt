import assert from "node:assert/strict";
import test from "node:test";
import {
  canTransitionTaskStatus, canTransitionAttemptStatus, canRequeueCard, isTerminalAttemptStatus,
  isAttemptIdHex, isGitOid, validateCardSpec, validateRunFence, validateAttemptScopedArtifactRefs,
  validateFencedAttemptReceipt, validateCoordinatorCommand,
  type AttemptStatus, type TaskStatus, type TaskUpdatedEvent, type ApprovalRequestedEvent,
  type ApprovalResolvedEvent, type ControlPlaneEvent,
} from "./index.js";

const taskId = "task";
const nodeId = "node";
const attemptId = "a".repeat(32);
const baseOid = "b".repeat(40);
const fence = { taskId, nodeId, attemptId, runEpoch: 1 };
const spec = {
  taskKind: "code", acceptanceCriteria: ["tests pass"], expectedHorizon: "short",
  prefixManifestRef: "manifest", staticPrefixHash: "c".repeat(64),
};
const ref = `artifact://node/task/attempts/${attemptId}/output`;
const receipt = {
  taskId, nodeId, engine: "pi", status: "done", summary: "complete", artifactRefs: [ref],
  usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0 }, finishedAt: 2,
};
const envelope = { fence, turnNo: 1, appliedThrough: 0, receiptId: "r", receipt };
const sourceEventId = "event";
const ingressFence = { sourceEventId, inboxSeq: 1, expectedAttempts: 1 };
const dispatch = {
  taskId, nodeId, engine: "pi", goal: "test", constraints: [], memoryHints: ["hint"],
  sessionId: "session", workspaceRef: "workspace", createdAt: 1,
};
const start = { sourceEventId, kind: "dispatch", dispatch, spec, baseOid };
const cancel = { sourceEventId, kind: "cancel", taskId };
const steer = { sourceEventId, kind: "steer", taskId, guidance: "continue", interruptCurrentTool: false };
const next = { goal: "retry", constraints: [], engine: "codex", preferredNodeId: nodeId, baseOid, spec };
const restart = { sourceEventId, kind: "supersede_and_restart", taskId, expectedAttemptId: attemptId, next };

test("supersession belongs to attempts and all terminal attempts are absorbing", () => {
  // @ts-expect-error superseded is outside TaskStatus
  assert.equal(canTransitionTaskStatus("running", "superseded"), false);
  const states = ["queued", "running", "waiting_approval", "done", "failed", "cancelled", "superseded"] as const;
  const transitions: Partial<Record<AttemptStatus, string[]>> = {
    queued: ["running", "superseded", "cancelled", "failed"],
    running: ["waiting_approval", "queued", "done", "superseded", "cancelled", "failed"],
    waiting_approval: ["running", "queued", "superseded", "cancelled", "failed"],
  };
  for (const from of states) {
    assert.equal(isTerminalAttemptStatus(from), !transitions[from]);
    for (const to of states) {
      assert.equal(canTransitionAttemptStatus(from, to), transitions[from]?.includes(to) ?? false);
    }
  }
  for (const bad of ["__proto__", "constructor", null, ["running"]]) {
    assert.equal(canTransitionAttemptStatus(bad as AttemptStatus, "failed"), false);
    assert.equal(isTerminalAttemptStatus(bad), false);
  }
});

test("requeue reasons are restricted to eligible card states", () => {
  for (const state of ["queued", "running", "waiting_approval", "done", "failed", "cancelled", "unknown", null]) {
    const from = state as TaskStatus;
    assert.equal(canRequeueCard(from, "approval_resume"), state === "waiting_approval");
    assert.equal(canRequeueCard(from, "confirmed_recovery"), state === "running");
    assert.equal(canRequeueCard(from, "supersede_and_restart"), ["queued", "running", "waiting_approval"].includes(from));
    assert.equal(canRequeueCard(from, "constructor" as never), false);
  }
});

function checkFrozen(value: unknown): void {
  if (!value || typeof value !== "object") return;
  assert.ok(Object.isFrozen(value));
  for (const child of Object.values(value)) checkFrozen(child);
}

test("spec and fence validate identifiers, hash, criteria and epoch", () => {
  assert.ok(isAttemptIdHex(attemptId));
  assert.ok(isGitOid(baseOid) && isGitOid("1".repeat(64)));
  assert.equal(isGitOid(attemptId), false);
  assert.equal(isAttemptIdHex(attemptId.toUpperCase()), false);
  const criteria = ["pass"];
  const result = validateCardSpec({ ...spec, acceptanceCriteria: criteria });
  assert.ok(result.ok);
  criteria[0] = "changed";
  assert.deepEqual(result.value.acceptanceCriteria, ["pass"]);
  checkFrozen(result.value);
  for (const patch of [{ acceptanceCriteria: [] }, { acceptanceCriteria: [" "] }, { expectedHorizon: "x" },
    { taskKind: "a\0" }, { prefixManifestRef: "\ud800" }, { staticPrefixHash: "bad" }]) {
    assert.ok(!validateCardSpec({ ...spec, ...patch }).ok);
  }
  assert.ok(validateRunFence(fence).ok);
  for (const patch of [{ taskId: ".." }, { nodeId: "a/b" }, { attemptId: baseOid }, { runEpoch: 0 },
    { runEpoch: 1.5 }, { runEpoch: 2 ** 53 }]) assert.ok(!validateRunFence({ ...fence, ...patch }).ok);
});

test("receipts bind every artifact to the fenced node, task and attempt", () => {
  const result = validateFencedAttemptReceipt(envelope);
  assert.ok(result.ok);
  checkFrozen(result.value);
  assert.ok(!Object.isFrozen(receipt.usage));
  assert.ok(validateAttemptScopedArtifactRefs([ref], taskId, nodeId, attemptId).ok);
  for (const bad of [ref.replace("node", "other"), ref.replace("task/", "other/"),
    ref.replace(attemptId, "b".repeat(32)), ref.replace("output", ""), "bad"]) {
    assert.ok(!validateAttemptScopedArtifactRefs([bad], taskId, nodeId, attemptId).ok);
    assert.ok(!validateFencedAttemptReceipt({ ...envelope, receipt: { ...receipt, artifactRefs: [bad] } }).ok);
  }
  for (const patch of [{ turnNo: 0 }, { appliedThrough: -1 }, { receiptId: " " }, { fence: {} }]) {
    assert.ok(!validateFencedAttemptReceipt({ ...envelope, ...patch }).ok);
  }
  for (const patch of [{ taskId: "other" }, { nodeId: "other" }, { usage: {} }, { summary: "x\0" }]) {
    assert.ok(!validateFencedAttemptReceipt({ ...envelope, receipt: { ...receipt, artifactRefs: [], ...patch } }).ok);
  }
});

test("all command kinds produce immutable snapshots and enforce ingress identity", () => {
  for (const command of [start, cancel, steer, restart]) {
    assert.ok(validateCoordinatorCommand(command).ok);
    const result = validateCoordinatorCommand({ ...command, ingressFence });
    assert.ok(result.ok);
    assert.equal(result.value.kind, command.kind);
    checkFrozen(result.value);
    assert.ok(!validateCoordinatorCommand({ ...command, ingressFence, sourceEventId: "other" }).ok);
  }
  for (const bad of [{ ...start, baseOid: "bad" }, { ...start, dispatch: { ...dispatch, goal: "x\udfff" } },
    { ...cancel, kind: "other" }, { ...cancel, taskId: "../" }, { ...cancel, sourceEventId: " " },
    { ...steer, guidance: "x\0" }, { ...steer, interruptCurrentTool: 1 },
    { ...restart, expectedAttemptId: "bad" }, { ...restart, next: { ...next, engine: "unknown" } }]) {
    assert.ok(!validateCoordinatorCommand(bad).ok);
  }
});

test("untrusted records and array elements never invoke traps or getters", () => {
  const trap = (): never => assert.fail("unexpected property access");
  const proxy = new Proxy({}, { getPrototypeOf: trap, ownKeys: trap, get: trap });
  const refs = Object.defineProperty([ref], 0, { get: trap });
  for (const value of [proxy, Object.create(fence), Object.defineProperty({ ...fence }, "nodeId", { get: trap })]) {
    assert.ok(!validateRunFence(value).ok);
  }
  assert.ok(!validateAttemptScopedArtifactRefs(refs, taskId, nodeId, attemptId).ok);
  assert.ok(!validateCardSpec({ ...spec, acceptanceCriteria: new Proxy(["x"], { get: trap }) }).ok);
  assert.ok(!validateFencedAttemptReceipt({ ...envelope, receipt: { ...receipt, usage: proxy } }).ok);
  for (const bad of [proxy, Object.create(cancel), Object.defineProperty({ ...cancel }, "taskId", { get: trap }),
    { ...start, dispatch: { ...dispatch, memoryHints: refs } }, { ...restart, next: proxy },
    { ...cancel, ingressFence: Object.defineProperty({ ...ingressFence }, "inboxSeq", { get: trap }) }]) {
    assert.ok(!validateCoordinatorCommand(bad).ok);
  }
});

test("legacy control plane events and coordinator extensions coexist", () => {
  const common = { taskId, sessionId: "s", timestamp: 1 };
  const updated: TaskUpdatedEvent = { ...common, type: "task.updated", nodeId, engine: "pi",
    status: "queued", summary: "ready", artifactRefs: [] };
  const requested: ApprovalRequestedEvent = { ...common, type: "approval.requested", approvalId: "a",
    nodeId, riskLevel: "L0_READ", actionSummary: "read" };
  const resolved: ApprovalResolvedEvent = { ...common, type: "approval.resolved", approvalId: "a",
    decision: "approve", decidedBy: "user" };
  const events: ControlPlaneEvent[] = [updated, requested, resolved,
    { ...updated, attemptId, revision: 2, queuePosition: null, queuePriority: "approval_resume" },
    { ...requested, attemptId }, { ...resolved, attemptId }];
  assert.deepEqual(events.map(event => "attemptId" in event), [false, false, false, true, true, true]);
});
