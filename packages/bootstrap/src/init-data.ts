import { CONTROL_SCHEMA_NAME, CONTROL_SCHEMA_VERSION, installControlSchema, verifyControlSchema } from "./control-schema.js";
import { TRIGGER_SCHEMA_NAME, TRIGGER_SCHEMA_VERSION, installTriggerSchema, verifyTriggerSchema } from "./trigger-schema.js";
import {
  WORKER_SCHEMA_NAME, WORKER_SCHEMA_VERSION, installWorkerSchema,
  installWorkerContractChecks, verifyWorkerSchema,
} from "./worker-schema.js";
import {
  APPROVAL_SCHEMA_NAME, APPROVAL_SCHEMA_VERSION, installApprovalSchema,
  installApprovalContractChecks, verifyApprovalSchema,
} from "./approval-schema.js";
import { TASK_COORDINATOR_SCHEMA_DDL, installTaskCoordinatorContractChecks, verifyTaskCoordinatorSchema } from "./task-coordinator-schema.js";
import { CARD_ROUTING_SCHEMA_DDL, installCardRoutingContractChecks, verifyCardRoutingSchema } from "./card-routing-schema.js";
import { hasText, segment, installTaskCardContractChecks, verifyTaskCardSchema, TASK_CARD_SCHEMA_DDL } from "./task-card-schema.js";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { NodeDescriptor } from "@holt/contracts";
import { resolveDataPaths, type HoltDataPaths } from "./paths.js";

/** Result summary returned by `initDataDir`. */
export interface InitDataResult {
  paths: HoltDataPaths;
  createdFiles: string[];
  existingFiles: string[];
  dbInitialized: boolean;
  walMode: string;
  tables: string[];
}

const DEFAULT_SOUL_MD = `# SOUL.md

Define the agent's core persona, boundaries, communication style, and safety principles here.
`;

const DEFAULT_USER_MD = `# USER.md

Record user preferences, timezone, recurring workflows, and workspace conventions here.
`;

const SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS nodes (
  node_id TEXT PRIMARY KEY NOT NULL,
  label TEXT NOT NULL,
  os TEXT NOT NULL CHECK(os IN ('windows','macos','linux')),
  status TEXT NOT NULL CHECK(status IN ('online','degraded','offline')),
  engines_json TEXT NOT NULL,
  tags_json TEXT NOT NULL,
  last_heartbeat_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS route_entries (
  route_key TEXT PRIMARY KEY NOT NULL,
  binding_type TEXT NOT NULL CHECK(binding_type IN ('permanent_session','permanent_thread','sticky_dm')),
  channel TEXT NOT NULL CHECK(channel IN ('web_client','feishu','telegram','cli')),
  session_id TEXT NOT NULL,
  target_kind TEXT NOT NULL CHECK(target_kind IN ('router_session','worker_task')),
  node_id TEXT NOT NULL,
  engine TEXT NOT NULL CHECK(engine IN ('pi','codex','agy')),
  active_task_id TEXT,
  sticky_until INTEGER,
  updated_at INTEGER NOT NULL,
  CHECK(binding_type != 'sticky_dm' OR sticky_until IS NOT NULL),
  CHECK(target_kind != 'worker_task' OR (active_task_id IS NOT NULL AND length(trim(active_task_id)) > 0))
);

CREATE TABLE IF NOT EXISTS task_ledger (
  task_id TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  engine TEXT NOT NULL CHECK(engine IN ('pi','codex','agy')),
  status TEXT NOT NULL CHECK(status IN ('queued','running','waiting_approval','done','failed','cancelled')),
  goal TEXT NOT NULL,
  constraints_json TEXT NOT NULL,
  workspace_ref TEXT NOT NULL,
  memory_hints_json TEXT NOT NULL,
  summary TEXT,
  artifact_refs_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ingress_inbox (
  inbox_seq INTEGER PRIMARY KEY AUTOINCREMENT CHECK(inbox_seq BETWEEN 1 AND 9007199254740991),
  source_event_id TEXT NOT NULL UNIQUE,
  lane_key TEXT NOT NULL,
  priority TEXT NOT NULL CHECK(priority IN ('fast','normal')),
  category TEXT NOT NULL CHECK(category IN ('prompt','command','scheduled_wake')),
  payload_json TEXT NOT NULL CHECK(instr(payload_json, char(0)) = 0 AND json_valid(payload_json) AND json_type(payload_json) = 'object'),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','processing','done','failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_inbox_lane_status_seq
  ON ingress_inbox(lane_key, status, inbox_seq);
CREATE INDEX IF NOT EXISTS idx_inbox_pending
  ON ingress_inbox(priority, inbox_seq) WHERE status = 'pending';
CREATE UNIQUE INDEX IF NOT EXISTS idx_inbox_processing_lane
  ON ingress_inbox(lane_key) WHERE status = 'processing';
CREATE INDEX IF NOT EXISTS idx_inbox_recovery
  ON ingress_inbox(updated_at) WHERE status = 'processing';

CREATE TABLE IF NOT EXISTS mailbox_events (
  event_id TEXT PRIMARY KEY NOT NULL,
  direction TEXT NOT NULL CHECK(direction IN ('inbound','outbound')),
  task_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  consumed INTEGER NOT NULL DEFAULT 0 CHECK(consumed IN (0,1)),
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS eval_traces (
  trace_id TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL,
  task_id TEXT,
  node_id TEXT NOT NULL,
  engine TEXT NOT NULL CHECK(engine IN ('pi','codex','agy')),
  route_mode TEXT NOT NULL CHECK(route_mode IN ('fast_table','llm_slow')),
  cache_hit_ratio REAL NOT NULL CHECK(cache_hit_ratio >= 0 AND cache_hit_ratio <= 1),
  input_tokens INTEGER NOT NULL CHECK(input_tokens >= 0),
  output_tokens INTEGER NOT NULL CHECK(output_tokens >= 0),
  cache_read_tokens INTEGER NOT NULL CHECK(cache_read_tokens >= 0),
  cost_usd REAL NOT NULL CHECK(cost_usd >= 0),
  hook_blocks INTEGER NOT NULL DEFAULT 0 CHECK(hook_blocks >= 0),
  human_steers INTEGER NOT NULL DEFAULT 0 CHECK(human_steers >= 0),
  outcome TEXT NOT NULL CHECK(outcome IN ('success','retry','human_fixed','badcase')),
  recorded_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_route_entries_session ON route_entries(session_id);
CREATE INDEX IF NOT EXISTS idx_route_entries_active_task ON route_entries(active_task_id);
CREATE INDEX IF NOT EXISTS idx_task_ledger_session_status ON task_ledger(session_id, status);
CREATE INDEX IF NOT EXISTS idx_mailbox_events_pending ON mailbox_events(direction, consumed, created_at);
CREATE INDEX IF NOT EXISTS idx_eval_traces_recorded ON eval_traces(recorded_at);
`;

// CREATE TABLE IF NOT EXISTS cannot retrofit CHECKs on existing phase-0
// databases. Add write checks without rebuilding tables or rewriting user rows.
// Only static identifiers from the schema below are interpolated.
function installContractChecks(db: DatabaseSync): void {
  const nonblank = (field: string) => hasText(`NEW.${field}`);
  const anchor = (kind: string) => {
    const prefix = `(NEW.channel || ':${kind}:')`;
    return `(instr(NEW.route_key, ${prefix}) = 1 AND
      ${hasText(`substr(NEW.route_key, length(${prefix}) + 1)`)})`;
  };
  const finite = (field: string) =>
    `NEW.${field} BETWEEN 0 AND ${Number.MAX_VALUE}`;
  const strings = (field: string, invalidItem = "type <> 'text'") =>
    `CASE WHEN typeof(NEW.${field}) = 'text' AND json_valid(NEW.${field})
      THEN json_type(NEW.${field}) = 'array' AND NOT EXISTS (
        SELECT 1 FROM json_each(NEW.${field}) WHERE ${invalidItem}
      ) ELSE 0 END`;

  const checks = {
    schema_migrations: [finite("applied_at")],
    nodes: [
      segment("node_id"), "NEW.os IN ('windows','macos','linux')",
      strings("engines_json", "type <> 'text' OR value NOT IN ('pi','codex','agy')"),
      strings("tags_json"), finite("last_heartbeat_at"),
    ],
    route_entries: [
      nonblank("route_key"), "NEW.channel IN ('web_client','feishu','telegram','cli')",
      nonblank("session_id"), segment("node_id"),
      `NEW.active_task_id IS NULL OR (${segment("active_task_id")})`,
      // Leave unknown bindings and missing sticky TTLs to the table CHECKs.
      `CASE NEW.binding_type
         WHEN 'sticky_dm' THEN ${anchor("dm")} AND (NEW.sticky_until IS NULL OR
           (${finite("sticky_until")} AND NEW.sticky_until >= NEW.updated_at))
         WHEN 'permanent_session' THEN ${anchor("client_session")} AND NEW.sticky_until IS NULL
         WHEN 'permanent_thread' THEN (${anchor("thread")} OR ${anchor("reply")}) AND NEW.sticky_until IS NULL
         ELSE 1 END`,
      finite("updated_at"),
    ],
    task_ledger: [
      segment("task_id"), segment("node_id"), nonblank("session_id"),
      nonblank("goal"), nonblank("workspace_ref"), strings("constraints_json"),
      strings("memory_hints_json"), strings("artifact_refs_json"),
      finite("created_at"), finite("updated_at"),
    ],
    ingress_inbox: [
      nonblank("source_event_id"),
      "instr(NEW.source_event_id, char(0)) = 0",
      nonblank("lane_key"),
      "instr(NEW.lane_key, char(0)) = 0",
      "NEW.priority IN ('fast','normal')",
      "NEW.category IN ('prompt','command','scheduled_wake')",
      "typeof(NEW.payload_json) = 'text' AND instr(NEW.payload_json, char(0)) = 0 AND json_valid(NEW.payload_json) AND json_type(NEW.payload_json) = 'object'",
      "NEW.status IN ('pending','processing','done','failed')",
      `typeof(NEW.attempts) = 'integer' AND NEW.attempts >= 0 AND NEW.attempts <= ${Number.MAX_SAFE_INTEGER}`,
      "NEW.last_error IS NULL OR (typeof(NEW.last_error) = 'text' AND instr(NEW.last_error, char(0)) = 0)",
      `typeof(NEW.created_at) = 'integer' AND NEW.created_at >= 0 AND NEW.created_at <= ${Number.MAX_SAFE_INTEGER}`,
      `typeof(NEW.updated_at) = 'integer' AND NEW.updated_at >= 0 AND NEW.updated_at <= ${Number.MAX_SAFE_INTEGER}`,
      "NEW.updated_at >= NEW.created_at",
    ],
    mailbox_events: [
      nonblank("event_id"), segment("task_id"), segment("node_id"),
      "typeof(NEW.payload_json) = 'text' AND json_valid(NEW.payload_json)", finite("created_at"),
    ],
    eval_traces: [
      nonblank("trace_id"), nonblank("session_id"), segment("node_id"),
      `NEW.task_id IS NULL OR (${segment("task_id")})`,
      ...["input_tokens", "output_tokens", "cache_read_tokens", "hook_blocks", "human_steers"]
        .map((field) => `typeof(NEW.${field}) = 'integer' AND NEW.${field} <= ${Number.MAX_SAFE_INTEGER}`),
      finite("cost_usd"), finite("recorded_at"),
    ],
  };
  for (const [table, conditions] of Object.entries(checks)) {
    const valid = conditions.map((sql) => `(${sql})`).join(" AND ");
    for (const operation of ["INSERT", "UPDATE"]) {
      if (table === "ingress_inbox") {
        // Refresh older payload checks. AFTER sees the assigned rowid even on legacy tables.
        db.exec(`DROP TRIGGER IF EXISTS validate_ingress_inbox_${operation};
          DROP TRIGGER IF EXISTS validate_ingress_inbox_seq_${operation};
          CREATE TRIGGER validate_ingress_inbox_seq_${operation}
          AFTER ${operation} ON ingress_inbox
          WHEN NEW.inbox_seq NOT BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER}
          BEGIN SELECT RAISE(ABORT, 'Invalid ingress_inbox contract'); END;`);
      }
      db.exec(`CREATE TRIGGER IF NOT EXISTS validate_${table}_${operation}
        BEFORE ${operation} ON ${table} WHEN (${valid}) IS NOT TRUE
        BEGIN SELECT RAISE(ABORT, 'Invalid ${table} contract'); END;`);
    }
    if (table === "ingress_inbox") {
      const existingCheck = valid.replaceAll("NEW.", "");
      const badRow = db.prepare(`
        SELECT 1 FROM ingress_inbox
        WHERE (
          (typeof(inbox_seq) = 'integer' AND inbox_seq BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER})
          AND (${existingCheck})
        ) IS NOT TRUE
        LIMIT 1
      `).get();
      if (badRow) {
        throw new Error("Existing ingress_inbox rows violate contract");
      }
      const badMaxSeq = db.prepare(
        `SELECT 1 FROM ingress_inbox WHERE inbox_seq >= ${Number.MAX_SAFE_INTEGER} LIMIT 1`,
      ).get();
      if (badMaxSeq) {
        throw new Error("Existing ingress_inbox sequence exceeds safe integer range");
      }
      const hasSeqTable = db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'",
      ).get();
      if (hasSeqTable) {
        const badSeq = db.prepare(`
          SELECT 1 FROM sqlite_sequence
          WHERE name = 'ingress_inbox'
            AND (typeof(seq) = 'integer' AND seq BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER - 1}) IS NOT TRUE
          LIMIT 1
        `).get();
        if (badSeq) {
          throw new Error("Existing ingress_inbox sequence exceeds safe integer range");
        }
      }
    }
  }
}

function ensureFileIfMissing(
  filePath: string,
  defaultContent: string,
  createdFiles: string[],
  existingFiles: string[],
): void {
  try {
    fs.writeFileSync(filePath, defaultContent, { encoding: "utf8", flag: "wx" });
    createdFiles.push(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST" && fs.statSync(filePath).isFile()) {
      existingFiles.push(filePath);
      return;
    }
    throw error;
  }
}

function resolveNodeOs(platform: NodeJS.Platform): NodeDescriptor["os"] {
  if (platform === "win32") return "windows";
  if (platform === "darwin") return "macos";
  return "linux";
}

/**
 * Idempotently initializes the Holt data directory, default markdown files,
 * and SQLite WAL database schema with migrations and default `local` node.
 */
export function initDataDir(overrideRoot?: string): InitDataResult {
  const paths = resolveDataPaths(overrideRoot);
  const dirsToCreate = [
    paths.rootDir,
    paths.worktreesDir,
    paths.spillDir,
    paths.sessionsDir,
    paths.tracesDir,
    paths.artifactsDir,
    paths.skillsDir,
    paths.personalSkillsDir,
  ];

  for (const dir of dirsToCreate) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const createdFiles: string[] = [];
  const existingFiles: string[] = [];

  ensureFileIfMissing(
    paths.soulFile,
    DEFAULT_SOUL_MD,
    createdFiles,
    existingFiles,
  );
  ensureFileIfMissing(
    paths.userFile,
    DEFAULT_USER_MD,
    createdFiles,
    existingFiles,
  );

  const dbExisted = fs.existsSync(paths.dbFile);
  if (dbExisted) {
    existingFiles.push(paths.dbFile);
  } else {
    createdFiles.push(paths.dbFile);
  }

  const db = new DatabaseSync(paths.dbFile);
  try {
    db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");

    const journalRow = db.prepare("PRAGMA journal_mode;").get() as
      | { journal_mode?: unknown }
      | undefined;
    const walMode =
      typeof journalRow?.journal_mode === "string"
        ? journalRow.journal_mode.toLowerCase()
        : "unknown";

    if (walMode !== "wal" || db.prepare("PRAGMA foreign_keys").get()?.foreign_keys !== 1) {
      throw new Error("SQLite requires WAL and foreign_keys enabled");
    }

    // The connection closes (rolling back) on any DDL or seed failure.
    db.exec("BEGIN IMMEDIATE");
    db.exec(SCHEMA_DDL);
    installContractChecks(db);

    const nowMs = Date.now();
    db.prepare(
      "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?) ON CONFLICT(version) DO NOTHING",
    ).run(1, "phase0_initial_schema", nowMs);

    if (db.prepare("SELECT name FROM schema_migrations WHERE version = 1").get()?.name !== "phase0_initial_schema") {
      throw new Error("Unexpected schema migration at version 1");
    }

    db.prepare(
      "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?) ON CONFLICT(version) DO NOTHING",
    ).run(2, "ingress_inbox_schema", nowMs);

    if (db.prepare("SELECT name FROM schema_migrations WHERE version = 2").get()?.name !== "ingress_inbox_schema") {
      throw new Error("Unexpected schema migration at version 2");
    }

    db.exec(TASK_CARD_SCHEMA_DDL);
    installTaskCardContractChecks(db);
    verifyTaskCardSchema(db);
    db.prepare(
      "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?) ON CONFLICT(version) DO NOTHING",
    ).run(3, "task_card_inbox_schema", nowMs);

    if (db.prepare("SELECT name FROM schema_migrations WHERE version = 3").get()?.name !== "task_card_inbox_schema") {
      throw new Error("Unexpected schema migration at version 3");
    }

    db.exec(CARD_ROUTING_SCHEMA_DDL);
    installCardRoutingContractChecks(db);
    verifyCardRoutingSchema(db);
    db.prepare(
      "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?) ON CONFLICT(version) DO NOTHING",
    ).run(4, "card_routing_schema", nowMs);

    if (db.prepare("SELECT name FROM schema_migrations WHERE version = 4").get()?.name !== "card_routing_schema") {
      throw new Error("Unexpected schema migration at version 4");
    }

    db.exec(TASK_COORDINATOR_SCHEMA_DDL);
    installTaskCoordinatorContractChecks(db);
    verifyTaskCoordinatorSchema(db);
    db.prepare(
      "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?) ON CONFLICT(version) DO NOTHING",
    ).run(5, "task_coordinator_schema", nowMs);

    if (db.prepare("SELECT name FROM schema_migrations WHERE version = 5").get()?.name !== "task_coordinator_schema") {
      throw new Error("Unexpected schema migration at version 5");
    }

    const existingV6 = db.prepare("SELECT name FROM schema_migrations WHERE version = ?").get(APPROVAL_SCHEMA_VERSION);
    if (existingV6 && existingV6.name !== APPROVAL_SCHEMA_NAME) {
      throw new Error(`Unexpected schema migration at version ${APPROVAL_SCHEMA_VERSION}`);
    }
    installApprovalSchema(db);
    installApprovalContractChecks(db);
    verifyApprovalSchema(db);
    db.prepare(
      "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?) ON CONFLICT(version) DO NOTHING",
    ).run(APPROVAL_SCHEMA_VERSION, APPROVAL_SCHEMA_NAME, nowMs);
    if (db.prepare("SELECT name FROM schema_migrations WHERE version = ?").get(APPROVAL_SCHEMA_VERSION)?.name !== APPROVAL_SCHEMA_NAME) {
      throw new Error(`Unexpected schema migration at version ${APPROVAL_SCHEMA_VERSION}`);
    }
    const existingV7 = db.prepare("SELECT name FROM schema_migrations WHERE version = ?").get(WORKER_SCHEMA_VERSION);
    if (existingV7 && existingV7.name !== WORKER_SCHEMA_NAME) {
      throw new Error(`Unexpected schema migration at version ${WORKER_SCHEMA_VERSION}`);
    }
    installWorkerSchema(db);
    installWorkerContractChecks(db);
    verifyWorkerSchema(db);
    db.prepare(
      "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?) ON CONFLICT(version) DO NOTHING",
    ).run(WORKER_SCHEMA_VERSION, WORKER_SCHEMA_NAME, nowMs);
    if (db.prepare("SELECT name FROM schema_migrations WHERE version = ?").get(WORKER_SCHEMA_VERSION)?.name !== WORKER_SCHEMA_NAME) {
      throw new Error(`Unexpected schema migration at version ${WORKER_SCHEMA_VERSION}`);
    }

    const existingV8 = db.prepare("SELECT name FROM schema_migrations WHERE version = ?").get(CONTROL_SCHEMA_VERSION);
    if (existingV8 && existingV8.name !== CONTROL_SCHEMA_NAME) {
      throw new Error(`Unexpected schema migration at version ${CONTROL_SCHEMA_VERSION}`);
    }
    installControlSchema(db);
    verifyControlSchema(db);
    db.prepare(
      "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?) ON CONFLICT(version) DO NOTHING",
    ).run(CONTROL_SCHEMA_VERSION, CONTROL_SCHEMA_NAME, nowMs);
    if (db.prepare("SELECT name FROM schema_migrations WHERE version = ?").get(CONTROL_SCHEMA_VERSION)?.name !== CONTROL_SCHEMA_NAME) {
      throw new Error(`Unexpected schema migration at version ${CONTROL_SCHEMA_VERSION}`);
    }

    const checkV9 = db.prepare(
      "SELECT CAST(name AS BLOB) = CAST(? AS BLOB) AS matches FROM schema_migrations WHERE version = ?",
    );
    const existingV9 = checkV9.get(TRIGGER_SCHEMA_NAME, TRIGGER_SCHEMA_VERSION);
    if (existingV9 && existingV9.matches !== 1) {
      throw new Error(`Unexpected schema migration at version ${TRIGGER_SCHEMA_VERSION}`);
    }
    installTriggerSchema(db);
    verifyTriggerSchema(db);
    db.prepare(
      "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?) ON CONFLICT(version) DO NOTHING",
    ).run(TRIGGER_SCHEMA_VERSION, TRIGGER_SCHEMA_NAME, nowMs);
    if (checkV9.get(TRIGGER_SCHEMA_NAME, TRIGGER_SCHEMA_VERSION)?.matches !== 1) {
      throw new Error(`Unexpected schema migration at version ${TRIGGER_SCHEMA_VERSION}`);
    }

    const localNode: NodeDescriptor = {
      nodeId: "local",
      label: "Local Primary Node",
      os: resolveNodeOs(process.platform),
      status: "online",
      engines: ["pi", "codex", "agy"],
      tags: ["local", "primary"],
      lastHeartbeatAt: nowMs,
    };

    db.prepare(
      "INSERT INTO nodes (node_id, label, os, status, engines_json, tags_json, last_heartbeat_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(node_id) DO NOTHING",
    ).run(
      localNode.nodeId,
      localNode.label,
      localNode.os,
      localNode.status,
      JSON.stringify(localNode.engines),
      JSON.stringify(localNode.tags),
      localNode.lastHeartbeatAt,
    );

    db.exec(`INSERT INTO scheduler_limits(scope_id, max_slots, workspace_refs_json)
      VALUES ('*', 3, '[]'), ('local', 2, '["personal-agent"]')
      ON CONFLICT(scope_id) DO NOTHING`);

    const tableRows = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC",
      )
      .all() as Array<{ name?: unknown }>;

    const tables = tableRows
      .map((row) => row.name)
      .filter((name): name is string => typeof name === "string");

    db.exec("COMMIT");
    return {
      paths,
      createdFiles,
      existingFiles,
      dbInitialized: true,
      walMode,
      tables,
    };
  } finally {
    db.close();
  }
}
