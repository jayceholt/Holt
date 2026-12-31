import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { initDataDir, verifyWorkerSchema } from "./index.js";

const attempt = "a".repeat(32), hash = "b".repeat(64);
const event = `wr1.${attempt}.1.1`;
function fixture(t: TestContext, v6 = false) {
  const root = mkdtempSync(join(tmpdir(), "holt-worker-"));
  const db = new DatabaseSync(initDataDir(root).paths.dbFile);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  db.exec("PRAGMA foreign_keys=ON");
  if (v6) db.exec("DROP TABLE worker_receipts; DROP TABLE worker_runs; DELETE FROM schema_migrations WHERE version=7");
  seedTask(db, "task", attempt);
  return { root, db };
}

function seedTask(db: DatabaseSync, task: string, attempt: string) {
  db.exec(`INSERT INTO task_ledger(task_id,session_id,node_id,engine,status,goal,constraints_json,workspace_ref,
      memory_hints_json,created_at,updated_at) VALUES ('${task}','s','local','pi','queued','test','[]','repo','[]',1,1);
    INSERT INTO task_cards VALUES ('${task}',1,'code','short','scope-${task}','[]','["ok"]','pi','m','[]','${hash}','p','t','i');
    INSERT INTO task_attempts VALUES ('${attempt}','${task}',1,'local','pi','m','tree-${task}','ready',
      '{"staticPrefixHash":"${hash}","promptVersion":"p","toolsetVersion":"t","staticInputsRef":"i"}','[]',1,1);
    INSERT INTO card_route_anchors VALUES ('scope-${task}','thread','thread-${task}','${task}','token-${task}',1);
    INSERT INTO task_attempt_schedules(attempt_id,task_id,attempt_no,engine,workspace_ref,base_oid,status,created_at,updated_at)
      VALUES ('${attempt}','${task}',1,'pi','repo','${hash}','queued',1,1);
    INSERT INTO task_card_schedules VALUES ('${task}','${attempt}','manifest');
    INSERT INTO approval_requests(approval_id,task_id,attempt_id,tool_call_id,session_id,node_id,tool_name,
      risk_level,proposal_json,proposal_hash,requested_at,expires_at,timeout_policy)
      VALUES ('${randomUUID()}','${task}','${attempt}','call-${task}','s','local','write','L2_EXTERNAL_WRITE',
        '{"args":{}}','${hash}',0,86400000,'keep_waiting');`);
}

test("populated v6 upgrades additively and repeated v7 init preserves history", t => {
  const { root, db } = fixture(t, true);
  const snapshot = () => db.prepare(`SELECT name,sql,rootpage FROM sqlite_master WHERE type='table'
    AND name NOT GLOB 'worker_*' AND name NOT IN ('schema_migrations','sqlite_sequence','nodes')
    ORDER BY name`).all().map(row => [row, db.prepare(`SELECT * FROM ${row.name}`).all()]);
  const before = snapshot();
  initDataDir(root);
  const migrations = db.prepare("SELECT * FROM schema_migrations ORDER BY version").all();
  assert.equal(migrations.length, 8);
  assert.equal(migrations[6]?.name, "worker_runtime_v1");
  db.exec(`INSERT INTO worker_runs(attempt_id,run_epoch,gate_fence,created_at,updated_at)
    VALUES ('${attempt}',1,'${randomUUID()}',1,1)`);
  initDataDir(root);
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(db.prepare("SELECT * FROM schema_migrations ORDER BY version").all(), migrations);
  assert.equal(db.prepare("SELECT attempt_id FROM worker_runs").get()?.attempt_id, attempt);
  verifyWorkerSchema(db);
});

test("conflicting v7 rolls back before installation", t => {
  const { root, db } = fixture(t, true);
  db.exec("INSERT INTO schema_migrations VALUES(7,'other',1)");
  const before = db.prepare("SELECT * FROM sqlite_master ORDER BY rowid").all();
  assert.throws(() => initDataDir(root), /version 7/);
  assert.deepEqual(db.prepare("SELECT * FROM sqlite_master ORDER BY rowid").all(), before);
});

