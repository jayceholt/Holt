import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import type { ApprovalResumeIntent } from "@holt/contracts";
import type { MailboxRecoveryCursor, ApprovalRecoveryOptions } from "./index.js";
import { ApprovalDeadlinePump, ApprovalRecovery, shutdownApprovalSystem } from "./index.js";
import { fence, secret, setup } from "./testing/fixture.test.js";

function fixture(t: TestContext) {
  const f = setup(t);
  const executionStore = f.store.approvalExecution;
  const now = () => f.state.now;
  const options: ApprovalRecoveryOptions = {
    approvalStore: f.approvals, executionStore, manager: f.manager, clock: now,
    verifyCoordinatorOwnership: () => true, batchLimit: 1,
    coordinator: {
      async onApprovalWaiting() {},
      async onApprovalResolved(signal) {
        f.resolved.push(signal);
        return { kind: "queued_fast", taskId: signal.taskId };
      },
    },
  };
  async function ready(taskId: string) {
    const request = await f.pending(f.seed(taskId));
    assert.equal((await f.submit(request.approvalId, "approve")).kind, "applied");
    return { approvalId: request.approvalId, taskId, attemptId: "attempt", now };
  }
  async function started(taskId: string) {
    const key = await ready(taskId);
    const claim = executionStore.claimApprovedExecution({ ...key, path: "hot", nextFence: fence });
    assert.ok(claim.ok && claim.phase === "started");
    return key;
  }
  function listUnconsumedOutbound(limit = 32, after?: MailboxRecoveryCursor) {
    if (!after) return f.store.mailbox.listPending("outbound", limit);
    return f.db.prepare(`SELECT event_id FROM mailbox_events WHERE consumed = 0 AND direction = 'outbound'
      AND (created_at, event_id) > (?, ?) ORDER BY created_at, event_id LIMIT ?`)
      .all(after.createdAt, after.eventId, limit)
      .map(row => f.store.mailbox.get(row.event_id as string)!);
  }
  return { ...f, options, ready, started, executionStore, listUnconsumedOutbound };
}

test("ownership guard leaves due, pending, ready and started records and fences intact", async t => {
  const { options, pending, seed, ready, started, state, db } = fixture(t);
  state.now = (await pending(seed("due"))).expiresAt;
  await pending(seed("pending"));
  await ready("ready");
  await started("started");
  const snapshot = () => ["task_ledger", "approval_requests", "mailbox_events"].map(table =>
    db.prepare("SELECT * FROM " + table).all());
  const before = snapshot();
  const recovery = new ApprovalRecovery({ ...options, verifyCoordinatorOwnership: async () => false });
  const report = await recovery.recoverOnStartup();
  assert.ok(Object.isFrozen(report));
  assert.equal(report.ownershipVerified, false);
  assert.ok(Object.values(report).every(value => !value));
  assert.deepEqual(snapshot(), before);
  assert.throws(() => new ApprovalRecovery({ ...options, batchLimit: 0 }));
});

test("offline >24h sweeps every timeout policy and releases surviving pending fences", async t => {
  const { options, pending, seed, approvals, state, store, executionStore } = fixture(t);
  for (const policy of ["auto_cancel", "downgrade", "keep_waiting"] as const) {
    state.policy = policy;
    await pending(seed(policy));
  }
  state.now += 3 * 86_400_000;
  await pending(seed("future"));
  const recovery = new ApprovalRecovery(options);
  const report = await recovery.recoverOnStartup();
  assert.deepEqual([report.dueProcessed, report.dueResolved, report.dueMarkedOverdue], [3, 2, 1]);
  assert.equal(report.pendingFencesReleased, 2);
  assert.equal(approvals.listByTask("auto_cancel")[0]?.phase, "void");
  assert.equal(approvals.listByTask("downgrade")[0]?.outcome, "downgrade");
  assert.equal(approvals.listByTask("keep_waiting")[0]?.overdueAt, state.now);
  assert.equal(approvals.listByTask("future")[0]?.phase, "pending");
  assert.deepEqual(executionStore.getRunBinding("future"),
    { taskId: "future", attemptId: "attempt", status: "waiting_approval", runFence: null });
  assert.equal((await recovery.recoverOnStartup()).dueProcessed, 0);
  assert.equal(store.mailbox.listPending().filter(e => e.payload.type === "approval.overdue").length, 1);
});

