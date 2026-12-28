import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { initDataDir, resolveDataPaths, verifyTaskCoordinatorSchema } from "./index.js";

const tables = ["task_command_results", "task_approval_bindings", "scheduler_limits",
  "task_queue", "task_card_schedules", "task_attempt_schedules"];
const id = "a".repeat(32);
const other = "b".repeat(32);
const hash = "a".repeat(64);

function fixture(t: TestContext, v4 = false) {
  const root = mkdtempSync(join(tmpdir(), "holt-v5-"));
  const { paths } = initDataDir(root);
  const db = new DatabaseSync(paths.dbFile);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON");
  if (v4) {
    for (const table of tables) db.exec(`DROP TABLE ${table}`);
    db.exec("DELETE FROM schema_migrations WHERE version=5");
  }
  return { root, paths, db };
}

function legacy(db: DatabaseSync) {
  db.exec(`INSERT INTO ingress_inbox(source_event_id,lane_key,priority,category,payload_json,created_at,updated_at)
      VALUES ('event','lane','fast','command','{}',1,1);
    INSERT INTO card_route_anchors VALUES ('scope','thread','thread1','a','token',1);
    INSERT INTO task_ledger(task_id,session_id,node_id,engine,status,goal,constraints_json,
      workspace_ref,memory_hints_json,summary,artifact_refs_json,created_at,updated_at) VALUES
      ('a','s','local','pi','queued','goal','[]','work','[]',NULL,'[]',1,1),
      ('b','s','local','pi','queued','goal','[]','work','[]',NULL,'[]',1,1);
    INSERT INTO task_cards SELECT task_id,1,'code','short','scope','[]','["ok"]',
      'pi','m','[]','${hash}','p','t','i' FROM task_ledger;`);
  for (const key of [id, other]) {
    db.prepare(`INSERT INTO task_attempts VALUES (?, 'a',1,'local','pi','m',?,?,?,'[]',1,1)`)
      .run(key, key, key === id ? "superseded" : "ready", JSON.stringify({ staticPrefixHash: hash, promptVersion: "p", toolsetVersion: "t", staticInputsRef: "i" }));
  }
}

function schedule(db: DatabaseSync, key = id, status = "queued") {
  db.prepare(`INSERT INTO task_attempt_schedules
    (attempt_id,task_id,attempt_no,engine,workspace_ref,base_oid,status,created_at,updated_at)
    VALUES (?,'a',?,'pi','work',?,?,1,1)`).run(key, key === id ? 1 : 2, hash, status);
}

test("worktree overrides take precedence over the environment and default", () => {
  const old = process.env.HOLT_WORKTREES_DIR;
  try {
    process.env.HOLT_WORKTREES_DIR = " custom ";
    assert.equal(resolveDataPaths("root", " ").worktreesDir, resolve("custom"));
    assert.equal(resolveDataPaths("root", " explicit ").worktreesDir, resolve("explicit"));
    process.env.HOLT_WORKTREES_DIR = " ";
    assert.equal(resolveDataPaths("root").worktreesDir, resolve("root/worktrees"));
  } finally {
    if (old === undefined) delete process.env.HOLT_WORKTREES_DIR;
    else process.env.HOLT_WORKTREES_DIR = old;
  }
});

test("fresh v5 is STRICT and reinitialization preserves policy", t => {
  const { root, paths, db } = fixture(t);
  assert.ok(statSync(paths.worktreesDir).isDirectory());
  for (const table of tables) {
    assert.equal(db.prepare("SELECT strict FROM pragma_table_list WHERE name=?").get(table)?.strict, 1);
  }
  const limits = db.prepare("SELECT * FROM scheduler_limits ORDER BY scope_id");
  assert.deepEqual(limits.all().map(Object.values), [["*", 3, "[]"], ["local", 2, '["personal-agent"]']]);
  db.exec("UPDATE scheduler_limits SET max_slots=0");
  const before = limits.all();
  initDataDir(root);
  assert.deepEqual(limits.all(), before);
  verifyTaskCoordinatorSchema(db);
});

