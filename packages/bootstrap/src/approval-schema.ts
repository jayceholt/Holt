import type { DatabaseSync } from "node:sqlite";
import { tokenizeSql } from "./sql-tokens.js";
import { hasText, segment } from "./task-card-schema.js";

export const APPROVAL_SCHEMA_VERSION = 6;
export const APPROVAL_SCHEMA_NAME = "approval_gate_v1";

const tableSql = `CREATE TABLE approval_requests (
  approval_id TEXT PRIMARY KEY NOT NULL CHECK(length(approval_id) = 36),
  task_id TEXT NOT NULL REFERENCES task_ledger(task_id) ON DELETE RESTRICT,
  attempt_id TEXT NOT NULL CHECK(length(trim(attempt_id)) > 0),
  tool_call_id TEXT NOT NULL CHECK(length(trim(tool_call_id)) > 0),
  session_id TEXT NOT NULL CHECK(length(trim(session_id)) > 0),
  node_id TEXT NOT NULL CHECK(length(trim(node_id)) > 0),
  tool_name TEXT NOT NULL CHECK(length(trim(tool_name)) > 0),
  risk_level TEXT NOT NULL CHECK(risk_level IN ('L2_EXTERNAL_WRITE', 'L3_HIGH_SENSITIVE')),
  proposal_json TEXT NOT NULL CHECK(
    instr(proposal_json, char(0)) = 0 AND json_valid(proposal_json)
    AND json_type(proposal_json) = 'object' AND json_type(proposal_json, '$.args') IS 'object'
  ),
  proposal_hash TEXT NOT NULL CHECK(length(proposal_hash) = 64 AND proposal_hash NOT GLOB '*[^0-9a-f]*'),
  requested_at INTEGER NOT NULL CHECK(requested_at BETWEEN 0 AND 9007199168340991),
  expires_at INTEGER NOT NULL CHECK(expires_at = requested_at + 86400000),
  timeout_policy TEXT NOT NULL CHECK(timeout_policy IN ('keep_waiting', 'auto_cancel', 'downgrade')),
  overdue_at INTEGER,
  phase TEXT NOT NULL DEFAULT 'pending' CHECK(phase IN ('pending', 'ready', 'started', 'done', 'void', 'uncertain')),
  outcome TEXT CHECK(outcome IN ('approve', 'edit_args', 'reject', 'auto_cancel', 'downgrade', 'invalidated')),
  decided_by TEXT,
  decided_at INTEGER,
  edited_args_json TEXT CHECK(
    edited_args_json IS NULL OR (
      instr(edited_args_json, char(0)) = 0 AND json_valid(edited_args_json) AND json_type(edited_args_json) = 'object'
    )
  ),
  result_json TEXT CHECK(
    result_json IS NULL OR (
      instr(result_json, char(0)) = 0 AND json_valid(result_json) AND json_type(result_json) = 'object'
    )
  ),
  UNIQUE(task_id, attempt_id, tool_call_id),
  CHECK((phase = 'pending') = (outcome IS NULL)),
  CHECK((outcome IS NULL) = (decided_at IS NULL) AND (outcome IS NULL) = (decided_by IS NULL)),
  CHECK(decided_at IS NULL OR (decided_at BETWEEN requested_at AND 9007199254740991 AND length(trim(decided_by)) > 0)),
  CHECK((outcome IS 'edit_args') = (edited_args_json IS NOT NULL)),
  CHECK(overdue_at IS NULL OR (timeout_policy = 'keep_waiting' AND overdue_at BETWEEN expires_at AND 9007199254740991)),
  CHECK(outcome NOT IN ('auto_cancel', 'downgrade') OR (outcome = timeout_policy AND decided_at >= expires_at AND decided_by = 'system:timeout')),
  CHECK(outcome NOT IN ('approve', 'edit_args', 'reject') OR timeout_policy = 'keep_waiting' OR decided_at < expires_at),
  CHECK(outcome NOT IN ('auto_cancel', 'invalidated') OR phase = 'void'),
  CHECK(phase NOT IN ('started', 'uncertain') OR outcome IN ('approve', 'edit_args')),
  CHECK((phase = 'done') = (result_json IS NOT NULL)),
  CHECK(risk_level <> 'L3_HIGH_SENSITIVE' OR timeout_policy <> 'downgrade')
) STRICT, WITHOUT ROWID`;

