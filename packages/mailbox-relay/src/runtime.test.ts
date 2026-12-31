import { workerReceiptId } from "@holt/contracts";
import { GitWorktreeManager, NodeSupervisor } from "@holt/task-coordinator";
import { ReportPump } from "./report-pump.js";
import { CoordinatorLock } from "@holt/state-store";
import { LocalAttemptOwnerStore, CoordinatorLifecycle, TaskCoordinator } from "@holt/task-coordinator";
import { join } from "node:path";
import { fixture } from "./fixture.js";


import assert from "node:assert/strict";
import test from "node:test";
import { reconcileNode, startMailboxRuntime, type RuntimePorts } from "./runtime.js";

function setup(checkObservations = true) {
  const log: string[] = [];
  const fence = { taskId: "task", attemptId: "live", nodeId: "node", runEpoch: 1 };
  const ports: RuntimePorts = {
    verifySchema(version) { log.push("v" + version); },
    async acquireOwnership() { log.push("lock"); return true; },
    async pauseSchedulingAndTools() { log.push("pause"); },
    async reconcileOwnersAndRuns() {
      log.push("reconcile");
      return [{ fence, process: "live", state: "active" },
        { fence: { ...fence, attemptId: "lost" }, process: "gone", state: "active" },
        { fence: { ...fence, attemptId: "park" }, process: "gone", state: "approval_park" },
        { fence: { ...fence, attemptId: "end" }, process: "gone", state: "terminal" }];
    },
    relay: { alarm() {}, async recoverReceived() { log.push("received"); } },
    approval: { async recoverOnStartup(stage, lost) {
      log.push(stage!);
      if (checkObservations) {
        assert.equal(lost!("task", "live"), false);
        assert.equal(lost!("task", "unknown"), false);
        assert.equal(lost!("task", "lost"), true);
      }
      return { ownershipVerified: true, dueProcessed: 0, dueResolved: 0, dueMarkedOverdue: 0,
        startedMarkedUncertain: 0, pendingFencesReleased: 0, readyFencesReleased: 0, readyReplayed: 0, mailboxReplayed: 0 };
    } },
    lifecycle: {
      markLost(f) { log.push("mark-" + f.attemptId); return true; },
      confirmStopped(f) { log.push("confirm-" + f.attemptId); return { ok: false, reason: "stale_or_not_draining" }; },
      sweepTimeouts() { log.push("sweep"); return []; },
      repairQueuesAndClaims() {
        log.push("repair");
        return { starting: [], held: [], draining: [], repairedQueueCount: 0, revokedClaimAttempts: 0 };
      },
      async replayOutboundMailbox() {
        log.push("outbound");
        return { started: 0, stopped: 0, woken: 0, broadcasted: 0, skipped: 0, errors: 0 };
      },
    },
    reports: { start() { log.push("reports"); return { async stop() {} }; } },
    async startSchedulingHeartbeatsAndDeadlines() { log.push("start"); },
    async shutdown() { log.push("shutdown"); },
  };
  return { log, ports };
}

test("exclusive staged recovery preserves live, parked and terminal workers", async () => {
  const { log, ports } = setup();
  await startMailboxRuntime(ports);
  assert.deepEqual(log, ["v7","lock","pause","reconcile","received","started","mark-lost","confirm-lost",
    "confirm-park","confirm-end","sweep","repair","remaining","outbound","start","reports"]);
});

test("failed ownership or interrupted recovery shuts down before dispatch", async () => {
  const { log, ports } = setup();
  await assert.rejects(startMailboxRuntime({ ...ports, acquireOwnership: async () => false }));
  assert.deepEqual(log, ["v7","shutdown"]);
  await assert.rejects(startMailboxRuntime({ ...ports, async reconcileOwnersAndRuns() { throw new Error("crash"); } }));
  assert.equal(log.at(-1), "shutdown");
  assert.ok(!log.includes("start"));
});

