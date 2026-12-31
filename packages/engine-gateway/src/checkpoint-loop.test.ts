import assert from "node:assert/strict";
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
  TaskCoordinator, TaskScheduler } from "@holt/task-coordinator";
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
  openCount = 0;
  stopCount = 0;
  toolCalls = 0;
  async probe(): Promise<never> { throw new Error("Unexpected probe"); }
  async open(launch: DriverLaunch, tools: DriverToolPort): Promise<EngineSession> {
    this.openCount++;
    assert.deepEqual(launch.systemStatic, ["system"]);
    await tools.invoke({ toolCallId: "call", toolName: "test", args: {} });
    return {
      step: async input => {
        this.steps.push(input);
        this.entered.resolve();
        await this.release.promise;
        if (this.stopBehavior === "reject step") throw new Error("step cancelled");
        return { phase: "done", summary: "Done", guidanceApplied: !!input.guidance, artifactRefs: [],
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
        assert.equal(driver.steps.length, scenario === "approval" ? 2 : 1);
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
    assert.equal(receipts, scenario === "approval" ? 2 : scenario === "withdrawn" ? 1 : 0);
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