test("ready waiting and queued tasks replay deterministic fast intents after session loss", async t => {
  const { options, ready, executionStore } = fixture(t);
  const waiting = await ready("waiting");
  const queued = await ready("queued");
  assert.ok(executionStore.releaseHotGrace({ ...queued, expectedFence: fence, sessionLost: true }));
  const original = executionStore.enqueueColdResume(queued);
  assert.equal(original.kind, "queued");
  const errors: unknown[] = [];
  const dispatched: ApprovalResumeIntent[] = [];
  const recovery = new ApprovalRecovery({ ...options, onRecoveryError: (_, error) => errors.push(error), coordinator: {
    async onApprovalWaiting() {},
    async onApprovalResolved(signal) {
      const result = executionStore.enqueueColdResume({ ...signal, now: () => 50 });
      if (result.kind !== "queued") throw Error("not queued");
      dispatched.push(result.intent);
      return { kind: "queued_fast", taskId: signal.taskId };
    },
  } });
  const first = await recovery.recoverOnStartup();
  assert.equal(errors.length, 0);
  const firstIntents = dispatched.splice(0);
  assert.equal(first.readyFencesReleased, 1);
  assert.equal(first.readyReplayed, 2);
  const second = await recovery.recoverOnStartup();
  assert.equal(errors.length, 0);
  assert.equal(second.readyReplayed, 2);
  assert.equal(second.readyFencesReleased, 0);
  assert.deepEqual(dispatched, firstIntents);
  const intents = new Map(firstIntents.map(intent => [intent.eventId, intent]));
  assert.equal(intents.size, 2);
  assert.deepEqual(intents.get(original.intent.eventId), original.intent);
  assert.deepEqual(intents.get("approval-resume:" + waiting.approvalId), {
    eventId: "approval-resume:" + waiting.approvalId, priority: "fast", createdAt: 50,
    kind: "approval_resolved", taskId: "waiting", attemptId: "attempt", approvalId: waiting.approvalId,
  });
});

test("INV-12 recovery quarantines started calls and preserves saved done results without dispatch", async t => {
  const { options, started, approvals, executionStore, resolved } = fixture(t);
  const orphan = await started("orphan");
  const done = await started("done");
  const saved = { ok: true, value: 42 };
  assert.ok(executionStore.completeApprovedExecution({ ...done, runFence: fence, result: saved }));
  const before = approvals.get(done.approvalId);
  resolved.length = 0;
  const report = await new ApprovalRecovery(options).recoverOnStartup();
  assert.equal(report.startedMarkedUncertain, 1);
  assert.equal(approvals.get(orphan.approvalId)?.phase, "uncertain");
  assert.equal(executionStore.getRunBinding("orphan")?.status, "failed");
  assert.equal(executionStore.getRunBinding("orphan")?.runFence, null);
  assert.deepEqual(approvals.get(done.approvalId), before);
  let toolInvocations = 0;
  function replay(key: typeof done) {
    const record = approvals.getByCallKey({ ...key, toolCallId: "call" });
    if (record?.phase === "done" && record.result !== null) return record.result;
    if (record?.phase === "uncertain") return "blocked";
    const claim = executionStore.claimApprovedExecution({ ...key, path: "hot", nextFence: fence });
    if (!claim.ok || claim.phase !== "started") return "ineligible";
    toolInvocations++;
    return { ok: true };
  }
  assert.deepEqual(replay(done), saved);
  assert.equal(toolInvocations, 0);
  assert.equal(replay(orphan), "blocked");
  assert.equal(toolInvocations, 0);
  assert.deepEqual(resolved, []);
  for (const key of [done, orphan]) {
    assert.equal(executionStore.claimApprovedExecution({ ...key, path: "hot", nextFence: fence }).ok, false);
  }
});

