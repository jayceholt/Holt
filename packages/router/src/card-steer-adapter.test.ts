import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { initDataDir } from "@holt/bootstrap";
import { HoltStateStore, SqliteCoordinatorCardInboxTx } from "@holt/state-store";
import { TaskCoordinator } from "@holt/task-coordinator";
import { CardSteerAdapter } from "./index.js";

const message = { taskId: "task", steerId: "s", nodeId: "local", guidance: "Focus",
  interruptCurrentTool: false, createdAt: 1 };

async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "holt-adapter-"));
  const store = HoltStateStore.open(initDataDir(root).paths.dbFile);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const { db } = store;
  assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
  assert.equal(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys, 1);
  const coordinator = new TaskCoordinator({ store: store.coordinator, cardInbox: new SqliteCoordinatorCardInboxTx(db) });
  await coordinator.submit({ kind: "dispatch", sourceEventId: "d", baseOid: "a".repeat(40),
    spec: { taskKind: "code", expectedHorizon: "short", acceptanceCriteria: ["pass"],
      prefixManifestRef: "manifest", staticPrefixHash: "a".repeat(64) },
    dispatch: { taskId: "task", sessionId: "session", nodeId: "local", engine: "pi", goal: "Report",
      workspaceRef: "repo", constraints: [], memoryHints: [], createdAt: 1 } });
  return { coordinator, db, adapter: (source: string) => new CardSteerAdapter(coordinator, source) };
}

test("queued and running steer echo the router identifiers", async t => {
  const { adapter, db } = await fixture(t);
  const expected = { steerId: "s", nodeId: "local", taskId: "task", accepted: true };
  assert.deepEqual(await adapter("queued").steer(message), expected);
  db.exec(`DELETE FROM task_queue; UPDATE task_ledger SET status='running';
    UPDATE task_attempt_schedules SET status='running',node_id='local',run_epoch=1,slot_phase='held',lease_until=9007199254740991`);
  assert.deepEqual(await adapter("running").steer(message), expected);
  assert.equal(db.prepare("SELECT count(*) n FROM card_inbox").get()?.n, 2);
});

test("invalid, missing and terminal cards produce rejection receipts", async t => {
  const { adapter, coordinator } = await fixture(t);
  for (const id of [" ", "x\0"]) assert.throws(() => adapter(id), RangeError);
  assert.equal((await adapter("bad").steer({ ...message, guidance: " " })).accepted, false);
  assert.equal((await adapter("missing").steer({ ...message, taskId: "missing" })).accepted, false);
  await coordinator.submit({ kind: "cancel", taskId: "task", sourceEventId: "cancel" });
  assert.deepEqual(await adapter("terminal").steer(message), {
    steerId: "s", nodeId: "local", taskId: "task", accepted: false, reason: "Card is terminal",
  });
});

test("conflicts and SQLite errors propagate for ingress retry", async t => {
  const { adapter, db } = await fixture(t);
  const first = adapter("event");
  await first.steer(message);
  await assert.rejects(first.steer({ ...message, guidance: "changed" }), { code: "idempotency_conflict" });
  db.exec("CREATE TRIGGER fail_steer BEFORE INSERT ON card_inbox BEGIN SELECT RAISE(ABORT,'db failure'); END");
  await assert.rejects(adapter("another").steer(message), /db failure/);
});
