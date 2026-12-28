import type { DatabaseSync } from "node:sqlite";
import { tokenizeSql } from "./sql-tokens.js";
import { hasText, segment } from "./task-card-schema.js";

const maxSequence = Number.MAX_SAFE_INTEGER - 1;
const tables = {
  task_attempt_schedules: `CREATE TABLE task_attempt_schedules (
    attempt_id TEXT PRIMARY KEY NOT NULL CHECK(length(attempt_id) = 32 AND instr(attempt_id, char(0)) = 0 AND attempt_id NOT GLOB '*[^0-9a-f]*'),
    task_id TEXT NOT NULL REFERENCES task_ledger(task_id) ON DELETE RESTRICT,
    attempt_no INTEGER NOT NULL CHECK(attempt_no BETWEEN 1 AND 9007199254740991),
    engine TEXT NOT NULL CHECK(engine IN ('pi','codex','agy')),
    node_id TEXT REFERENCES nodes(node_id) ON DELETE RESTRICT,
    workspace_ref TEXT NOT NULL CHECK(length(trim(workspace_ref)) > 0),
    base_oid TEXT NOT NULL CHECK(length(base_oid) IN (40,64) AND instr(base_oid, char(0)) = 0 AND base_oid NOT GLOB '*[^0-9a-f]*'),
    status TEXT NOT NULL CHECK(status IN ('queued','running','waiting_approval','superseded','done','failed','cancelled')),
    slot_phase TEXT NOT NULL DEFAULT 'free' CHECK(slot_phase IN ('free','starting','held','draining')),
    run_epoch INTEGER NOT NULL DEFAULT 0 CHECK(run_epoch BETWEEN 0 AND 9007199254740991),
    turn_no INTEGER NOT NULL DEFAULT 0 CHECK(turn_no BETWEEN 0 AND 9007199254740991),
    lease_until INTEGER CHECK(lease_until BETWEEN 0 AND 9007199254740991),
    hot_until INTEGER CHECK(hot_until BETWEEN 0 AND 9007199254740991),
    summary TEXT,
    artifact_refs_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(artifact_refs_json) AND json_type(artifact_refs_json) = 'array'),
    created_at INTEGER NOT NULL CHECK(created_at BETWEEN 0 AND 9007199254740991),
    updated_at INTEGER NOT NULL CHECK(updated_at BETWEEN created_at AND 9007199254740991),
    UNIQUE(task_id, attempt_no),
    UNIQUE(task_id, attempt_id),
    FOREIGN KEY(task_id, attempt_id) REFERENCES task_attempts(card_id, attempt_id) ON DELETE RESTRICT,
    CHECK((run_epoch = 0) = (node_id IS NULL)),
    CHECK(slot_phase = 'free' OR run_epoch > 0),
    CHECK((slot_phase IN ('starting','held')) = (lease_until IS NOT NULL)),
    CHECK((status = 'waiting_approval' AND slot_phase = 'held') = (hot_until IS NOT NULL)),
    CHECK(slot_phase = 'draining' OR (slot_phase = 'free' AND status <> 'running')
      OR (slot_phase = 'starting' AND status = 'running') OR (slot_phase = 'held' AND status IN ('running','waiting_approval')))
  ) STRICT, WITHOUT ROWID`,
  task_card_schedules: `CREATE TABLE task_card_schedules (
    task_id TEXT PRIMARY KEY NOT NULL REFERENCES task_cards(card_id) ON DELETE RESTRICT,
    current_attempt_id TEXT NOT NULL,
    prefix_manifest_ref TEXT NOT NULL CHECK(length(trim(prefix_manifest_ref)) > 0),
    FOREIGN KEY(task_id, current_attempt_id) REFERENCES task_attempt_schedules(task_id, attempt_id) ON DELETE RESTRICT
  ) STRICT`,
  task_queue: `CREATE TABLE task_queue (
    ticket INTEGER PRIMARY KEY AUTOINCREMENT CHECK(ticket BETWEEN 1 AND 9007199254740990),
    attempt_id TEXT NOT NULL UNIQUE REFERENCES task_attempt_schedules(attempt_id) ON DELETE RESTRICT,
    priority INTEGER NOT NULL DEFAULT 0 CHECK(priority IN (0,1)),
    queue_position INTEGER CHECK(queue_position BETWEEN 1 AND 9007199254740991),
    enqueued_at INTEGER NOT NULL CHECK(enqueued_at BETWEEN 0 AND 9007199254740991)
  ) STRICT`,
  scheduler_limits: `CREATE TABLE scheduler_limits (
    scope_id TEXT PRIMARY KEY NOT NULL CHECK(length(trim(scope_id)) > 0),
    max_slots INTEGER NOT NULL CHECK(max_slots BETWEEN 0 AND 9007199254740991),
    workspace_refs_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(workspace_refs_json) AND json_type(workspace_refs_json) = 'array')
  ) STRICT`,
  task_approval_bindings: `CREATE TABLE task_approval_bindings (
    approval_id TEXT PRIMARY KEY NOT NULL CHECK(length(trim(approval_id)) > 0),
    attempt_id TEXT NOT NULL REFERENCES task_attempt_schedules(attempt_id) ON DELETE RESTRICT,
    action_ref TEXT NOT NULL CHECK(length(trim(action_ref)) > 0),
    requested_turn INTEGER NOT NULL CHECK(requested_turn BETWEEN 0 AND 9007199254740991),
    state TEXT NOT NULL CHECK(state IN ('pending','ready','executing','closed','void')),
    decision_json TEXT CHECK(decision_json IS NULL OR (json_valid(decision_json) AND json_type(decision_json) = 'object')),
    expires_at INTEGER CHECK(expires_at BETWEEN 0 AND 9007199254740991),
    created_at INTEGER NOT NULL CHECK(created_at BETWEEN 0 AND 9007199254740991),
    CHECK(state <> 'pending' OR decision_json IS NULL),
    CHECK(state NOT IN ('ready','executing') OR decision_json IS NOT NULL)
  ) STRICT`,
  task_command_results: `CREATE TABLE task_command_results (
    source_event_id TEXT PRIMARY KEY NOT NULL CHECK(length(trim(source_event_id)) > 0),
    request_hash TEXT NOT NULL CHECK(length(request_hash) = 64 AND instr(request_hash, char(0)) = 0 AND request_hash NOT GLOB '*[^0-9a-f]*'),
    task_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
    created_at INTEGER NOT NULL CHECK(created_at BETWEEN 0 AND 9007199254740991),
    FOREIGN KEY(task_id, attempt_id) REFERENCES task_attempt_schedules(task_id, attempt_id) ON DELETE RESTRICT
  ) STRICT`,
};

