import type { DatabaseSync } from "node:sqlite";
import { tokenizeSql } from "./sql-tokens.js";
import { hasText } from "./task-card-schema.js";

export const WORKER_SCHEMA_VERSION = 7;
export const WORKER_SCHEMA_NAME = "worker_runtime_v1";

const tables = {
  worker_runs: `CREATE TABLE worker_runs (
  attempt_id TEXT NOT NULL
    REFERENCES task_attempt_schedules(attempt_id)
    ON DELETE RESTRICT,

  run_epoch INTEGER NOT NULL
    CHECK(run_epoch BETWEEN 1 AND 9007199254740991),

  gate_fence TEXT NOT NULL UNIQUE
    CHECK(length(gate_fence) = 36
      AND instr(gate_fence, char(0)) = 0),

  stop_reason TEXT CHECK(stop_reason IN (
    'approval_park',
    'session_lost',
    'lease_expired',
    'terminal',
    'superseded',
    'cancelled',
    'protocol_fault'
  )),

  parked_approval_id TEXT
    REFERENCES approval_requests(approval_id)
    ON DELETE RESTRICT,

  parked_card_seq INTEGER
    REFERENCES card_inbox(card_seq)
    ON DELETE RESTRICT,

  parked_claim_epoch INTEGER
    CHECK(parked_claim_epoch BETWEEN 1 AND 9007199254740991),

  created_at INTEGER NOT NULL
    CHECK(created_at BETWEEN 0 AND 9007199254740991),

  updated_at INTEGER NOT NULL
    CHECK(updated_at BETWEEN created_at AND 9007199254740991),

  PRIMARY KEY(attempt_id, run_epoch),

  CHECK(
    (stop_reason IS 'approval_park')
      = (parked_approval_id IS NOT NULL)
  ),

  CHECK(
    (parked_card_seq IS NULL)
      = (parked_claim_epoch IS NULL)
  ),

  CHECK(
    parked_card_seq IS NULL OR parked_approval_id IS NOT NULL
  )
) STRICT, WITHOUT ROWID`,
  worker_receipts: `CREATE TABLE worker_receipts (
  event_id TEXT PRIMARY KEY NOT NULL
    REFERENCES mailbox_events(event_id)
    ON DELETE RESTRICT,

  attempt_id TEXT NOT NULL,

  run_epoch INTEGER NOT NULL
    CHECK(run_epoch BETWEEN 1 AND 9007199254740991),

  turn_no INTEGER NOT NULL
    CHECK(turn_no BETWEEN 1 AND 9007199254740991),

  payload_hash TEXT NOT NULL
    CHECK(length(payload_hash) = 64
      AND payload_hash NOT GLOB '*[^0-9a-f]*'
      AND instr(payload_hash, char(0)) = 0),

  outcome TEXT NOT NULL DEFAULT 'received'
    CHECK(outcome IN (
      'received',
      'progress',
      'continue_card_inbox',
      'settled',
      'stale',
      'invalid'
    )),

  applied_through INTEGER
    CHECK(applied_through BETWEEN 0 AND 9007199254740991),

  settled_revision INTEGER
    CHECK(settled_revision BETWEEN 1 AND 9007199254740991),

  report_text TEXT
    CHECK(report_text IS NULL OR (
      length(trim(report_text)) BETWEEN 1 AND 8192
      AND instr(report_text, char(0)) = 0
    )),

  report_owner TEXT
    CHECK(report_owner IS NULL OR length(report_owner) = 36),

  report_lease_until INTEGER
    CHECK(report_lease_until BETWEEN 0 AND 9007199254740991),

  retry_at INTEGER NOT NULL DEFAULT 0
    CHECK(retry_at BETWEEN 0 AND 9007199254740991),

  retry_count INTEGER NOT NULL DEFAULT 0
    CHECK(retry_count BETWEEN 0 AND 9007199254740991),

  acked_by TEXT
    CHECK(acked_by IS NULL OR (
      length(trim(acked_by)) > 0
      AND instr(acked_by, char(0)) = 0
    )),

  acked_at INTEGER
    CHECK(acked_at BETWEEN 0 AND 9007199254740991),

  created_at INTEGER NOT NULL
    CHECK(created_at BETWEEN 0 AND 9007199254740991),

  updated_at INTEGER NOT NULL
    CHECK(updated_at BETWEEN created_at AND 9007199254740991),

  FOREIGN KEY(attempt_id, run_epoch)
    REFERENCES worker_runs(attempt_id, run_epoch)
    ON DELETE RESTRICT,

  UNIQUE(attempt_id, run_epoch, turn_no),

  CHECK(event_id =
    'wr1.' || attempt_id || '.' || run_epoch || '.' || turn_no),

  CHECK((outcome = 'settled') = (settled_revision IS NOT NULL)),

  CHECK(
    (report_owner IS NULL) = (report_lease_until IS NULL)
  ),

  CHECK(report_text IS NULL OR report_owner IS NULL),

  CHECK(outcome <> 'received' OR (
    report_text IS NULL
    AND report_owner IS NULL
    AND applied_through IS NULL
  )),

  CHECK((acked_by IS NULL) = (acked_at IS NULL)),

  CHECK(acked_at IS NULL OR report_text IS NOT NULL)
) STRICT, WITHOUT ROWID`,
} as const;

