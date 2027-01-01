import { CONTROL_SCHEMA_NAME, TRIGGER_SCHEMA_NAME, verifyControlSchema, verifyTriggerSchema } from "@holt/bootstrap";
import { verifyWorkerSchema, verifyApprovalSchema, verifyTaskCoordinatorSchema, verifyCardRoutingSchema, tokenizeSql, verifyTaskCardSchema, type SqlToken } from "@holt/bootstrap";
import type { DatabaseSync } from "node:sqlite";

// Allow extra columns in newer schemas.
const tables = {
  route_entries: {
    pk: "route_key",
    text: ["route_key", "binding_type", "channel", "session_id", "target_kind", "node_id",
      "engine", "active_task_id"],
    integer: ["sticky_until", "updated_at"],
  },
  task_ledger: {
    pk: "task_id",
    text: ["task_id", "session_id", "node_id", "engine", "status", "goal", "constraints_json",
      "workspace_ref", "memory_hints_json", "summary", "artifact_refs_json", "active_attempt_id", "run_fence"],
    integer: ["created_at", "updated_at"],
  },
  mailbox_events: {
    pk: "event_id",
    text: ["event_id", "direction", "task_id", "node_id", "payload_json"],
    integer: ["consumed", "created_at"],
  },
  ingress_inbox: {
    pk: "inbox_seq",
    text: ["source_event_id", "lane_key", "priority", "category", "payload_json", "status", "last_error"],
    integer: ["inbox_seq", "attempts", "created_at", "updated_at"],
  },
};

function isWord(tok: SqlToken | undefined, upper: string): boolean {
  return tok?.kind === "word" && tok.value.toUpperCase() === upper;
}

function isIdentOrWord(tok: SqlToken | undefined, lower: string): boolean {
  return (tok?.kind === "word" || tok?.kind === "ident") && tok.value.toLowerCase() === lower;
}

function validTable(db: DatabaseSync, name: string, sequence?: string): boolean {
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)?.sql;
  if (typeof sql !== "string") return false;
  const tokens = tokenizeSql(sql);
  if (name !== "ingress_inbox" && !isWord(tokens.at(-1), "STRICT")) return false;
  let depth = 0;
  let found = !sequence;
  for (const [i, token] of tokens.entries()) {
    if (isWord(token, "COLLATE") && !isIdentOrWord(tokens[i + 1], "binary")) return false;
    if (token.kind !== "punct") continue;
    if (token.value === "(") depth++;
    if (token.value === ")") depth--;
    if (sequence && depth === 1 && (token.value === "(" || token.value === ",") &&
        isIdentOrWord(tokens[i + 1], sequence) &&
        ["INTEGER", "PRIMARY", "KEY", "AUTOINCREMENT"].every((word, j) => isWord(tokens[i + 2 + j], word))) {
      found = true;
    }
  }
  return found;
}

function hasInboxIndexes(db: DatabaseSync): boolean {
  if (!validTable(db, "ingress_inbox", "inbox_seq")) return false;
  const indexes = db.prepare("PRAGMA index_list('ingress_inbox')").all();
  const xinfo = db.prepare("SELECT name, coll, key FROM pragma_index_xinfo(?)");
  function singleBinaryColumn(name: string, column: string): boolean {
    const keys = xinfo.all(name).filter(col => col.key === 1);
    return keys.length === 1 && keys[0]?.name === column && keys[0]?.coll === "BINARY";
  }
  const lane = "idx_inbox_processing_lane";
  const idxSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(lane)?.sql;
  if (typeof idxSql !== "string") return false;
  const idxTokens = tokenizeSql(idxSql);
  const wherePos = idxTokens.findIndex(t => isWord(t, "WHERE"));
  const validWhere = wherePos >= 0 &&
    idxTokens.length === wherePos + 4 &&
    isIdentOrWord(idxTokens[wherePos + 1], "status") &&
    idxTokens[wherePos + 2]?.kind === "punct" && idxTokens[wherePos + 2]?.value === "=" &&
    idxTokens[wherePos + 3]?.kind === "str" && idxTokens[wherePos + 3]?.value === "processing";

  return validWhere &&
    indexes.some(i => i.unique === 1 && i.partial === 0 && typeof i.name === "string" &&
      singleBinaryColumn(i.name, "source_event_id")) &&
    indexes.some(i => i.name === lane && i.unique === 1 && i.partial === 1) &&
    singleBinaryColumn(lane, "lane_key");
}

