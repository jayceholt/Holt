import { tokenizeSql, type SqlToken } from "./sql-tokens.js";
import type { DatabaseSync } from "node:sqlite";

const portableSegment = (expr: string) =>
  `typeof(${expr}) = 'text' AND ${expr} <> '' AND ${expr} NOT GLOB '*.'
   AND lower(substr(${expr}, 1, instr(${expr} || '.', '.') - 1)) NOT IN
     ('con','prn','aux','nul','com1','com2','com3','com4','com5','com6','com7','com8','com9',
      'com¹','com²','com³','lpt1','lpt2','lpt3','lpt4','lpt5','lpt6','lpt7','lpt8','lpt9',
      'lpt¹','lpt²','lpt³')
   AND instr(${expr}, char(0)) = 0`;
export const segment = (field: string) =>
  `${portableSegment(`NEW.${field}`)} AND NEW.${field} NOT GLOB '*[^a-zA-Z0-9._-]*'`;

// Quote before splitting so even malformed paths produce valid JSON.
const safePath = (path: string) => `NOT EXISTS (
  SELECT 1 FROM json_each('[' || replace(json_quote(${path}), '/', '","') || ']') AS part
  WHERE NOT (${portableSegment("part.value")}) OR part.value GLOB '.*'
    OR part.value GLOB ('*[' || char(1) || '-' || char(32,127,92) || '<>:"|?*#]*')
    OR part.value GLOB '*%[0-9a-fA-F][0-9a-fA-F]*'
)`;

// Use the same whitespace set as String.trim() in the contract validators.
export const hasText = (expr: string) =>
  `typeof(${expr}) = 'text' AND length(trim(${expr}, char(9,10,11,12,13,32,160,5760,
    8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279))) > 0`;

