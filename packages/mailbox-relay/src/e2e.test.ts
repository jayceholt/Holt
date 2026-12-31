import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { workerReceiptId } from "@holt/contracts";
import { EngineGateway, posixTree, windowsTree } from "@holt/engine-gateway";
import { canonicalReceiptJson, hashWorkerReceiptEnvelope, HoltStateStore, SqliteWorkerCheckpointStore } from "@holt/state-store";
import { TaskCoordinatorApprovalBridge, CoordinatorLifecycle, GitWorktreeManager, LocalAttemptOwnerStore, NodeSupervisor, TaskCoordinator } from "@holt/task-coordinator";
import { fixture } from "./fixture.js";
import { ReportPump } from "./index.js";

function invariants(f: ReturnType<typeof fixture>) {
  const checks = [
    `-- 1 当前 Attempt 与账本状态一致
SELECT c.task_id
FROM task_card_schedules c
LEFT JOIN task_ledger l USING(task_id)
LEFT JOIN task_attempt_schedules a
  ON a.task_id = c.task_id AND a.attempt_id = c.current_attempt_id
WHERE a.attempt_id IS NULL OR l.status IS NOT a.status OR a.status = 'superseded'`,
    `-- 2 同卡不得双占槽
SELECT task_id FROM task_attempt_schedules
WHERE slot_phase <> 'free' GROUP BY task_id HAVING COUNT(*) > 1`,
    `-- 3 同一入站消息不得多次执行
SELECT ingress_seq FROM card_inbox
WHERE status IN ('claimed','acted') GROUP BY ingress_seq HAVING COUNT(*) > 1`,
    `-- 4 活跃运行代际与审批围栏一致
SELECT a.attempt_id
FROM task_attempt_schedules a
JOIN worker_runs r ON r.attempt_id = a.attempt_id AND r.run_epoch = a.run_epoch
JOIN task_ledger l ON l.task_id = a.task_id
WHERE a.slot_phase = 'held' AND r.stop_reason IS NULL
  AND (l.active_attempt_id IS NOT a.attempt_id OR l.run_fence IS NOT r.gate_fence)`,
    `-- 5 新 Worker 回执不得提前消费
SELECT m.event_id FROM mailbox_events m
JOIN worker_receipts r ON r.event_id = m.event_id
WHERE m.direction <> 'inbound'
   OR m.consumed <> (r.acked_at IS NOT NULL)
   OR (m.consumed = 1 AND (r.acked_by IS NULL OR r.report_text IS NULL))`,
    `-- 6 已结算回执不得重复：详设实际检查全部回执
SELECT attempt_id, run_epoch, turn_no FROM worker_receipts
GROUP BY attempt_id, run_epoch, turn_no HAVING COUNT(*) > 1`,
    `-- 7 不得存在悬空的 Worker 回执
SELECT m.event_id FROM mailbox_events m
LEFT JOIN worker_receipts r ON r.event_id = m.event_id
WHERE m.direction = 'inbound' AND m.event_id GLOB 'wr1.*' AND r.event_id IS NULL`,
    `SELECT a.attempt_id FROM task_attempt_schedules a LEFT JOIN worker_runs r USING(attempt_id,run_epoch)
      WHERE a.slot_phase='held' AND r.attempt_id IS NULL`,
    `SELECT r.event_id FROM worker_receipts r LEFT JOIN mailbox_events m USING(event_id) WHERE m.event_id IS NULL`,
    `SELECT card_id FROM card_inbox WHERE status='claimed' GROUP BY card_id HAVING count(*)>1`,
    `SELECT gate_fence FROM worker_runs GROUP BY gate_fence HAVING count(*)>1`,
  ];
  for (const sql of checks) assert.deepEqual(f.db.prepare(sql).all(), [], sql);
}