export function verifySchema(db: DatabaseSync): void {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
  const missing = Object.keys(tables).filter(name => !table.get(name));
  if (missing.length) {
    throw new Error(`Holt database missing required tables: ${missing.join(", ")}. Run initDataDir first.`);
  }
  if (!table.get("schema_migrations")) throw new Error("Missing schema_migrations table");
  const migration = db.prepare("SELECT 1 FROM schema_migrations WHERE version = ? AND name = ? COLLATE BINARY");
  const names = ["phase0_initial_schema", "ingress_inbox_schema", "task_card_inbox_schema", "card_routing_schema", "task_coordinator_schema", "approval_gate_v1", "worker_runtime_v1", CONTROL_SCHEMA_NAME, TRIGGER_SCHEMA_NAME];
  for (const [i, name] of names.entries()) {
    if (!migration.get(i + 1, name)) throw new Error(`Unexpected schema migration at version ${i + 1}`);
  }
  if (db.prepare("SELECT count(*) AS n FROM schema_migrations").get()?.n !== names.length) {
    throw new Error("Unexpected schema migration count");
  }
  const info = db.prepare("SELECT name, type, pk FROM pragma_table_info(?)");
  for (const [name, columns] of Object.entries(tables)) {
    const rows = info.all(name);
    const types = new Map(rows.map(row => [row.name, row.type]));
    const keys = rows.filter(row => row.pk !== 0);
    if (keys.length !== 1 || keys[0]?.name !== columns.pk ||
        columns.text.some(key => types.get(key) !== "TEXT") ||
        columns.integer.some(key => types.get(key) !== "INTEGER") ||
        (name === "ingress_inbox" && !hasInboxIndexes(db))) {
      throw new Error(`Incompatible Holt database schema for ${name}`);
    }
  }
  if (db.prepare(`SELECT 1 FROM ingress_inbox WHERE inbox_seq NOT BETWEEN 1 AND 9007199254740990 LIMIT 1`).get()) {
    throw new Error("Unsafe ingress_inbox sequence");
  }
  verifyTaskCardSchema(db);
  verifyCardRoutingSchema(db);
  verifyTaskCoordinatorSchema(db);
  verifyApprovalSchema(db);
  verifyWorkerSchema(db);
  verifyControlSchema(db);
  verifyTriggerSchema(db);
}

// Node 22 truncates SQLite TEXT at NUL. Check in SQLite before trusting the
// decoded identifiers, particularly event IDs that will be sent back to ack().
export function selectColumns(table: keyof typeof tables): string {
  const { text, integer } = tables[table];
  const hasNullByte = text.map(column => `COALESCE(instr(${column}, char(0)), 0)`).join(" OR ");
  return `${[...text, ...integer].join(", ")}, (${hasNullByte}) AS has_null_byte`;
}

export function sqliteText(value: string): string {
  if (typeof value !== "string" || /[\0\p{Surrogate}]/u.test(value)) {
    throw new RangeError("SQLite text must be well-formed Unicode without null bytes");
  }
  return value;
}

// INTEGER affinity can store a number that node:sqlite then refuses to read.
export function checkTimestamp(value: unknown): asserts value is number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) {
    throw new RangeError("Timestamp outside the supported SQLite millisecond range");
  }
}

export function parseJson(value: unknown, column: string): unknown {
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      // Avoid including potentially sensitive JSON fragments in errors.
    }
  }
  throw new Error(`Invalid JSON in ${column}`);
}
