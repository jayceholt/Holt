import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { initDataDir } from "./index.js";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "holt-card-"));
  const db = new DatabaseSync(initDataDir(root).paths.dbFile);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { db, root };
}

const downgrade = `DROP TABLE card_inbox; DROP TABLE task_attempts; DROP TABLE task_cards;
  DELETE FROM schema_migrations WHERE version=3;`;

function seed(db: DatabaseSync) {
  db.exec(`INSERT INTO ingress_inbox(source_event_id,lane_key,priority,category,payload_json,created_at,updated_at)
      VALUES ('event','lane','fast','command','{}',1,1);
    INSERT INTO route_entries VALUES ('cli:client_session:s','permanent_session','cli','s',
      'router_session','local','pi',NULL,NULL,1);`);
  for (const id of ["a", "b"]) {
    db.prepare(`INSERT INTO task_ledger(task_id,session_id,node_id,engine,status,goal,constraints_json,
      workspace_ref,memory_hints_json,summary,artifact_refs_json,created_at,updated_at)
      VALUES (?, 's','local','pi','queued','goal','[]','work','[]',NULL,'[]',1,1)`).run(id);
  }
}

const hash = "a".repeat(64);
const prefix = { staticPrefixHash: hash, promptVersion: "p", toolsetVersion: "t", staticInputsRef: "i" };

function cards(db: DatabaseSync) {
  seed(db);
  db.prepare(`INSERT INTO task_cards SELECT task_id,1,'code','short','scope','["src/a"]','["ok"]',
    'pi','m','[]',?,'p','t','i' FROM task_ledger`).run(hash);
  const attempt = db.prepare(`INSERT INTO task_attempts VALUES (?, ?,1,'local','pi','m',?,'ready',?,'[]',1,1)`);
  return (id: string, card: string) => attempt.run(id, card, id, JSON.stringify(prefix));
}

test("fresh v3 tables are strict and migrations are idempotent", t => {
  const { db, root } = fixture(t);
  const migrations = db.prepare("SELECT * FROM schema_migrations ORDER BY version");
  const rows = migrations.all();
  assert.deepEqual(rows.map(r => [r.version, r.name]), [
    [1, "phase0_initial_schema"], [2, "ingress_inbox_schema"], [3, "task_card_inbox_schema"],
    [4, "card_routing_schema"], [5, "task_coordinator_schema"], [6, "approval_gate_v1"], [7, "worker_runtime_v1"], [8, "control_plane_v1"], [9, "trigger_scheduler_v1"],
  ]);
  assert.equal(db.prepare(`SELECT count(*) AS n FROM pragma_table_list
    WHERE name IN ('task_cards','task_attempts','card_inbox') AND strict=1`).get()?.n, 3);
  initDataDir(root);
  assert.deepEqual(migrations.all(), rows);
});

test("v2 upgrade preserves rows without inventing cards or attempts", t => {
  const { db, root } = fixture(t);
  db.exec(downgrade);
  seed(db);
  const snapshot = () => ["route_entries", "task_ledger", "ingress_inbox"]
    .map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const before = snapshot();
  initDataDir(root);
  assert.deepEqual(snapshot(), before);
  for (const table of ["task_cards", "task_attempts", "card_inbox"]) {
    assert.equal(db.prepare(`SELECT 1 FROM ${table}`).get(), undefined);
  }
});

test("v3 conflict rolls back DDL", t => {
  const { db, root } = fixture(t);
  db.exec(downgrade + "INSERT INTO schema_migrations VALUES (3,'other',1)");
  assert.throws(() => initDataDir(root), /Unexpected schema migration at version 3/);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='task_cards'").get(), undefined);
});

test("only superseded attempts can coexist with a current attempt", t => {
  const { db } = fixture(t);
  const attempt = cards(db);
  attempt("one", "a");
  assert.throws(() => attempt("two", "a"), /UNIQUE/);
  db.exec("UPDATE task_attempts SET phase='superseded'");
  attempt("two", "a");
});

