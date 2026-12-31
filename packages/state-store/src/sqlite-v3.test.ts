import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { initDataDir } from "@holt/bootstrap";
import { HoltStateStore } from "./index.js";
import { verifySchema } from "./sqlite.js";

test("open accepts v9 and verification rejects incomplete or altered schema", t => {
  const root = mkdtempSync(join(tmpdir(), "holt-v3-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = initDataDir(root).paths.dbFile;
  const store = HoltStateStore.open(file);
  const db = store.db;
  t.after(() => store.close());
  function reject(sql: string, error: RegExp) {
    db.exec("BEGIN");
    try {
      db.exec(sql);
      assert.throws(() => verifySchema(db), error);
    } finally {
      db.exec("ROLLBACK");
    }
  }
  for (const name of ["idx_attempt_current", "idx_ci_winner", "idx_ci_claimed_card",
    "idx_ci_direct_root", "idx_ci_root_target", "idx_ci_live_target",
    "idx_attempt_history", "idx_ci_open", "idx_ci_ingress", "idx_ci_recovery"]) {
    reject(`DROP INDEX ${name}`, new RegExp(name));
  }
  reject(`DROP INDEX idx_ci_winner;
    CREATE UNIQUE INDEX idx_ci_winner ON card_inbox(ingress_seq) WHERE status IN ('claimed','ACTED')`,
    /idx_ci_winner/);
  for (const name of ["control_turn_results", "control_command_replays", "control_stream_clock"]) {
    reject(`DROP TABLE ${name}`, new RegExp(name));
  }
  for (const name of ["idx_control_choice_id", "idx_control_choice_expiry", "idx_control_recent", "idx_control_replay_created"]) {
    reject(`DROP INDEX ${name}`, new RegExp(name));
  }
  for (const name of ["triggers", "trigger_runs"]) {
    reject(`DROP TABLE ${name}`, new RegExp(name));
  }
  for (const suffix of ["due", "owner", "ready", "lease", "running"]) {
    reject(`DROP INDEX idx_trigger_${suffix}`, new RegExp(`idx_trigger_${suffix}`));
  }
  reject(`DROP INDEX idx_trigger_running;
    CREATE INDEX idx_trigger_running ON trigger_runs(trigger_id) WHERE status='running'`, /idx_trigger_running/);
  reject("ALTER TABLE triggers ADD COLUMN extra TEXT", /schema for triggers/);
  for (const version of [1, 2, 3, 4, 5, 6, 7, 8, 9]) {
    const error = new RegExp(`version ${version}`);
    reject(`UPDATE schema_migrations SET name='other' WHERE version=${version}`, error);
    reject(`DELETE FROM schema_migrations WHERE version=${version}`, error);
  }
  reject(`DROP INDEX idx_ci_recovery;
    CREATE INDEX idx_ci_recovery ON card_inbox(lease_until) WHERE status='claimed'`, /idx_ci_recovery/);
  reject(`DROP TRIGGER validate_task_cards_UPDATE;
    CREATE TRIGGER validate_task_cards_UPDATE BEFORE UPDATE ON task_cards BEGIN SELECT 1; END;`,
    /validate_task_cards_UPDATE/);
  function altered(table: string, fragment: string, replacement = "") {
    const sql = String(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table)?.sql);
    assert.ok(sql.includes(fragment));
    reject(`DROP TABLE ${table}; ${sql.replace(fragment, replacement)}`, new RegExp(table + " schema"));
  }
  altered("card_inbox", "CHECK((status = 'acted') = (receipt_id IS NOT NULL)),");
  altered("task_attempts", "phase TEXT NOT NULL", "phase TEXT");
  altered("task_attempts", "UNIQUE(card_id, attempt_id),");
  altered("task_attempts", ",\n  UNIQUE(node_id, worktree_ref)");
  altered("card_inbox", "parent_seq INTEGER UNIQUE", "parent_seq INTEGER");
  altered("task_cards", "task_kind TEXT", "task_kind TEXT COLLATE NOCASE");
  altered("card_inbox", "AUTOINCREMENT");
  altered("card_inbox", "REFERENCES ingress_inbox(inbox_seq) ON DELETE RESTRICT");
  altered("card_inbox", "ON DELETE RESTRICT", "ON DELETE CASCADE");
  altered("card_inbox", "REFERENCES task_attempts(card_id, attempt_id)", "REFERENCES task_attempts(attempt_id, card_id)");
  reject("INSERT INTO schema_migrations VALUES (10,'unknown',1)", /migration count/);
  reject("DROP TABLE schema_migrations", /schema_migrations/);
  reject("DROP TABLE task_cards; CREATE TABLE task_cards(card_id TEXT PRIMARY KEY)", /STRICT/);
  reject("DROP TRIGGER validate_card_inbox_seq_UPDATE", /validate_card_inbox_seq_UPDATE/);
  for (const table of ["ingress_inbox", "card_inbox"]) {
    for (const seq of ["-1", "1.5", "'invalid'", "NULL"]) {
      reject(`INSERT INTO sqlite_sequence VALUES ('${table}',${seq})`, /sequence/);
    }
    reject(`INSERT INTO sqlite_sequence VALUES ('${table}',9007199254740991)`, /sequence/);
  }
});