const indexes = [
  ["idx_worker_run_active", "worker_runs", true, "attempt_id", "stop_reason IS NULL"],
  ["idx_worker_receipt_received", "worker_receipts", false, "created_at, event_id", "outcome = 'received'"],
  ["idx_worker_receipt_report_due", "worker_receipts", false, "retry_at, event_id", "outcome <> 'received' AND report_text IS NULL"],
  ["idx_worker_receipt_unacked", "worker_receipts", false, "created_at, event_id", "report_text IS NOT NULL AND acked_at IS NULL"],
] as const;

function indexSql([name, table, unique, columns, predicate]: typeof indexes[number]): string {
  return `CREATE ${unique ? "UNIQUE " : ""}INDEX ${name} ON ${table}(${columns})` +
    (predicate ? ` WHERE ${predicate}` : "");
}

export const WORKER_SCHEMA_DDL = [
  ...Object.values(tables).map(sql => sql.replace("CREATE TABLE", "CREATE TABLE IF NOT EXISTS")),
  ...indexes.map(index => indexSql(index).replace("INDEX ", "INDEX IF NOT EXISTS ")),
].join(";\n") + ";";

export function installWorkerSchema(db: DatabaseSync): void {
  db.exec(WORKER_SCHEMA_DDL);
}

const ws = "' ' || char(9) || char(10) || char(11) || char(12) || char(13)";
const nonblank = (expr: string) => `${hasText(expr)} AND instr(${expr}, char(0)) = 0`;
const token36 = (expr: string) =>
  `instr(${expr}, char(0)) = 0 AND length(${expr}) = 36 AND length(trim(${expr}, ${ws})) = 36`;


const uuid = [8, 4, 4, 4, 12].map(n => "[0-9a-f]".repeat(n)).join("-");
const checks = [
  { table: "worker_runs", prefix: "validate_worker_runs", valid: `
    length(NEW.attempt_id)=32 AND NEW.attempt_id NOT GLOB '*[^0-9a-f]*'
    AND instr(NEW.attempt_id,char(0))=0
    AND NEW.gate_fence GLOB '${uuid}' AND instr(NEW.gate_fence,char(0))=0
    AND (NEW.parked_approval_id IS NULL OR (
      ${nonblank("NEW.parked_approval_id")}
      AND EXISTS (SELECT 1 FROM main.approval_requests p
        JOIN main.task_attempt_schedules a ON a.attempt_id=NEW.attempt_id
        WHERE p.approval_id=NEW.parked_approval_id AND p.attempt_id=NEW.attempt_id AND p.task_id=a.task_id)))
    AND (NEW.parked_card_seq IS NULL OR EXISTS (SELECT 1 FROM main.card_inbox ci
      JOIN main.task_attempt_schedules a ON a.attempt_id=NEW.attempt_id
      WHERE ci.card_seq=NEW.parked_card_seq AND ci.card_id=a.task_id))` },
  { table: "worker_receipts", prefix: "validate_worker_receipts", valid: `
    (NEW.report_owner IS NULL OR (${hasText("NEW.report_owner")} AND ${token36("NEW.report_owner")}))
    AND (NEW.report_text IS NULL OR (${nonblank("NEW.report_text")}))
    AND (NEW.acked_by IS NULL OR (${nonblank("NEW.acked_by")}))
    AND EXISTS (SELECT 1 FROM main.mailbox_events m WHERE m.event_id=NEW.event_id AND m.direction='inbound')` },
];