test("WAL recovery pages through tied timestamps despite a failed first delivery", async t => {
  const { options, pending, seed, ready, store, listUnconsumedOutbound, resolved } = fixture(t);
  for (let i = 0; i < 5; i++) {
    await pending(seed("pending-" + i));
    await ready("ready-" + i);
  }
  resolved.length = 0;
  const expected = store.mailbox.listPending("outbound").map(e => e.eventId);
  assert.ok(expected.length >= 5 && expected.every(id => id.startsWith("approval:")));
  const visited: string[] = [], delivered: string[] = [];
  const pages: number[] = [];
  const report = await new ApprovalRecovery({ ...options, batchLimit: 2, mailbox: {
    listUnconsumedOutbound(limit, after) {
      const page = listUnconsumedOutbound(limit, after);
      pages.push(page.length);
      return page;
    },
    deliver({ eventId }) {
      visited.push(eventId);
      if (eventId === expected[0]) throw Error("first delivery failed");
      delivered.push(eventId);
    },
    markConsumed(id) { store.mailbox.ack(id); },
  } }).recoverOnStartup();
  assert.equal(report.pendingFencesReleased, 5);
  assert.equal(report.readyReplayed, 5);
  assert.equal(new Set(resolved.map(r => r.taskId)).size, 5);
  assert.ok(pages.length >= 3 && pages.every(size => size <= 2));
  assert.deepEqual(visited, expected);
  assert.deepEqual(delivered, expected.slice(1));
  assert.equal(report.mailboxReplayed, expected.length - 1);
  assert.deepEqual(store.mailbox.listPending("outbound").map(e => e.eventId), [expected[0]]);
});

test("outbound replay deduplicates delivery after a crash before acknowledgement", async t => {
  const { options, pending, store, db, listUnconsumedOutbound } = fixture(t);
  const request = await pending();
  const [event] = store.mailbox.listPending("outbound");
  assert.ok(event && event.eventId.startsWith("approval:" + request.approvalId + ":"));
  const consumed = () => db.prepare("SELECT consumed FROM mailbox_events WHERE event_id = ?")
    .get(event.eventId)?.consumed;
  const seen = new Set<string>();
  const attempts: string[] = [];
  let deliveries = 0;
  let crash = true;
  const recovery = new ApprovalRecovery({ ...options, mailbox: {
    listUnconsumedOutbound,
    deliver({ eventId }) {
      attempts.push(eventId);
      if (seen.has(eventId)) return;
      seen.add(eventId);
      deliveries++;
    },
    markConsumed(id) {
      if (crash) throw Error("crash before ack");
      store.mailbox.ack(id);
    },
  } });
  assert.equal((await recovery.recoverOnStartup()).mailboxReplayed, 0);
  assert.equal(consumed(), 0);
  assert.equal(deliveries, 1);
  crash = false;
  assert.equal((await recovery.recoverOnStartup()).mailboxReplayed, 1);
  assert.equal(consumed(), 1);
  assert.equal(deliveries, 1);
  assert.equal((await recovery.recoverOnStartup()).mailboxReplayed, 0);
  assert.deepEqual(attempts, [event.eventId, event.eventId]);
});