const maxSequence = Number.MAX_SAFE_INTEGER - 1;
const revisionColumn = "message_revision INTEGER NOT NULL DEFAULT 1 CHECK(message_revision BETWEEN 1 AND 9007199254740991)";
const tables = {
  task_cards: `CREATE TABLE task_cards (
  card_id TEXT PRIMARY KEY NOT NULL
    REFERENCES task_ledger(task_id) ON DELETE RESTRICT,
  revision INTEGER NOT NULL DEFAULT 1
    CHECK(revision BETWEEN 1 AND 9007199254740991),
  task_kind TEXT NOT NULL CHECK(length(trim(task_kind)) > 0),
  expected_horizon TEXT NOT NULL CHECK(expected_horizon IN ('short','long')),
  scope_summary TEXT NOT NULL CHECK(length(trim(scope_summary)) BETWEEN 1 AND 512),
  paths_json TEXT NOT NULL DEFAULT '[]'
    CHECK(json_valid(paths_json) AND json_type(paths_json) = 'array'),
  acceptance_json TEXT NOT NULL
    CHECK(json_valid(acceptance_json) AND json_type(acceptance_json) = 'array'
      AND json_array_length(acceptance_json) > 0),
  preferred_engine TEXT NOT NULL CHECK(preferred_engine IN ('pi','codex','agy')),
  preferred_model TEXT NOT NULL CHECK(length(trim(preferred_model)) > 0),
  fallbacks_json TEXT NOT NULL DEFAULT '[]'
    CHECK(json_valid(fallbacks_json) AND json_type(fallbacks_json) = 'array'),
  static_prefix_hash TEXT NOT NULL
    CHECK(length(static_prefix_hash) = 64 AND static_prefix_hash NOT GLOB '*[^0-9a-f]*'),
  prompt_version TEXT NOT NULL CHECK(length(trim(prompt_version)) > 0),
  toolset_version TEXT NOT NULL CHECK(length(trim(toolset_version)) > 0),
  static_inputs_ref TEXT NOT NULL CHECK(length(trim(static_inputs_ref)) > 0)
) STRICT`,
  task_attempts: `CREATE TABLE task_attempts (
  attempt_id TEXT PRIMARY KEY NOT NULL,
  card_id TEXT NOT NULL REFERENCES task_cards(card_id) ON DELETE RESTRICT,
  card_revision INTEGER NOT NULL CHECK(card_revision BETWEEN 1 AND 9007199254740991),
  node_id TEXT NOT NULL,
  engine TEXT NOT NULL CHECK(engine IN ('pi','codex','agy')),
  model TEXT NOT NULL CHECK(length(trim(model)) > 0),
  worktree_ref TEXT NOT NULL CHECK(length(trim(worktree_ref)) > 0),
  phase TEXT NOT NULL CHECK(phase IN ('preparing','ready','superseded','closed')),
  prefix_json TEXT NOT NULL CHECK(json_valid(prefix_json) AND json_type(prefix_json) = 'object'),
  artifact_refs_json TEXT NOT NULL DEFAULT '[]'
    CHECK(json_valid(artifact_refs_json) AND json_type(artifact_refs_json) = 'array'),
  created_at INTEGER NOT NULL CHECK(created_at BETWEEN 0 AND 9007199254740991),
  updated_at INTEGER NOT NULL CHECK(updated_at BETWEEN created_at AND 9007199254740991),
  UNIQUE(card_id, attempt_id),
  UNIQUE(node_id, worktree_ref)
) STRICT`,
  card_inbox: `CREATE TABLE card_inbox (
  card_seq INTEGER PRIMARY KEY AUTOINCREMENT CHECK(card_seq BETWEEN 1 AND ${maxSequence}),
  ingress_seq INTEGER NOT NULL REFERENCES ingress_inbox(inbox_seq) ON DELETE RESTRICT,
  card_id TEXT NOT NULL REFERENCES task_cards(card_id) ON DELETE RESTRICT,
  parent_seq INTEGER UNIQUE REFERENCES card_inbox(card_seq) ON DELETE RESTRICT,
  mode TEXT NOT NULL CHECK(mode IN ('direct','explicit_broadcast')),
  guidance TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK(status IN ('queued','claimed','acted','withdrawn','rerouted')),
  claim_epoch INTEGER NOT NULL DEFAULT 0 CHECK(claim_epoch BETWEEN 0 AND 9007199254740991),
  attempt_id TEXT,
  lease_until INTEGER CHECK(lease_until BETWEEN 0 AND 9007199254740991),
  applying_at INTEGER CHECK(applying_at BETWEEN 0 AND 9007199254740991),
  receipt_id TEXT,
  withdraw_reason TEXT CHECK(withdraw_reason IN ('user','broadcast_lost','task_cancelled','abandoned')),
  rerouted_to_card_id TEXT REFERENCES task_cards(card_id) ON DELETE RESTRICT,
  created_at INTEGER NOT NULL CHECK(created_at BETWEEN 0 AND 9007199254740991),
  updated_at INTEGER NOT NULL CHECK(updated_at BETWEEN created_at AND 9007199254740991),
  ${revisionColumn},
  FOREIGN KEY(card_id, attempt_id) REFERENCES task_attempts(card_id, attempt_id),
  CHECK(parent_seq IS NULL OR parent_seq <> card_seq),
  CHECK((status = 'rerouted') = (rerouted_to_card_id IS NOT NULL)),
  CHECK(rerouted_to_card_id IS NULL OR rerouted_to_card_id <> card_id),
  CHECK((status = 'withdrawn') = (withdraw_reason IS NOT NULL)),
  CHECK((status = 'acted') = (receipt_id IS NOT NULL)),
  CHECK((claim_epoch > 0) = (attempt_id IS NOT NULL)),
  CHECK(status <> 'queued' OR claim_epoch = 0),
  CHECK(status NOT IN ('claimed','acted') OR claim_epoch > 0),
  CHECK((lease_until IS NOT NULL) = (status = 'claimed' AND applying_at IS NULL)),
  CHECK(applying_at IS NULL OR status IN ('claimed','acted')),
  CHECK(status <> 'acted' OR applying_at IS NOT NULL)
) STRICT`,
};

const indexes = [
  ["idx_attempt_current", "task_attempts", 1, "card_id", "phase <> 'superseded'"],
  ["idx_attempt_history", "task_attempts", 0, "card_id, created_at, attempt_id", ""],
  ["idx_ci_root_target", "card_inbox", 1, "ingress_seq, card_id", "parent_seq IS NULL"],
  ["idx_ci_direct_root", "card_inbox", 1, "ingress_seq", "parent_seq IS NULL AND mode = 'direct'"],
  ["idx_ci_live_target", "card_inbox", 1, "ingress_seq, card_id", "status IN ('queued','claimed','acted')"],
  ["idx_ci_winner", "card_inbox", 1, "ingress_seq", "status IN ('claimed','acted')"],
  ["idx_ci_claimed_card", "card_inbox", 1, "card_id", "status = 'claimed'"],
  ["idx_ci_open", "card_inbox", 0, "card_id, card_seq", "status IN ('queued','claimed')"],
  ["idx_ci_ingress", "card_inbox", 0, "ingress_seq, card_seq", ""],
  ["idx_ci_recovery", "card_inbox", 0, "lease_until", "status = 'claimed' AND applying_at IS NULL"],
] as const;