const indexes = [
  ["idx_attempt_one_active", "task_attempt_schedules", 1, "task_id", "status IN ('queued','running','waiting_approval')"],
  ["idx_attempt_one_slot_per_card", "task_attempt_schedules", 1, "task_id", "slot_phase <> 'free'"],
  ["idx_attempt_node_slots", "task_attempt_schedules", 0, "node_id, slot_phase", "slot_phase <> 'free'"],
  ["idx_attempt_lease", "task_attempt_schedules", 0, "lease_until", "slot_phase IN ('starting','held')"],
  ["idx_attempt_hot", "task_attempt_schedules", 0, "hot_until", "hot_until IS NOT NULL"],
  ["idx_task_queue_order", "task_queue", 0, "priority DESC, ticket ASC", ""],
  ["idx_attempt_open_approval", "task_approval_bindings", 1, "attempt_id", "state IN ('pending','ready','executing')"],
] as const;

function indexSql([name, table, unique, columns, predicate]: typeof indexes[number]): string {
  return `CREATE ${unique ? "UNIQUE " : ""}INDEX ${name} ON ${table}(${columns})` +
    (predicate ? ` WHERE ${predicate}` : "");
}

export const TASK_COORDINATOR_SCHEMA_DDL = [
  ...Object.values(tables).map(sql => sql.replace("CREATE TABLE", "CREATE TABLE IF NOT EXISTS")),
  ...indexes.map(index => indexSql(index).replace("INDEX ", "INDEX IF NOT EXISTS ")),
].join(";\n") + ";";

const clean = (expr: string) => `instr(${expr}, char(0)) = 0`;
const nonblank = (expr: string) => `${hasText(expr)} AND ${clean(expr)}`;

const textArray = (expr: string) => `${clean(expr)} AND CASE WHEN json_valid(${expr})
  THEN json_type(${expr}) = 'array' AND NOT EXISTS (
    SELECT 1 FROM json_each(${expr}) WHERE type <> 'text' OR NOT (${nonblank("value")})
  ) ELSE 0 END`;

function contractChecks() {
  return {
    task_attempt_schedules: [segment("task_id"), `NEW.node_id IS NULL OR (${segment("node_id")})`,
      nonblank("NEW.workspace_ref"), `NEW.summary IS NULL OR (${nonblank("NEW.summary")})`,
      textArray("NEW.artifact_refs_json")],
    task_card_schedules: [segment("task_id"), nonblank("NEW.current_attempt_id"), nonblank("NEW.prefix_manifest_ref")],
    task_queue: [nonblank("NEW.attempt_id")],
    scheduler_limits: [`NEW.scope_id = '*' OR (${segment("scope_id")})`, textArray("NEW.workspace_refs_json")],
    task_approval_bindings: [nonblank("NEW.approval_id"), nonblank("NEW.attempt_id"), nonblank("NEW.action_ref"),
      `NEW.decision_json IS NULL OR ${clean("NEW.decision_json")}`],
    task_command_results: [nonblank("NEW.source_event_id"), segment("task_id"), nonblank("NEW.attempt_id")],
  };
}