test("v4 rows and constraints survive upgrade without implicit adoption", t => {
  const { db, root } = fixture(t, true);
  legacy(db);
  const snapshot = () => ["task_ledger", "task_cards", "task_attempts", "ingress_inbox", "card_route_anchors"]
    .map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const before = snapshot();
  initDataDir(root);
  assert.deepEqual(snapshot(), before);
  for (const table of tables.filter(name => name !== "scheduler_limits")) {
    assert.equal(db.prepare(`SELECT 1 FROM ${table}`).get(), undefined);
  }
  assert.throws(() => db.exec("UPDATE ingress_inbox SET payload_json='[]'"));
  assert.throws(() => db.exec("UPDATE task_cards SET revision=0"));
  assert.throws(() => db.exec("UPDATE card_route_anchors SET anchor_kind='bad'"));
});

test("migration conflict rolls back all v5 objects", t => {
  const { db, root } = fixture(t, true);
  db.exec("INSERT INTO schema_migrations VALUES (5,'conflict',1)");
  const snapshot = () => db.prepare("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").all();
  const before = snapshot();
  assert.throws(() => initDataDir(root), /version 5/);
  assert.deepEqual(snapshot(), before);
});

test("composite ownership, single active attempt and independent slot exclusivity", t => {
  const { db } = fixture(t);
  legacy(db);
  schedule(db);
  assert.throws(() => db.exec(`INSERT INTO task_card_schedules VALUES ('b','${id}','manifest')`), /FOREIGN KEY/);
  assert.throws(() => schedule(db, other), /Immutable attempt binding|UNIQUE/);
  db.exec("UPDATE task_attempt_schedules SET status='superseded',slot_phase='draining',node_id='local',run_epoch=1");
  schedule(db, other);
  assert.throws(() => db.exec(`UPDATE task_attempt_schedules SET status='running',slot_phase='held',
    lease_until=2,node_id='local',run_epoch=1 WHERE attempt_id='${other}'`), /Immutable attempt binding|UNIQUE/);
});

test("first binding is allowed and immutable, epochs never decrease", t => {
  const { db } = fixture(t);
  legacy(db);
  schedule(db);
  db.exec("UPDATE task_attempt_schedules SET node_id='local',run_epoch=1");
  db.exec("UPDATE task_attempt_schedules SET run_epoch=2");
  for (const change of ["node_id='remote'", "node_id=NULL", "engine='agy'", "workspace_ref='new'",
    "attempt_no=2", "run_epoch=1", `base_oid='${"b".repeat(40)}'`, `attempt_id='${other}'`, "task_id='b'"]) {
    assert.throws(() => db.exec(`UPDATE task_attempt_schedules SET ${change}`), /Immutable attempt binding/);
  }
});

test("terminal attempts cannot revive and INSERT OR REPLACE / DELETE are blocked", t => {
  const { db } = fixture(t);
  legacy(db);
  for (const status of ["done", "failed", "cancelled", "superseded"]) {
    db.exec("SAVEPOINT s");
    schedule(db, id, status);
    assert.throws(() => db.exec("UPDATE task_attempt_schedules SET status='queued'"), /Terminal attempt/);
    assert.throws(() => db.exec("DELETE FROM task_attempt_schedules"), /Immutable attempt binding/);
    // INSERT OR REPLACE must not revive terminal attempt or reset run_epoch / node_id.
    assert.throws(() => db.prepare(`INSERT OR REPLACE INTO task_attempt_schedules
      (attempt_id,task_id,attempt_no,engine,workspace_ref,base_oid,status,created_at,updated_at)
      VALUES (?,'a',1,'codex','work',?,'queued',1,1)`).run(id, hash), /Immutable attempt binding/);
    db.exec("ROLLBACK TO s; RELEASE s");
  }
  // INSERT OR REPLACE must not replace a draining slot via partial unique index.
  schedule(db, id, "superseded");
  db.exec(`UPDATE task_attempt_schedules SET slot_phase='draining',node_id='local',run_epoch=2 WHERE attempt_id='${id}'`);
  assert.throws(() => db.prepare(`INSERT OR REPLACE INTO task_attempt_schedules
    (attempt_id,task_id,attempt_no,engine,node_id,workspace_ref,base_oid,status,slot_phase,run_epoch,lease_until,created_at,updated_at)
    VALUES (?,'a',2,'pi','local','work',?,'running','starting',1,10,1,1)`).run(other, hash), /Immutable attempt binding/);
  // UPDATE OR REPLACE must not silently evict a draining sibling attempt even with recursive_triggers=OFF.
  schedule(db, other, "queued");
  assert.throws(() => db.exec(`UPDATE OR REPLACE task_attempt_schedules
    SET status='running',slot_phase='held',node_id='local',run_epoch=1,lease_until=2
    WHERE attempt_id='${other}'`), /Immutable attempt binding/);
  // WITHOUT ROWID eliminates explicit rowid replacement paths.
  assert.throws(() => db.exec("SELECT rowid FROM task_attempt_schedules"), /no such column: rowid/);
});

