import { ApprovalGateManager, ApprovalRecovery } from "@holt/approval-gate";
import { SqliteApprovalStore } from "@holt/state-store";
import { WorkerToolBridge } from "./tool-bridge.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { initDataDir } from "@holt/bootstrap";
import {
  computeStaticPrefixHash, workerReceiptId, type DriverLaunch, type DriverStepInput, type DriverToolPort,
  type EngineSession, type WorkerDriverV2,
} from "@holt/contracts";
import { HoltStateStore, SqliteCardRoutingTxBridge, SqliteCoordinatorCardInboxTx,
  SqliteWorkerCheckpointStore } from "@holt/state-store";
import { CoordinatorLifecycle, GitWorktreeManager, LocalAttemptOwnerStore, NodeSupervisor,
  TaskCoordinator, TaskCoordinatorApprovalBridge, TaskScheduler } from "@holt/task-coordinator";
import { CheckpointSessionLoop, EngineGateway, WakeLatch, WorkerPrefixMismatchError } from "./index.js";

function repository(root: string) {
  const repo = join(root, "repo");
  mkdirSync(repo);
  const git = (args: string[], input = "") =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8", input }).trim();
  git(["init", "-q"]);
  const tree = git(["mktree"]);
  const author = "Fixture <test@example.invalid> 1700000000 +0000";
  const baseOid = git(["hash-object", "-t", "commit", "-w", "--stdin"],
    `tree ${tree}\nauthor ${author}\ncommitter ${author}\n\nFixture\n`);
  git(["update-ref", "HEAD", baseOid]);
  return { repo, baseOid };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

class FakeDriver implements WorkerDriverV2 {
  readonly engine = "pi";
  readonly steps: DriverStepInput[] = [];
  readonly entered = deferred();
  readonly release = deferred();
  readonly closed = deferred();
  stopBehavior = "normal";
  firstPhase: "progress" | "done" = "done";
  openCount = 0;
  stopCount = 0;
  toolCalls = 0;
  async probe(): Promise<never> { throw new Error("Unexpected probe"); }
  async open(launch: DriverLaunch, tools: DriverToolPort): Promise<EngineSession> {
    this.openCount++;
    assert.deepEqual(launch.systemStatic, ["system"]);

    return {
      step: async input => {
        if (!this.steps.length) await tools.invoke({ toolCallId: "call", toolName: "test", args: {} });
        this.steps.push(input);
        this.entered.resolve();
        await this.release.promise;
        if (this.stopBehavior === "reject step") throw new Error("step cancelled");
        return { phase: this.steps.length === 1 ? this.firstPhase : "done", summary: "Done", guidanceApplied: !!input.guidance, artifactRefs: [],
          tokenUsage: { inputTokens: 2, outputTokens: 1, cacheReadTokens: 0 } };
      },
      stop: async () => {
        this.stopCount++;
        if (this.stopBehavior === "throw stop") throw new Error("stop failed");
        if (this.stopBehavior === "unconfirmed") return "unconfirmed";
        this.release.resolve();
        this.closed.resolve();
        return "stopped";
      },
    };
  }
}

test("WakeLatch remembers a signal between snapshot and wait", { timeout: 1000 }, async () => {
  const latch = new WakeLatch();
  const observed = latch.snapshot();
  latch.signal();
  await latch.wait(observed);
});

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "holt-engine-"));
  const { repo, baseOid } = repository(root);
  const store = HoltStateStore.open(initDataDir(join(root, "data")).paths.dbFile);
  const ownerStore = LocalAttemptOwnerStore.open(join(root, "owners.db"));
  t.after(() => { ownerStore.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  const now = () => 10;
  const { db, coordinator: state, mailbox, workerReceipts } = store;
  const cardInbox = new SqliteCoordinatorCardInboxTx(db);
  state.scheduling.registerNode({ nodeId: "local", label: "Local", os: "linux", status: "online",
    lastHeartbeatAt: 10, engines: ["pi"], tags: [] });
  state.setLimit({ scopeId: "local", maxSlots: 2, workspaceRefs: ["repo"] });
  const prefix = { staticPrefixHash: computeStaticPrefixHash(["system"]), promptVersion: "p",
    toolsetVersion: "t", staticInputsRef: "inputs" };
  const bridge = new SqliteCardRoutingTxBridge({ db, now, managedPlan: { baseOid,
    workspaceRef: "repo", model: "test", prefix, prefixManifestRef: "manifest" } });
  bridge.create("task", { title: "Title", brief: "Goal" }, "interactive", 1);
  const options = { store: state, cardInbox, now, workerRuntime: true };
  const scheduler = new TaskScheduler(options);
  const slot = scheduler.reserveNext()!;
  return { root, repo, store, ownerStore, now, db, state, mailbox, workerReceipts, cardInbox, bridge,
    options, scheduler, slot, prefix };
}

for (const mismatch of [false, true]) {
  test("M5-I09 real supervisor activation and " + (mismatch ? "prefix failure" : "warm guidance settlement"),
    { timeout: 15000 }, async t => {
      const { root, repo, store, ownerStore, now, db, state, mailbox, workerReceipts, cardInbox, bridge,
        options, scheduler, slot } = setup(t);
      const { fence } = slot;
      const driver = new FakeDriver();
      const fault = deferred();
      let error: unknown;
      const outcomes: string[] = [];
      const gateway = new EngineGateway({
        drivers: [driver], now, prefixLoader: { async load() { return [mismatch ? "wrong" : "system"]; } },
        runLookup: { getActiveRun: f => store.workerRuns.getActiveRun(f, now) },
        checkpoint: new SqliteWorkerCheckpointStore(db, now),
        createToolPort: () => ({ async invoke() { driver.toolCalls++; return { kind: "denied", code: "test" }; } }),
        onSessionFault(_fence, _reason, cause) { error = cause; fault.resolve(); },
        receiptSink: { async submit(envelope) {
          workerReceipts.persistReceipt(envelope, now);
          const result = workerReceipts.settleReceipt({ eventId: envelope.receiptId, now, artifactStatus: "verified",
            attempts: state.attempts, cardInbox });
          if (result.kind === "already_settled") throw new Error("Duplicate receipt");
          outcomes.push(result.kind);
          return { outcome: result.kind };
        } },
      });
      const worktreesRoot = join(root, "worktrees");
      mkdirSync(worktreesRoot);
      const runtime = new NodeSupervisor({ nodeId: "local", ownerStore, now, resolveRepoRoot: () => repo,
        sessionFactory: gateway, worktrees: new GitWorktreeManager({ worktreesRoot }) });
      const lifecycle = new CoordinatorLifecycle({ ...options, scheduler, mailbox,
        coordinator: new TaskCoordinator(options), resolveRuntime: () => runtime });
      await runtime.start(slot);
      await runtime.wake(fence, "card_inbox");
      assert.equal(state.getCurrentAttempt("task")?.slotPhase, "starting");
      assert.deepEqual([driver.openCount, driver.steps.length, driver.toolCalls], [0, 0, 0]);
      if (mismatch) {
        assert.ok(scheduler.confirmStarted(fence).ok);
        const disconnected = new CoordinatorLifecycle({ ...options, scheduler, mailbox,
          coordinator: new TaskCoordinator(options), resolveRuntime: () => ({
            start: input => runtime.start(input), stop: f => runtime.stop(f),
            async wake() { throw new Error("transport interrupted"); },
          }) });
        assert.equal((await disconnected.replayOutboundMailbox()).errors, 1);
        assert.equal(mailbox.listPending().filter(e => e.payload.reason === "run_confirmed").length, 1);
        assert.equal(driver.openCount, 0);
      }
      const replay = await lifecycle.replayOutboundMailbox();
      assert.equal(replay.errors, 0);
      assert.equal(replay.woken, 1);
      assert.ok(!mailbox.listPending().some(e => e.payload.reason === "run_confirmed"));
      if (mismatch) {
        await fault.promise;
        assert.ok(error instanceof WorkerPrefixMismatchError);
        assert.equal(error.code, "WORKER_PREFIX_MISMATCH");
        assert.equal(driver.openCount, 0);
      } else {
        await Promise.race([driver.entered.promise, fault.promise]);
        assert.ifError(error);
        store.ingressInbox.enqueue({ sourceEventId: "guide", category: "prompt", payload: {},
          laneKey: "lane", priority: "normal", createdAt: 10 });
        bridge.append({ cardId: "task", revision: slot.revision }, { kind: "inspection", originSeq: 1, sourceEventId: "guide",
          wake: { wakeId: "w", triggerId: "t", eventSummary: "additional", suggestedGoal: "goal", createdAt: 10 } });
        assert.equal((await lifecycle.replayOutboundMailbox()).woken, 1);
        driver.release.resolve();
        await driver.closed.promise;
        assert.ifError(error);
        assert.deepEqual(outcomes, ["continue_card_inbox", "settled"]);
        assert.equal(driver.openCount, 1);
        assert.equal(driver.toolCalls, 1);
        const message = store.cardInbox.listByCard("task")[0]!;
        assert.equal(message.status, "acted");
        assert.deepEqual(driver.steps[1], { turnNo: 2, guidance: { cardSeq: message.cardSeq, text: "additional" } });
        assert.equal(workerReceipts.get(workerReceiptId(fence, 2))?.appliedThrough, message.cardSeq);
        assert.equal(state.getCard("task")?.status, "done");
      }
      assert.equal(await runtime.stop(fence), "stopped");
    });
}

test("gateway production sources depend only on contracts and built-ins", () => {
  const src = fileURLToPath(new URL("../src/", import.meta.url));
  for (const file of readdirSync(src, { recursive: true, encoding: "utf8" })) {
    if (file.endsWith(".ts") && !file.endsWith(".test.ts")) {
      assert.doesNotMatch(readFileSync(join(src, file), "utf8"), /node:sqlite|@holt\/state-store/);
    }
  }
});

for (const scenario of ["stale", "blocked", "withdrawn", "approval", "stop",
  "unconfirmed", "throw stop", "reject step", "dispatch mismatch", "driver mismatch"]) {
  test("checkpoint loop handles " + scenario, { timeout: 5000 }, async t => {
    const { slot, scheduler, store, now } = setup(t);
    assert.ok(scheduler.confirmStarted(slot.fence).ok);
    const active = store.workerRuns.getActiveRun(slot.fence, now)!;
    const driver = new FakeDriver();
    driver.stopBehavior = scenario;
    const start = scenario === "dispatch mismatch"
      ? { ...slot, dispatch: { ...slot.dispatch, engine: "agy" as const } } : slot;
    const selected = scenario === "driver mismatch"
      ? { engine: "agy" as const, open: driver.open.bind(driver), probe: driver.probe.bind(driver) } : driver;
    let loads = 0, tools = 0, receipts = 0, checks = 0;
    let error: unknown;
    const loop = new CheckpointSessionLoop({ start, branch: "test", worktreeDir: "." }, selected, {
      runLookup: { getActiveRun: () => active },
      prefixLoader: { async load() { loads++; return ["system"]; } },
      createToolPort() { tools++; return { async invoke() { return { kind: "denied", code: "test" }; } }; },
      checkpoint: {
        claimWithGuidance() {
          checks++;
          if (scenario === "stale") return { kind: "stale_fence" };
          if (scenario === "blocked" && checks === 1) return { kind: "blocked_head" };
          return { kind: "empty" };
        },
        beginApply() { throw new Error("unexpected apply"); },
      },
      receiptSink: { async submit() { return { outcome: ++receipts === 1 ? "continue_card_inbox" : "settled" }; } },
      onSessionFault(_fence, _reason, cause) { error = cause; },
    });
    await loop.wake("run_confirmed");
    await new Promise<void>(resolve => setImmediate(resolve));
    if (scenario.endsWith("mismatch")) {
      assert.match(String(error), /Engine mismatch/);
      assert.deepEqual([loads, tools, driver.openCount], [0, 0, 0]);
      return;
    }
    if (scenario === "stale" || scenario === "blocked") {
      assert.equal(driver.steps.length, 0);
      assert.equal(driver.stopCount, scenario === "stale" ? 1 : 0);
      if (scenario === "blocked") {
        await loop.wake("card_inbox");
        await driver.entered.promise;
      }
    } else {
      assert.equal(driver.steps.length, 1);
      if (scenario === "approval" || scenario === "withdrawn") {
        if (scenario === "approval") await loop.wake("approval_resolved");
        driver.release.resolve();
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(checks, 2);
        assert.equal(driver.steps.length, 1);
      }
    }
    const stopping = loop.stop();
    assert.equal(driver.stopCount, 1);
    if (scenario === "unconfirmed" || scenario === "throw stop") {
      assert.equal(await stopping, "unconfirmed");
      driver.stopBehavior = "normal";
      assert.deepEqual(await Promise.all([loop.stop(), loop.stop()]), ["stopped", "stopped"]);
      assert.equal(await loop.stop(), "stopped");
      assert.equal(driver.stopCount, 2);
    } else {
      assert.equal(await stopping, "stopped");
      assert.equal(driver.stopCount, 1);
    }
    assert.equal(receipts, scenario === "approval" || scenario === "withdrawn" ? 1 : 0);
    assert.ifError(error);
  });
}

test("checkpoint loop reclaims an unstarted head at lease expiry without another wake", { timeout: 5000 }, async t => {
  const { slot, scheduler, store, db, bridge } = setup(t);
  assert.ok(scheduler.confirmStarted(slot.fence).ok);
  store.ingressInbox.enqueue({ sourceEventId: "guide", category: "prompt", payload: {},
    laneKey: "lane", priority: "normal", createdAt: 10 });
  bridge.append({ cardId: "task", revision: slot.revision }, { kind: "inspection", originSeq: 1, sourceEventId: "guide",
    wake: { wakeId: "w", triggerId: "t", eventSummary: "additional", suggestedGoal: "goal", createdAt: 10 } });
  const active = store.workerRuns.getActiveRun(slot.fence, () => 10)!;
  let started: number | undefined;
  const now = () => started === undefined ? 10 : 10 + (Date.now() - started);
  const checkpoint = new SqliteWorkerCheckpointStore(db, now);
  const first = checkpoint.claimWithGuidance(active.binding, active.engine, 20);
  assert.ok(first.kind === "claimed");
  const driver = new FakeDriver();
  driver.release.resolve();
  const receipts: unknown[] = [];
  const loop = new CheckpointSessionLoop({ start: slot, branch: "test", worktreeDir: "." }, driver, {
    now, runLookup: { getActiveRun: () => active },
    prefixLoader: { async load() { return ["system"]; } },
    checkpoint: {
      claimWithGuidance(binding, engine, leaseMs) {
        const result = checkpoint.claimWithGuidance(binding, engine, leaseMs);
        if (result.kind === "blocked_head") started ??= Date.now();
        return result;
      },
      beginApply: checkpoint.beginApply.bind(checkpoint),
    },
    receiptSink: { async submit(envelope) { receipts.push(envelope.appliedClaim); return { outcome: "settled" }; } },
  });
  await loop.wake("run_confirmed");
  await driver.closed.promise;
  assert.ok(started !== undefined);
  assert.deepEqual(driver.steps, [{ turnNo: 1, guidance: { cardSeq: first.token.cardSeq, text: "additional" } }]);
  assert.deepEqual(receipts, [{ ...first.token, claimEpoch: first.token.claimEpoch + 1 }]);
});

function requestApproval(store: HoltStateStore, slot: ReturnType<typeof setup>["slot"]) {
  const { taskId, attemptId } = slot.fence;
  const key = { taskId, attemptId, approvalId: "a".repeat(36) };
  assert.equal(store.approvals.createRequest({ ...key, now: () => 10, binding: { fence: slot.fence, turnNo: 1, approvalRunFence: slot.gateFence! }, runFence: slot.gateFence!, toolCallId: "call",
    toolName: "write", riskLevel: "L2_EXTERNAL_WRITE", timeoutPolicy: "keep_waiting", nowMs: 10,
    proposalHash: "a".repeat(64), proposal: { args: { path: "original" }, rewritten: false,
      toolRevision: "1", policyRevision: "1", effectScope: "repo", proposedAction: "write", impactSummary: "change" },
  }).kind, "created");
  return key;
}

for (const decision of ["approve", "edit_args", "reject"] as const) test("M5-I11 hot resume " + decision,
  { timeout: 10000 }, async t => {
    const { slot, store, db, scheduler, options, mailbox } = setup(t);
    assert.ok(scheduler.confirmStarted(slot.fence).ok);
    const driver = new FakeDriver();
    const now = () => 11;
    driver.firstPhase = "progress";
    const paused = deferred();
    const checked: unknown[] = [];
    let loop: CheckpointSessionLoop;
    const bridge = new TaskCoordinatorApprovalBridge({
      approvalStore: store.approvals, executionStore: store.approvalExecution, clock: now,
      hotSessions: { get: (taskId, attemptId) => ({ taskId, attemptId, runFence: slot.gateFence!,
        wake: () => loop.wake("approval_resolved"), release() {} }), releaseSlot() {} }, coldQueue: { enqueueFast() {} },
      secretGuard: { async inspect(_, args) { checked.push(args); return { kind: "clean" }; } },
      riskClassifier: { classify(_, args) { checked.push(args); return "L2_EXTERNAL_WRITE"; } },
    });
    t.after(() => bridge.dispose());

    loop = new CheckpointSessionLoop({ start: slot, branch: "test", worktreeDir: "." }, driver, {
      now, prefixLoader: { async load() { return ["system"]; } },
      checkpoint: new SqliteWorkerCheckpointStore(db, now),
      runLookup: { getActiveRun: f => store.workerRuns.getActiveRun(f, now),
        getApprovalRun: f => store.workerRuns.getApprovalRun(f, now),
        getWaitingApprovalId: f => store.workerRuns.getWaitingApprovalId(f),
        isWaitingApproval(f) {
          const waiting = store.workerRuns.isWaitingApproval(f);
          if (waiting) paused.resolve();
          return waiting;
        } },
      executeApproval: bridge.createApprovalResolver(async ({ args }) => { checked.push(args); return { ok: true }; }),
      receiptSink: { async submit() { return { outcome: "settled" }; } },
    });
    await loop.wake("run_confirmed");
    await driver.entered.promise;
    const key = requestApproval(store, slot);
    driver.release.resolve();
    await paused.promise;
    assert.equal(driver.stopCount, 0);
    const resolution = store.approvals.resolve({ ...key, source: "human", actorId: "alice", decision,
      ...(decision === "edit_args" && { editedArgs: { path: "edited" } }), now });
    assert.ok(resolution.kind === "applied");
    const lifecycle = new CoordinatorLifecycle({ ...options, scheduler, mailbox,
      coordinator: new TaskCoordinator(options), resolveRuntime: () => undefined, onBroadcastEvent() {} });
    await lifecycle.replayOutboundMailbox();
    assert.equal(mailbox.listPending("outbound").filter(e => e.eventId.startsWith("approval:")).length, 2);
    const resumed = { approvalId: key.approvalId, result: decision === "reject"
      ? { code: "APPROVAL_REJECTED", status: "denied", retrySameCall: false } : { ok: true } };
    assert.equal((await bridge.onApprovalResolved(resolution.resolution)).kind, "resumed_hot");
    await driver.closed.promise;
    assert.equal(driver.openCount, 1);
    assert.deepEqual(checked, decision === "reject" ? [] : Array(3).fill({ path: decision === "edit_args" ? "edited" : "original" }));
    assert.deepEqual(driver.steps, [{ turnNo: 1 }, { turnNo: 1, resumedToolResult: resumed }]);
  });

for (const ready of [true, false]) {
  test("M5-I12/13 confirmed crash isolates worktrees and invalidates old " + (ready ? "ready" : "pending"), async t => {
    const { slot, state, scheduler, store, root, repo, options, mailbox, bridge, db, cardInbox } = setup(t);
    const { fence } = slot;
    state.setLimit({ scopeId: "local", maxSlots: 1, workspaceRefs: ["repo"] });
    assert.ok(scheduler.confirmStarted(fence).ok);
    const worktreesRoot = join(root, "worktrees");
    mkdirSync(worktreesRoot);
    const manager = new GitWorktreeManager({ worktreesRoot });
    const old = await manager.ensureWorktree({ repoRoot: repo, attemptId: fence.attemptId, baseOid: slot.baseOid });
    const key = requestApproval(store, slot);
    if (ready) assert.equal(store.approvals.resolve({ ...key, source: "human", decision: "approve",
      actorId: "alice", now: () => 11 }).kind, "applied");
    db.exec(`UPDATE task_attempt_schedules SET artifact_refs_json='["artifact://local/task/old"]';
      UPDATE task_ledger SET artifact_refs_json='["artifact://local/task/old"]';
      UPDATE task_attempts SET artifact_refs_json='["artifact://local/task/old"]'`);
    const event = "worker-recovery:" + fence.attemptId + ":" + fence.runEpoch;
    assert.throws(() => state.cancelCard({ kind: "cancel", taskId: "task", sourceEventId: event },
      { nowMs: 12, cardInbox }), { code: "invalid_command" });
    bridge.create("other", { title: "Other", brief: "Goal" }, "interactive", 2);
    assert.ok(state.scheduling.markDrainingForSessionLost(fence, 12));
    let stops = 0;
    const lifecycle = new CoordinatorLifecycle({ ...options, scheduler, mailbox, coordinator: new TaskCoordinator(options),
      resolveRuntime: () => ({ async start() {}, async wake() { return "accepted"; },
        async stop() { stops++; return "unconfirmed"; } }) });
    await lifecycle.replayOutboundMailbox();
    assert.equal(stops, 1);
    assert.equal(state.getCurrentAttempt("task")?.slotPhase, "draining");
    assert.equal(state.countOccupiedSlots(), 1);
    assert.equal(state.scheduling.reserveNextSlot(13), undefined);
    const result = state.scheduling.confirmStopped(fence, 14);
    assert.ok(result.ok && result.recoveryMode === "replace_attempt" && result.replacementAttemptId);
    const next = result.replacementAttemptId;
    assert.match(next, /^[0-9a-f]{32}$/);
    assert.notEqual(next, fence.attemptId);
    assert.equal(state.getAttempt(fence.attemptId)?.status, "superseded");
    assert.deepEqual(state.getAttempt(fence.attemptId)?.artifactRefs, ["artifact://local/task/old"]);
    assert.equal(state.getCurrentAttempt("task")?.attemptId, next);
    assert.equal(state.getCommandResult(event)?.attemptId, next);
    assert.equal(state.scheduling.confirmStopped(fence, 15).ok, false);
    assert.equal(store.approvals.get(key.approvalId)?.phase, "void");
    assert.equal(store.approvalExecution.claimApprovedExecution({ ...key, attemptId: next, path: "cold",
      nextFence: slot.gateFence!, now: () => 15 }).ok, false);
    state.scheduling.verifyAndRepairOnStartup(15);
    assert.equal(state.getCard("task")?.status, "queued");
    assert.equal(db.prepare("SELECT artifact_refs_json FROM task_ledger WHERE task_id='task'").get()?.artifact_refs_json, "[]");
    const replacement = await manager.ensureWorktree({ repoRoot: repo, attemptId: next,
      baseOid: state.getCurrentAttempt("task")!.baseOid });
    assert.equal(replacement.directory, join(worktreesRoot, "a-" + next));
    assert.notEqual(old.directory, replacement.directory);
    assert.equal(replacement.created, true);
    assert.notEqual(readFileSync(join(old.directory, ".git"), "utf8"),
      readFileSync(join(replacement.directory, ".git"), "utf8"));
  });
}

test("unguided park waits for its own result and a duplicate wake cannot suppress the resumed receipt",
  { timeout: 5000 }, async t => {
    const { slot, scheduler, store, now } = setup(t);
    assert.ok(scheduler.confirmStarted(slot.fence).ok);
    const active = store.workerRuns.getActiveRun(slot.fence, now)!;
    const steps: DriverStepInput[] = [];
    const entered = deferred(), finish = deferred(), closed = deferred();
    let resolution: DriverStepInput["resumedToolResult"];
    let claims = 0, receipts = 0;
    const driver: WorkerDriverV2 = {
      engine: "pi", async probe(): Promise<never> { throw new Error(); },
      async open(_, tools) {
        return {
          async step(input) {
            steps.push(input);
            if (steps.length === 1) await tools.invoke({ toolCallId: "c", toolName: "write", args: {} });
            else { entered.resolve(); await finish.promise; }
            return { phase: "done", summary: "done", guidanceApplied: false, artifactRefs: [],
              tokenUsage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0 } };
          },
          async stop() { closed.resolve(); return "stopped"; },
        };
      },
    };
    const loop = new CheckpointSessionLoop({ start: slot, branch: "test", worktreeDir: "." }, driver, {
      runLookup: { getActiveRun: () => active },
      prefixLoader: { async load() { return ["system"]; } },
      createToolPort: () => ({ async invoke() { return { kind: "parked", approvalId: "expected" }; } }),
      checkpoint: {
        claimWithGuidance() { claims++; return { kind: "empty" }; },
        beginApply() { throw new Error(); },
      },
      async resolveResumedApproval() { return resolution; },
      receiptSink: { async submit() { receipts++; return { outcome: "settled" }; } },
    });
    await loop.wake("run_confirmed");
    await new Promise<void>(resolve => setImmediate(resolve));
    await loop.wake("card_inbox");
    await new Promise<void>(resolve => setImmediate(resolve));
    resolution = { approvalId: "other", result: false };
    await loop.wake("approval_resolved");
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual([claims, steps.length, receipts], [1, 1, 0]);
    resolution = { approvalId: "expected", result: true };
    await loop.wake("approval_resolved");
    await entered.promise;
    await loop.wake("approval_resolved");
    finish.resolve();
    await closed.promise;
    assert.deepEqual(steps, [{ turnNo: 1 }, { turnNo: 1, resumedToolResult: resolution }]);
    assert.deepEqual([claims, receipts], [1, 1]);
  });