test("exclusive local lock and actual WAL generation reconciliation fail closed for unknown owners", async t => {
  const f = fixture(t);
  const first = new CoordinatorLock(f.file), second = new CoordinatorLock(f.file);
  const owners = LocalAttemptOwnerStore.open(join(f.root,"owners.db"));
  t.after(() => { first.release(); second.release(); owners.close(); });
  assert.ok(await first.acquire());
  assert.equal(await second.acquire(), false);
  assert.ok(first.owns());
  first.release();
  assert.ok(await second.acquire());
  const observations = await reconcileNode({ nodeId: "local", owners, runs: f.state.workerRuns,
    supervisor: { async confirmExternalStop() { assert.fail(); } }, async inspect() { assert.fail(); } });
  assert.equal(observations[0]?.process, "unknown");
});

test("crash after receipt commit recovers terminal before lost-session replacement and replays stop once", async t => {
  const f = fixture(t);
  const { ports } = setup();
  const lock = new CoordinatorLock(f.file);
  t.after(() => lock.release());
  f.receipts.persistReceipt(f.envelope, f.now);
  const revision = f.state.coordinator.getCard("task")!.revision;
  let stops = 0;
  const lifecycle = new CoordinatorLifecycle({ ...f.options, scheduler: f.scheduler, mailbox: f.state.mailbox,
    coordinator: new TaskCoordinator(f.options), resolveRuntime: () => ({
      async start() { assert.fail(); },
      async wake() { assert.fail(); },
      async stop() { stops++; return "stopped"; },
    }) });
  const runtime = await startMailboxRuntime({ ...ports, lifecycle, relay: f.relay, reports: f.reports, acquireOwnership: lock.acquire,
    async reconcileOwnersAndRuns() { return [{ fence: f.fence, process: "gone", state: "active" }]; },
    approval: { async recoverOnStartup() {
      assert.equal(f.receipts.get(f.eventId)?.outcome, "settled");
      return { ownershipVerified: lock.owns(), dueProcessed: 0, dueResolved: 0, dueMarkedOverdue: 0,
        startedMarkedUncertain: 0, pendingFencesReleased: 0, readyFencesReleased: 0, readyReplayed: 0, mailboxReplayed: 0 };
    } } });
  assert.equal(f.state.coordinator.getCard("task")?.revision, revision + 1);
  assert.equal(f.state.coordinator.getCurrentAttempt("task")?.attemptId, f.fence.attemptId);
  assert.equal(f.state.coordinator.getCurrentAttempt("task")?.slotPhase, "free");
  await new Promise(resolve => setImmediate(resolve));
  await runtime.stop();
  assert.equal(f.delivered.length, 1);
  await lifecycle.replayOutboundMailbox();
  assert.equal(stops, 1);
});

function restart(t: import("node:test").TestContext, starting = false) {
  const f = fixture(t, starting ? "a".repeat(40) : undefined);
  const owners = LocalAttemptOwnerStore.open(join(f.root, "owners.db"));
  t.after(() => owners.close());
  const owner = { ...f.fence, ownerToken: "exact", nowMs: f.now(), repoRoot: f.root, worktreePath: join(f.root, "tree") };
  owners.acquireForStart(owner);
  const supervisor = new NodeSupervisor({ nodeId: "local", ownerStore: owners, now: f.now,
    worktrees: new GitWorktreeManager({ worktreesRoot: join(f.root, "trees") }), resolveRepoRoot: () => f.root,
    sessionFactory: { async createSession() { assert.fail(); } } });
  const lifecycle = new CoordinatorLifecycle({ ...f.options, scheduler: f.scheduler, mailbox: f.state.mailbox,
    coordinator: new TaskCoordinator(f.options), resolveRuntime: () => supervisor });
  const { ports, log } = setup(false);
  const runtime = { ...ports, lifecycle, relay: f.relay,
    reconcileOwnersAndRuns: () => reconcileNode({ nodeId: "local", owners, supervisor, runs: f.state.workerRuns,
      async inspect(row) { return row.state === "live" ? "live" : "gone"; } }) };
  return { ...f, owners, owner, lifecycle, runtime, log };
}