test("fresh v7 verifies canonical indexes, triggers and temp shadows", t => {
  const { db } = fixture(t);
  verifyWorkerSchema(db);
  for (const sql of [
    "DROP INDEX idx_worker_run_active",
    "DROP INDEX idx_worker_receipt_received; CREATE INDEX idx_worker_receipt_received ON worker_receipts(event_id COLLATE NOCASE)",
    "CREATE INDEX extra ON worker_runs(created_at)",
    "DROP TRIGGER protect_worker_run_update",
    "DROP TRIGGER worker_receipts_no_delete; CREATE TRIGGER worker_receipts_no_delete BEFORE DELETE ON worker_receipts BEGIN SELECT 1; END",
    "CREATE TEMP TABLE Worker_Runs(x)",
    "CREATE TEMP TRIGGER extra BEFORE UPDATE ON main.task_attempt_schedules BEGIN SELECT 1; END",
    "CREATE TEMP TRIGGER extra BEFORE UPDATE ON main.task_approval_bindings BEGIN SELECT 1; END",
    "CREATE TEMP VIEW worker_receipts AS SELECT 1",
    "CREATE TEMP TRIGGER extra BEFORE INSERT ON main.worker_runs BEGIN SELECT 1; END",
  ]) {
    db.exec("BEGIN;" + sql);
    assert.throws(() => verifyWorkerSchema(db), /index|trigger|shadow/);
    db.exec("ROLLBACK");
  }
  db.exec("PRAGMA foreign_keys=OFF");
  assert.throws(() => verifyWorkerSchema(db), /foreign keys disabled/);
  db.exec("PRAGMA foreign_keys=ON; PRAGMA ignore_check_constraints=ON");
  assert.throws(() => verifyWorkerSchema(db), /disabled/);
});

test("worker identities, lifecycle, foreign keys and historical contracts are enforced", t => {
  const { db } = fixture(t);
  const run = db.prepare("INSERT INTO worker_runs(attempt_id,run_epoch,gate_fence,created_at,updated_at) VALUES(?,?,?,1,2)");
  assert.throws(() => run.run("c".repeat(32), 1, randomUUID()), /FOREIGN KEY/);
  assert.throws(() => run.run(attempt, 0, randomUUID()), /CHECK/);
  assert.throws(() => run.run(attempt, 1, "z".repeat(36)), /contract/);
  run.run(attempt, 1, randomUUID());
  db.exec(`INSERT INTO mailbox_events VALUES ('${event}','inbound','task','local','{}',0,1);
    INSERT INTO worker_receipts(event_id,attempt_id,run_epoch,turn_no,payload_hash,created_at,updated_at)
      VALUES ('${event}','${attempt}',1,1,'${hash}',1,2)`);
  for (const outcome of ["settled", "stale", "invalid"]) {
    db.exec("BEGIN");
    db.prepare("UPDATE worker_receipts SET outcome=?,settled_revision=?").run(outcome, outcome === "settled" ? 1 : null);
    assert.throws(() => db.exec("UPDATE OR REPLACE worker_receipts SET outcome=NULL"), /Immutable/);
    assert.equal(db.prepare("SELECT outcome FROM worker_receipts").get()?.outcome, outcome);
    db.exec("ROLLBACK");
  }
  for (const table of ["worker_runs", "worker_receipts"]) {
    assert.throws(() => db.exec(`INSERT OR REPLACE INTO ${table} SELECT * FROM ${table}`), /replace/);
    assert.throws(() => db.exec(`DELETE FROM ${table}`), /delete/);
    assert.throws(() => db.exec(`UPDATE ${table} SET updated_at=1`), /Immutable/);
  }
  assert.throws(() => db.exec("UPDATE worker_receipts SET outcome='settled'"), /CHECK/);
  assert.throws(() => db.exec("UPDATE worker_runs SET stop_reason='approval_park'"), /CHECK/);
  db.exec("UPDATE worker_runs SET stop_reason='terminal'; UPDATE worker_receipts SET outcome='progress',report_text='ok',acked_by='s',acked_at=3");
  assert.throws(() => db.exec("UPDATE worker_runs SET stop_reason=NULL"), /Immutable/);
  for (const change of ["outcome='invalid'", "report_text='new'", "acked_by='other'", "applied_through=1"]) {
    assert.throws(() => db.exec("UPDATE worker_receipts SET " + change), /Immutable/);
  }
  db.exec("UPDATE mailbox_events SET direction='outbound'");
  assert.throws(() => verifyWorkerSchema(db), /Existing worker_receipts/);
});

