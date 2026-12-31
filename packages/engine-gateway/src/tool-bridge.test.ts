import assert from "node:assert/strict";
import { test } from "node:test";
import type { RiskLevel, ToolArgs, WorkerPreToolVerdict } from "@holt/contracts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDataDir } from "@holt/bootstrap";
import { SqliteApprovalStore, HoltStateStore, SqliteCardRoutingTxBridge } from "@holt/state-store";
import { toolCallFingerprint, WorkerToolBridge } from "./index.js";

const binding = { fence: { taskId: "task", attemptId: "attempt", nodeId: "n", runEpoch: 1 },
  turnNo: 1, approvalRunFence: "fence" };
const call = { toolCallId: "call", toolName: "write", args: { value: "original" } };

function setup(riskLevel: RiskLevel, verdict: WorkerPreToolVerdict) {
  const executed: ToolArgs[] = [], parked: string[][] = [];
  let checks = 0;
  const bridge = new WorkerToolBridge({ binding, verifyToolCallIdentity: () => "claimed", assertRunActive: () => true,
    classifier: { classify: () => riskLevel },
    gate: { async beforeToolCall(input) {
      checks++;
      assert.deepEqual(input, { ...call, binding, taskId: "task", attemptId: "attempt", runFence: "fence",
        riskLevel, phase: "before_tool_call", caller: "worker:task" });
      return verdict;
    } },
    executor: { async execute({ args }) { executed.push(args); return 42; } },
    onApprovalParked(...ids) { parked.push(ids); },
  });
  return { bridge, executed, parked, checks: () => checks };
}

for (const risk of ["L0_READ", "L1_LOCAL_REVERSIBLE"] as const) {
  test(risk + " executes one gated call across concurrent retries", async () => {
    const { bridge, executed } = setup(risk, { action: "allow", args: call.args });
    const results = await Promise.all([bridge.invoke(call), bridge.invoke(call)]);
    assert.deepEqual(results, Array(2).fill({ kind: "result", result: 42 }));
    assert.deepEqual(executed, [call.args]);
  });
}

test("only revised args reach the executor and silent denial never executes", async () => {
  const rewrite = setup("L1_LOCAL_REVERSIBLE", {
    action: "allow_with_modified_args", modifiedArgs: { safe: true }, reason: "policy" });
  await rewrite.bridge.invoke(call);
  assert.deepEqual(rewrite.executed, [{ safe: true }]);
  const deny = setup("L0_READ", { action: "deny_silent", reason: "policy" });
  assert.deepEqual(await deny.bridge.invoke(call), { kind: "denied", code: "policy" });
  assert.deepEqual(deny.executed, []);
});

for (const riskLevel of ["L2_EXTERNAL_WRITE", "L3_HIGH_SENSITIVE"] as const) {
  test(riskLevel + " parks once and rejects conflicting or malformed calls before classification", async () => {
    const { bridge, executed, parked, checks } = setup(riskLevel, { action: "require_human_approval", request: {
      approvalId: "id", riskLevel, ...binding.fence, sessionId: "s", toolCallId: "call", toolName: "write",
      requestedAt: 10, expiresAt: 20, proposedAction: "write", impactSummary: "change", timeoutPolicy: "keep_waiting",
    } });
    assert.deepEqual(await bridge.invoke(call), { kind: "parked", approvalId: "id" });
    for (const change of [{ toolName: "other" }, { args: {} }]) {
      assert.deepEqual(await bridge.invoke({ ...call, ...change }), { kind: "denied", code: "TOOL_CALL_ID_CONFLICT" });
    }
    let accessed = false;
    const proxy = new Proxy({}, { getPrototypeOf() { accessed = true; return null; } });
    for (const args of [null, [], new Date(), proxy, { proxy }, { value: NaN },
      { get value() { accessed = true; return 1; } }]) {
      assert.equal((await bridge.invoke({ ...call, args: args as ToolArgs })).kind, "denied");
    }
    for (const bad of ["", " ", "a\0b", 1 as unknown as string]) {
      assert.equal((await bridge.invoke({ ...call, toolName: bad })).kind, "denied");
      assert.equal((await bridge.invoke({ ...call, toolCallId: bad })).kind, "denied");
    }
    bridge.markApprovalConsumed("id");
    assert.deepEqual(await bridge.invoke(call), { kind: "denied", code: "APPROVAL_ALREADY_CONSUMED" });
    assert.equal(accessed, false);
    assert.equal(checks(), 1);
    assert.deepEqual(parked, [["id", "call"]]);
    assert.deepEqual(executed, []);
  });
}

