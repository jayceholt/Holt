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
      "workspace_ref", "memory_hints_json", "summary", "artifact_refs_json"],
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

type SqlToken =
  | { readonly kind: "word" | "ident" | "str" | "punct"; readonly value: string };

function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;
  const isSqliteSpace = (c: string) =>
    c === " " || c === "\t" || c === "\r" || c === "\n" || c === "\f" || c === "\uFEFF";
  const isSqliteWordStart = (c: string) =>
    (c >= "A" && c <= "Z") || (c >= "a" && c <= "z") || c === "_" || (c.charCodeAt(0) >= 0x80 && c !== "\uFEFF");
  const isSqliteWordCont = (c: string) =>
    isSqliteWordStart(c) || c === "\uFEFF" || (c >= "0" && c <= "9") || c === "$";
  while (i < sql.length) {
    const ch = sql[i]!;
    if (isSqliteSpace(ch)) { i++; continue; }
    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < sql.length && sql[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      let val = "";
      i++;
      while (i < sql.length) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) { val += quote; i += 2; continue; }
          i++;
          break;
        }
        val += sql[i++];
      }
      tokens.push({ kind: quote === "'" ? "str" : "ident", value: val });
      continue;
    }
    if (ch === "[") {
      const end = sql.indexOf("]", i + 1);
      if (end < 0) return [];
      tokens.push({ kind: "ident", value: sql.slice(i + 1, end) });
      i = end + 1;
      continue;
    }
    if (isSqliteWordStart(ch)) {
      let j = i + 1;
      while (j < sql.length && isSqliteWordCont(sql[j]!)) j++;
      tokens.push({ kind: "word", value: sql.slice(i, j) });
      i = j;
      continue;
    }
    tokens.push({ kind: "punct", value: ch });
    i++;
  }
  return tokens;
}

function isWord(tok: SqlToken | undefined, upper: string): boolean {
  return tok?.kind === "word" && tok.value.toUpperCase() === upper;
}

function isIdentOrWord(tok: SqlToken | undefined, lower: string): boolean {
  return (tok?.kind === "word" || tok?.kind === "ident") && tok.value.toLowerCase() === lower;
}

function hasInboxIndexes(db: DatabaseSync): boolean {
  const tableSql = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ingress_inbox'",
  ).get()?.sql;
  if (typeof tableSql !== "string") return false;
  const tableTokens = tokenizeSql(tableSql);
  // Reject any non-BINARY collation clause anywhere in the table definition.
  for (let i = 0; i < tableTokens.length; i++) {
    if (isWord(tableTokens[i], "COLLATE")) {
      const next = tableTokens[i + 1];
      if (!next || next.value.toUpperCase() !== "BINARY") return false;
    }
  }
  // Verify top-level column definition `inbox_seq INTEGER PRIMARY KEY AUTOINCREMENT`.
  let depth = 0;
  let hasAutoincPk = false;
  for (let i = 0; i < tableTokens.length; i++) {
    const t = tableTokens[i]!;
    if (t.kind === "punct" && t.value === "(") {
      depth++;
      if (depth === 1 &&
          isIdentOrWord(tableTokens[i + 1], "inbox_seq") &&
          isWord(tableTokens[i + 2], "INTEGER") &&
          isWord(tableTokens[i + 3], "PRIMARY") &&
          isWord(tableTokens[i + 4], "KEY") &&
          isWord(tableTokens[i + 5], "AUTOINCREMENT")) {
        hasAutoincPk = true;
      }
    } else if (t.kind === "punct" && t.value === ")") {
      depth--;
    } else if (depth === 1 && t.kind === "punct" && t.value === "," &&
        isIdentOrWord(tableTokens[i + 1], "inbox_seq") &&
        isWord(tableTokens[i + 2], "INTEGER") &&
        isWord(tableTokens[i + 3], "PRIMARY") &&
        isWord(tableTokens[i + 4], "KEY") &&
        isWord(tableTokens[i + 5], "AUTOINCREMENT")) {
      hasAutoincPk = true;
    }
  }
  if (!hasAutoincPk) return false;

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
  const missing = Object.keys(tables).filter((name) => !table.get(name));
  if (missing.length) {
    throw new Error(`Holt database missing required tables: ${missing.join(", ")}. Run initDataDir first.`);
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