const checks = Object.entries(contractChecks()).map(([table, conditions]) => ({
  table, valid: conditions.map(sql => `(${sql})`).join(" AND "),
}));

const triggers = checks.flatMap(({ table, valid }) =>
  ["INSERT", "UPDATE"].flatMap(operation => {
    const name = `validate_${table}_${operation}`;
    const definitions = [{ table, name, sql: `CREATE TRIGGER ${name}
      BEFORE ${operation} ON ${table} WHEN (${valid}) IS NOT TRUE
      BEGIN SELECT RAISE(ABORT, 'Invalid ${table} contract'); END` }];
    if (table === "task_queue") {
      const seq = `validate_task_queue_seq_${operation}`;
      definitions.push({ table, name: seq, sql: `CREATE TRIGGER ${seq}
        AFTER ${operation} ON task_queue WHEN NEW.ticket NOT BETWEEN 1 AND ${maxSequence}
        BEGIN SELECT RAISE(ABORT, 'Invalid task_queue sequence'); END` });
      if (operation === "INSERT") {
        definitions.push({
          table,
          name: "validate_task_queue_seq_cap",
          sql: `CREATE TRIGGER validate_task_queue_seq_cap BEFORE INSERT ON task_queue
            WHEN (NEW.ticket IS NOT NULL AND NEW.ticket <> -1 AND NEW.ticket NOT BETWEEN 1 AND ${maxSequence})
              OR ((NEW.ticket IS NULL OR NEW.ticket = -1) AND EXISTS (
                SELECT 1 FROM sqlite_sequence WHERE name = 'task_queue' AND seq >= ${maxSequence}
              ))
            BEGIN SELECT RAISE(ABORT, 'Invalid task_queue sequence'); END`,
        });
      }
    }
    return definitions;
  }));

triggers.push({
  name: "protect_attempt_insert_replace", table: "task_attempt_schedules",
  sql: `CREATE TRIGGER protect_attempt_insert_replace BEFORE INSERT ON task_attempt_schedules
    WHEN EXISTS (
      SELECT 1 FROM task_attempt_schedules existing
      WHERE existing.attempt_id = NEW.attempt_id
         OR (existing.task_id = NEW.task_id AND existing.attempt_no = NEW.attempt_no)
         OR (existing.task_id = NEW.task_id
             AND existing.status IN ('queued','running','waiting_approval')
             AND NEW.status IN ('queued','running','waiting_approval'))
         OR (existing.task_id = NEW.task_id
             AND existing.slot_phase <> 'free'
             AND NEW.slot_phase <> 'free')
    )
    BEGIN SELECT RAISE(ABORT, 'Immutable attempt binding'); END`,
}, {
  name: "protect_attempt_delete", table: "task_attempt_schedules",
  sql: `CREATE TRIGGER protect_attempt_delete BEFORE DELETE ON task_attempt_schedules
    BEGIN SELECT RAISE(ABORT, 'Immutable attempt binding'); END`,
}, {
  name: "protect_attempt_identity", table: "task_attempt_schedules",
  sql: `CREATE TRIGGER protect_attempt_identity BEFORE UPDATE ON task_attempt_schedules
    WHEN NEW.attempt_id <> OLD.attempt_id OR NEW.task_id <> OLD.task_id OR NEW.attempt_no <> OLD.attempt_no
      OR NEW.engine <> OLD.engine OR NEW.workspace_ref <> OLD.workspace_ref OR NEW.base_oid <> OLD.base_oid
      OR (OLD.node_id IS NOT NULL AND NEW.node_id IS NOT OLD.node_id) OR NEW.run_epoch < OLD.run_epoch
      OR EXISTS (
        SELECT 1 FROM task_attempt_schedules existing
        WHERE existing.attempt_id <> OLD.attempt_id
          AND existing.task_id = NEW.task_id
          AND (
            (existing.status IN ('queued','running','waiting_approval')
              AND NEW.status IN ('queued','running','waiting_approval'))
            OR (existing.slot_phase <> 'free' AND NEW.slot_phase <> 'free')
          )
      )
    BEGIN SELECT RAISE(ABORT, 'Immutable attempt binding'); END`,
}, {
  name: "protect_terminal_attempt", table: "task_attempt_schedules",
  sql: `CREATE TRIGGER protect_terminal_attempt BEFORE UPDATE OF status ON task_attempt_schedules
    WHEN OLD.status IN ('done','failed','cancelled','superseded') AND NEW.status <> OLD.status
    BEGIN SELECT RAISE(ABORT, 'Terminal attempt cannot transition'); END`,
});

