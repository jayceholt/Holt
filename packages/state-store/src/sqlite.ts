import type { DatabaseSync } from "node:sqlite";

// The first text column is the sole primary key. Allow extra columns in newer schemas.
const tables = {
  route_entries: {
    text: ["route_key", "binding_type", "channel", "session_id", "target_kind", "node_id",
      "engine", "active_task_id"],
    integer: ["sticky_until", "updated_at"],
  },
  task_ledger: {
    text: ["task_id", "session_id", "node_id", "engine", "status", "goal", "constraints_json",
      "workspace_ref", "memory_hints_json", "summary", "artifact_refs_json"],
    integer: ["created_at", "updated_at"],
  },
  mailbox_events: {
    text: ["event_id", "direction", "task_id", "node_id", "payload_json"],
    integer: ["consumed", "created_at"],
  },
};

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
    if (keys.length !== 1 || keys[0]?.name !== columns.text[0] ||
        columns.text.some(key => types.get(key) !== "TEXT") ||
        columns.integer.some(key => types.get(key) !== "INTEGER")) {
      throw new Error(`Incompatible Holt database schema for ${name}`);
    }
  }
}

// Node 22 truncates SQLite TEXT at NUL. Check in SQLite before trusting the
// decoded identifiers, particularly event IDs that will be sent back to ack().
export function selectColumns(table: keyof typeof tables): string {
  const { text, integer } = tables[table];
  const hasNullByte = text.map(column => `instr(${column}, char(0))`).join(" OR ");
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
