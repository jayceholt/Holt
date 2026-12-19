import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { initDataDir } from "@holt/bootstrap";
import type { ArtifactUri, TaskDispatch } from "@holt/contracts";
import { SqliteTaskLedgerStore } from "./index.js";

const dispatch: TaskDispatch = {
  taskId: "tsk_1",
  sessionId: "session",
  nodeId: "local",
  engine: "pi",
  goal: "Write a report",
  constraints: ["Read only"],
  workspaceRef: "workspace",
  memoryHints: ["reports"],
  createdAt: 10,
};

function ledgerTest(name: string, check: (store: SqliteTaskLedgerStore, file: string) => void) {
  test(name, () => {
    const root = mkdtempSync(join(tmpdir(), "holt-ledger-"));
    let db1: DatabaseSync | undefined;
    try {
      const file = initDataDir(root).paths.dbFile;
      db1 = new DatabaseSync(file);
      db1.exec("PRAGMA busy_timeout = 5000");
      check(new SqliteTaskLedgerStore(db1), file);
    } finally {
      db1?.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

ledgerTest("create validates dispatch and returns independent queued data", (store) => {
  const created = store.create(dispatch);
  const expected = { ...dispatch, status: "queued", updatedAt: 10, artifactRefs: [] };
  assert.deepEqual(created, expected);
  assert.notEqual(created.constraints, dispatch.constraints);
  assert.notEqual(created.memoryHints, dispatch.memoryHints);
  created.constraints.push("changed");
  created.memoryHints.pop();
  assert.deepEqual(store.get("tsk_1"), expected);
  assert.throws(() => store.create(dispatch), /UNIQUE/);
  assert.throws(() => store.create({ ...dispatch, taskId: "tsk_bad", goal: "" }), /Invalid TaskDispatch/);
  assert.equal(store.get("tsk_bad"), undefined);
});

ledgerTest("approval lifecycle preserves summary and artifact references", (store) => {
  store.create(dispatch);
  store.transition("tsk_1", "running", 11);
  store.transition("tsk_1", "waiting_approval", 12, { summary: "Report ready" });
  const artifactRefs: ArtifactUri[] = ["artifact://local/tsk_1/reports/out.md"];
  store.transition("tsk_1", "running", 13, { artifactRefs });
  const done = store.transition("tsk_1", "done", 14);
  assert.deepEqual(done, { ...dispatch, status: "done", updatedAt: 14, summary: "Report ready", artifactRefs });
  assert.deepEqual(store.get("tsk_1"), done);
  assert.deepEqual(store.listBySession("session"), [done]);
  assert.deepEqual(store.listByStatus("done"), [done]);
  assert.deepEqual(store.listByStatus("running"), []);
});

ledgerTest("session and status lists sort by their respective timestamps then task ID", (store) => {
  store.create({ ...dispatch, taskId: "tsk_2" });
  store.create(dispatch);
  store.create({ ...dispatch, taskId: "tsk_3", createdAt: 5 });
  const third = store.transition("tsk_3", "running", 14);
  const second = store.transition("tsk_2", "running", 12);
  const first = store.transition("tsk_1", "running", 12);
  assert.deepEqual(store.listBySession("session"), [third, first, second]);
  assert.deepEqual(store.listByStatus("running"), [first, second, third]);
});

ledgerTest("terminal and missing tasks reject transitions", (store) => {
  for (const status of ["done", "cancelled", "failed"] as const) {
    const id = "tsk_" + status;
    store.create({ ...dispatch, taskId: id });
    store.transition(id, "running", 11);
    const terminal = store.transition(id, status, 12);
    const target = status === "failed" ? "queued" : "running";
    assert.throws(() => store.transition(id, target, 13), /Invalid task status transition/);
    assert.deepEqual(store.get(id), terminal);
  }
  assert.throws(() => store.transition("missing", "running", 12), /Task not found: missing/);
});

ledgerTest("foreign artifacts roll back without leaving a transaction open", (store) => {
  store.create(dispatch);
  const running = store.transition("tsk_1", "running", 11);
  for (const uri of ["artifact://local/tsk_other/a.txt", "artifact://remote/tsk_1/a.txt"] as const) {
    assert.throws(() => store.transition("tsk_1", "done", 12, {
      summary: "Spoofed", artifactRefs: [uri],
    }), /artifactRef must match task nodeId and taskId/);
    assert.deepEqual(store.get("tsk_1"), running);
  }
  store.transition("tsk_1", "done", 13);
});

ledgerTest("invalid timestamps and blank summaries leave tasks unchanged", (store) => {
  const queued = store.create(dispatch);
  for (const timestamp of [NaN, -1]) {
    assert.throws(() => store.transition("tsk_1", "running", timestamp), RangeError);
  }
  assert.throws(() => store.transition("tsk_1", "running", 11, { summary: " " }), /non-empty string/);
  assert.deepEqual(store.get("tsk_1"), queued);
});

ledgerTest("a second connection cannot cancel a task completed after its read", (first, file) => {
  const db2 = new DatabaseSync(file);
  try {
    db2.exec("PRAGMA busy_timeout = 5000");
    const second = new SqliteTaskLedgerStore(db2);
    first.create(dispatch);
    first.transition("tsk_1", "running", 11);
    assert.equal(first.get("tsk_1")?.status, "running");
    assert.equal(second.get("tsk_1")?.status, "running");
    const done = first.transition("tsk_1", "done", 12);
    assert.throws(() => second.transition("tsk_1", "cancelled", 13), /done -> cancelled/);
    assert.deepEqual(second.get("tsk_1"), done);
  } finally {
    db2.close();
  }
});