const indexes = [
  ["idx_approval_active_task", "approval_requests", 1, "task_id", "phase IN ('pending', 'ready', 'started')"],
  ["idx_approval_due", "approval_requests", 0, "expires_at, approval_id", "phase = 'pending' AND overdue_at IS NULL"],
  ["idx_approval_ready", "approval_requests", 0, "decided_at, approval_id", "phase = 'ready'"],
  ["idx_approval_started", "approval_requests", 0, "task_id, attempt_id", "phase = 'started'"],
  ["idx_approval_task_history", "approval_requests", 0, "task_id, requested_at DESC", ""],
] as const;

function indexSql([name, table, unique, columns, predicate]: typeof indexes[number]): string {
  return `CREATE ${unique ? "UNIQUE " : ""}INDEX ${name} ON ${table}(${columns})` +
    (predicate ? ` WHERE ${predicate}` : "");
}

export const APPROVAL_SCHEMA_DDL = [
  tableSql.replace("CREATE TABLE", "CREATE TABLE IF NOT EXISTS"),
  ...indexes.map(index => indexSql(index).replace("INDEX ", "INDEX IF NOT EXISTS ")),
].join(";\n") + ";";

const fenceColumns = {
  active_attempt_id: "TEXT CHECK (active_attempt_id IS NULL OR length(trim(active_attempt_id)) > 0)",
  run_fence: "TEXT CHECK (run_fence IS NULL OR (active_attempt_id IS NOT NULL AND length(run_fence) = 36))",
};

function ledgerColumns(db: DatabaseSync) {
  const columns = new Map(db.prepare("PRAGMA main.table_info('task_ledger')").all().map(row => [row.name, row]));
  for (const name of Object.keys(fenceColumns)) {
    const column = columns.get(name);
    if (column && (column.type !== "TEXT" || column.notnull !== 0 || column.dflt_value !== null || column.pk !== 0)) {
      throw new Error(`Missing or incompatible task_ledger.${name}`);
    }
  }

  // Validate column definitions of any pre-existing fence columns against canonical forms.
  const sql = db.prepare("SELECT sql FROM main.sqlite_master WHERE type='table' AND name='task_ledger'").get()?.sql;
  if (typeof sql !== "string") throw new Error("Missing task_ledger schema");
  const tokens = tokenizeSql(sql);
  const start = tokens.findIndex(t => t.kind === "punct" && t.value === "(");
  const end = tokens.length - 1;
  if (start < 0 || tokens[end]?.kind !== "punct" || tokens[end]?.value !== ")") {
    throw new Error("Incompatible task_ledger schema");
  }
  const defs = new Map<string, typeof tokens>();
  let depth = 0;
  let segmentStart = start + 1;
  for (let i = start + 1; i <= end; i++) {
    const token = tokens[i]!;
    if (token.kind === "punct" && token.value === "(") depth++;
    else if (token.kind === "punct" && token.value === ")" && i < end) depth--;
    else if ((depth === 0 && token.kind === "punct" && token.value === ",") || i === end) {
      const slice = tokens.slice(segmentStart, i);
      const colName = slice[0]?.value.toLowerCase();
      if (colName && Object.hasOwn(fenceColumns, colName)) defs.set(colName, slice);
      segmentStart = i + 1;
    }
  }
  for (const [name, definition] of Object.entries(fenceColumns)) {
    const slice = defs.get(name);
    if (!slice) continue;
    const actualSig = JSON.stringify(slice.slice(1).map(({ kind, value }) =>
      [kind, kind === "word" ? value.replace(/[a-z]/g, c => c.toUpperCase()) : value]));
    const allowed = [signature(definition), signature("TEXT"), signature("TEXT COLLATE BINARY")];
    if (!allowed.includes(actualSig)) {
      throw new Error(`Missing or incompatible task_ledger.${name}`);
    }
  }
  return columns;
}

export function installApprovalSchema(db: DatabaseSync): void {
  const columns = ledgerColumns(db);
  for (const [name, definition] of Object.entries(fenceColumns)) {
    if (!columns.has(name)) db.exec(`ALTER TABLE task_ledger ADD COLUMN ${name} ${definition}`);
  }
  db.exec(APPROVAL_SCHEMA_DDL);
}

const ws = "' ' || char(9) || char(10) || char(11) || char(12) || char(13)";
const nonblank = (expr: string) => `${hasText(expr)} AND instr(${expr}, char(0)) = 0`;
const token36 = (expr: string) =>
  `instr(${expr}, char(0)) = 0 AND length(${expr}) = 36 AND length(trim(${expr}, ${ws})) = 36`;

