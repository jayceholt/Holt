import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { APPROVAL_SCHEMA_DDL, installApprovalContractChecks, verifyApprovalSchema } from "./approval-schema.js";
import { initDataDir } from "./init-data.js";
import { resolveDataPaths } from "./paths.js";

const seedTask = `INSERT INTO task_ledger(task_id, session_id, node_id, engine, status, goal,
  constraints_json, workspace_ref, memory_hints_json, created_at, updated_at)
  VALUES ('t1','s1','local','pi','queued','test','["read"]','project','[]',0,0)`;

function fixture(t: TestContext, version: 5 | 6 = 6) {
  const root = mkdtempSync(join(tmpdir(), "holt-approval-"));
  const db = new DatabaseSync(resolveDataPaths(root).dbFile);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  if (version === 6) {
    initDataDir(root);
  } else {
    // Copy the pre-v6 objects into an empty file, omitting the appended ledger columns.
    const source = new DatabaseSync(initDataDir(join(root, "template")).paths.dbFile);
    try {
      const objects = source.prepare(`SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL
        AND name NOT GLOB 'sqlite_*' AND tbl_name <> 'approval_requests'
        AND name NOT GLOB 'validate_task_ledger_fence_*' ORDER BY rowid`).all();
      for (const { name, sql } of objects) {
        assert(typeof sql === "string");
        db.exec(name === "task_ledger" ? sql.replace(/,\s*active_attempt_id TEXT.*$/s, ")") : sql);
      }
      for (const row of source.prepare("SELECT * FROM schema_migrations WHERE version <= 5").all()) {
        db.prepare("INSERT INTO schema_migrations VALUES (?, ?, ?)").run(row.version!, row.name!, row.applied_at!);
      }
    } finally {
      source.close();
    }
    db.exec(`INSERT INTO ingress_inbox(source_event_id,lane_key,priority,category,payload_json,created_at,updated_at)
      VALUES ('saved','lane','fast','command','{}',1,1), ('removed','lane','fast','command','{}',2,2);
      DELETE FROM ingress_inbox WHERE source_event_id='removed'`);
    assert.equal(db.prepare(`SELECT 1 FROM pragma_table_info('task_ledger')
      WHERE name IN ('active_attempt_id','run_fence')`).get(), undefined);
  }
  db.exec(seedTask);
  return { db, root };
}

function insert(db: DatabaseSync, overrides: Record<string, string | number> = {}, replace = false) {
  const row = {
    approval_id: randomUUID(), task_id: "t1", attempt_id: "attempt", tool_call_id: "call",
    session_id: "s1", node_id: "local", tool_name: "write", risk_level: "L2_EXTERNAL_WRITE",
    proposal_json: '{"args":{}}', proposal_hash: "a".repeat(64), requested_at: 0,
    expires_at: 86400000, timeout_policy: "keep_waiting", ...overrides,
  };
  db.prepare(`INSERT ${replace ? "OR REPLACE " : ""}INTO approval_requests (${Object.keys(row).join(",")})
    VALUES (${Object.keys(row).map(() => "?").join(",")})`).run(...Object.values(row));
}

test("fresh v6 schema and repeated initialization preserve approval state", t => {
  const { db, root } = fixture(t);
  verifyApprovalSchema(db);
  assert.equal(db.prepare("SELECT strict FROM pragma_table_list WHERE name='approval_requests'").get()?.strict, 1);
  assert.equal(db.prepare("SELECT name FROM schema_migrations WHERE version=6").get()?.name, "approval_gate_v1");
  assert.equal(db.prepare("SELECT name FROM pragma_index_list('approval_requests') WHERE origin='c'").all().length, 5);
  assert.equal(db.prepare(`SELECT name FROM sqlite_master WHERE type='trigger'
    AND (tbl_name='approval_requests' OR name GLOB 'validate_task_ledger_fence_*')`).all().length, 9);
  insert(db);
  db.prepare("UPDATE task_ledger SET active_attempt_id='attempt', run_fence=?").run(randomUUID());
  const snapshot = () => ["schema_migrations", "task_ledger", "approval_requests"]
    .map(table => db.prepare(`SELECT * FROM ${table}`).all());
  const before = snapshot();
  initDataDir(root);
  assert.deepEqual(snapshot(), before);
  verifyApprovalSchema(db);
});