test("I01–I12, I14–I19 Git worktree → isolated CLI → gateway → relay → confirmed stop → SSE → human ACK",
  { timeout: 45000 }, async t => {
    const repo = mkdtempSync(join(tmpdir(), "relay-repo-"));
    t.after(() => rmSync(repo, { recursive: true, force: true }));
    const git = (args: string[], input = "") => execFileSync("git", args, { cwd: repo, encoding: "utf8", input }).trim();
    git(["init","-q"]);
    const tree = git(["mktree"]);
    const who = "Fixture <test@example.invalid> 1700000000 +0000";
    const oid = git(["hash-object","-t","commit","-w","--stdin"], `tree ${tree}\nauthor ${who}\ncommitter ${who}\n\nFixture\n`);
    git(["update-ref","HEAD",oid]);
    const f = fixture(t, oid);
    const { state, root, now, db, slot, scheduler, fence, relay, eventId } = f;
    const ownerStore = LocalAttemptOwnerStore.open(join(root,"owners.db"));
    t.after(() => ownerStore.close());
    const worktreesRoot = join(root,"trees");
    mkdirSync(worktreesRoot);
    const cli = fileURLToPath(new URL("../../engine-gateway/dist/testing/cli-fixture.js", import.meta.url));
    let finish!: () => void, fail!: (cause: unknown) => void;
    const finished = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
    let steps = 0, tools = 0;
    const gateway = new EngineGateway({
      now, prefixLoader: { async load() { return ["system"]; } },
      adapters: {
        config: { platform: process.platform, pathEntries: [], codex: { file: process.execPath, prefixArgs: [cli] } },
        tree: { ...(process.platform === "win32" ? windowsTree : posixTree), async confirmedGone() { return true; } },
        verifyTextIsolation: (engine, exe, launch) => engine === "codex" && exe.file === process.execPath &&
          exe.prefixArgs[0] === cli && (!launch || launch.worktreeDir === join(worktreesRoot,"a-" + fence.attemptId)),
      },
      runLookup: { getActiveRun: key => state.workerRuns.getActiveRun(key, now) },
      checkpoint: new SqliteWorkerCheckpointStore(db, now),
      createToolPort: () => ({ async invoke() { tools++; throw new Error("CLI tools forbidden"); } }),
      onSessionFault: (_, __, cause) => fail(cause),
      receiptSink: { async submit(e) {
        steps++;
        assert.deepEqual({ ...e.fence }, { ...fence });
        assert.equal(e.engine, "codex");
        const result = await relay.submit(e);
        finish();
        return result;
      } },
    });
    const runtime = new NodeSupervisor({ nodeId: "local", ownerStore, now, resolveRepoRoot: () => repo,
      sessionFactory: gateway, worktrees: new GitWorktreeManager({ worktreesRoot }) });
    const lifecycle = new CoordinatorLifecycle({ ...f.options, scheduler, mailbox: state.mailbox,
      coordinator: new TaskCoordinator(f.options), resolveRuntime: () => runtime });
    await runtime.start(slot);
    assert.equal(steps, 0);
    assert.equal(state.workerRuns.getActiveRun(fence, now), undefined);
    assert.ok(git(["worktree","list","--porcelain"]).includes("holt/a-" + fence.attemptId));
    f.options.cardInbox.appendOnce({ taskId: "task", sourceEventId: "guide", guidance: "check",
      interruptCurrentTool: false, createdAt: 12 });
    assert.equal((await lifecycle.replayOutboundMailbox()).woken, 1);
    await finished;
    assert.equal(f.receipts.get(eventId)?.outcome, "settled");
    assert.equal(f.receipts.get(eventId)?.appliedThrough, 1);
    assert.equal(state.coordinator.getCurrentAttempt("task")?.slotPhase, "draining");
    assert.equal(scheduler.reserveNext(), undefined);
    await f.reports.run();
    assert.equal(f.delivered.length, 0);
    assert.equal((await lifecycle.replayOutboundMailbox()).stopped, 1);
    assert.equal(state.coordinator.getCurrentAttempt("task")?.slotPhase, "free");
    const revision = state.coordinator.getCard("task")!.revision;
    await f.reports.run();
    assert.equal(f.delivered[0]?.tokenUsage.inputTokens, 8);
    const restarted = HoltStateStore.open(f.file);
    try { await new ReportPump({ ...f.reportPorts, store: restarted.workerReceipts }).run(); }
    finally { restarted.close(); }
    assert.equal(f.delivered.length, 2);
    const request = await f.serve();
    const stream = (await request("/v1/events")).body!.getReader();
    let data = "";
    while (!data.includes("data: ")) data += new TextDecoder().decode((await stream.read()).value);
    await stream.cancel();
    assert.ok(data.includes(eventId));
    assert.equal(f.receipts.get(eventId)?.ackedAt, null);
    assert.equal((await request("/v1/receipts/" + eventId + "/ack", "valid", "POST")).status, 204);
    await lifecycle.replayOutboundMailbox();
    await f.reports.run();
    assert.equal(f.delivered.length, 2);
    assert.equal(state.coordinator.getCard("task")!.revision, revision);
    assert.deepEqual([steps, tools], [1,0]);
    assert.deepEqual(f.errors, []);
    invariants(f);
  });