const checks = [
  {
    table: "approval_requests",
    prefix: "validate_approval_requests",
    valid: [
      token36("NEW.approval_id"), segment("task_id"), segment("node_id"),
      "NEW.phase IS NOT NULL",
      "NEW.overdue_at IS NULL OR NEW.decided_at IS NULL OR NEW.overdue_at <= NEW.decided_at",
      ...["attempt_id", "tool_call_id", "session_id", "tool_name"].map(field => nonblank(`NEW.${field}`)),
      `NEW.decided_by IS NULL OR (${nonblank("NEW.decided_by")})`,
      "instr(NEW.proposal_hash, char(0)) = 0",
      `CASE WHEN json_valid(NEW.proposal_json) THEN
        (SELECT count(*) FROM json_each(NEW.proposal_json) WHERE key = 'args') = 1
        AND (SELECT type FROM json_each(NEW.proposal_json) WHERE key = 'args') = 'object'
      ELSE 0 END`,
    ].map(sql => `(${sql})`).join(" AND "),
  },
  {
    table: "task_ledger",
    prefix: "validate_task_ledger_fence",
    valid: `(NEW.active_attempt_id IS NULL OR (${nonblank("NEW.active_attempt_id")}))
      AND (NEW.run_fence IS NULL OR (NEW.active_attempt_id IS NOT NULL AND typeof(NEW.run_fence) = 'text'
        AND ${token36("NEW.run_fence")}))`,
  },
];

const triggers = checks.flatMap(({ table, prefix, valid }) =>
  ["INSERT", "UPDATE"].map(operation => {
    const name = `${prefix}_${operation}`;
    return { table, name, sql: `CREATE TRIGGER ${name}
      BEFORE ${operation} ON ${table} WHEN (${valid}) IS NOT TRUE
      BEGIN SELECT RAISE(ABORT, 'Invalid ${table} contract'); END` };
  }));

const identity = [
  "approval_id", "task_id", "attempt_id", "tool_call_id", "session_id", "node_id", "tool_name",
  "risk_level", "proposal_json", "proposal_hash", "requested_at", "expires_at", "timeout_policy",
];

triggers.push({
  name: "approval_no_replace", table: "approval_requests",
  sql: `CREATE TRIGGER approval_no_replace BEFORE INSERT ON approval_requests
    WHEN EXISTS (
      SELECT 1 FROM approval_requests existing
      WHERE existing.approval_id = NEW.approval_id
        OR (existing.task_id = NEW.task_id AND existing.attempt_id = NEW.attempt_id
            AND existing.tool_call_id = NEW.tool_call_id)
        OR (existing.task_id = NEW.task_id AND existing.phase IN ('pending', 'ready', 'started')
            AND COALESCE(NEW.phase, 'pending') IN ('pending', 'ready', 'started'))
    )
    BEGIN SELECT RAISE(ABORT, 'Approval records cannot be replaced'); END`,
}, {
  name: "approval_phase_transition", table: "approval_requests",
  sql: `CREATE TRIGGER approval_phase_transition
    BEFORE UPDATE OF phase, result_json, overdue_at ON approval_requests
    WHEN (OLD.overdue_at IS NOT NULL AND NEW.overdue_at IS NOT OLD.overdue_at)
      OR (OLD.phase <> 'pending' AND NEW.overdue_at IS NOT OLD.overdue_at)
      OR (OLD.phase IN ('done', 'void', 'uncertain')
          AND (NEW.phase <> OLD.phase OR NEW.result_json IS NOT OLD.result_json))
      OR (OLD.phase = 'pending' AND NEW.phase NOT IN ('pending', 'ready', 'void'))
      OR (OLD.phase = 'ready' AND NEW.phase NOT IN ('ready', 'started', 'done', 'void'))
      OR (OLD.phase = 'started' AND NEW.phase NOT IN ('started', 'done', 'uncertain'))
    BEGIN SELECT RAISE(ABORT, 'Invalid approval phase transition'); END`,
}, {
  name: "approval_resolution_immutable", table: "approval_requests",
  sql: `CREATE TRIGGER approval_resolution_immutable
    BEFORE UPDATE OF outcome, decided_by, decided_at, edited_args_json ON approval_requests
    WHEN OLD.outcome IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'Approval already resolved'); END`,
}, {
  name: "approval_identity_immutable", table: "approval_requests",
  sql: `CREATE TRIGGER approval_identity_immutable BEFORE UPDATE ON approval_requests
    WHEN ${identity.map(field => `NEW.${field} <> OLD.${field}`).join(" OR ")}
    BEGIN SELECT RAISE(ABORT, 'Approval identity fields are immutable'); END`,
}, {
  name: "approval_no_delete", table: "approval_requests",
  sql: `CREATE TRIGGER approval_no_delete BEFORE DELETE ON approval_requests
    BEGIN SELECT RAISE(ABORT, 'Approval records cannot be deleted'); END`,
});