for (const failure of ["unapplied guidance", "consumed retry"]) {
  test("parked step faults on " + failure, { timeout: 5000 }, async t => {
    const { slot, scheduler, store, now } = setup(t);
    assert.ok(scheduler.confirmStarted(slot.fence).ok);
    const active = store.workerRuns.getActiveRun(slot.fence, now)!;
    const closed = deferred();
    let steps = 0, receipts = 0;
    let fault: unknown;
    const driver: WorkerDriverV2 = {
      engine: "pi", async probe(): Promise<never> { throw new Error(); },
      async open(_, tools) {
        return {
          async step(input) {
            steps++;
            await tools.invoke({ toolCallId: "c", toolName: "write", args: {} });
            return { phase: "progress", summary: "waiting", guidanceApplied: !!input.guidance && failure === "consumed retry",
              artifactRefs: [], tokenUsage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0 } };
          },
          async stop() { closed.resolve(); return "stopped"; },
        };
      },
    };
    const loop = new CheckpointSessionLoop({ start: slot, branch: "test", worktreeDir: "." }, driver, {
      runLookup: { getActiveRun: () => active },
      prefixLoader: { async load() { return ["system"]; } },
      createToolPort: () => ({ async invoke() { return { kind: "parked", approvalId: "expected" }; } }),
      checkpoint: {
        claimWithGuidance() { return { kind: "claimed", guidance: "guide", token: {
          cardId: slot.fence.taskId, attemptId: slot.fence.attemptId, cardSeq: 1, claimEpoch: 1 } }; },
        beginApply() { return true; },
      },
      async resolveResumedApproval() { return { approvalId: "expected", result: true }; },
      receiptSink: { async submit() { receipts++; return { outcome: "settled" }; } },
      onSessionFault(_, reason, error) { fault = [reason, (error as Error).message]; },
    });
    await loop.wake("run_confirmed");
    await closed.promise;
    assert.deepEqual(fault, ["protocol_fault", failure === "consumed retry"
      ? "Retried consumed approval" : "Driver did not apply claimed guidance"]);
    assert.equal(steps, failure === "consumed retry" ? 2 : 1);
    assert.equal(receipts, 0);
  });
}