test("I03–I05, I18 two WAL processes compete after crash between intake and settlement", { timeout: 30000 }, async t => {
  const f = fixture(t);
  f.receipts.persistReceipt(f.envelope, 12);
  const revision = f.state.coordinator.getCard("task")!.revision;
  const source = `
    import { HoltStateStore, SqliteCoordinatorCardInboxTx } from "@holt/state-store";
    import { MailboxRelay } from "@holt/mailbox-relay";
    const store = HoltStateStore.open(process.argv[1]);
    const relay = new MailboxRelay({ store: store.workerReceipts, attempts: store.coordinator.attempts,
      cardInbox: new SqliteCoordinatorCardInboxTx(store.db), now: () => 13, authorize: () => true,
      artifacts: {}, alarm: e => { throw e; } });
    process.send(store.db.prepare("PRAGMA journal_mode").get().journal_mode);
    process.once("message", async () => {
      await relay.recoverReceived();
      store.close();
      process.disconnect();
    });
  `;
  const children = [0,1].map(() => spawn(process.execPath, ["--input-type=module","-e",source,f.file],
    { shell: false, stdio: ["ignore","inherit","inherit","ipc"] }));
  t.after(() => { for (const child of children) if (child.exitCode === null) child.kill(); });
  const exits = children.map(child => once(child,"exit"));
  await Promise.all(children.map(async child => assert.equal((await once(child,"message"))[0], "wal")));
  for (const child of children) child.send("go");
  for (const exit of exits) assert.deepEqual(await exit, [0,null]);
  assert.equal(f.state.coordinator.getCard("task")!.revision, revision + 1);
  assert.equal(f.receipts.get(f.eventId)?.outcome, "settled");
  invariants(f);
});

test("I13, I20 protocol fault drains, then replaces the attempt without accepting an old receipt", async t => {
  const f = fixture(t);
  await f.relay.submit({ ...f.envelope, artifactRefs: ["artifact://else/task/wrong"] });
  assert.equal(f.receipts.get(f.eventId)?.outcome, "invalid");
  assert.ok(f.stop().ok);
  assert.notEqual(f.state.coordinator.getCurrentAttempt("task")?.attemptId, f.fence.attemptId);
  assert.equal((await f.relay.submit({ ...f.envelope, turnNo: 2, receiptId: workerReceiptId(f.fence,2) })).outcome, "stale");
  invariants(f);
});