const request = { ...binding.fence, approvalId: "a".repeat(36), riskLevel: "L2_EXTERNAL_WRITE",
  sessionId: "s", toolCallId: "call", toolName: "write", requestedAt: 10, expiresAt: 20,
  proposedAction: "write", impactSummary: "change", timeoutPolicy: "keep_waiting" } as const;

test("park verdict must identify this run and call", async () => {
  for (const mismatch of [{ approvalId: "" }, { approvalId: " a" }, { approvalId: "a\0" },
    { taskId: "other" }, { attemptId: "other" }, { toolCallId: "other" }, { toolName: "other" }]) {
    const { bridge, parked, executed } = setup(request.riskLevel,
      { action: "require_human_approval", request: { ...request, ...mismatch } });
    assert.deepEqual(await bridge.invoke(call), { kind: "denied", code: "APPROVAL_VERDICT_MISMATCH" });
    assert.deepEqual([parked, executed], [[], []]);
  }
});

test("fence revoked during gate evaluation blocks original and rewritten dispatch", async () => {
  for (const modified of [true, false]) {
    const events: string[] = [];
    const bridge = new WorkerToolBridge({ binding, verifyToolCallIdentity: () => "claimed", classifier: { classify: () => "L0_READ" },
      gate: { async beforeToolCall() {
        await Promise.resolve();
        events.push("gate");
        return modified ? { action: "allow_with_modified_args", modifiedArgs: {}, reason: "policy" }
          : { action: "allow", args: call.args };
      } },
      async assertRunActive(run) {
        events.push("check:" + run.approvalRunFence);
        if (modified) throw new Error("unavailable");
        return false;
      },
      executor: { async execute() { events.push("execute"); return false; } },
    });
    assert.deepEqual(await bridge.invoke(call), { kind: "denied", code: "RUN_FENCE_REVOKED" });
    assert.deepEqual(events, ["gate", "check:fence"]);
  }
});