test("v5 upgrade retains ledger, inbox and its sequence high water mark", t => {
  const { db, root } = fixture(t, 5);
  const task = db.prepare("SELECT * FROM task_ledger").get();
  const inbox = () => db.prepare("SELECT * FROM ingress_inbox").all();
  const before = inbox();
  initDataDir(root);
  assert.deepEqual({ ...db.prepare("SELECT * FROM task_ledger").get() },
    { ...task, active_attempt_id: null, run_fence: null });
  assert.deepEqual(inbox(), before);
  assert.equal(db.prepare("SELECT seq FROM sqlite_sequence WHERE name='ingress_inbox'").get()?.seq, 2);
  assert.equal(db.prepare("SELECT name FROM schema_migrations WHERE version=6").get()?.name, "approval_gate_v1");
  verifyApprovalSchema(db);
});

test("conflicting v6 rolls back without changing the v5 schema", t => {
  const { db, root } = fixture(t, 5);
  db.exec("INSERT INTO schema_migrations VALUES (6, 'other', 1)");
  const schema = () => db.prepare("SELECT * FROM sqlite_master ORDER BY name").all();
  const before = schema();
  assert.throws(() => initDataDir(root), /Unexpected schema migration at version 6/);
  assert.deepEqual(schema(), before);
  assert.equal(db.prepare("SELECT name FROM schema_migrations WHERE version=6").get()?.name, "other");
});

const decision = { phase: "ready", outcome: "approve", decided_at: 1, decided_by: "user" };
const timeout = { phase: "void", outcome: "auto_cancel", timeout_policy: "auto_cancel",
  decided_at: 86400000, decided_by: "system:timeout" };

test("approval contract rejects malformed proposals, decisions and timeout boundaries", t => {
  const { db } = fixture(t);
  const invalid: Record<string, string | number>[] = [
    { approval_id: "short" }, { approval_id: " " + "x".repeat(35) }, { tool_name: "write\0x" },
    { node_id: "../node" }, { proposal_json: '{"args":{}}\0' }, { proposal_json: "{" },
    { proposal_json: "{}" }, { proposal_json: '{"args":[]}' }, { proposal_hash: "F".repeat(64) },
    { proposal_hash: "a".repeat(64) + "\0garbage" }, { proposal_json: '{"args":{},"args":[]}' },
    { proposal_hash: "a" }, { expires_at: 1 }, { risk_level: "low" },
    { risk_level: "L3_HIGH_SENSITIVE", timeout_policy: "downgrade" },
    { ...decision, outcome: "edit_args" }, { ...decision, phase: "done" },
    { ...decision, decided_by: "x\0" }, { ...decision, timeout_policy: "auto_cancel", decided_at: 86400000 },
    { ...timeout, decided_at: 86399999 }, { ...timeout, decided_by: "user" },
    { ...timeout, timeout_policy: "downgrade" }, { overdue_at: 86399999 },
    { ...decision, outcome: "edit_args", edited_args_json: "{}\0" },
    { ...decision, phase: "done", result_json: "[]" },
  ];
  for (const row of invalid) {
    assert.throws(() => insert(db, row), /CHECK constraint failed|Invalid approval_requests contract/, JSON.stringify(row));
  }
  insert(db, timeout);
  insert(db, { ...decision, tool_call_id: "late", decided_at: 86400000, overdue_at: 86400000 });
});