test("broadcast has one winner and claims require matching attempts and state", t => {
  const { db, root } = fixture(t);
  const attempt = cards(db);
  attempt("one", "a");
  attempt("two", "b");
  db.exec(`INSERT INTO card_inbox(ingress_seq,card_id,mode,guidance,created_at,updated_at)
    SELECT 1,card_id,'explicit_broadcast','',1,1 FROM task_cards`);
  for (const change of ["status='withdrawn'", "status='rerouted'", "receipt_id='r'", "lease_until=2",
    "status='claimed',claim_epoch=1,attempt_id='one'", "status='acted',claim_epoch=1,attempt_id='one',receipt_id='r'"]) {
    assert.throws(() => db.exec(`UPDATE card_inbox SET ${change} WHERE card_id='a'`), /CHECK/);
  }
  const claim = db.prepare("UPDATE card_inbox SET status='claimed',claim_epoch=1,attempt_id=?,lease_until=2 WHERE card_id=?");
  assert.throws(() => claim.run("two", "a"), /FOREIGN KEY/);
  claim.run("one", "a");
  assert.throws(() => claim.run("two", "b"), /UNIQUE/);
  db.exec("UPDATE card_inbox SET status='acted',lease_until=NULL,applying_at=2,receipt_id='r' WHERE card_id='a'");
  assert.throws(() => claim.run("two", "b"), /UNIQUE/);
  initDataDir(root);
  db.exec("UPDATE sqlite_sequence SET seq=9007199254740991 WHERE name='card_inbox'");
  assert.throws(() => initDataDir(root), /card_inbox sequence/);
});

test("contract checks reject bad JSON elements, NULs and corrupt existing rows", t => {
  const { db, root } = fixture(t);
  cards(db)("one", "a");
  const fallback = { engine: "agy", model: "m" };
  for (const [column, values] of Object.entries({
    paths_json: [["a", "a"], ["../a"], ["a/./b"], ["a//b"], ["a\\b"], [5], ["a\0"]],
    acceptance_json: [["\u3000"], ["a\0"]],
    fallbacks_json: [[fallback, fallback], [{ engine: "pi", model: "m" }], [{}], [{ ...fallback, model: [] }]],
    prefix_json: [{}, { ...prefix, extra: 1 }, { ...prefix, promptVersion: "\t" }],
    artifact_refs_json: [["artifact://local/b/file"], ["artifact://local/a/x//y"], ["artifact://local/a/"]],
  })) {
    const table = ["prefix_json", "artifact_refs_json"].includes(column) ? "task_attempts" : "task_cards";
    const update = db.prepare(`UPDATE ${table} SET ${column}=?`);
    for (const value of values) assert.throws(() => update.run(JSON.stringify(value)), /contract/);
  }
  assert.throws(() => db.exec("UPDATE task_cards SET task_kind='a'||char(0)"), /contract/);
  db.exec(`UPDATE task_attempts SET artifact_refs_json='["artifact://local/a/file"]';
    DROP TRIGGER validate_task_cards_UPDATE;
    UPDATE task_cards SET paths_json='[".."]'`);
  assert.throws(() => initDataDir(root), /Existing task_cards/);
});

test("bound JSON rejects duplicate members, extra keys and decoded NULs", t => {
  const { db } = fixture(t);
  cards(db)("one", "a");
  const update = db.prepare("UPDATE task_cards SET fallbacks_json=?");
  update.run('[{"engine":"agy","model":"m"}]');
  for (const raw of [
    '[{"engine":"agy","engine":"pi","model":"m"}]',
    '[{"engine":"agy","model":"m","extra":"x\\u0000y"}]',
    '[{"engine":"agy","model":"m\\u0000x"}]',
    '[{"engine":"agy","model\\u0000":"m"}]',
  ]) assert.throws(() => update.run(raw), /contract/);
  const change = db.prepare("UPDATE task_attempts SET prefix_json=?");
  assert.throws(() => change.run(`{"promptVersion":"x",${JSON.stringify(prefix).slice(1)}`), /contract/);
  assert.throws(() => change.run(JSON.stringify({ ...prefix, promptVersion: "x\0y" })), /contract/);
});

