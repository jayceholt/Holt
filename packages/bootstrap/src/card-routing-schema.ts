import type { DatabaseSync } from "node:sqlite";
import { tokenizeSql, type SqlToken } from "./sql-tokens.js";
import { hasText, segment } from "./task-card-schema.js";

const maxSequence = Number.MAX_SAFE_INTEGER - 1;
const tables = {
  card_route_anchors: `CREATE TABLE card_route_anchors (
    scope_key TEXT NOT NULL CHECK(length(trim(scope_key)) > 0),
    anchor_kind TEXT NOT NULL CHECK(anchor_kind IN ('thread','reply')),
    anchor_id TEXT NOT NULL CHECK(length(trim(anchor_id)) > 0),
    card_id TEXT NOT NULL CHECK(length(trim(card_id)) > 0),
    binding_token TEXT NOT NULL CHECK(length(binding_token) > 0),
    updated_at INTEGER NOT NULL CHECK(updated_at BETWEEN 0 AND 9007199254740991),
    PRIMARY KEY(scope_key, anchor_kind, anchor_id)
  ) STRICT`,
  pending_disambiguations: `CREATE TABLE pending_disambiguations (
    prompt_seq INTEGER PRIMARY KEY NOT NULL REFERENCES ingress_inbox(inbox_seq) ON DELETE RESTRICT,
    scope_key TEXT NOT NULL CHECK(length(trim(scope_key)) > 0),
    choices_json TEXT NOT NULL CHECK(instr(choices_json, char(0)) = 0 AND json_valid(choices_json)
      AND json_type(choices_json) = 'array' AND json_array_length(choices_json) >= 2),
    reason TEXT NOT NULL CHECK(reason IN ('hard_conflict','llm_ambiguous','low_confidence','possible_duplicate')),
    state TEXT NOT NULL DEFAULT 'open' CHECK(state IN ('open','picked','expired')),
    created_at INTEGER NOT NULL CHECK(created_at BETWEEN 0 AND 9007199254740991),
    expires_at INTEGER NOT NULL CHECK(expires_at BETWEEN 0 AND 9007199254740991),
    picked_seq INTEGER UNIQUE REFERENCES ingress_inbox(inbox_seq) ON DELETE RESTRICT,
    picked_card_id TEXT,
    resolved_at INTEGER CHECK(resolved_at BETWEEN 0 AND 9007199254740991),
    CHECK(expires_at > created_at),
    CHECK((state = 'open' AND picked_seq IS NULL AND picked_card_id IS NULL AND resolved_at IS NULL)
      OR (state = 'picked' AND picked_seq IS NOT NULL AND picked_card_id IS NOT NULL
        AND resolved_at IS NOT NULL AND resolved_at >= created_at AND resolved_at < expires_at)
      OR (state = 'expired' AND picked_seq IS NULL AND picked_card_id IS NULL
        AND resolved_at IS NOT NULL AND resolved_at >= expires_at))
  ) STRICT`,
  routing_events: `CREATE TABLE routing_events (
    event_seq INTEGER PRIMARY KEY AUTOINCREMENT CHECK(event_seq BETWEEN 1 AND 9007199254740990),
    inbox_seq INTEGER NOT NULL REFERENCES ingress_inbox(inbox_seq) ON DELETE RESTRICT,
    scope_key TEXT NOT NULL CHECK(length(trim(scope_key)) > 0),
    event_kind TEXT NOT NULL CHECK(event_kind IN ('result','expired')),
    payload_json TEXT NOT NULL CHECK(instr(payload_json, char(0)) = 0 AND json_valid(payload_json)
      AND json_type(payload_json) = 'object'),
    created_at INTEGER NOT NULL CHECK(created_at BETWEEN 0 AND 9007199254740991),
    delivered_at INTEGER CHECK(delivered_at BETWEEN 0 AND 9007199254740991),
    CHECK(delivered_at IS NULL OR delivered_at >= created_at),
    UNIQUE(inbox_seq, event_kind)
  ) STRICT`,
};

const indexes = [
  ["idx_card_anchor_target", "card_route_anchors", 0, "card_id", ""],
  ["idx_disambiguation_expiry", "pending_disambiguations", 0, "expires_at, prompt_seq", "state = 'open'"],
  ["idx_disambiguation_scope", "pending_disambiguations", 0, "scope_key, prompt_seq", "state = 'open'"],
  ["idx_routing_events_scope", "routing_events", 0, "scope_key, event_seq", ""],
  ["idx_routing_events_pending", "routing_events", 0, "event_seq", "delivered_at IS NULL"],
] as const;

export const CARD_ROUTING_SCHEMA_DDL = [
  ...Object.values(tables).map(sql => sql.replace("CREATE TABLE", "CREATE TABLE IF NOT EXISTS")),
  ...indexes.map(([name, table, unique, columns, predicate]) =>
    `CREATE ${unique ? "UNIQUE " : ""}INDEX IF NOT EXISTS ${name} ON ${table}(${columns})` +
    (predicate ? ` WHERE ${predicate}` : "")),
].join(";\n") + ";";

const clean = (expr: string) => `instr(${expr}, char(0)) = 0`;
const nonblank = (expr: string) => `${hasText(expr)} AND ${clean(expr)}`;