test("contract triggers reject dirty strings, invalid segments and non-text array entries", t => {
  const { db } = fixture(t);
  legacy(db);
  schedule(db);
  for (const json of ['[1]', '["a\\u0000b"]', '[" "]']) {
    assert.throws(() => db.prepare("UPDATE scheduler_limits SET workspace_refs_json=?").run(json), /contract/);
    assert.throws(() => db.prepare("UPDATE task_attempt_schedules SET artifact_refs_json=?").run(json), /contract/);
  }
  assert.throws(() => db.exec("INSERT INTO scheduler_limits VALUES ('../a',1,'[]')"), /contract/);
  assert.throws(() => db.exec("UPDATE task_attempt_schedules SET summary='a'||char(0)"), /contract/);
});

test("task_queue max safe ticket survives reopen and rejects next overflow allocation", t => {
  const { db, root } = fixture(t);
  legacy(db);
  schedule(db, id, "queued");
  const maxTicket = Number.MAX_SAFE_INTEGER - 1;
  db.prepare("INSERT INTO task_queue(ticket,attempt_id,priority,queue_position,enqueued_at) VALUES (?,?,0,1,1)")
    .run(maxTicket, id);
  verifyTaskCoordinatorSchema(db);
  initDataDir(root);
  db.exec(`UPDATE task_attempt_schedules SET status='superseded',node_id='local',run_epoch=1 WHERE attempt_id='${id}'`);
  db.exec("DELETE FROM task_queue");
  schedule(db, other, "queued");
  assert.throws(() => db.prepare(
    "INSERT INTO task_queue(attempt_id,priority,queue_position,enqueued_at) VALUES (?,0,1,1)",
  ).run(other), /CHECK|sequence/);
  // INSERT OR IGNORE at exhaustion must not advance sqlite_sequence past maxTicket.
  assert.throws(() => db.prepare(
    "INSERT OR IGNORE INTO task_queue(attempt_id,priority,queue_position,enqueued_at) VALUES (?,0,1,1)",
  ).run(other), /sequence/);
  verifyTaskCoordinatorSchema(db);
  initDataDir(root);
});

test("verification rejects schema, index, trigger and sequence drift", t => {
  const { db } = fixture(t);
  for (const sql of [
    "ALTER TABLE scheduler_limits ADD COLUMN extra TEXT",
    "DROP INDEX idx_attempt_hot",
    "CREATE UNIQUE INDEX extra ON scheduler_limits(max_slots)",
    "DROP INDEX idx_task_queue_order; CREATE INDEX idx_task_queue_order ON task_queue(priority ASC,ticket ASC)",
    "DROP INDEX idx_attempt_lease; CREATE INDEX idx_attempt_lease ON task_attempt_schedules(lease_until) WHERE status='running'",
    "DROP TRIGGER protect_attempt_identity",
    "DROP TRIGGER protect_attempt_insert_replace",
    "DROP TRIGGER protect_attempt_delete",
    "CREATE TRIGGER extra AFTER INSERT ON scheduler_limits BEGIN SELECT 1; END",
    "CREATE TEMP TRIGGER extra AFTER INSERT ON main.task_queue BEGIN SELECT 1; END",
    "INSERT INTO sqlite_sequence VALUES ('task_queue',9007199254740991)",
  ]) {
    db.exec("BEGIN IMMEDIATE");
    db.exec(sql);
    assert.throws(() => verifyTaskCoordinatorSchema(db), sql);
    db.exec("ROLLBACK");
  }
});