test("unsafe path segments fail on insert, update and upgrade", t => {
  const { db, root } = fixture(t);
  cards(db)("one", "a");
  const insert = db.prepare(`INSERT INTO task_attempts VALUES
    ('two','a',1,'local','pi','m','two','superseded',?,?,1,1)`);
  const update = db.prepare("UPDATE task_attempts SET artifact_refs_json=?");
  const paths = db.prepare("UPDATE task_cards SET paths_json=?");
  update.run('["artifact://local/a/src/a/résumé.txt"]');
  for (const path of ["../b/file", "./file", "file name", "con.txt", "a/b./c", "a/%2f/b",
    "a/.hidden", "a/b?", "a/b#", "a/b*", "a/b:", "a/b|", "a/b<", "a/b>", "a/LPT9.log", "a/b\0c", "a/b\\c", 'a/"b', "a/b\tc"]) {
    const refs = JSON.stringify(["artifact://local/a/" + path]);
    assert.throws(() => insert.run(JSON.stringify(prefix), refs), /contract/);
    assert.throws(() => update.run(refs), /contract/);
    assert.throws(() => paths.run(JSON.stringify([path])), /contract/);
    db.exec("DROP TRIGGER validate_task_attempts_UPDATE");
    update.run(refs);
    assert.throws(() => initDataDir(root), /Existing task_attempts/);
    update.run("[]");
    initDataDir(root);
  }
});

test("largest writable card sequence survives reopening and rejects exhaustion", t => {
  const { db, root } = fixture(t);
  cards(db);
  const insert = db.prepare(`INSERT INTO card_inbox(card_seq,ingress_seq,card_id,mode,guidance,created_at,updated_at)
    VALUES (?,1,?,'explicit_broadcast','',1,1)`);
  const max = Number.MAX_SAFE_INTEGER - 1;
  insert.run(max, "a");
  initDataDir(root);
  db.exec(`UPDATE card_inbox SET card_seq=1; UPDATE card_inbox SET card_seq=${max}`);
  initDataDir(root);
  assert.throws(() => db.exec(`UPDATE card_inbox SET card_seq=${max + 1}`), /CHECK|sequence/);
  assert.throws(() => insert.run(null, "b"), /CHECK|sequence/);
  initDataDir(root);
});

test("incompatible pre-existing index rolls back v3 migration", t => {
  const { db, root } = fixture(t);
  db.exec(`DELETE FROM schema_migrations WHERE version=3;
    DROP INDEX idx_attempt_history;
    DROP INDEX idx_attempt_current;
    CREATE INDEX idx_attempt_current ON task_attempts(card_id)`);
  assert.throws(() => initDataDir(root), /idx_attempt_current/);
  assert.equal(db.prepare("SELECT 1 FROM schema_migrations WHERE version=3").get(), undefined);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='idx_attempt_history'").get(), undefined);
});

test("existing v8 inbox rows invalidate old tokens once and retain revisions on reinit", t => {
  const { db, root } = fixture(t);
  cards(db);
  db.exec(`DROP TRIGGER advance_message_revision;
    ALTER TABLE card_inbox DROP COLUMN message_revision;
    INSERT INTO card_inbox(ingress_seq,card_id,mode,guidance,created_at,updated_at)
      VALUES (1,'a','direct','original',1,1)`);
  initDataDir(root);
  const revision = () => db.prepare("SELECT message_revision FROM card_inbox").get()?.message_revision;
  assert.equal(revision(), 2);
  db.exec("UPDATE card_inbox SET status='withdrawn', withdraw_reason='user'");
  initDataDir(root);
  assert.equal(revision(), 3);
});