function recoveryFixture(t: TestContext) {
  const f = setup(t);
  const { store, slot, scheduler, now } = f;
  assert.ok(scheduler.confirmStarted(slot.fence).ok);
  const approvalStore = store.approvals, executionStore = store.approvalExecution;
  const secretGuard = { async inspect() { return { kind: "clean" } as const; } };
  const riskClassifier = { classify: () => "L2_EXTERNAL_WRITE" as const };
  const coordinator = new TaskCoordinatorApprovalBridge({ approvalStore, executionStore, clock: now,
    secretGuard, riskClassifier, hotSessions: { get: () => undefined, releaseSlot() { assert.fail(); } },
    coldQueue: { enqueueFast() { assert.fail(); } } });
  t.after(() => coordinator.dispose());
  const manager = new ApprovalGateManager({ store: approvalStore, secretGuard, riskClassifier, coordinator,
    clock: now, proposalBuilder: { buildProposal() { throw new Error("unexpected proposal"); } } });
  return { ...f, coordinator, recovery: { approvalStore, executionStore, coordinator, manager, clock: now,
    verifyCoordinatorOwnership: () => true } };
}

test("Recovery keeps live and unknown owners, Lifecycle and Recovery each ACK their approval namespace once", async t => {
  const { slot, store, mailbox, options, scheduler, recovery, now } = recoveryFixture(t);
  const key = requestApproval(store, slot);
  assert.equal(store.approvals.resolve({ ...key, source: "human", actorId: "alice", decision: "approve", now }).kind, "applied");
  const legacy = ["approval.requested", "approval.resolved"].map(kind => mailbox.enqueue({
    direction: "outbound", taskId: key.taskId, nodeId: slot.fence.nodeId, eventId: JSON.stringify([kind, "legacy"]),
    createdAt: 10, payload: { kind, type: kind } }).eventId);
  const modern = mailbox.listPending("outbound").filter(e => e.eventId.startsWith("approval:")).map(e => e.eventId);
  assert.equal(modern.length, 2);
  const broadcast: string[] = [], delivered: string[] = [];
  const lifecycle = new CoordinatorLifecycle({ ...options, scheduler, mailbox,
    coordinator: new TaskCoordinator(options), resolveRuntime: () => undefined,
    onBroadcastEvent(e) { if (String(e.payload.kind).startsWith("approval.")) broadcast.push(e.eventId); } });
  for (const isAttemptLive of [() => true, undefined]) {
    await lifecycle.replayOutboundMailbox();
    await new ApprovalRecovery({ ...recovery, isAttemptLive, mailbox: {
      listUnconsumedOutbound: () => mailbox.listPending("outbound"),
      deliver(e) { delivered.push(e.eventId); }, markConsumed(id) { assert.ok(mailbox.ack(id)); },
    } }).recoverOnStartup();
    assert.equal(store.approvalExecution.getRunBinding(key.taskId)?.runFence, slot.gateFence);
  }
  assert.deepEqual(broadcast.sort(), legacy.sort());
  assert.deepEqual(delivered.sort(), modern.sort());
  assert.ok([...legacy, ...modern].every(id => mailbox.get(id)?.consumed));
});