for (const phase of ["done", "void", "uncertain"]) {
  test(`only one active approval, logical call remains unique after ${phase}`, t => {
    const { db } = fixture(t);
    insert(db);
    const next = () => insert(db, { tool_call_id: "next" });
    assert.throws(next, /Approval records cannot be replaced/);
    db.exec("UPDATE approval_requests SET phase='ready', outcome='approve', decided_at=1, decided_by='user'");
    assert.throws(next, /Approval records cannot be replaced/);
    const invalid = /Invalid approval phase transition/;
    if (phase !== "void") {
      db.exec("UPDATE approval_requests SET phase='started'");
      assert.throws(next, /Approval records cannot be replaced/);
      assert.throws(() => db.exec("UPDATE approval_requests SET phase='ready'"), invalid);
      assert.throws(() => db.exec("UPDATE approval_requests SET phase='void'"), invalid);
    }
    db.prepare("UPDATE approval_requests SET phase=?, result_json=?").run(phase, phase === "done" ? "{}" : null);
    assert.throws(() => db.exec("UPDATE approval_requests SET phase='ready', result_json=NULL"), invalid);
    if (phase === "done") {
      assert.throws(() => db.exec(`UPDATE approval_requests SET result_json='{"changed":true}'`), invalid);
    }
    assert.throws(() => insert(db), /Approval records cannot be replaced/);
    next();
  });
}

test("approval identity, resolution and history are immutable", t => {
  const { db } = fixture(t);
  insert(db, decision);
  for (const column of ["outcome", "decided_by", "decided_at", "edited_args_json"]) {
    assert.throws(() => db.exec(`UPDATE approval_requests SET ${column}=${column}`), /Approval already resolved/);
  }
  for (const column of ["approval_id", "task_id", "attempt_id", "tool_call_id", "session_id", "node_id",
    "tool_name", "risk_level", "proposal_json", "proposal_hash", "requested_at", "expires_at", "timeout_policy"]) {
    const value = column.endsWith("_at") ? 2 : "changed";
    const update = db.prepare(`UPDATE approval_requests SET ${column}=?`);
    assert.throws(() => update.run(value), /Approval identity fields are immutable/);
  }
  assert.throws(() => db.exec("DELETE FROM approval_requests"), /Approval records cannot be deleted/);
});

test("execution fences require a clean attempt and a 36-character token", t => {
  const { db } = fixture(t);
  const update = db.prepare("UPDATE task_ledger SET active_attempt_id=?, run_fence=?");
  const token = randomUUID();
  for (const [attempt, fence] of [[null, token], ["a", "short"], ["a", token + "\0"],
    ["a", " " + token.slice(1)], ["a\0", token], [" ", null]] as const) {
    assert.throws(() => update.run(attempt, fence), /Invalid task_ledger contract/);
  }
  update.run("a", token);
});

test("verification rejects missing, altered, extra and temporary objects", t => {
  const { db } = fixture(t);
  for (const [sql, expected] of [
    ["DROP INDEX idx_approval_due", /index idx_approval_due/],
    [`DROP INDEX idx_approval_task_history;
      CREATE INDEX idx_approval_task_history ON approval_requests(task_id, requested_at ASC)`, /index idx_approval_task_history/],
    ["CREATE INDEX extra ON approval_requests(tool_name)", /Unexpected approval index/],
    ["DROP TRIGGER approval_no_delete", /trigger approval_no_delete/],
    ["DROP TRIGGER validate_task_ledger_fence_INSERT", /trigger validate_task_ledger_fence_INSERT/],
    [`DROP TRIGGER approval_identity_immutable;
      CREATE TRIGGER approval_identity_immutable BEFORE UPDATE ON approval_requests BEGIN SELECT 1; END`,
      /trigger approval_identity_immutable/],
    ["CREATE TRIGGER extra BEFORE INSERT ON approval_requests BEGIN SELECT 1; END", /Unexpected approval trigger/],
    ["CREATE TEMP TRIGGER extra BEFORE INSERT ON approval_requests BEGIN SELECT 1; END", /temporary approval trigger/],
  ] as const) {
    db.exec("SAVEPOINT mutation");
    db.exec(sql);
    assert.throws(() => verifyApprovalSchema(db), expected);
    db.exec("ROLLBACK TO mutation; RELEASE mutation");
  }
  verifyApprovalSchema(db);
});