test("10003 tied timestamps, damaged head and failed delivery cannot starve the last report", { timeout: 90000 }, async t => {
  const f = fixture(t);
  const mailbox = f.db.prepare("INSERT INTO mailbox_events VALUES (?,'inbound','task','local',?,0,12)");
  const receipt = f.db.prepare(`INSERT INTO worker_receipts(event_id,attempt_id,run_epoch,turn_no,payload_hash,
    outcome,report_text,created_at,updated_at) VALUES (?,?,1,?,?,'progress','ok',12,12)`);
  f.db.exec("BEGIN IMMEDIATE");
  for (let turnNo = 1; turnNo <= 10003; turnNo++) {
    const receiptId = workerReceiptId(f.fence, turnNo);
    const e = { ...f.envelope, phase: "progress" as const, receiptId, turnNo };
    mailbox.run(receiptId, turnNo === 1 ? "{}" : canonicalReceiptJson(e));
    receipt.run(receiptId, f.fence.attemptId, turnNo, hashWorkerReceiptEnvelope(e));
  }
  f.db.exec("COMMIT");
  const delivered = new Set<string>();
  await f.reports.replay(e => {
    if (e.eventId.endsWith(".10")) throw new Error("client disconnected");
    delivered.add(e.eventId);
  });
  assert.equal(f.errors.length, 2);
  assert.equal(delivered.size, 10001);
  assert.ok(delivered.has(workerReceiptId(f.fence,9999)));
  assert.equal(f.db.prepare("SELECT count(*) n FROM worker_receipts WHERE acked_at IS NOT NULL").get()?.n, 0);
  invariants(f);
});

test("I02, I11, I19 only a human-approved claim executes, duplicate resume and report replay never execute again", async t => {
  const f = fixture(t);
  const { state, fence, now } = f;
  const { binding } = state.workerRuns.getActiveRun(fence, now)!;
  const key = { taskId: fence.taskId, attemptId: fence.attemptId, approvalId: "a".repeat(36) };
  assert.equal(state.approvals.createRequest({ ...key, now, binding, runFence: binding.approvalRunFence,
    toolCallId: "call", toolName: "write", riskLevel: "L2_EXTERNAL_WRITE", timeoutPolicy: "keep_waiting",
    nowMs: now(), proposalHash: "a".repeat(64), proposal: { args: { path: "original" }, rewritten: false,
      toolRevision: "1", policyRevision: "1", effectScope: "repo", proposedAction: "write", impactSummary: "change" },
  }).kind, "created");
  assert.equal(state.workerRuns.getApprovalRun(fence, now), undefined);
  await assert.rejects(f.relay.submit({ ...f.envelope, phase: "need_approval", decision: "approve" }));
  assert.equal(state.approvals.get(key.approvalId)?.phase, "pending");
  const bridge = new TaskCoordinatorApprovalBridge({
    approvalStore: state.approvals, executionStore: state.approvalExecution, clock: now,
    hotSessions: { get: () => undefined, releaseSlot() {} }, coldQueue: { enqueueFast() {} },
    secretGuard: { async inspect() { return { kind: "clean" }; } },
    riskClassifier: { classify() { return "L2_EXTERNAL_WRITE"; } },
  });
  t.after(() => bridge.dispose());
  assert.equal(state.approvals.resolve({ ...key, source: "human", actorId: "alice", decision: "approve", now }).kind, "applied");
  const snapshot = state.workerRuns.getApprovalRun(fence, now)!;
  let executions = 0;
  const execute = bridge.createApprovalResolver(async () => { executions++; return { ok: true }; });
  const signal = new AbortController().signal;
  await execute(snapshot, signal);
  await Promise.allSettled([execute(snapshot, signal)]);
  assert.equal(state.approvals.get(key.approvalId)?.phase, "done");
  const active = state.workerRuns.getActiveRun(fence, now)!;
  const turnNo = active.binding.turnNo;
  await f.relay.submit({ ...f.envelope, turnNo, receiptId: workerReceiptId(fence, turnNo) });
  assert.ok(f.stop().ok);
  await f.reports.run();
  await f.reports.run();
  assert.equal(f.delivered.length, 2);
  assert.equal(executions, 1);
  invariants(f);
});