test("Recovery marks a confirmed orphan started by real approval bridge uncertain exactly once", async t => {
  const { slot, store, recovery, coordinator, now, state } = recoveryFixture(t);
  const key = requestApproval(store, slot);
  store.approvals.resolve({ ...key, source: "human", actorId: "alice", decision: "approve", now });
  const snapshot = store.workerRuns.getApprovalRun(slot.fence, now)!;
  await assert.rejects(coordinator.createApprovalResolver(async () => { throw new Error("crash"); })
    (snapshot, new AbortController().signal), /crash/);
  assert.equal(store.approvals.get(key.approvalId)?.phase, "started");
  for (const live of [true, false, false]) {
    const report = await new ApprovalRecovery({ ...recovery, isAttemptLive: () => live }).recoverOnStartup();
    assert.equal(store.approvals.get(key.approvalId)?.phase, live ? "started" : "uncertain");
    if (live) assert.equal(report.startedMarkedUncertain, 0);
  }
  assert.equal(state.getCurrentAttempt(key.taskId)?.status, "failed");
});

for (const scenario of ["approve", "downgrade", "bad prefix", "restart after progress"] as const)
test("cold session claims after admission and resumes the new turn: " + scenario, { timeout: 5000 }, async t => {
  const decision = scenario === "downgrade" ? "downgrade" : "approve";
  const { slot, store, state, db } = recoveryFixture(t);
  const { scheduling } = state;
  const approvals = new SqliteApprovalStore(db, { hotGraceMs: 1 });
  const key = { ...slot.fence, approvalId: "b".repeat(36) };
  const now = () => decision === "approve" ? 11 : 86_400_010;
  const binding = store.workerRuns.getActiveRun(slot.fence, () => 10)!.binding;
  assert.equal(approvals.createRequest({ ...key, binding, runFence: slot.gateFence!, nowMs: 10, now: () => 10,
    toolCallId: "c", toolName: "write", riskLevel: "L2_EXTERNAL_WRITE", timeoutPolicy: "downgrade",
    proposalHash: "a".repeat(64), proposal: { args: {}, rewritten: false, toolRevision: "1", policyRevision: "1",
      effectScope: "repo", proposedAction: "write", impactSummary: "change" } }).kind, "created");
  assert.ok(store.approvalExecution.releaseHotGrace({ ...key, expectedFence: slot.gateFence!, now: () => 11 }));
  assert.ok(scheduling.confirmStopped(slot.fence, 11).ok);
  approvals.resolve(decision === "approve" ? { ...key, source: "human", actorId: "alice", decision, now }
    : { ...key, source: "timeout", actorId: "system:timeout", decision, now });
  scheduling.heartbeatNode("local", now());
  assert.equal(store.approvalExecution.enqueueColdResume({ ...key, now }).kind, "queued");
  const start = scheduling.reserveNextSlot(now)!;
  assert.equal(store.workerRuns.getApprovalRun(start.fence, now), undefined);
  assert.ok(scheduling.confirmStarted(start.fence, now).ok);
  const bridge = new TaskCoordinatorApprovalBridge({ approvalStore: approvals, executionStore: store.approvalExecution,
    clock: now, hotSessions: { get: () => undefined, releaseSlot() {} }, coldQueue: { enqueueFast() {} },
    secretGuard: { async inspect() { return { kind: "clean" }; } }, riskClassifier: { classify: () => "L2_EXTERNAL_WRITE" } });
  t.after(() => bridge.dispose());
  const driver = new FakeDriver();
  driver.release.resolve();
  let count = 0;
  const fault = deferred();
  let reason: string | undefined;
  if (scenario === "restart after progress") driver.firstPhase = "progress";
  const loop = new CheckpointSessionLoop({ start, branch: "test", worktreeDir: "." }, driver, {
    now, runLookup: { getActiveRun: f => store.workerRuns.getActiveRun(f, now),
      getApprovalRun: f => store.workerRuns.getApprovalRun(f, now),
      getWaitingApprovalId: f => store.workerRuns.getWaitingApprovalId(f),
      isWaitingApproval: f => store.workerRuns.isWaitingApproval(f) },
    executeApproval: bridge.createApprovalResolver(async () => ({ count: ++count })),
    prefixLoader: { async load() { return [scenario === "bad prefix" ? "wrong" : "system"]; } }, checkpoint: new SqliteWorkerCheckpointStore(db, now),
    onSessionFault(_, value) { reason = value; fault.resolve(); },
    receiptSink: { async submit(envelope) {
      if (scenario === "restart after progress") {
        store.workerReceipts.persistReceipt(envelope, now);
        const result = store.workerReceipts.settleReceipt({ eventId: envelope.receiptId, now,
          artifactStatus: "verified", attempts: state.attempts, cardInbox: new SqliteCoordinatorCardInboxTx(db) });
        assert.equal(result.kind, "progress");
        void loop.stop();
        return { outcome: "progress" };
      }
      return { outcome: "settled" };
    } },
  });
  await loop.wake("run_confirmed");
  if (scenario === "bad prefix") {
    await fault.promise;
    assert.equal(reason, "protocol_fault");
    assert.equal(count, 0);
    assert.equal(approvals.get(key.approvalId)?.phase, "ready");
    return;
  }
  await driver.closed.promise;
  if (scenario === "restart after progress") {
    await loop.stop();
    const active = store.workerRuns.getActiveRun(start.fence, now)!;
    assert.equal(active.binding.turnNo, 3);
    assert.equal(active.parkedApprovalId, undefined);
    const next = new FakeDriver();
    next.release.resolve();
    await new CheckpointSessionLoop({ start, branch: "test", worktreeDir: "." }, next, {
      now, runLookup: { getActiveRun: f => store.workerRuns.getActiveRun(f, now) },
      prefixLoader: { async load() { return ["system"]; } }, checkpoint: new SqliteWorkerCheckpointStore(db, now),
      receiptSink: { async submit() { return { outcome: "settled" }; } },
    }).wake("run_confirmed");
    await next.closed.promise;
    assert.deepEqual(next.steps, [{ turnNo: 3 }]);
  }
  assert.equal(count, decision === "approve" ? 1 : 0);
  const result = decision === "approve" ? { count: 1 } : { code: "TIMEOUT_DOWNGRADE", status: "skipped" };
  assert.deepEqual(driver.steps, [{ turnNo: 2, resumedToolResult: { approvalId: key.approvalId, result } }]);
  assert.equal(approvals.get(key.approvalId)?.phase, "done");
});