export function installTaskCoordinatorContractChecks(db: DatabaseSync): void {
  for (const { name, sql } of triggers) db.exec(`DROP TRIGGER IF EXISTS main.${name}; ${sql};`);
  for (const { table, valid } of checks) {
    if (db.prepare(`SELECT 1 FROM ${table} AS NEW WHERE (${valid}) IS NOT TRUE LIMIT 1`).get() ||
        db.prepare(`PRAGMA foreign_key_check(${table})`).get() ||
        db.prepare(`PRAGMA quick_check(${table})`).get()?.quick_check !== "ok") {
      throw new Error(`Existing ${table} rows violate contract`);
    }
  }
  verifySequences(db);
}

function verifySequences(db: DatabaseSync): void {
  if (db.prepare(`SELECT 1 FROM task_queue WHERE ticket NOT BETWEEN 1 AND ${maxSequence} LIMIT 1`).get()) {
    throw new Error("Unsafe task_queue sequence");
  }
  const bad = db.prepare(`SELECT name FROM sqlite_sequence WHERE name = 'task_queue'
    AND (typeof(seq) <> 'integer' OR seq NOT BETWEEN 0 AND ${maxSequence}) LIMIT 1`).get();
  if (bad) throw new Error(`Existing ${bad.name} sequence exceeds safe integer range`);
}

// Only fold ASCII words. Quoted values and token boundaries are significant.
function signature(sql: string): string {
  return JSON.stringify(tokenizeSql(sql).map(({ kind, value }) =>
    [kind, kind === "word" ? value.replace(/[a-z]/g, c => c.toUpperCase()) : value]));
}

export function verifyTaskCoordinatorSchema(db: DatabaseSync): void {
  const definition = db.prepare("SELECT sql FROM sqlite_master WHERE type=? AND tbl_name=? AND name=?");
  for (const [table, sql] of Object.entries(tables)) {
    const actual = definition.get("table", table, table)?.sql;
    if (typeof actual !== "string" || signature(actual) !== signature(sql)) {
      throw new Error(`Incompatible ${table} schema: expected canonical STRICT table with BINARY collation`);
    }
  }
  const tableNames = Object.keys(tables).map(name => `'${name}'`).join(", ");
  const actualTriggers = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger'
    AND tbl_name COLLATE NOCASE IN (${tableNames})`).all();
  const expectedNames = new Set(triggers.map(trigger => trigger.name));
  for (const { name } of actualTriggers) {
    if (typeof name !== "string" || !expectedNames.has(name)) throw new Error(`Unexpected coordinator trigger ${name}`);
  }
  const tempTriggers = db.prepare(`SELECT name FROM sqlite_temp_master WHERE type = 'trigger'
    AND tbl_name COLLATE NOCASE IN (${tableNames})`).all();
  for (const { name } of tempTriggers) {
    throw new Error(`Unexpected temporary coordinator trigger ${String(name)}`);
  }
  for (const { table, name, sql } of triggers) {
    const actual = definition.get("trigger", table, name)?.sql;
    if (typeof actual !== "string" || signature(actual) !== signature(sql)) {
      throw new Error(`Missing or incompatible contract trigger ${name}`);
    }
  }

  const info = db.prepare("SELECT name, coll, desc FROM pragma_index_xinfo(?) WHERE key=1 ORDER BY seqno");
  const actualIndexes = db.prepare(`SELECT name FROM sqlite_master WHERE type='index'
    AND sql IS NOT NULL AND tbl_name COLLATE NOCASE IN (${tableNames})`).all();
  for (const { name } of actualIndexes) {
    if (!indexes.some(index => index[0] === name)) throw new Error(`Unexpected coordinator index ${name}`);
  }
  for (const index of indexes) {
    const [name, table, , columns] = index;
    const actual = definition.get("index", table, name)?.sql;
    const expected = indexSql(index);
    const keys = info.all(name);
    const fields = columns.split(", ");
    if (typeof actual !== "string" || signature(actual) !== signature(expected) ||
        keys.length !== fields.length || keys.some((key, i) =>
          key.name !== fields[i]!.split(" ")[0] || key.coll !== "BINARY" ||
          key.desc !== Number(fields[i]!.endsWith(" DESC")))) {
      throw new Error(`Missing or incompatible index ${name} on ${table}`);
    }
  }
  for (const table of Object.keys(tables)) {
    if (db.prepare(`PRAGMA foreign_key_check(${table})`).get()) {
      throw new Error(`Invalid foreign key on ${table}`);
    }
  }
  verifySequences(db);
}
