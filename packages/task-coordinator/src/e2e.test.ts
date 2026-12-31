import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { initDataDir, verifyTaskCoordinatorSchema } from "@holt/bootstrap";
import type { ArtifactUri, FencedAttemptReceipt, RunFence } from "@holt/contracts";
import { HoltStateStore, SqliteCoordinatorCardInboxTx } from "@holt/state-store";
import { CoordinatorLifecycle, GitWorktreeManager, LocalAttemptOwnerStore, NodeSupervisor,
  TaskCoordinator, TaskScheduler } from "./index.js";

function assertAllSixInvariants(db: DatabaseSync) {
  const checks = [
    `SELECT task_id FROM task_attempt_schedules WHERE status IN ('queued','running','waiting_approval')
      GROUP BY task_id HAVING COUNT(*) > 1`,
    `SELECT task_id FROM task_attempt_schedules WHERE slot_phase <> 'free' GROUP BY task_id HAVING COUNT(*) > 1`,
    `SELECT c.task_id FROM task_card_schedules c LEFT JOIN task_cards tc ON tc.card_id = c.task_id
      LEFT JOIN task_ledger l ON l.task_id = c.task_id
      LEFT JOIN task_attempt_schedules a ON a.task_id = c.task_id AND a.attempt_id = c.current_attempt_id
      WHERE tc.card_id IS NULL OR l.task_id IS NULL OR a.attempt_id IS NULL OR l.status IS NOT a.status
        OR a.status = 'superseded' OR l.artifact_refs_json IS NOT a.artifact_refs_json`,
    `SELECT q.ticket FROM task_queue q LEFT JOIN task_attempt_schedules a ON a.attempt_id = q.attempt_id
      LEFT JOIN task_card_schedules c ON c.current_attempt_id = a.attempt_id
      WHERE a.attempt_id IS NULL OR a.status <> 'queued' OR c.task_id IS NULL OR q.queue_position IS NULL`,
    `SELECT a.attempt_id FROM task_attempt_schedules a JOIN task_card_schedules c ON c.current_attempt_id = a.attempt_id
      LEFT JOIN task_queue q ON q.attempt_id = a.attempt_id WHERE a.status = 'queued' AND q.ticket IS NULL`,
    `SELECT COUNT(*) AS total FROM task_queue HAVING COUNT(*) <> COUNT(DISTINCT queue_position)
      OR COALESCE(MAX(queue_position), 0) <> COUNT(*)`,
    `SELECT scope_id FROM scheduler_limits s WHERE max_slots < (SELECT count(*) FROM task_attempt_schedules a
      WHERE a.slot_phase<>'free' AND (s.scope_id='*' OR s.scope_id=a.node_id))`,
    `SELECT b.approval_id FROM task_approval_bindings b JOIN task_attempt_schedules a USING(attempt_id)
      JOIN task_card_schedules c USING(task_id) WHERE b.state IN ('pending','ready','executing')
      AND (a.attempt_id<>c.current_attempt_id OR (b.state='pending' AND a.status<>'waiting_approval')
        OR (b.state='ready' AND a.status NOT IN ('queued','running')))
      UNION ALL SELECT attempt_id FROM task_attempt_schedules WHERE status='waiting_approval'
        AND attempt_id NOT IN (SELECT attempt_id FROM task_approval_bindings WHERE state='pending')`,
  ];
  for (const sql of checks) assert.deepEqual(db.prepare(sql).all(), [], sql);
}

function done(fence: RunFence, turnNo = 1, engine: "pi" | "codex" = "pi"): FencedAttemptReceipt {
  const { taskId, nodeId, attemptId } = fence;
  const ref: ArtifactUri = `artifact://${nodeId}/${taskId}/attempts/${attemptId}/output`;
  return { fence, turnNo, receiptId: "done-" + attemptId, appliedThrough: taskId === "A" ? 1 : 0,
    receipt: { taskId, nodeId, engine, status: "done", summary: "finished", artifactRefs: [ref], finishedAt: 110 } };
}