test("live generation survives wake retries with a fresh supervisor", async t => {
  const f = restart(t);
  f.owners.markLive(f.fence.attemptId, 1, "exact", f.now());
  const wake = f.state.mailbox.listPending("outbound").find(e => e.payload.kind === "attempt.wake")!;
  const before = f.state.workerRuns.getActiveRun(f.fence, f.now);
  assert.ok(before && wake);
  const runtime = await startMailboxRuntime(f.runtime);
  await f.lifecycle.replayOutboundMailbox();
  assert.equal(f.state.mailbox.get(wake.eventId)?.consumed, false);
  assert.equal(f.state.coordinator.getCurrentAttempt("task")?.slotPhase, "held");
  assert.deepEqual(f.state.workerRuns.getActiveRun(f.fence, f.now), before);
  await runtime.stop();
});

for (const state of ["starting", "starting_stopping"]) {
  test("gone " + state + " owner releases a timed-out draining slot", async t => {
    const f = restart(t, true);
    if (state === "starting_stopping") f.owners.recordStopRequested(f.owner);
    f.clock.time = f.slot.startDeadline;
    f.lifecycle.sweepTimeouts();
    assert.equal(f.state.coordinator.getCurrentAttempt("task")?.slotPhase, "draining");
    const runtime = await startMailboxRuntime(f.runtime);
    assert.equal(f.owners.get(f.fence.attemptId)?.state, "stopped");
    assert.equal(f.state.coordinator.listAttempts("task").find(a => a.attemptId === f.fence.attemptId)?.slotPhase, "free");
    await runtime.stop();
  });
}

test("corrupt received retains its fence while a second attempt settles", async t => {
  const f = restart(t);
  f.state.coordinator.setLimit({ scopeId: "local", maxSlots: 2, workspaceRefs: ["repo"] });
  f.bridge.create("other", { title: "Other", brief: "Goal" }, "interactive", 2);
  const { fence } = f.scheduler.reserveNext()!;
  assert.ok(f.scheduler.confirmStarted(fence).ok);
  const receiptId = workerReceiptId(fence, 1);
  f.receipts.persistReceipt(f.envelope, f.now);
  f.receipts.persistReceipt({ ...f.envelope, fence, receiptId }, f.now);
  f.db.prepare("UPDATE mailbox_events SET payload_json='{}' WHERE event_id=?").run(f.eventId);
  const runtime = await startMailboxRuntime({ ...f.runtime, async reconcileOwnersAndRuns() {
    return [f.fence, fence].map(fence => ({ fence, process: "gone" as const, state: "active" as const }));
  } });
  assert.ok(f.errors.some(e => e instanceof Error && e.name === "WorkerReceiptConflictError"));
  assert.ok(f.state.workerRuns.getActiveRun(f.fence, f.now));
  assert.equal(f.receipts.get(f.eventId)?.outcome, "received");
  assert.equal(f.receipts.get(receiptId)?.outcome, "settled");
  assert.equal(f.state.coordinator.getCurrentAttempt("other")?.slotPhase, "free");
  await runtime.stop();
});

test("slow summary spans a lease while heartbeats renew and stop aborts generation", async t => {
  const f = restart(t);
  f.owners.markLive(f.fence.attemptId, 1, "exact", f.now());
  await f.relay.submit({ ...f.envelope, phase: "progress" });
  let request: AbortSignal | undefined;
  const reports = new ReportPump({ ...f.reportPorts, llm: { summarizeReceipt(_, { signal }) {
    request = signal;
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  } } });
  const runtime = await startMailboxRuntime({ ...f.runtime, reports });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(request && f.log.includes("start"));
  for (let i = 0; i < 4; i++) {
    f.clock.time += 10000;
    assert.ok(f.lifecycle.heartbeatAttempt(f.fence).ok);
  }
  await runtime.stop();
  assert.ok(request.aborted);
  assert.equal(f.receipts.get(f.eventId)?.reportLeaseUntil, null);
  assert.equal(f.log.at(-1), "shutdown");
});
