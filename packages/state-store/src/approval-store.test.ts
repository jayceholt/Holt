import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { initDataDir } from "@holt/bootstrap";
import type { CreateApprovalInput, ResolveApprovalInput, ToolArgs } from "@holt/contracts";
import { HoltStateStore, inImmediateTx } from "./index.js";

const expiry = 86_400_010;
const id = (n: number) => String(n).padStart(36, "0");
const human = (approvalId = id(1), time = 11) =>
  ({ approvalId, source: "human", actorId: "alice", decision: "approve", now: () => time } as const);
const timeout = { approvalId: id(1), source: "timeout", actorId: "system:timeout",
  decision: "auto_cancel", now: () => expiry } as const;

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "holt-approval-"));
  const file = initDataDir(root).paths.dbFile;
  const store = HoltStateStore.open(file);
  const { db, approvals: a } = store;
  t.after(() => {
    store.close();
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
  return { a, db, seed, task, events, file };
}

if (process.argv[2] === "approval-lock") {
  const store = HoltStateStore.open(process.argv[3]!);
  inImmediateTx(store.db, () => {
    // The simulated clock advances while the other writer is waiting.
    store.db.prepare("UPDATE task_ledger SET updated_at = ?").run(expiry);
    process.send!("locked");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
  });
  store.close();
  process.disconnect();
} else if (process.argv[2] === "approval-worker") {
  const store = HoltStateStore.open(process.argv[3]!);
  process.once("message", () => {
    const input = process.argv[4] === "timeout" ? timeout :
      { ...human(id(1), expiry - 1), decision: process.argv[4] as "approve" | "reject" };
    const result = store.approvals.resolve({ ...input, now: () => {
      assert.ok(store.db.isTransaction);
      return input.now();
    } });
    store.close();
    process.send!(result);
    process.disconnect();
  });
  process.send!("ready");
} else {
  test("atomic suspension, retry, conflicts and safe outbound summary", t => {
    const { a, seed, task, events } = setup(t);
    const input = seed();
    assert.equal(a.createRequest({ ...input, runFence: id(3) }).kind, "unavailable");
    assert.equal(a.createRequest(input).kind, "created");
    assert.equal(task().status, "waiting_approval");
    const record = a.get(id(1))!;
    assert.ok(Object.isFrozen(record) && Object.isFrozen(record.proposal.args));
    assert.deepEqual(a.getByCallKey(input), record);
    assert.deepEqual(a.listByTask(input.taskId), [record]);
    assert.deepEqual(a.createRequest({ ...input, approvalId: id(2) }), { kind: "existing", record });
    for (const change of [{ proposalHash: "b".repeat(64) }, { toolCallId: "other" }, { toolName: "other" }]) {
      assert.equal(a.createRequest({ ...input, ...change }).kind, "conflict");
    }
    assert.equal(events().length, 1);
    const event = events()[0]!;
    assert.equal(event.direction, "outbound");
    assert.equal(event.event_id, `approval:${id(1)}:requested`);
    assert.deepEqual(JSON.parse(String(event.payload_json)), {
      type: "approval.requested", taskId: "task1", approvalId: id(1), attemptId: "attempt",
      sessionId: "session", nodeId: "local", riskLevel: input.riskLevel, toolName: "write",
      actionSummary: "write file", details: "changes repo", timeoutPolicy: "auto_cancel",
      expiresAt: expiry, timestamp: 10,
    });
  });

  test("mailbox abort rolls back creation and late cancellation", t => {
    const { db, a, task, seed, events } = setup(t);
    const input = seed();
    const fault = "CREATE TEMP TRIGGER fault BEFORE INSERT ON mailbox_events BEGIN SELECT RAISE(ABORT,'fault'); END";
    db.exec(fault);
    assert.throws(() => a.createRequest(input), /fault/);
    assert.equal(task().status, "running");
    assert.equal(a.get(id(1)), undefined);
    db.exec("DROP TRIGGER fault");
    a.createRequest(input);
    db.exec(fault);
    assert.throws(() => a.resolve(human(id(1), expiry)), /fault/);
    assert.equal(a.get(id(1))?.phase, "pending");
    assert.equal(task().status, "waiting_approval");
    assert.equal(events().length, 1);
  });

  test("two WAL connections preserve first actor and decision on replay and conflict", t => {
    const { a, seed, events, file } = setup(t);
    const other = HoltStateStore.open(file);
    t.after(() => other.close());
    a.createRequest(seed());
    const result = a.resolve(human());
    assert.ok(result.kind === "applied");
    assert.deepEqual(other.approvals.resolve(human()), { kind: "replayed", resolution: result.resolution });
    for (const input of [{ ...human(), actorId: "bob" }, { ...human(), decision: "reject" as const }]) {
      assert.deepEqual(other.approvals.resolve(input), { kind: "conflict", resolution: result.resolution });
    }
    assert.equal(events().length, 2);
  });

  test("clock observes the lock holder's commit at expiry", { timeout: 10000 }, async t => {
    const { a, seed, file, task } = setup(t);
    a.createRequest(seed());
    const holder = fork(new URL(import.meta.url), ["approval-lock", file]);
    t.after(() => { if (holder.exitCode === null) holder.kill(); });
    const exit = once(holder, "exit");
    await once(holder, "message");
    assert.equal(task().updated_at, 10);
    const result = a.resolve({ ...human(), now: () => Number(task().updated_at) });
    assert.equal(result.kind, "expired");
    assert.equal(task().status, "cancelled");
    assert.equal((await exit)[0], 0);
  });

  for (const opponent of ["reject", "timeout"]) {
    test("independent WAL writers race approve against " + opponent, { timeout: 20000 }, async t => {
      const { a, seed, events, file, task } = setup(t);
      a.createRequest(seed());
      const workers = ["approve", opponent].map(role => {
        const child = fork(new URL(import.meta.url), ["approval-worker", file, role]);
        t.after(() => { if (child.exitCode === null) child.kill(); });
        return { child, ready: once(child, "message"), exit: once(child, "exit") };
      });
      await Promise.all(workers.map(w => w.ready));
      const replies = workers.map(w => once(w.child, "message"));
      workers.forEach(w => w.child.send("go"));
      const results = (await Promise.all(replies)).map(([result]) => result);
      for (const w of workers) assert.equal((await w.exit)[0], 0);
      assert.deepEqual(results.map(r => r.kind).sort(), ["applied", "conflict"]);
      assert.deepEqual(results[0].resolution, results[1].resolution);
      const winner = a.get(id(1))!;
      assert.equal(winner.outcome, results[0].resolution.decision);
      assert.equal(task().status, winner.outcome === "auto_cancel" ? "cancelled" : "waiting_approval");
      assert.deepEqual(events().map(e => e.event_id), ["requested", "resolved"].map(s => `approval:${id(1)}:${s}`));
      assert.equal(JSON.parse(String(events()[1]!.payload_json)).decision, winner.outcome);
    });
  }

  test("strict expiry boundary and immediate enforcement of each policy", t => {
    const { a, seed, task } = setup(t);
    a.createRequest(seed());
    assert.equal(a.resolve({ ...timeout, now: () => expiry - 1 }).kind, "invalid");
    assert.equal(a.resolve(human(id(1), expiry)).kind, "expired");
    assert.equal(task().run_fence, null);
    assert.equal(task().status, "cancelled");
    assert.equal(a.resolve(timeout).kind, "replayed");
    a.createRequest(seed(2, "downgrade"));
    assert.equal(a.resolve(human(id(2), expiry)).kind, "expired");
    assert.equal(a.get(id(2))?.outcome, "downgrade");
    assert.equal(a.get(id(2))?.phase, "ready");
    a.createRequest(seed(3));
    assert.equal(a.resolve(human(id(3), expiry - 1)).kind, "applied");
  });

  test("overdue once, clock rollback rejected, late approval accepted", t => {
    const { a, seed, events, db } = setup(t);
    a.createRequest(seed(1, "keep_waiting"));
    assert.equal(a.markOverdue(id(1), () => expiry - 1).kind, "skipped");
    assert.equal(a.markOverdue(id(1), () => { assert.ok(db.isTransaction); return expiry; }).kind, "marked");
    assert.equal(a.markOverdue(id(1), () => expiry + 1).kind, "skipped");
    assert.equal(a.get(id(1))?.overdueAt, expiry);
    assert.deepEqual(a.listDuePending(expiry), []);
    assert.equal(a.nextDueExpiresAt(), undefined);
    assert.equal(a.resolve(human()).kind, "invalid");
    assert.equal(a.resolve(human(id(1), expiry + 10000)).kind, "applied");
    assert.equal(events().filter(e => e.event_id === `approval:${id(1)}:overdue`).length, 1);
  });

  test("stale attempts cannot resolve, invalidation preserves prior decisions", t => {
    const { a, seed, db, events } = setup(t);
    a.createRequest(seed());
    db.exec("UPDATE task_ledger SET active_attempt_id = 'other'");
    assert.equal(a.resolve(human()).kind, "unavailable");
    a.createRequest(seed(2));
    a.resolve(human(id(2)));
    for (const n of [1, 2]) {
      const invalidate = () => a.invalidateAttemptApprovals("task" + n, "attempt", () => {
        assert.ok(db.isTransaction);
        return 0;
      });
      assert.equal(invalidate(), 1);
      assert.equal(invalidate(), 0);
      assert.equal(a.get(id(n))?.phase, "void");
    }
    assert.equal(a.get(id(1))?.outcome, "invalidated");
    assert.equal(a.get(id(1))?.decidedAt, 10);
    assert.equal(a.get(id(2))?.outcome, "approve");
    assert.equal(events().length, 4);
    const event = events().find(e => e.event_id === `approval:${id(1)}:resolved`)!;
    assert.equal(JSON.parse(String(event.payload_json)).decidedBy, "system:task");
  });

  test("recovery order, ties and limits", t => {
    const { a, seed, db } = setup(t);
    for (const n of [3, 2, 1]) a.createRequest(seed(n, "auto_cancel", n === 1 ? 11 : 10));
    assert.equal(a.nextDueExpiresAt(), expiry);
    assert.deepEqual(a.listDuePending(expiry).map(r => r.approvalId), [id(2), id(3)]);
    assert.deepEqual(a.listDuePending(expiry + 1, 1).map(r => r.approvalId), [id(2)]);
    for (const n of [3, 2, 1]) a.resolve(human(id(n), n === 2 ? 12 : 11));
    assert.deepEqual(a.listReady().map(r => r.approvalId), [id(1), id(3), id(2)]);
    assert.equal(a.listReady(1).length, 1);
    db.exec("UPDATE approval_requests SET phase = 'started'");
    assert.deepEqual(a.listStarted(2).map(r => r.taskId), ["task1", "task2"]);
    assert.equal(a.invalidateAttemptApprovals("task1", "attempt", () => 20), 0);
  });

  test("invalid inputs and canonical edit replay without invoking accessors", t => {
    const { a, seed, db } = setup(t);
    const input = seed();
    assert.throws(() => a.createRequest({ ...input, nowMs: Number.MAX_SAFE_INTEGER }));
    assert.throws(() => a.createRequest({ ...input, riskLevel: "L3_HIGH_SENSITIVE", timeoutPolicy: "downgrade" }));
    a.createRequest(input);
    let touched = false;
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const edit = { ...human(), decision: "edit_args" } as const;
    const stripped = [
      new Map([["allowDelete", false]]), new Set(["x"]), new Date(), /x/, Object(NaN),
      new WeakRef({}), new FinalizationRegistry(() => {}),
      [false].values(), "ab"[Symbol.iterator](), "ab".matchAll(/a/g),
    ].map(v => Object.setPrototypeOf(v, null));
    for (const value of [undefined, [], null, cycle, new Date(), { n: Infinity }, { n: "\0" },
      { n: "\ud800" }, new Proxy({}, {}), { get x() { touched = true; return 1; } },
      ...stripped, ...stripped.map(v => ({ restrictions: v })), { ["__proto__"]: 1 }]) {
      assert.equal(a.resolve({ ...edit, editedArgs: value as ToolArgs }).kind, "invalid");
    }
    assert.equal(touched, false);
    for (const bad of [{ ...timeout, actorId: "fake" }, { ...human(), editedArgs: {} },
      { ...human(), actorId: " " }, { ...human(), now: () => NaN }, { ...human(), source: "task" }]) {
      assert.equal(a.resolve(bad as ResolveApprovalInput).kind, "invalid");
    }
    const result = a.resolve({ ...edit, editedArgs: { z: [{ b: 1, a: 2 }], a: true } });
    assert.ok(result.kind === "applied");
    assert.equal(db.prepare("SELECT edited_args_json FROM approval_requests").get()?.edited_args_json,
      '{"a":true,"z":[{"a":2,"b":1}]}');
    assert.deepEqual(a.resolve({ ...edit, editedArgs: { a: true, z: [{ a: 2, b: 1 }] } }),
      { kind: "replayed", resolution: result.resolution });
    assert.equal(a.resolve({ ...edit, editedArgs: {} }).kind, "conflict");
  });
}