function contractChecks() {
  const scope = nonblank("NEW.scope_key");
  return {
    card_route_anchors: [scope, clean("NEW.anchor_kind"), nonblank("NEW.anchor_id"),
      segment("card_id"), nonblank("NEW.binding_token")],
    pending_disambiguations: [scope, clean("NEW.choices_json"), clean("NEW.reason"), clean("NEW.state"),
      `NEW.prompt_seq BETWEEN 1 AND ${maxSequence}`,
      `NEW.picked_seq IS NULL OR NEW.picked_seq BETWEEN 1 AND ${maxSequence}`,
      `NEW.picked_card_id IS NULL OR (${segment("picked_card_id")})`],
    routing_events: [scope, clean("NEW.payload_json"), clean("NEW.event_kind"),
      `NEW.inbox_seq BETWEEN 1 AND ${maxSequence}`],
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
    if (table === "routing_events") {
      const seq = `validate_routing_events_seq_${operation}`;
      definitions.push({ table, name: seq, sql: `CREATE TRIGGER ${seq}
        AFTER ${operation} ON routing_events WHEN NEW.event_seq NOT BETWEEN 1 AND ${maxSequence}
        BEGIN SELECT RAISE(ABORT, 'Invalid routing_events sequence'); END` });
    }
    return definitions;
  }));

export function installCardRoutingContractChecks(db: DatabaseSync): void {
  for (const { name, sql } of triggers) db.exec(`DROP TRIGGER IF EXISTS ${name}; ${sql};`);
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
  if (db.prepare(`SELECT 1 FROM routing_events WHERE event_seq NOT BETWEEN 1 AND ${maxSequence} LIMIT 1`).get()) {
    throw new Error("Unsafe routing_events sequence");
  }
  const bad = db.prepare(`SELECT name FROM sqlite_sequence WHERE name = 'routing_events'
    AND (typeof(seq) <> 'integer' OR seq NOT BETWEEN 0 AND ${maxSequence}) LIMIT 1`).get();
  if (bad) throw new Error(`Existing ${bad.name} sequence exceeds safe integer range`);
}

// Only fold ASCII words. Quoted values and token boundaries are significant.
function signature(sql: string | SqlToken[]): string {
  return JSON.stringify((typeof sql === "string" ? tokenizeSql(sql) : sql).map(({ kind, value }) =>
    [kind, kind === "word" ? value.replace(/[a-z]/g, c => c.toUpperCase()) : value]));
}

export function verifyCardRoutingSchema(db: DatabaseSync): void {
  const definition = db.prepare("SELECT sql FROM sqlite_master WHERE type=? AND tbl_name=? AND name=?");
  for (const [table, sql] of Object.entries(tables)) {
    const actual = definition.get("table", table, table)?.sql;
    if (typeof actual !== "string" || signature(actual) !== signature(sql)) {
      throw new Error(`Incompatible ${table} schema: expected canonical STRICT table with BINARY collation`);
    }
  }
  const actualTriggers = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger'
    AND tbl_name COLLATE NOCASE IN ('card_route_anchors', 'pending_disambiguations', 'routing_events')`).all();
  const expectedNames = new Set(triggers.map(trigger => trigger.name));
  for (const { name } of actualTriggers) {
    if (typeof name !== "string" || !expectedNames.has(name)) throw new Error(`Unexpected routing trigger ${name}`);
  }
  const tempTriggers = db.prepare(`SELECT name FROM sqlite_temp_master WHERE type = 'trigger'
    AND tbl_name COLLATE NOCASE IN ('card_route_anchors', 'pending_disambiguations', 'routing_events')`).all();
  for (const { name } of tempTriggers) {
    throw new Error(`Unexpected temporary routing trigger ${String(name)}`);
  }
  for (const { table, name, sql } of triggers) {
    const actual = definition.get("trigger", table, name)?.sql;
    if (typeof actual !== "string" || signature(actual) !== signature(sql)) {
      throw new Error(`Missing or incompatible contract trigger ${name}`);
    }
  }

  const list = db.prepare("SELECT * FROM pragma_index_list(?)");
  const info = db.prepare("SELECT name, coll, desc FROM pragma_index_xinfo(?) WHERE key=1 ORDER BY seqno");
  function checkIndex(table: string, columns: string, unique = 1, name?: string, predicate = "") {
    const expected = columns.split(", ");
    const found = list.all(table).some(index => {
      if (typeof index.name !== "string" || (name ? index.name !== name : index.origin !== "u") ||
          index.unique !== unique || index.partial !== Number(Boolean(predicate))) return false;
      const keys = info.all(index.name);
      if (keys.length !== expected.length || keys.some((key, i) =>
        key.name !== expected[i] || key.coll !== "BINARY" || key.desc !== 0)) return false;
      if (!predicate) return true;
      const sql = definition.get("index", table, index.name)?.sql;
      if (typeof sql !== "string") return false;
      const tokens = tokenizeSql(sql);
      const where = tokens.findIndex(t => t.kind === "word" && t.value.toUpperCase() === "WHERE");
      return where >= 0 && signature(tokens.slice(where + 1)) === signature(predicate);
    });
    if (!found) throw new Error(`Missing or incompatible index ${name ?? columns} on ${table}`);
  }
  for (const [name, table, unique, columns, predicate] of indexes) {
    checkIndex(table, columns, unique, name, predicate);
  }
  checkIndex("pending_disambiguations", "picked_seq");
  checkIndex("routing_events", "inbox_seq, event_kind");

  for (const [table, column] of [["pending_disambiguations", "prompt_seq"],
    ["pending_disambiguations", "picked_seq"], ["routing_events", "inbox_seq"]] as const) {
    const keys = db.prepare(`PRAGMA foreign_key_list(${table})`).all();
    if (!keys.some(key => key.from === column && key.table === "ingress_inbox" &&
        key.to === "inbox_seq" && key.on_update === "NO ACTION" && key.on_delete === "RESTRICT")) {
      throw new Error(`Invalid foreign key on ${table}(${column})`);
    }
  }
  verifySequences(db);
}