export const TASK_CARD_SCHEMA_DDL = [
  ...Object.values(tables).map(sql => sql.replace("CREATE TABLE", "CREATE TABLE IF NOT EXISTS")),
  ...indexes.map(([name, table, unique, columns, predicate]) =>
    `CREATE ${unique ? "UNIQUE " : ""}INDEX IF NOT EXISTS ${name} ON ${table}(${columns})` +
    (predicate ? ` WHERE ${predicate}` : "")),
].join(";\n") + ";";

const clean = (expr: string) => `instr(${expr}, char(0)) = 0`;
const nonblank = (expr: string) => `${hasText(expr)} AND ${clean(expr)}`;
const hash = (expr: string) =>
  `typeof(${expr}) = 'text' AND ${clean(expr)} AND length(${expr}) = 64 AND ${expr} NOT GLOB '*[^0-9a-f]*'`;

// CASE guards JSON functions against malformed input, including during upgrades.
function jsonCheck(field: string, type: string, condition: string): string {
  return `CASE WHEN ${clean(field)} AND json_valid(${field})
    THEN json_type(${field}) = '${type}' AND NOT EXISTS (
      SELECT 1 FROM json_tree(${field})
      WHERE (type = 'text' AND instr(value, char(0))) OR (typeof(key) = 'text' AND instr(key, char(0)))
    ) AND (${condition}) ELSE 0 END`;
}

function exactObject(json: string, members: Record<string, string>): string {
  const entries = Object.entries(members);
  return `(SELECT count(*) = ${entries.length} AND ${entries.map(([key, test]) =>
    `count(*) FILTER (WHERE key = '${key}' AND type = 'text' AND ${test}) = 1`
  ).join(" AND ")} FROM json_each(${json}))`;
}

function contractChecks() {
  const prefix = "'artifact://' || NEW.node_id || '/' || NEW.card_id || '/'";
  return {
    task_cards: [
      segment("card_id"),
      ...["task_kind", "scope_summary", "preferred_model", "prompt_version", "toolset_version",
        "static_inputs_ref"].map(field => nonblank(`NEW.${field}`)),
      "length(NEW.scope_summary) <= 512", hash("NEW.static_prefix_hash"),
      jsonCheck("NEW.paths_json", "array", `
        NOT EXISTS (SELECT 1 FROM json_each(NEW.paths_json) AS path
          WHERE type <> 'text' OR NOT (${safePath("path.value")}))
        AND (SELECT COUNT(DISTINCT value) FROM json_each(NEW.paths_json)) = json_array_length(NEW.paths_json)`),
      jsonCheck("NEW.acceptance_json", "array", `
        json_array_length(NEW.acceptance_json) > 0 AND NOT EXISTS (
          SELECT 1 FROM json_each(NEW.acceptance_json) WHERE type <> 'text' OR NOT (${nonblank("value")}))`),
      jsonCheck("NEW.fallbacks_json", "array", `
        NOT EXISTS (SELECT 1 FROM json_each(NEW.fallbacks_json) AS fallback
          WHERE CASE WHEN type = 'object' THEN (
            ${exactObject("fallback.value", { engine: "value IN ('pi','codex','agy')", model: nonblank("value") })}
            AND (json_extract(value, '$.engine'), json_extract(value, '$.model'))
              <> (NEW.preferred_engine, NEW.preferred_model)
          ) IS NOT TRUE ELSE 1 END)
        AND NOT EXISTS (SELECT 1 FROM json_each(NEW.fallbacks_json) WHERE type = 'object'
          GROUP BY json_extract(value, '$.engine'), json_extract(value, '$.model') HAVING count(*) > 1)`),
    ],
    task_attempts: [
      segment("attempt_id"), segment("card_id"), segment("node_id"),
      nonblank("NEW.model"), nonblank("NEW.worktree_ref"),
      jsonCheck("NEW.prefix_json", "object", exactObject("NEW.prefix_json", {
        staticPrefixHash: hash("value"), promptVersion: nonblank("value"),
        toolsetVersion: nonblank("value"), staticInputsRef: nonblank("value"),
      })),
      jsonCheck("NEW.artifact_refs_json", "array", `
        NOT EXISTS (SELECT 1 FROM json_each(NEW.artifact_refs_json) AS ref
          WHERE type <> 'text' OR instr(value, ${prefix}) <> 1
            OR NOT (${safePath(`substr(ref.value, length(${prefix}) + 1)`)}))`),
    ],
    card_inbox: [
      segment("card_id"),
      `NEW.attempt_id IS NULL OR (${segment("attempt_id")})`,
      `NEW.rerouted_to_card_id IS NULL OR (${segment("rerouted_to_card_id")})`,
      `typeof(NEW.guidance) = 'text' AND ${clean("NEW.guidance")}`,
      `NEW.receipt_id IS NULL OR (${nonblank("NEW.receipt_id")})`,
      `NEW.ingress_seq BETWEEN 1 AND ${maxSequence}`,
      `NEW.parent_seq IS NULL OR NEW.parent_seq BETWEEN 1 AND ${maxSequence}`,
    ],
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
    if (table === "card_inbox") {
      const seq = `validate_card_inbox_seq_${operation}`;
      definitions.push({ table, name: seq, sql: `CREATE TRIGGER ${seq}
        AFTER ${operation} ON card_inbox WHEN NEW.card_seq NOT BETWEEN 1 AND ${maxSequence}
        BEGIN SELECT RAISE(ABORT, 'Invalid card_inbox sequence'); END` });
    }
    return definitions;
  }));