test("turn-scoped ports reject delayed calls and protect received evidence before settlement", { timeout: 5000 }, async t => {
  const { store, scheduler, slot, db, state, cardInbox, now, workerReceipts } = setup(t);
  assert.ok(scheduler.confirmStarted(slot.fence).ok);
  const closed = deferred(), second = deferred();
  const calls: string[] = [], results: unknown[] = [];
  const driver: WorkerDriverV2 = {
    engine: "pi", async probe(): Promise<never> { throw new Error(); },
    async open(_, tools) {
      const invoke = (toolCallId: string) => tools.invoke({ toolCallId, toolName: "read", args: {} });
      let late: ReturnType<typeof invoke>;
      return {
        async step({ turnNo }) {
          if (turnNo === 1) late = second.promise.then(() => invoke("late"));
          else {
            second.resolve();
            results.push(await late, await invoke("turn1"));
          }
          results.push(await invoke("turn" + turnNo));
          return { phase: turnNo === 1 ? "progress" : "done", summary: "done", guidanceApplied: false,
            artifactRefs: [], tokenUsage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0 } };
        },
        async stop() { closed.resolve(); return "stopped"; },
      };
    },
  };
  const protectedTurns: number[] = [];
  const loop = new CheckpointSessionLoop({ start: slot, branch: "test", worktreeDir: "." }, driver, {
    now, runLookup: { getActiveRun: f => store.workerRuns.getActiveRun(f, now) },
    prefixLoader: { async load() { return ["system"]; } }, checkpoint: new SqliteWorkerCheckpointStore(db, now),
    createToolPort({ binding }) {
      return new WorkerToolBridge({ binding,
        verifyToolCallIdentity: ({ binding, toolCallId, argsFingerprint }) =>
          store.workerRuns.verifyAndRecordToolCall({ binding, toolCallId, fingerprint: argsFingerprint, now }),
        assertRunActive: b => store.workerRuns.getActiveRun(b.fence, now)?.binding.turnNo === b.turnNo,
        classifier: { classify: () => "L0_READ" },
        gate: { async beforeToolCall() { return { action: "allow", args: {} }; } },
        executor: { async execute({ toolCallId }) { calls.push(toolCallId); return binding.turnNo; } } });
    },
    receiptSink: { async submit(envelope) {
      workerReceipts.persistReceipt(envelope, now);
      if (!state.scheduling.markDrainingForSessionLost(slot.fence, now)) protectedTurns.push(envelope.turnNo);
      const result = workerReceipts.settleReceipt({ eventId: envelope.receiptId, now, artifactStatus: "verified",
        attempts: state.attempts, cardInbox });
      if (result.kind === "already_settled") throw new Error();
      return { outcome: result.kind };
    } },
  });
  await loop.wake("run_confirmed");
  await closed.promise;
  assert.deepEqual(calls, ["turn1", "turn2"]);
  assert.deepEqual(results, [{ kind: "result", result: 1 }, { kind: "denied", code: "TOOLS_DISABLED" },
    { kind: "denied", code: "TOOL_RESULT_UNKNOWN" }, { kind: "result", result: 2 }]);
  assert.deepEqual(protectedTurns, [1, 2]);
  assert.equal(state.getCurrentAttempt("task")?.status, "done");
});