const triggers = checks.flatMap(({ table, prefix, valid }) =>
  ["INSERT", "UPDATE"].map(operation => {
    const name = `${prefix}_${operation}`;
    return { table, name, sql: `CREATE TRIGGER ${name}
      BEFORE ${operation} ON ${table} WHEN (${valid}) IS NOT TRUE
      BEGIN SELECT RAISE(ABORT, 'Invalid ${table} contract'); END` };
  }));

for (const operation of ["INSERT", "UPDATE"]) {
  const name = `validate_worker_runs_park_claim_${operation}`;
  triggers.push({ table: "worker_runs", name, sql: `CREATE TRIGGER ${name} BEFORE ${operation} ON worker_runs
    WHEN NEW.parked_card_seq IS NOT NULL ${operation === "UPDATE" ? "AND OLD.parked_card_seq IS NULL" : ""}
      AND NOT EXISTS (SELECT 1 FROM main.card_inbox ci WHERE ci.card_seq=NEW.parked_card_seq
        AND ci.attempt_id=NEW.attempt_id AND ci.claim_epoch=NEW.parked_claim_epoch)
    BEGIN SELECT RAISE(ABORT, 'Invalid worker_runs contract: parking claim'); END` });
}

for (const table of Object.keys(tables)) {
  const name = table + "_no_delete";
  triggers.push({ table, name, sql: `CREATE TRIGGER ${name} BEFORE DELETE ON ${table}
    BEGIN SELECT RAISE(ABORT, 'Cannot delete ${table}'); END` });
}

triggers.push({
  table: "worker_runs", name: "worker_runs_no_replace",
  sql: `CREATE TRIGGER worker_runs_no_replace BEFORE INSERT ON worker_runs
    WHEN EXISTS (SELECT 1 FROM worker_runs WHERE gate_fence=NEW.gate_fence OR
      (attempt_id=NEW.attempt_id AND (run_epoch=NEW.run_epoch OR
        (NEW.stop_reason IS NULL AND stop_reason IS NULL))))
    BEGIN SELECT RAISE(ABORT, 'Cannot replace worker run'); END`,
}, {
  table: "worker_runs", name: "protect_worker_run_update",
  sql: `CREATE TRIGGER protect_worker_run_update BEFORE UPDATE ON worker_runs
    WHEN NEW.attempt_id IS NOT OLD.attempt_id OR NEW.run_epoch IS NOT OLD.run_epoch
      OR NEW.gate_fence IS NOT OLD.gate_fence OR NEW.created_at IS NOT OLD.created_at
      OR NEW.updated_at IS NULL OR NEW.updated_at < OLD.updated_at OR (OLD.stop_reason IS NOT NULL AND (
        NEW.stop_reason IS NOT OLD.stop_reason OR NEW.parked_approval_id IS NOT OLD.parked_approval_id
        OR NEW.parked_card_seq IS NOT OLD.parked_card_seq OR NEW.parked_claim_epoch IS NOT OLD.parked_claim_epoch))
    BEGIN SELECT RAISE(ABORT, 'Immutable worker run'); END`,
}, {
  table: "worker_receipts", name: "worker_receipts_no_replace",
  sql: `CREATE TRIGGER worker_receipts_no_replace BEFORE INSERT ON worker_receipts
    WHEN EXISTS (SELECT 1 FROM worker_receipts WHERE event_id=NEW.event_id OR
      (attempt_id=NEW.attempt_id AND run_epoch=NEW.run_epoch AND turn_no=NEW.turn_no))
    BEGIN SELECT RAISE(ABORT, 'Cannot replace worker receipt'); END`,
}, {
  table: "worker_receipts", name: "protect_worker_receipt_update",
  sql: `CREATE TRIGGER protect_worker_receipt_update
BEFORE UPDATE ON worker_receipts
WHEN
     NEW.event_id IS NOT OLD.event_id
  OR NEW.attempt_id IS NOT OLD.attempt_id
  OR NEW.run_epoch IS NOT OLD.run_epoch
  OR NEW.turn_no IS NOT OLD.turn_no
  OR NEW.payload_hash IS NOT OLD.payload_hash
  OR NEW.created_at IS NOT OLD.created_at
  OR NEW.updated_at IS NULL OR NEW.updated_at < OLD.updated_at
  OR (
    OLD.outcome <> 'received'
    AND (
         NEW.outcome IS NOT OLD.outcome
      OR NEW.applied_through IS NOT OLD.applied_through
      OR NEW.settled_revision IS NOT OLD.settled_revision
    )
  )
  OR (
    OLD.report_text IS NOT NULL
    AND NEW.report_text IS NOT OLD.report_text
  )
  OR (
    OLD.acked_at IS NOT NULL
    AND (
         NEW.acked_at IS NOT OLD.acked_at
      OR NEW.acked_by IS NOT OLD.acked_by
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'Immutable worker receipt');
END`,
});