test("verification rejects altered STRICT table collation", t => {
  const { db } = fixture(t, 5);
  db.exec("ALTER TABLE task_ledger ADD COLUMN active_attempt_id TEXT; ALTER TABLE task_ledger ADD COLUMN run_fence TEXT");
  db.exec(APPROVAL_SCHEMA_DDL.replace("tool_name TEXT", "tool_name TEXT COLLATE NOCASE"));
  installApprovalContractChecks(db);
  assert.throws(() => verifyApprovalSchema(db), /Incompatible approval_requests schema/);
});

test("orphan approvals fail both installation and startup verification", t => {
  const { db } = fixture(t);
  db.exec("PRAGMA foreign_keys=OFF");
  insert(db, { task_id: "missing" });
  db.exec("PRAGMA foreign_keys=ON");
  assert.throws(() => verifyApprovalSchema(db), /Invalid foreign key/);
  assert.throws(() => installApprovalContractChecks(db), /Existing approval_requests rows/);
});

test("installation validates persisted approvals and fences even when triggers were removed", t => {
  const { db } = fixture(t);
  db.exec("DROP TRIGGER validate_task_ledger_fence_UPDATE");
  db.prepare("UPDATE task_ledger SET active_attempt_id=?").run("bad\0");
  assert.throws(() => installApprovalContractChecks(db), /Existing task_ledger rows/);
  db.exec("UPDATE task_ledger SET active_attempt_id=NULL; DROP TRIGGER validate_approval_requests_INSERT");
  insert(db, { tool_name: "bad\0" });
  assert.throws(() => installApprovalContractChecks(db), /Existing approval_requests rows/);
});

test("a partial upgrade preserves an existing attempt and adds only the missing fence", t => {
  const { db, root } = fixture(t, 5);
  db.exec(`ALTER TABLE task_ledger ADD COLUMN active_attempt_id TEXT
    CHECK (active_attempt_id IS NULL OR length(trim(active_attempt_id)) > 0);
    UPDATE task_ledger SET active_attempt_id='saved'`);
  initDataDir(root);
  verifyApprovalSchema(db);
  const row = db.prepare("SELECT active_attempt_id, run_fence FROM task_ledger").get();
  assert.equal(row?.active_attempt_id, "saved");
  assert.equal(row?.run_fence, null);
});

test("an incompatible pre-existing fence type rolls back the remaining migration", t => {
  const { db, root } = fixture(t, 5);
  db.exec("ALTER TABLE task_ledger ADD COLUMN run_fence INTEGER");
  assert.throws(() => initDataDir(root), /incompatible task_ledger.run_fence/);
  assert.equal(db.prepare("SELECT 1 FROM pragma_table_info('task_ledger') WHERE name='active_attempt_id'").get(), undefined);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='approval_requests'").get(), undefined);
  assert.equal(db.prepare("SELECT max(version) AS v FROM schema_migrations").get()?.v, 5);
});

test("REPLACE cannot delete approvals through any unique key with recursive triggers off", t => {
  const { db } = fixture(t);
  db.exec("PRAGMA recursive_triggers=OFF");
  const approval_id = randomUUID();
  insert(db, { approval_id });
  const rows = () => db.prepare("SELECT * FROM approval_requests").all();
  const before = rows();
  for (const collision of [
    { ...timeout, approval_id, tool_call_id: "other" },
    timeout,
    { tool_call_id: "other" },
  ]) {
    assert.throws(() => insert(db, collision, true), /Approval records cannot be replaced/);
    assert.deepEqual(rows(), before);
  }
});