for (const action of ["cancel", "supersede", "stop", "reentrant stop"]) {
  test("late approval result after " + action + " cannot enter step", { timeout: 5000 }, async t => {
    const { slot, scheduler, store, db, now, state, cardInbox, bridge } = setup(t);
    assert.ok(scheduler.confirmStarted(slot.fence).ok);
    const driver = new FakeDriver(), waiting = deferred(), finish = deferred();
    driver.release.resolve();
    let firstStop: Promise<string> | undefined;
    let signal: AbortSignal | undefined;
    const loop = new CheckpointSessionLoop({ start: slot, branch: "test", worktreeDir: "." }, driver, {
      now, runLookup: { getActiveRun(f) {
        const active = store.workerRuns.getActiveRun(f, now);
        return active && { ...active, parkedApprovalId: "waiting" };
      } },
      prefixLoader: { async load() { return ["system"]; } }, checkpoint: new SqliteWorkerCheckpointStore(db, now),
      async resolveResumedApproval(_, abort) {
        if (action === "reentrant stop") firstStop = loop.stop();
        signal = abort;
        waiting.resolve();
        await finish.promise;
        return { approvalId: "waiting", result: true };
      },
      receiptSink: { async submit() { throw new Error("unexpected receipt"); } },
    });
    await loop.wake("run_confirmed");
    await waiting.promise;
    if (action === "reentrant stop") {
      assert.equal(await firstStop, "unconfirmed");
    } else if (action === "stop") {
      assert.equal(await loop.stop(), "unconfirmed");
      assert.ok(signal?.aborted);
      assert.equal(state.countOccupiedSlots(), 1);
    } else if (action === "cancel") {
      state.cancelCard({ kind: "cancel", taskId: "task", sourceEventId: "cancel" }, { cardInbox, nowMs: 11 });
    } else {
      bridge.apply({ op: "new_attempt", cardId: "task", expectedRevision: state.getCard("task")!.revision, reason: "retry" }, 2);
    }
    finish.resolve();
    await driver.closed.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(await loop.stop(), "stopped");
    assert.deepEqual(driver.steps, []);
  });
}

