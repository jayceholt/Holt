import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { initDataDir, CARD_ROUTING_SCHEMA_DDL, installCardRoutingContractChecks, verifyCardRoutingSchema } from "./index.js";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "holt-v4-"));
  const db = new DatabaseSync(initDataDir(root).paths.dbFile);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, db };
}

const dropRouting = "DROP TABLE routing_events; DROP TABLE pending_disambiguations; DROP TABLE card_route_anchors;";

test("fresh and v3 upgrades preserve legacy routes across repeated initialization", t => {
  const { root, db } = fixture(t);
  initDataDir(root);
  db.exec(`${dropRouting} DELETE FROM schema_migrations WHERE version=4;
    INSERT INTO route_entries VALUES ('cli:dm:1','sticky_dm','cli','s1','worker_task','local','codex','t1',9999,0)`);
  const snapshot = () => db.prepare("SELECT rowid,* FROM route_entries").all();
  const before = snapshot();
  initDataDir(root);
  initDataDir(root);
  assert.deepEqual(snapshot(), before);
  assert.equal(db.prepare("SELECT name FROM schema_migrations WHERE version=4").get()?.name, "card_routing_schema");
  verifyCardRoutingSchema(db);
});

test("version 4 conflict rolls back all routing DDL", t => {
  const { root, db } = fixture(t);
  db.exec(dropRouting + "UPDATE schema_migrations SET name='other' WHERE version=4");
  assert.throws(() => initDataDir(root), /version 4/);
  assert.equal(db.prepare(`SELECT 1 FROM sqlite_master WHERE name IN
    ('routing_events','pending_disambiguations','card_route_anchors')`).get(), undefined);
});

test("routing schema rejects changed definitions, indexes, predicates, triggers and sequence", t => {
  const { db } = fixture(t);
  for (const change of [
    "DROP INDEX idx_card_anchor_target",
    "DROP INDEX idx_routing_events_scope; CREATE INDEX idx_routing_events_scope ON routing_events(event_seq,scope_key)",
    `DROP INDEX idx_disambiguation_scope; CREATE INDEX idx_disambiguation_scope
      ON pending_disambiguations(scope_key,prompt_seq) WHERE state='picked'`,
    "DROP TRIGGER validate_routing_events_seq_INSERT",
    `DROP TRIGGER validate_card_route_anchors_UPDATE;
      CREATE TRIGGER validate_card_route_anchors_UPDATE BEFORE UPDATE ON card_route_anchors BEGIN SELECT 1; END`,
    "INSERT INTO sqlite_sequence VALUES ('routing_events',9007199254740991)",
    ...["ON DELETE RESTRICT", "AUTOINCREMENT", " UNIQUE REFERENCES", "CHECK(expires_at > created_at),"].map(part =>
      dropRouting + CARD_ROUTING_SCHEMA_DDL.replace(part, part.includes("UNIQUE") ? " REFERENCES" : "")),
  ]) {
    db.exec("SAVEPOINT mutation;" + change);
    if (change.startsWith(dropRouting)) installCardRoutingContractChecks(db);
    assert.throws(() => verifyCardRoutingSchema(db), change);
    db.exec("ROLLBACK TO mutation; RELEASE mutation");
  }
});

test("routing checks enforce clean text, sequence bounds and resolution windows", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE ingress_inbox(inbox_seq INTEGER PRIMARY KEY); INSERT INTO ingress_inbox VALUES (1),(2);" +
    CARD_ROUTING_SCHEMA_DDL);
  installCardRoutingContractChecks(db);
  db.exec(`INSERT INTO pending_disambiguations VALUES (1,'scope','[{},{}]','hard_conflict','open',1,10,NULL,NULL,NULL);
    INSERT INTO routing_events VALUES (1,1,'scope','result','{}',1,NULL)`);
  for (const sql of [
    "UPDATE pending_disambiguations SET state='expired',resolved_at=9",
    "UPDATE pending_disambiguations SET state='picked',picked_seq=2,picked_card_id='A',resolved_at=10",
    "UPDATE pending_disambiguations SET picked_seq=2",
    "UPDATE pending_disambiguations SET choices_json=choices_json||char(0)",
    "UPDATE routing_events SET payload_json=payload_json||char(0)",
    "UPDATE routing_events SET event_seq=9007199254740991",
    "UPDATE routing_events SET delivered_at=0",
    "INSERT INTO card_route_anchors VALUES ('x','reply','a'||char(0),'B','token',1)",
    "INSERT INTO card_route_anchors VALUES ('x','reply','a','../B','token',1)",
  ]) assert.throws(() => db.exec(sql));
});

test("routing schema rejects an extra trigger that discards receipts", t => {
  const { db } = fixture(t);
  db.exec(`CREATE TRIGGER discard_receipt AFTER INSERT ON routing_events
    BEGIN DELETE FROM routing_events WHERE event_seq = NEW.event_seq; END;`);
  assert.throws(() => verifyCardRoutingSchema(db), /Unexpected routing trigger discard_receipt/);
});

test("routing schema rejects temporary triggers on routing tables", t => {
  const { db } = fixture(t);
  db.exec(`CREATE TEMP TRIGGER discard_receipt_temp AFTER INSERT ON main.routing_events
    BEGIN DELETE FROM routing_events WHERE event_seq = NEW.event_seq; END;`);
  assert.throws(() => verifyCardRoutingSchema(db), /Unexpected temporary routing trigger discard_receipt_temp/);
});