export function installWorkerContractChecks(db: DatabaseSync): void {
  for (const { name, sql } of triggers) db.exec(`DROP TRIGGER IF EXISTS main.${name}; ${sql};`);
  verifyPersistedWorkerRows(db);
}

function verifyPersistedWorkerRows(db: DatabaseSync): void {
  if (db.prepare("PRAGMA foreign_keys").get()?.foreign_keys !== 1) {
    throw new Error("Cannot verify worker rows with foreign keys disabled");
  }
  const shadow = db.prepare(`SELECT name FROM sqlite_temp_master
    WHERE type IN ('table','view','trigger') AND tbl_name COLLATE NOCASE IN
      ('worker_runs','worker_receipts','mailbox_events','task_attempt_schedules','approval_requests',
       'card_inbox','task_card_schedules','task_attempts','task_ledger','task_approval_bindings')`).get();
  if (shadow) throw new Error(`Unexpected temporary worker shadow object ${shadow.name}`);
  if (db.prepare("PRAGMA ignore_check_constraints").get()?.ignore_check_constraints) {
    throw new Error("Cannot verify worker rows with CHECK constraints disabled");
  }
  if (db.prepare("PRAGMA main.foreign_key_check").get()) throw new Error("Invalid foreign key in main");
  for (const { table, valid } of checks) {
    if (db.prepare(`SELECT 1 FROM main.${table} AS NEW WHERE (${valid}) IS NOT TRUE LIMIT 1`).get()) {
      throw new Error(`Existing ${table} rows violate contract`);
    }
    for (const pragma of ["quick_check", "integrity_check"]) {
      const rows = db.prepare(`PRAGMA main.${pragma}(${table})`).all();
      if (rows.length !== 1 || rows[0]?.[pragma] !== "ok") throw new Error(`Invalid ${table} rows`);
    }
  }
}

// Only fold ASCII words. Quoted values and token boundaries are significant.
function signature(sql: string): string {
  return JSON.stringify(tokenizeSql(sql).map(({ kind, value }) =>
    [kind, kind === "word" ? value.replace(/[a-z]/g, c => c.toUpperCase()) : value]));
}

export function verifyWorkerSchema(db: DatabaseSync): void {
  const definition = db.prepare("SELECT sql FROM main.sqlite_master WHERE type=? AND tbl_name=? AND name=?");
  for (const [table, sql] of Object.entries(tables)) {
    const actual = definition.get("table", table, table)?.sql;
    if (typeof actual !== "string" || signature(actual) !== signature(sql)) {
      throw new Error(`Incompatible ${table} schema: expected canonical STRICT table with BINARY collation`);
    }
    for (const { name } of db.prepare("SELECT name FROM main.sqlite_master WHERE type='trigger' AND tbl_name COLLATE NOCASE=?").all(table)) {
      if (!triggers.some(trigger => trigger.table === table && trigger.name === name)) {
        throw new Error(`Unexpected worker trigger ${name}`);
      }
    }
  }
  for (const { table, name, sql } of triggers) {
    const actual = definition.get("trigger", table, name)?.sql;
    if (typeof actual !== "string" || signature(actual) !== signature(sql)) {
      throw new Error(`Missing or incompatible contract trigger ${name}`);
    }
  }

  const info = db.prepare("SELECT name, coll, desc FROM pragma_index_xinfo(?, 'main') WHERE key=1 ORDER BY seqno");
  const actualIndexes = db.prepare(`SELECT name FROM main.sqlite_master WHERE type='index'
    AND sql IS NOT NULL AND tbl_name COLLATE NOCASE IN ('worker_runs','worker_receipts')`).all();
  for (const { name } of actualIndexes) {
    if (!indexes.some(index => index[0] === name)) throw new Error(`Unexpected worker index ${name}`);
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
  verifyPersistedWorkerRows(db);
}