for (const reenter of [true, false]) {
  test("fault notification failure is observable, reentrant stop = " + reenter, { timeout: 5000 }, async t => {
    const { slot, store, scheduler, now, db } = setup(t);
    assert.ok(scheduler.confirmStarted(slot.fence).ok);
    const driver = new FakeDriver(), observed = deferred();
    driver.stopBehavior = "reject step";
    driver.release.resolve();
    let failure: unknown;
    const loop: CheckpointSessionLoop = new CheckpointSessionLoop({ start: slot, branch: "test", worktreeDir: "." }, driver, {
      now, runLookup: { getActiveRun: f => store.workerRuns.getActiveRun(f, now) },
      prefixLoader: { async load() { return ["system"]; } }, checkpoint: new SqliteWorkerCheckpointStore(db, now),
      receiptSink: { async submit() { throw new Error(); } },
      onSessionFault() {
        if (!reenter) throw new Error("offline");
        return loop.stop().then(() => { throw new Error("offline"); });
      },
      onFaultNotificationError(error) { failure = error; observed.resolve(); },
    });
    await loop.wake("run_confirmed");
    await observed.promise;
    assert.match(String(failure), /offline/);
    assert.equal(driver.stopCount, 1);
    assert.equal(store.coordinator.scheduling.sweepExpiredLeasesAndHot(1000000).length, 1);
  });
}