test("ready and mailbox failures are isolated and only unconsumed deliveries retry", async t => {
  const { options, ready, store, listUnconsumedOutbound } = fixture(t);
  await ready("one");
  await ready("two");
  const stages: string[] = [], delivered: string[] = [];
  let fail = true;
  const recovery = new ApprovalRecovery({ ...options, onRecoveryError(stage) { stages.push(stage); },
    coordinator: { async onApprovalWaiting() {}, async onApprovalResolved(s) {
      if (s.taskId === "one") throw Error();
      return { kind: "queued_fast", taskId: s.taskId };
    } },
    mailbox: {
      listUnconsumedOutbound,
      deliver(event) {
        if (fail) { fail = false; throw Error(); }
        delivered.push(event.eventId);
      },
      markConsumed(id) { store.mailbox.ack(id); },
    },
  });
  const report = await recovery.recoverOnStartup();
  assert.equal(report.readyReplayed, 1);
  assert.equal(report.mailboxReplayed, 3);
  assert.deepEqual(stages, ["ready_replay", "mailbox_replay"]);
  assert.equal((await recovery.recoverOnStartup()).mailboxReplayed, 1);
  assert.equal((await recovery.recoverOnStartup()).mailboxReplayed, 0);
  assert.equal(new Set(delivered).size, 4);
  assert.equal(store.mailbox.listPending().length, 0);
});

for (const failure of [0, 1, 4]) {
  test("shutdown drains before close and preserves first failure at step " + failure, async t => {
    const { store, manager } = setup(t);
    const pump = new ApprovalDeadlinePump({ sweep: async () => ({ count: (await manager.resolveDue()).processed }) });
    pump.start();
    const order: number[] = [];
    function step(n: number) {
      order.push(n);
      if (n === failure || (failure && n === 5)) throw Error("step " + n);
    }
    const shutdown = shutdownApprovalSystem({
      stopAcceptingToolCalls: () => step(1),
      deadlinePump: { stop() { pump.stop(); step(2); }, async drain() { await pump.drain(); step(2.5); } },
      stopClaimingRecoveryTasks: () => step(3), drainInFlightTransactions: () => step(4),
      releaseHotSessionsAndSlots: () => step(5), closeStateStore() { store.close(); step(6); },
    });
    if (failure) await assert.rejects(shutdown, new RegExp("step " + failure));
    else await shutdown;
    assert.deepEqual(order, [1, 2, 2.5, 3, 4, 5, 6]);
    assert.equal(pump.isRunning(), false);
    assert.equal(store.db.isOpen, false);
  });
}

test("INV-13 guarded rewrite leaves no raw secret in any approval or mailbox column", async t => {
  const { pending, seed, submit, noLeak } = setup(t);
  const request = await pending({ ...seed(), args: { raw: secret } });
  assert.equal((await submit(request.approvalId, "approve")).kind, "applied");
  noLeak();
});

test("all production approval-gate sources respect dependency boundaries", () => {
  const root = new URL("../src/", import.meta.url);
  for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
    assert.doesNotMatch(readFileSync(new URL(file, root), "utf8"),
      /node:sqlite|@holt\/(state-store|bootstrap|task-coordinator)|\bmemory\.[jt]s/, file);
  }
});

test("live started and waiting attempts survive recovery without hiding dead workers", async t => {
  const { options, started, approvals, pending, seed, executionStore, ready } = fixture(t);
  const live = await started("live");
  const dead = await started("dead");
  await pending(seed("waiting"));
  await ready("ready");
  const report = await new ApprovalRecovery({ ...options, isAttemptLive: async id => id !== "dead" }).recoverOnStartup();
  assert.equal(report.startedMarkedUncertain, 1);
  assert.equal(approvals.get(live.approvalId)?.phase, "started");
  assert.equal(approvals.get(dead.approvalId)?.phase, "uncertain");
  for (const id of ["waiting", "ready"]) assert.equal(executionStore.getRunBinding(id)?.runFence, fence);
});

test("staged recovery requires affirmative orphan evidence and respects live owners", async t => {
  const f = fixture(t);
  for (const id of ["live","gone","unknown"]) await f.started(id);
  const recovery = new ApprovalRecovery({ ...f.options, isAttemptLive: id => id === "live" });
  const report = await recovery.recoverOnStartup("started", id => id !== "unknown");
  assert.equal(report.startedMarkedUncertain, 1);
  assert.equal((await recovery.recoverOnStartup("remaining", () => true)).startedMarkedUncertain, 0);
  assert.deepEqual(f.approvals.listStarted(5).map(a => a.taskId).sort(), ["live","unknown"]);
});