export function installApprovalContractChecks(db: DatabaseSync): void {
  for (const { name, sql } of triggers) db.exec(`DROP TRIGGER IF EXISTS main.${name}; ${sql};`);
  verifyPersistedApprovalRows(db);
}

function verifyPersistedApprovalRows(db: DatabaseSync): void {
  const shadow = db.prepare(`SELECT name FROM sqlite_temp_master WHERE type IN ('table', 'view')
    AND name COLLATE NOCASE IN ('approval_requests', 'task_ledger')`).get();
  if (shadow) throw new Error(`Unexpected temporary shadow object ${shadow.name}`);
  for (const { table, valid } of checks) {
    if (db.prepare(`SELECT 1 FROM main.${table} AS NEW WHERE (${valid}) IS NOT TRUE LIMIT 1`).get()) {
      throw new Error(`Existing ${table} rows violate contract`);
    }
  }
  if (db.prepare("PRAGMA main.foreign_key_check(approval_requests)").get()) {
    throw new Error("Existing approval_requests rows violate contract: Invalid foreign key on approval_requests");
  }
  if (db.prepare("PRAGMA ignore_check_constraints").get()?.ignore_check_constraints) {
    throw new Error("Existing approval_requests rows cannot be verified with CHECK constraints disabled");
  }
  for (const pragma of ["quick_check", "integrity_check"]) {
    const rows = db.prepare(`PRAGMA main.${pragma}(approval_requests)`).all();
    if (rows.length !== 1 || rows[0]?.[pragma] !== "ok") {
      throw new Error("Existing approval_requests rows violate contract");
    }
  }
}

// Only fold ASCII words. Quoted values and token boundaries are significant.
function signature(sql: string): string {
  return JSON.stringify(tokenizeSql(sql).map(({ kind, value }) =>
    [kind, kind === "word" ? value.replace(/[a-z]/g, c => c.toUpperCase()) : value]));
}

export function verifyApprovalSchema(db: DatabaseSync): void {
  const columns = ledgerColumns(db);
  for (const name of Object.keys(fenceColumns)) {
    if (!columns.has(name)) throw new Error(`Missing or incompatible task_ledger.${name}`);
  }
  const definition = db.prepare("SELECT sql FROM sqlite_master WHERE type=? AND tbl_name=? AND name=?");
  const actualTable = definition.get("table", "approval_requests", "approval_requests")?.sql;
  if (typeof actualTable !== "string" || signature(actualTable) !== signature(tableSql)) {
    throw new Error("Incompatible approval_requests schema: expected canonical STRICT table with BINARY collation");
  }
  const actualTriggers = db.prepare(`SELECT name FROM sqlite_master WHERE type='trigger'
    AND tbl_name COLLATE NOCASE = 'approval_requests'`).all();
  for (const { name } of actualTriggers) {
    if (!triggers.some(trigger => trigger.table === "approval_requests" && trigger.name === name)) {
      throw new Error(`Unexpected approval trigger ${name}`);
    }
  }
  const temp = db.prepare(`SELECT name FROM sqlite_temp_master WHERE type='trigger'
    AND tbl_name COLLATE NOCASE IN ('approval_requests', 'task_ledger')`).get();
  if (temp) throw new Error(`Unexpected temporary approval trigger ${temp.name}`);
  for (const { table, name, sql } of triggers) {
    const actual = definition.get("trigger", table, name)?.sql;
    if (typeof actual !== "string" || signature(actual) !== signature(sql)) {
      throw new Error(`Missing or incompatible contract trigger ${name}`);
    }
  }

  const info = db.prepare("SELECT name, coll, desc FROM pragma_index_xinfo(?) WHERE key=1 ORDER BY seqno");
  const actualIndexes = db.prepare(`SELECT name FROM sqlite_master WHERE type='index'
    AND sql IS NOT NULL AND tbl_name COLLATE NOCASE = 'approval_requests'`).all();
  for (const { name } of actualIndexes) {
    if (!indexes.some(index => index[0] === name)) throw new Error(`Unexpected approval index ${name}`);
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
  verifyPersistedApprovalRows(db);
}
