import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext } from "node:test";
import { initDataDir } from "@holt/bootstrap";
import type { CreateApprovalInput } from "@holt/contracts";
import { HoltStateStore } from "../index.js";

export const expiry = 86_400_010;
export const id = (n: number) => String(n).padStart(36, "0");
export const human = (approvalId = id(1), time = 11) =>
  ({ approvalId, source: "human", actorId: "alice", decision: "approve", now: () => time } as const);
export const timeout = { approvalId: id(1), source: "timeout", actorId: "system:timeout",
  decision: "auto_cancel", now: () => expiry } as const;

export function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "holt-approval-"));
  const file = initDataDir(root).paths.dbFile;
  const store = HoltStateStore.open(file);
  const { db, approvals: a } = store;
  t.after(() => {
    if (db.isOpen) store.close();
    rmSync(root, { recursive: true, force: true });
  });
  function seed(n = 1, timeoutPolicy: CreateApprovalInput["timeoutPolicy"] = "auto_cancel", nowMs = 10): CreateApprovalInput {
    const taskId = "task" + n;
    store.tasks.create({ taskId, nodeId: "local", sessionId: "session", engine: "pi", goal: "test",
      constraints: [], workspaceRef: "repo", memoryHints: [], createdAt: 1 });
    db.prepare(`UPDATE task_ledger SET status = 'running', active_attempt_id = 'attempt',
      run_fence = ? WHERE task_id = ?`).run(id(0), taskId);
    return { taskId, approvalId: id(n), attemptId: "attempt", runFence: id(0), toolCallId: "call",
      toolName: "write", riskLevel: "L2_EXTERNAL_WRITE", timeoutPolicy, nowMs, proposalHash: "a".repeat(64),
      proposal: { args: { secret: "private" }, rewritten: false, toolRevision: "1", policyRevision: "1",
        effectScope: "repo", proposedAction: "write file", impactSummary: "changes repo" } };
  }
  const events = () => db.prepare("SELECT * FROM mailbox_events ORDER BY created_at, event_id").all();
  const task = () => db.prepare("SELECT * FROM task_ledger WHERE task_id = 'task1'").get()!;
  return { store, a, db, seed, task, events, file };
}
