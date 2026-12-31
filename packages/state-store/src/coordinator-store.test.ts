import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { initDataDir } from "@holt/bootstrap";
import { getDbOwner, HoltStateStore, immediate, SqliteCoordinatorStore } from "./index.js";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "holt-coordinator-"));
  const file = initDataDir(root).paths.dbFile;
  const store = HoltStateStore.open(file);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  assert.equal(store.db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
  assert.equal(store.db.prepare("PRAGMA foreign_keys").get()?.foreign_keys, 1);
  return { store, file };
}

const id = "a".repeat(32);
const hash = "a".repeat(64);
function createCard(store: HoltStateStore) {
  store.tasks.create({
    taskId: "task", sessionId: "session", nodeId: "local", engine: "pi", goal: "Report",
    constraints: [], workspaceRef: "repo", memoryHints: [], createdAt: 1,
  });
  store.db.exec(`INSERT INTO task_cards VALUES ('task',1,'code','short','scope','[]','["ok"]',
    'pi','m','[]','${hash}','p','t','i')`);
}

test("open verifies v5 and registers the coordinator on the same connection", t => {
  const { store, file } = fixture(t);
  assert.ok(store.coordinator instanceof SqliteCoordinatorStore);
  assert.equal(getDbOwner(store.coordinator), store.db);
  store.db.exec("DROP INDEX idx_task_queue_order");
  assert.throws(() => HoltStateStore.open(file), /idx_task_queue_order/);
});

test("immediate rejects async work before invocation and rolls back partial writes", t => {
  const { store } = fixture(t);
  let invoked = false;
  assert.throws(() => immediate<unknown>(store.db, async () => { invoked = true; }), /synchronous/);
  assert.equal(invoked, false);
  for (const promise of [true, false]) {
    assert.throws(() => immediate<unknown>(store.db, () => {
      createCard(store);
      if (promise) return Promise.resolve();
      throw new Error("failure");
    }), promise ? /synchronous/ : /failure/);
    assert.equal(store.db.isTransaction, false);
    assert.equal(store.tasks.get("task"), undefined);
    assert.equal(store.db.prepare("SELECT 1 FROM task_cards").get(), undefined);
  }
  assert.equal(immediate(store.db, () => 42), 42);
});

test("limits are validated and persisted in scope order", t => {
  const { store: { coordinator } } = fixture(t);
  assert.equal(coordinator.getLimit("missing"), undefined);
  const limit = { scopeId: "worker", maxSlots: 0, workspaceRefs: ["repo"] };
  assert.deepEqual(coordinator.setLimit(limit), limit);
  assert.deepEqual(coordinator.getLimit("worker"), limit);
  coordinator.setLimit({ ...limit, scopeId: "*", maxSlots: 8 });
  assert.deepEqual(coordinator.listLimits().map(l => [l.scopeId, l.maxSlots]), [["*", 8], ["local", 2], ["worker", 0]]);
  for (const change of [{ scopeId: "bad/path" }, { maxSlots: -1 }, { maxSlots: 0.5 },
    { maxSlots: 2 ** 53 }, ...[[" "], ["x\0"], ["a", "a"]].map(workspaceRefs => ({ workspaceRefs }))]) {
    assert.throws(() => coordinator.setLimit({ ...limit, ...change }));
  }
  assert.deepEqual(coordinator.getLimit("worker"), limit);
});

test("coordinator reads, queue metadata, slot accounting and ledger ownership", t => {
  const { store } = fixture(t);
  const { coordinator, db } = store;
  createCard(store);
  assert.equal(coordinator.isManagedCard("task"), false);
  assert.equal(coordinator.getCard("task"), undefined);
  assert.equal(coordinator.getCommandResult("event"), undefined);
  db.prepare(`INSERT INTO task_attempts VALUES (?, 'task',1,'local','pi','m','tree','ready',?,'[]',1,1)`)
    .run(id, JSON.stringify({ staticPrefixHash: hash, promptVersion: "p", toolsetVersion: "t", staticInputsRef: "i" }));
  db.exec(`INSERT INTO task_attempt_schedules
      (attempt_id,task_id,attempt_no,engine,workspace_ref,base_oid,status,created_at,updated_at)
      VALUES ('${id}','task',1,'pi','repo','${hash}','queued',1,1);
    INSERT INTO task_card_schedules VALUES ('task','${id}','manifest');
    INSERT INTO task_command_results VALUES ('event','${hash}','task','${id}',1,1);`);
  assert.ok(coordinator.isManagedCard("task"));
  assert.throws(() => store.tasks.transition("task", "running", 2), /coordinator/i);
  assert.equal(coordinator.getCard("task")?.queuePosition, null);
  assert.equal(coordinator.getCard("task")?.queuePriority, undefined);
  db.exec(`INSERT INTO task_queue(attempt_id,priority,queue_position,enqueued_at) VALUES ('${id}',1,3,1)`);
  assert.deepEqual(coordinator.getCard("task"), {
    ...store.tasks.get("task"), currentAttemptId: id, revision: 1, queuePosition: 3, queuePriority: "approval_resume",
    spec: { taskKind: "code", acceptanceCriteria: ["ok"], expectedHorizon: "short",
      prefixManifestRef: "manifest", staticPrefixHash: hash },
  });
  assert.deepEqual(coordinator.getCommandResult("event"), {
    taskId: "task", attemptId: id, revision: 1, requestHash: hash, createdAt: 1, deduplicated: true,
  });
  assert.deepEqual(coordinator.listAttempts("task"), [coordinator.getAttempt(id)]);
  assert.equal(coordinator.getCurrentAttempt("task")?.attemptId, id);
  assert.equal(coordinator.countOccupiedSlots(), 0);
  db.exec(`DELETE FROM task_queue;
    UPDATE task_attempt_schedules SET node_id='local',run_epoch=1,status='superseded',slot_phase='draining'`);
  assert.equal(coordinator.countOccupiedSlots(), 1);
  assert.equal(coordinator.countOccupiedSlots("local"), 1);
  assert.equal(coordinator.countOccupiedSlots("other"), 0);
});