test("pending cannot skip ready and overdue timestamps are write-once", t => {
  const { db } = fixture(t);
  insert(db);
  const invalid = /Invalid approval phase transition/;
  assert.throws(() => db.exec(`UPDATE approval_requests SET phase='started',
    outcome='approve', decided_at=1, decided_by='user'`), invalid);
  db.exec("UPDATE approval_requests SET overdue_at=86400000");
  assert.throws(() => db.exec("UPDATE approval_requests SET overdue_at=NULL"), invalid);
  assert.throws(() => db.exec("UPDATE approval_requests SET overdue_at=86400001"), invalid);
});

test("approval and fence contracts reject ASCII padding and blank fields", t => {
  const { db } = fixture(t);
  const update = db.prepare("UPDATE task_ledger SET active_attempt_id=?, run_fence=?");
  for (const space of " \t\n\v\f\r") {
    for (const padded of [space + "x".repeat(35), "x".repeat(35) + space]) {
      assert.throws(() => insert(db, { approval_id: padded }), /Invalid approval_requests contract/);
      assert.throws(() => update.run("attempt", padded), /Invalid task_ledger contract/);
    }
    for (const field of ["attempt_id", "tool_call_id", "session_id", "tool_name", "decided_by"]) {
      assert.throws(() => insert(db, { ...decision, [field]: space }), /Invalid approval_requests contract/);
    }
    assert.throws(() => update.run(space, null), /Invalid task_ledger contract/);
  }
});

for (const definition of ["active_attempt_id TEXT NOT NULL DEFAULT 'stale'", "run_fence TEXT COLLATE NOCASE",
  "active_attempt_id TEXT DEFAULT 'stale'", '"run_fence" TEXT CHECK(length(run_fence) > 0) COLLATE "RTRIM"',
  "run_fence TEXT CHECK(run_fence IS NULL)"]) {
  test(`incompatible partial fence rolls back v5 upgrade: ${definition}`, t => {
    const { db, root } = fixture(t, 5);
    db.exec(`ALTER TABLE task_ledger ADD COLUMN ${definition}`);
    const snapshot = () => ["sqlite_master", "task_ledger", "schema_migrations"]
      .map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    const before = snapshot();
    const expected = /incompatible task_ledger\.(active_attempt_id|run_fence)/;
    assert.throws(() => initDataDir(root), expected);
    assert.deepEqual(snapshot(), before);
    assert.throws(() => verifyApprovalSchema(db), expected);
  });
}

test("WITHOUT ROWID, NULL phase REPLACE, temp shadow, and post-terminal overdue are all blocked", t => {
  const { db } = fixture(t);
  db.exec("PRAGMA recursive_triggers=OFF");
  insert(db);
  assert.throws(() => insert(db, { tool_call_id: "null-phase", phase: null as unknown as string }, true),
    /Approval records cannot be replaced|Invalid approval_requests contract/);
  assert.throws(() => db.prepare("SELECT rowid FROM approval_requests").all(), /no such column: rowid/);
  db.exec("UPDATE approval_requests SET phase='ready', outcome='approve', decided_by='u', decided_at=1");
  db.exec("UPDATE approval_requests SET phase='started'");
  db.exec("UPDATE approval_requests SET phase='done', result_json='{}'");
  assert.throws(() => db.exec("UPDATE approval_requests SET overdue_at=86400000"),
    /Invalid approval phase transition|Invalid approval_requests contract/);
  db.exec("CREATE TEMP TABLE task_ledger(active_attempt_id TEXT, run_fence TEXT)");
  assert.throws(() => verifyApprovalSchema(db), /Unexpected temporary shadow object/);
  db.exec("DROP TABLE temp.task_ledger");
  verifyApprovalSchema(db);
});

test("verification and installation catch persisted CHECK violations", t => {
  const { db } = fixture(t);
  db.exec("PRAGMA ignore_check_constraints=ON");
  insert(db, { expires_at: 1 });
  assert.throws(() => verifyApprovalSchema(db), /CHECK constraints disabled/);
  db.exec("PRAGMA ignore_check_constraints=OFF");
  assert.throws(() => verifyApprovalSchema(db), /Existing approval_requests rows/);
  assert.throws(() => installApprovalContractChecks(db), /Existing approval_requests rows/);
});