test("WAL hot and cold bridge consumers cross verification together and execute once", { timeout: 15000 }, async t => {
  const { slot, store, state, db } = recoveryFixture(t);
  const { scheduling } = state;
  assert.ok(scheduling.heartbeatAttempt(slot.fence, 11, 100000).ok);
  const key = requestApproval(store, slot);
  store.approvals.resolve({ ...key, source: "human", actorId: "alice", decision: "approve", now: () => 11 });
  const hot = store.workerRuns.getApprovalRun(slot.fence, () => 11)!;
  assert.ok(store.approvalExecution.releaseHotGrace({ ...key, expectedFence: slot.gateFence!, now: () => 60010 }));
  assert.ok(scheduling.confirmStopped(slot.fence, 60010).ok);
  scheduling.heartbeatNode("local", 60010);
  const next = scheduling.reserveNextSlot(60010)!;
  assert.ok(scheduling.confirmStarted(next.fence, 60010).ok);
  const cold = store.workerRuns.getApprovalRun(next.fence, () => 60010)!;
  assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
  const file = db.prepare("PRAGMA database_list").get()?.file;
  const shared = new SharedArrayBuffer(8);
  const counters = new Int32Array(shared);
  const code = `
    import { workerData, parentPort } from "node:worker_threads";
    import { HoltStateStore } from "${import.meta.resolve("@holt/state-store")}";
    import { TaskCoordinatorApprovalBridge } from "${import.meta.resolve("@holt/task-coordinator")}";
    const { file, snapshot, shared } = workerData;
    const store = HoltStateStore.open(file);
    const counters = new Int32Array(shared);
    const bridge = new TaskCoordinatorApprovalBridge({
      approvalStore: store.approvals, executionStore: store.approvalExecution,
      clock: () => snapshot.path === "hot" ? 60009 : 60010,
      hotSessions: { get() {}, releaseSlot() {} }, coldQueue: { enqueueFast() {} },
      riskClassifier: { classify: () => "L2_EXTERNAL_WRITE" },
      secretGuard: { async inspect() {
        parentPort.postMessage("verified");
        Atomics.wait(counters, 0, 0);
        return { kind: "clean" };
      } },
    });
    const execute = bridge.createApprovalResolver(async () => ({ count: Atomics.add(counters, 1, 1) + 1 }));
    const outcome = await execute(snapshot, new AbortController().signal);
    bridge.dispose();
    store.close();
    parentPort.postMessage(outcome);`;
  const workers = [hot, cold].map(snapshot => new Worker(code, { eval: true, workerData: { shared, file, snapshot } }));
  t.after(async () => { await Promise.all(workers.map(w => w.terminate())); });
  await Promise.all(workers.map(w => once(w, "message")));
  const results = workers.map(w => once(w, "message"));
  Atomics.store(counters, 0, 1);
  Atomics.notify(counters, 0);
  assert.deepEqual((await Promise.all(results)).flat(), [undefined, { approvalId: key.approvalId, result: { count: 1 } }]);
  assert.equal(counters[1], 1);
  assert.equal(store.approvals.get(key.approvalId)?.phase, "done");
});

for (const pause of ["gate", "executor"]) {
  test("detached tool waits for " + pause + " before settlement or stop", { timeout: 5000 }, async t => {
    const { store, slot, scheduler, db, now, state } = setup(t);
    assert.ok(scheduler.confirmStarted(slot.fence).ok);
    const entered = deferred(), release = deferred(), closed = deferred();
    let executions = 0, receipts = 0;
    const loop = new CheckpointSessionLoop({ start: slot, branch: "test", worktreeDir: "." }, {
      engine: "pi", async probe(): Promise<never> { throw new Error(); },
      async open(_, tools) {
        return {
          async step() {
            void tools.invoke({ toolCallId: "call", toolName: "read", args: {} });
            await entered.promise;
            return { phase: "done", summary: "done", guidanceApplied: false, artifactRefs: [],
              tokenUsage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0 } };
          },
          async stop() { closed.resolve(); return "stopped"; },
        };
      },
    }, {
      now, runLookup: { getActiveRun: f => store.workerRuns.getActiveRun(f, now) },
      prefixLoader: { async load() { return ["system"]; } }, checkpoint: new SqliteWorkerCheckpointStore(db, now),
      createToolPort: ({ binding }) => new WorkerToolBridge({ binding,
        verifyToolCallIdentity: () => "claimed", assertRunActive: () => true,
        classifier: { classify: () => "L0_READ" },
        gate: { async beforeToolCall() {
          if (pause === "gate") { entered.resolve(); await release.promise; }
          return { action: "allow", args: {} };
        } },
        executor: { async execute() { executions++; entered.resolve(); await release.promise; return true; } },
      }),
      receiptSink: { async submit() { receipts++; return { outcome: "settled" }; } },
    });
    await loop.wake("run_confirmed");
    await entered.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(receipts, 0);
    if (pause === "executor") {
      assert.equal(await loop.stop(), "unconfirmed");
      assert.equal(state.countOccupiedSlots(), 1);
    }
    release.resolve();
    await closed.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(await loop.stop(), "stopped");
    assert.equal(executions, pause === "executor" ? 1 : 0);
    assert.equal(receipts, pause === "executor" ? 0 : 1);
  });
}

test("received receipt with unmatched applying claim permits lost session drain", t => {
  const { slot: { fence }, scheduler, workerReceipts, state, now, cardInbox } = setup(t);
  assert.ok(scheduler.confirmStarted(fence).ok);
  const eventId = workerReceiptId(fence, 1);
  workerReceipts.persistReceipt({ version: 1, kind: "worker.receipt", receiptId: eventId, fence,
    turnNo: 1, engine: "pi", phase: "progress", summary: "done", artifactRefs: [], finishedAt: now(),
    tokenUsage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0 },
    appliedClaim: { attemptId: fence.attemptId, cardId: fence.taskId, cardSeq: 42, claimEpoch: 1 } }, now);
  assert.throws(() => workerReceipts.settleReceipt({ eventId, now, artifactStatus: "verified",
    attempts: state.attempts, cardInbox }), /Applying claim no longer matches/);
  assert.ok(state.scheduling.markDrainingForSessionLost(fence, now));
});
