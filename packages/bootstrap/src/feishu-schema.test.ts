import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { initDataDir, verifyFeishuSchema } from "./index.js";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "holt-feishu-"));
  const db = new DatabaseSync(initDataDir(root).paths.dbFile);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, db };
}

test("v8 upgrades to v9 once and preserves cursor on reinitialization", t => {
  const { root, db } = fixture(t);
  db.exec(`DROP TABLE feishu_stream_cursors; DROP TABLE feishu_card_bindings;
    DROP TABLE feishu_thread_bindings; DROP TABLE feishu_dedup_events;
    DELETE FROM schema_migrations WHERE version=9`);
  const migrations = () => db.prepare("SELECT * FROM schema_migrations ORDER BY version").all();
  const before = migrations();
  assert.equal(before.length, 8);
  initDataDir(root);
  verifyFeishuSchema(db);
  const after = migrations();
  assert.deepEqual(after.slice(0, 8), before);
  assert.equal(after[8]?.name, "feishu_bot_v1");
  db.exec("INSERT INTO feishu_stream_cursors VALUES ('s','e',1)");
  initDataDir(root);
  assert.deepEqual(migrations(), after);
  assert.equal(db.prepare("SELECT last_event_id FROM feishu_stream_cursors").get()?.last_event_id, "e");
});

test("wrong v9 name rolls back earlier repairs", t => {
  const { root, db } = fixture(t);
  db.exec("DROP INDEX idx_control_recent; UPDATE schema_migrations SET name='other' WHERE version=9");
  assert.throws(() => initDataDir(root), /version 9/);
  assert.equal(db.prepare("SELECT sql FROM sqlite_master WHERE name='idx_control_recent'").get(), undefined);
  assert.equal(db.prepare("SELECT name FROM schema_migrations WHERE version=9").get()?.name, "other");
});

test("missing index and altered STRICT table fail verification", t => {
  const { root, db } = fixture(t);
  db.exec("DROP INDEX idx_feishu_card_route");
  assert.throws(() => verifyFeishuSchema(db), /idx_feishu_card_route/);
  db.exec("ALTER TABLE feishu_stream_cursors ADD COLUMN extra TEXT");
  assert.throws(() => verifyFeishuSchema(db), /feishu_stream_cursors/);
  assert.throws(() => initDataDir(root), /feishu_stream_cursors/);
  assert.equal(db.prepare("SELECT sql FROM sqlite_master WHERE name='idx_feishu_card_route'").get(), undefined);
});