// Cover all writers, including recovery that clears claim_epoch and lease ownership.
triggers.push({ table: "card_inbox", name: "advance_message_revision",
  sql: `CREATE TRIGGER advance_message_revision AFTER UPDATE OF status, claim_epoch, applying_at ON card_inbox
    WHEN OLD.status IS NOT NEW.status OR OLD.claim_epoch IS NOT NEW.claim_epoch OR OLD.applying_at IS NOT NEW.applying_at
    BEGIN UPDATE card_inbox SET message_revision = OLD.message_revision + 1 WHERE card_seq = NEW.card_seq; END` });

export function installTaskCardContractChecks(db: DatabaseSync): void {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('card_inbox') WHERE name='message_revision'").get()) {
    db.exec(`ALTER TABLE card_inbox ADD COLUMN ${revisionColumn}`);
    // Invalidate pre-upgrade queued tokens, whose recovery history is unknown.
    db.exec("UPDATE card_inbox SET message_revision = min(9007199254740991, claim_epoch + 2)");
  }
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
  if (db.prepare(`SELECT 1 FROM card_inbox WHERE card_seq NOT BETWEEN 1 AND ${maxSequence} LIMIT 1`).get()) {
    throw new Error("Unsafe card_inbox sequence");
  }
  const bad = db.prepare(`SELECT name FROM sqlite_sequence WHERE name IN ('card_inbox','ingress_inbox')
    AND (typeof(seq) <> 'integer' OR seq NOT BETWEEN 0 AND ${maxSequence}) LIMIT 1`).get();
  if (bad) throw new Error(`Existing ${bad.name} sequence exceeds safe integer range`);
}

// Only fold ASCII words. Quoted values and token boundaries are significant.
function signature(sql: string | SqlToken[]): string {
  return JSON.stringify((typeof sql === "string" ? tokenizeSql(sql) : sql).map(({ kind, value }) =>
    [kind, kind === "word" ? value.replace(/[a-z]/g, c => c.toUpperCase()) : value]));
}

export function verifyTaskCardSchema(db: DatabaseSync): void {
  const definition = db.prepare("SELECT sql FROM sqlite_master WHERE type=? AND tbl_name=? AND name=?");
  for (const [table, sql] of Object.entries(tables)) {
    const actual = definition.get("table", table, table)?.sql;
    if (typeof actual !== "string" || signature(actual) !== signature(sql)) {
      throw new Error(`Incompatible ${table} schema: expected canonical STRICT table with BINARY collation`);
    }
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
  checkIndex("task_attempts", "card_id, attempt_id");
  checkIndex("task_attempts", "node_id, worktree_ref");
  checkIndex("card_inbox", "parent_seq");

  function foreignKey(table: string, columns: string[], parent: string, targets = columns): void {
    const rows = db.prepare(`PRAGMA foreign_key_list(${table})`).all();
    const found = rows.some(first => first.seq === 0 && first.table === parent &&
      rows.filter(row => row.id === first.id).length === columns.length &&
      columns.every((column, i) => rows.some(row => row.id === first.id && row.seq === i &&
        row.from === column && row.to === targets[i] && row.on_update === "NO ACTION" &&
        row.on_delete === (columns.length === 1 ? "RESTRICT" : "NO ACTION"))));
    if (!found) throw new Error(`Invalid foreign key on ${table}(${columns.join(", ")}) to ${parent}`);
  }
  foreignKey("task_cards", ["card_id"], "task_ledger", ["task_id"]);
  foreignKey("task_attempts", ["card_id"], "task_cards");
  foreignKey("card_inbox", ["ingress_seq"], "ingress_inbox", ["inbox_seq"]);
  foreignKey("card_inbox", ["card_id"], "task_cards");
  foreignKey("card_inbox", ["parent_seq"], "card_inbox", ["card_seq"]);
  foreignKey("card_inbox", ["rerouted_to_card_id"], "task_cards", ["card_id"]);
  foreignKey("card_inbox", ["card_id", "attempt_id"], "task_attempts");

  verifySequences(db);
}