test("cold bridge checks persisted F1 call identity before low-risk dispatch", async t => {
  const root = mkdtempSync(join(tmpdir(), "holt-tool-"));
  const store = HoltStateStore.open(initDataDir(root).paths.dbFile);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const { coordinator, approvals, approvalExecution } = store;
  const { scheduling } = coordinator;
  scheduling.registerNode({ nodeId: "n", label: "Local", os: "linux", status: "online",
    lastHeartbeatAt: 10, engines: ["pi"], tags: [] });
  coordinator.setLimit({ scopeId: "n", maxSlots: 1, workspaceRefs: ["repo"] });
  new SqliteCardRoutingTxBridge({ db: store.db, now: () => 10, managedPlan: {
    baseOid: "b".repeat(40), model: "model", workspaceRef: "repo", prefixManifestRef: "manifest",
    prefix: { staticPrefixHash: "a".repeat(64), staticInputsRef: "inputs", promptVersion: "p", toolsetVersion: "t" },
  } }).create("task", { title: "Title", brief: "Goal" }, "interactive", 1);
  const first = scheduling.reserveNextSlot(10, {}, { workerRuntime: true })!;
  assert.ok(scheduling.confirmStarted(first.fence, 10).ok);
  const { taskId, attemptId } = first.fence;
  const key = { taskId, attemptId, approvalId: request.approvalId };
  let executions = 0, gates = 0;
  const executor = { async execute() { executions++; return true; } };
  const checks = {
    assertRunActive: () => true,
    verifyToolCallIdentity(input: { binding: typeof binding; toolCallId: string; argsFingerprint: string }) {
      return store.workerRuns.verifyAndRecordToolCall({ binding: input.binding, toolCallId: input.toolCallId,
        fingerprint: input.argsFingerprint, now: () => 12 });
    },
  };
  const low = new WorkerToolBridge({
    ...checks, binding: { fence: first.fence, approvalRunFence: first.gateFence!, turnNo: 1 },
    executor, classifier: { classify: () => "L0_READ" },
    gate: { async beforeToolCall() { return { action: "allow", args: call.args }; } },
  });
  assert.equal((await low.invoke({ ...call, toolCallId: "low" })).kind, "result");
  const original = new WorkerToolBridge({
    ...checks,
    binding: { fence: first.fence, approvalRunFence: first.gateFence!, turnNo: 1 },
    executor, classifier: { classify: () => request.riskLevel },
    gate: { async beforeToolCall(input) {
      assert.equal(new SqliteApprovalStore(store.db, { hotGraceMs: 2 }).createRequest({ ...key, ...call, binding: input.binding, now: () => 10, runFence: first.gateFence!, nowMs: 10,
        riskLevel: request.riskLevel, timeoutPolicy: request.timeoutPolicy, proposalHash: "b".repeat(64),
        proposal: { args: input.args as ToolArgs, rewritten: false, toolRevision: "1", policyRevision: "1",
          effectScope: "repo", proposedAction: "write", impactSummary: "change" } }).kind, "created");
      return { action: "require_human_approval", request: { ...request, ...key } };
    } },
  });
  assert.equal((await original.invoke(call)).kind, "parked");
  const now = () => 12;
  assert.ok(approvalExecution.releaseHotGrace({ ...key, expectedFence: first.gateFence!, now }));
  assert.ok(scheduling.confirmStopped(first.fence, now).ok);
  assert.equal(approvals.resolve({ ...key, source: "human", actorId: "alice", decision: "approve", now }).kind, "applied");
  assert.equal(approvalExecution.enqueueColdResume({ ...key, now }).kind, "queued");
  const next = scheduling.reserveNextSlot(now)!;
  assert.equal(next.fence.runEpoch, 2);
  assert.ok(scheduling.confirmStarted(next.fence, now).ok);
  assert.ok(approvalExecution.claimApprovedExecution({ ...key, now, path: "cold", binding: { fence: next.fence, turnNo: 2, approvalRunFence: next.gateFence! }, nextFence: next.gateFence! }).ok);
  assert.ok(approvalExecution.completeApprovedExecution({ ...key, now, runFence: next.gateFence!, result: {} }));
  for (const change of [{ toolName: "read" }, { args: { value: "changed" } }]) {
    const resumed = new WorkerToolBridge({
      binding: store.workerRuns.getActiveRun(next.fence, now)!.binding, executor,
      classifier: { classify: () => change.toolName ? "L0_READ" : "L1_LOCAL_REVERSIBLE" },
      ...checks,
      gate: { async beforeToolCall(input) { gates++; return { action: "allow", args: input.args as ToolArgs }; } },
    });
    assert.deepEqual(await resumed.invoke(call), { kind: "denied", code: "APPROVAL_ALREADY_CONSUMED" });
    assert.deepEqual(await resumed.invoke({ ...call, toolCallId: "low" }), { kind: "denied", code: "TOOL_RESULT_UNKNOWN" });
    assert.deepEqual(await low.invoke({ ...call, toolCallId: "late" }), { kind: "denied", code: "RUN_FENCE_REVOKED" });
    for (const toolCallId of ["call", "low"]) {
      assert.deepEqual(await resumed.invoke({ ...call, ...change, toolCallId }),
        { kind: "denied", code: "TOOL_CALL_ID_CONFLICT" });
    }
  }
  assert.deepEqual([gates, executions], [0, 1]);
  assert.equal(toolCallFingerprint("read", { nested: { b: 2, a: 1 } }),
    toolCallFingerprint("read", { nested: { a: 1, b: 2 } }));
});