test("parking requires an approval and guidance belonging to the run", t => {
  const { db } = fixture(t);
  seedTask(db, "other", "c".repeat(32));
  db.exec(`INSERT INTO worker_runs(attempt_id,run_epoch,gate_fence,created_at,updated_at)
      VALUES ('${attempt}',1,'${randomUUID()}',1,1);
    INSERT INTO ingress_inbox(source_event_id,lane_key,priority,category,payload_json,created_at,updated_at)
      VALUES ('event','lane','fast','command','{}',1,1);
    INSERT INTO card_inbox(ingress_seq,card_id,mode,guidance,created_at,updated_at)
      VALUES (1,'other','direct','guide',1,1)`);
  const park = db.prepare(`UPDATE worker_runs SET stop_reason='approval_park',
    parked_approval_id=(SELECT approval_id FROM approval_requests WHERE task_id=?),
    parked_card_seq=?,parked_claim_epoch=?`);
  assert.throws(() => park.run("other", null, null), /Invalid worker_runs contract/);
  assert.throws(() => park.run("task", 1, 1), /Invalid worker_runs contract/);
  assert.equal(park.run("task", null, null).changes, 1);
});

test("parking checks the live claim while verification preserves reclaimed history", t => {
  const { db } = fixture(t);
  const other = "d".repeat(32);
  db.exec(`INSERT INTO task_attempts SELECT '${other}',card_id,card_revision,node_id,engine,model,
      'other-tree','superseded',prefix_json,artifact_refs_json,created_at,updated_at FROM task_attempts;
    INSERT INTO ingress_inbox(source_event_id,lane_key,priority,category,payload_json,created_at,updated_at)
      VALUES ('event','lane','fast','command','{}',1,1);
    INSERT INTO card_inbox(ingress_seq,card_id,mode,guidance,status,attempt_id,claim_epoch,lease_until,created_at,updated_at)
      VALUES (1,'task','direct','guide','claimed','${other}',1,10,1,1)`);
  const insert = db.prepare(`INSERT INTO worker_runs(attempt_id,run_epoch,gate_fence,created_at,updated_at,
    stop_reason,parked_approval_id,parked_card_seq,parked_claim_epoch)
    VALUES (?,1,?,1,1,'approval_park',(SELECT approval_id FROM approval_requests),1,1)`);
  assert.throws(() => insert.run(attempt, randomUUID()), /parking claim/);
  db.prepare("INSERT INTO worker_runs(attempt_id,run_epoch,gate_fence,created_at,updated_at) VALUES (?,1,?,1,1)")
    .run(attempt, randomUUID());
  const park = db.prepare(`UPDATE worker_runs SET stop_reason='approval_park',
    parked_approval_id=(SELECT approval_id FROM approval_requests),parked_card_seq=1,parked_claim_epoch=?`);
  assert.throws(() => park.run(1), /parking claim/);
  const reclaim = db.prepare("UPDATE card_inbox SET attempt_id=?,claim_epoch=claim_epoch+1");
  reclaim.run(attempt);
  assert.throws(() => park.run(1), /parking claim/);
  assert.equal(park.run(2).changes, 1);
  reclaim.run(other);
  verifyWorkerSchema(db);
});