test("16-step acceptance across two WAL connections and two Git supervisors", async t => {
  const root = mkdtempSync(join(tmpdir(), "holt-m3-"));
  const owners: LocalAttemptOwnerStore[] = [];
  const states: HoltStateStore[] = [];
  t.after(() => {
    for (const state of states) state.close();
    for (const owner of owners) owner.close();
    rmSync(root, { recursive: true, force: true });
  });
  const file = initDataDir(root).paths.dbFile;
  const first = HoltStateStore.open(file);
  states.push(first);
  const second = HoltStateStore.open(file);
  states.push(second);
  const db1 = first.db, db2 = second.db;
  assert.notEqual(db1, db2);
  for (const db of [db1, db2]) {
    assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
    assert.equal(db.prepare("SELECT max(version) AS v FROM schema_migrations").get()?.v, 6);
  }
  let time = 100;
  const now = () => time;
  const nodes = new Map<string, NodeSupervisor>();
  const sessions: { fence: RunFence; directory: string }[] = [];
  const wakes: RunFence[] = [];
  const oids = new Map<string, string>();
  const store = first.coordinator;
  store.setLimit({ scopeId: "*", maxSlots: 2, workspaceRefs: [] });
  for (const nodeId of ["one", "two"]) {
    const repo = join(root, "repo-" + nodeId);
    const worktreesRoot = join(root, "trees-" + nodeId);
    mkdirSync(repo);
    mkdirSync(worktreesRoot);
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    git("init", "-q");
    writeFileSync(join(repo, "source"), "original");
    git("add", "source");
    git("-c", "user.name=Holt", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
    oids.set(nodeId, git("rev-parse", "HEAD"));
    const ownerStore = LocalAttemptOwnerStore.open(join(root, nodeId + ".db"));
    owners.push(ownerStore);
    nodes.set(nodeId, new NodeSupervisor({ nodeId, ownerStore, resolveRepoRoot: () => repo,
      worktrees: new GitWorktreeManager({ worktreesRoot }),
      sessionFactory: { async createSession({ start, worktreeDir }) {
        sessions.push({ fence: start.fence, directory: worktreeDir });
        return {
          async wake() { wakes.push(start.fence); return "accepted"; },
          async stop() { return "stopped"; },
        };
      } } }));
    store.scheduling.registerNode({ nodeId, label: nodeId, os: "linux", status: "online",
      engines: ["pi","codex"], tags: [], lastHeartbeatAt: now() });
    // C and D share the second node's single slot. D cannot displace the engine switch on node one.
    store.setLimit({ scopeId: nodeId, maxSlots: nodeId === "one" ? 2 : 1, workspaceRefs: [nodeId] });
  }
  const policy = { approvalHotMs: 10, leaseMs: 100 };
  function connect(state: HoltStateStore) {
    const store = state.coordinator;
    const cardInbox = new SqliteCoordinatorCardInboxTx(state.db);
    const coordinator = new TaskCoordinator({ store, cardInbox, now, policy });
    const scheduler = new TaskScheduler({ store, now, policy });
    const lifecycle = new CoordinatorLifecycle({ coordinator, scheduler, store, now, policy, cardInbox,
      mailbox: state.mailbox, resolveRuntime: id => nodes.get(id),
      verifySchema: () => verifyTaskCoordinatorSchema(state.db), onBroadcastEvent: () => {} });
    return { coordinator, scheduler, lifecycle };
  }
  const { coordinator, scheduler, lifecycle } = connect(first);
  const spec = { taskKind: "code", acceptanceCriteria: ["pass"], expectedHorizon: "short",
    prefixManifestRef: "manifest", staticPrefixHash: "a".repeat(64) } as const;
  const create = (taskId: string, nodeId: string) => coordinator.submit({ kind: "dispatch",
    sourceEventId: taskId, spec, baseOid: oids.get(nodeId)!, dispatch: { taskId, nodeId, sessionId: "session",
      engine: "pi", workspaceRef: nodeId, constraints: [], memoryHints: [], goal: "Report", createdAt: now() } });
  const check = () => assertAllSixInvariants(db2);
  const old = () => coordinator.listAttempts("A")[0]!;
  const rank = (id: string) => coordinator.getCard(id)?.queuePosition;

  // ①
  await create("A", "one");
  await create("B", "one");
  await create("C", "two");
  check();

  // ②
  assert.deepEqual((await scheduler.dispatchAll()).map(r => r.slot.fence.taskId), ["A", "B"]);
  assert.equal((await lifecycle.replayOutboundMailbox()).started, 2);
  const a = sessions.find(s => s.fence.taskId === "A")!;
  const b = sessions.find(s => s.fence.taskId === "B")!;
  assert.deepEqual([a.fence.taskId, b.fence.taskId, rank("C")], ["A","B",1]);
  writeFileSync(join(a.directory, "source"), "uncommitted");
  check();

  // ③
  await coordinator.submit({ kind: "steer", sourceEventId: "guide", taskId: "A", guidance: "review",
    interruptCurrentTool: false });
  await lifecycle.replayOutboundMailbox();
  assert.deepEqual(wakes, [a.fence]);
  assert.equal(sessions.length, 2);
  db1.prepare("UPDATE card_inbox SET status='acted',attempt_id=?,claim_epoch=1,applying_at=100,receipt_id='guide'")
    .run(a.fence.attemptId);
  check();

  // ④
  coordinator.requestApproval({ fence: a.fence, turnNo: 1, actionRef: "publish",
    request: { approvalId: "gate", taskId: "A", nodeId: "one", riskLevel: "L2_EXTERNAL_WRITE",
      proposedAction: "publish", impactSummary: "external write", requestedAt: now() } });
  assert.deepEqual([old().status, old().slotPhase], ["waiting_approval","held"]);
  check();

  // ⑤
  time = 110;
  assert.equal(lifecycle.sweepTimeouts().length, 1);
  assert.equal(old().slotPhase, "draining");
  assert.equal((await lifecycle.replayOutboundMailbox()).stopped, 1);
  assert.equal(old().slotPhase, "free");
  check();

  // ⑥
  await scheduler.dispatchAll();
  await lifecycle.replayOutboundMailbox();
  assert.equal(sessions[2]?.fence.taskId, "C");
  assert.equal(sessions[2]?.fence.nodeId, "two");
  check();

  // ⑦
  await create("D", "two");
  assert.equal(rank("D"), 1);
  check();

  // ⑧
  await coordinator.resolveApproval({ approvalId: "gate", decision: "approve", decidedAt: now(), decidedBy: "owner" });
  assert.deepEqual([rank("A"), rank("D")], [1,2]);
  check();

  // ⑨
  assert.equal(coordinator.applyAttemptReceipt(done(b.fence)).kind, "settled");
  await lifecycle.tick();
  await lifecycle.replayOutboundMailbox();
  const resumed = sessions[3]!;
  assert.deepEqual(resumed.fence, { ...a.fence, runEpoch: a.fence.runEpoch + 1 });
  assert.equal(resumed.directory, a.directory);
  assert.equal(readFileSync(join(resumed.directory, "source"), "utf8"), "uncommitted");
  const late = done(resumed.fence, 2);
  // Simulate an intermediate artifact persisted by the first worker before retirement.
  db1.prepare("UPDATE task_attempt_schedules SET artifact_refs_json=? WHERE attempt_id=?")
    .run(JSON.stringify(late.receipt.artifactRefs), a.fence.attemptId);
  db1.prepare("UPDATE task_ledger SET artifact_refs_json=? WHERE task_id='A'").run(JSON.stringify(late.receipt.artifactRefs));
  check();

  // ⑩
  const next = await coordinator.submit({ kind: "supersede_and_restart", taskId: "A", sourceEventId: "switch",
    expectedAttemptId: a.fence.attemptId, next: { goal: "finish", constraints: [], engine: "codex",
      preferredNodeId: "one", baseOid: oids.get("one")!, spec } });
  const snapshot = coordinator.getCard("A");
  assert.deepEqual([old().status, snapshot?.status, snapshot?.currentAttemptId], ["superseded","queued",next.attemptId]);
  check();

  // ⑪
  const rejected = coordinator.applyAttemptReceipt(late);
  check();

  // ⑫
  assert.deepEqual(rejected, { kind: "rejected", reason: "stale_fence" });
  assert.deepEqual(coordinator.getCard("A"), snapshot);
  check();

  // ⑬ Crash window between node start and coordinator confirmation.
  await lifecycle.replayOutboundMailbox();
  assert.equal(old().slotPhase, "free");
  const slot = scheduler.reserveNext()!;
  assert.equal(slot.fence.attemptId, next.attemptId);
  const { fence, dispatch, baseOid } = slot;
  await nodes.get(fence.nodeId)!.start({ fence, dispatch, spec: slot.spec, baseOid });
  const fresh = sessions[4]!;
  assert.notEqual(fresh.directory, a.directory);
  assert.equal(readFileSync(join(fresh.directory, "source"), "utf8"), "original");
  check();

  // ⑭
  assert.ok(first.mailbox.listPending().some(e => e.eventId === slot.startEventId));
  first.close();
  states.shift();
  const restarted = connect(second);
  check();

  // ⑮
  const result = await restarted.lifecycle.recoverOnStartup();
  assert.deepEqual(result.repaired.starting, [fence]);
  assert.equal(result.replayed.started, 1);
  assert.equal(sessions.length, 5);
  assert.equal(restarted.coordinator.getCard("D")?.queuePosition, 1);
  assert.ok(!second.mailbox.listPending().some(e => e.eventId === slot.startEventId));
  check();

  // ⑯
  const final = done(fence, 1, "codex");
  assert.equal(restarted.coordinator.applyAttemptReceipt(final).kind, "settled");
  await restarted.lifecycle.replayOutboundMailbox();
  const card = restarted.coordinator.getCard("A")!;
  assert.equal(card.status, "done");
  assert.deepEqual(card.artifactRefs, final.receipt.artifactRefs);
  assert.deepEqual(restarted.coordinator.listAttemptArtifacts("A").map(x => [x.superseded, x.artifactRefs]),
    [[true, late.receipt.artifactRefs], [false, final.receipt.artifactRefs]]);
  check();
});
