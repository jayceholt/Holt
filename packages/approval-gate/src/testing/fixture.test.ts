import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext } from "node:test";
import { initDataDir } from "@holt/bootstrap";
import { HoltStateStore } from "@holt/state-store";
import type {
  ApprovalDecision, ApprovalResolved, ApprovalTimeoutPolicy, ApprovalWaitingSignal,
  RiskLevel, SecretGuardPort, WorkerPreToolInput,
} from "@holt/contracts";
import { ApprovalGateManager } from "../index.js";

export const secret = "RAW_TOKEN_123";
export const fence = "f".repeat(36);
export const replacement = { body: "safe" };

export function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "holt-gate-"));
  const store = HoltStateStore.open(initDataDir(root).paths.dbFile);
  const { db, approvals } = store;
  t.after(() => {
    if (db.isOpen) store.close();
    rmSync(root, { recursive: true, force: true });
  });
  assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
  const state = {
    now: 10, policy: "auto_cancel" as ApprovalTimeoutPolicy, revision: "1", scope: "repo",
    risk: "L0_READ" as RiskLevel, failNotify: false, summary: "writes file",
  };
  const guard: SecretGuardPort = {
    async inspect(_, args) {
      if (args.raw) return { kind: "rewrite", args: replacement, reasonCode: secret };
      return JSON.stringify(args).includes(secret) ? { kind: "deny", reasonCode: secret } : { kind: "clean" };
    },
  };
  const waiting: ApprovalWaitingSignal[] = [];
  const resolved: ApprovalResolved[] = [];
  const errors: unknown[] = [];
  const manager = new ApprovalGateManager({
    store: approvals, clock: () => state.now, secretGuard: guard,
    riskClassifier: { classify(name, args) {
      if (name !== "write") throw new Error(secret);
      return args.sensitive ? "L3_HIGH_SENSITIVE" : state.risk;
    } },
    proposalBuilder: {
      validateArgs: (_, args) => !args.invalid,
      supportsSafeDowngrade: () => true,
      buildProposal: ({ args, rewritten }) => ({
        args, rewritten, effectScope: String(args.scope ?? state.scope), toolRevision: "1",
        policyRevision: state.revision, proposedAction: "write", impactSummary: state.summary,
      }),
    },
    policyResolver: { resolvePolicy: () => state.policy },
    authorizer: { canDecide: actor => actor === "alice" },
    coordinator: {
      async onApprovalWaiting(signal) {
        waiting.push(signal);
        if (state.failNotify) throw new Error("offline");
      },
      async onApprovalResolved(signal) {
        resolved.push(signal);
        if (state.failNotify) throw new Error("offline");
        return { kind: "queued_fast", taskId: signal.taskId };
      },
    },
    onCoordinatorError: error => errors.push(error),
  });
  function seed(taskId = "task"): WorkerPreToolInput {
    store.tasks.create({ taskId, nodeId: "local", sessionId: "session", engine: "pi", goal: "test",
      constraints: [], workspaceRef: "repo", memoryHints: [], createdAt: 1 });
    db.prepare("UPDATE task_ledger SET status='running', active_attempt_id='attempt', run_fence=? WHERE task_id=?")
      .run(fence, taskId);
    return { taskId, attemptId: "attempt", toolCallId: "call", phase: "before_tool_call",
      runFence: fence, caller: `worker:${taskId}`, toolName: "write", args: {}, riskLevel: "L2_EXTERNAL_WRITE" };
  }
  async function pending(input = seed()) {
    const result = await manager.beforeToolCall(input);
    assert.equal(result.action, "require_human_approval");
    return result.request;
  }
  function submit(approvalId: string, decision: ApprovalDecision, editedArgs?: Record<string, unknown>, actor = "alice") {
    return manager.submitApproval({ authenticatedActorId: actor,
      request: { approvalId, decision, editedArgs, decidedBy: "forged", decidedAt: 999 } });
  }
  function noLeak(...outputs: unknown[]) {
    for (const table of ["approval_requests", "mailbox_events"]) {
      outputs.push(db.prepare("SELECT * FROM " + table).all());
    }
    assert.ok(!JSON.stringify(outputs).includes(secret));
  }
  return { store, manager, state, guard, waiting, resolved, errors, seed, pending, submit, approvals, db, noLeak };
}
