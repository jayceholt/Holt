import type { DatabaseSync } from "node:sqlite";
import { hasText } from "./task-card-schema.js";
import { tokenizeSql } from "./sql-tokens.js";

export const TRIGGER_SCHEMA_VERSION = 9;
export const TRIGGER_SCHEMA_NAME = "trigger_scheduler_v1";

const nonblank = (expr: string) => `${hasText(expr)} AND instr(${expr}, char(0)) = 0`;

const definitions = {
  triggers: `CREATE TABLE IF NOT EXISTS triggers (
    trigger_id TEXT PRIMARY KEY NOT NULL CHECK(length(trigger_id) > 0 AND instr(trigger_id, char(0)) = 0
      AND trigger_id NOT GLOB '*[^a-zA-Z0-9._-]*' AND trigger_id NOT GLOB '*.'
      AND lower(trigger_id || '.') NOT GLOB 'con.*' AND lower(trigger_id || '.') NOT GLOB 'prn.*'
      AND lower(trigger_id || '.') NOT GLOB 'aux.*' AND lower(trigger_id || '.') NOT GLOB 'nul.*'
      AND lower(trigger_id || '.') NOT GLOB 'com[1-9].*' AND lower(trigger_id || '.') NOT GLOB 'lpt[1-9].*'),
    space_id TEXT NOT NULL CHECK(${nonblank("space_id")}),
    principal_id TEXT NOT NULL CHECK(${nonblank("principal_id")}),
    cron TEXT CHECK(cron IS NULL OR (length(cron) BETWEEN 1 AND 256 AND ${nonblank("cron")})),
    run_at INTEGER CHECK(run_at BETWEEN 0 AND 8640000000000000),
    script_gate_command TEXT NOT NULL CHECK(length(script_gate_command) BETWEEN 1 AND 64 AND ${nonblank("script_gate_command")}),
    suggested_goal TEXT NOT NULL CHECK(length(suggested_goal) BETWEEN 1 AND 1024 AND ${nonblank("suggested_goal")}),
    enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
    mode TEXT NOT NULL CHECK(mode IN ('report','inspection')),
    suppress_active_duplicate INTEGER
      CHECK(suppress_active_duplicate IN (0,1)),
    misfire TEXT NOT NULL
      CHECK(misfire IN ('skip','fire_once','catch_up')),
    catch_up_limit INTEGER NOT NULL
      CHECK(catch_up_limit BETWEEN 1 AND 10),
    revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
    next_fire_at INTEGER CHECK(next_fire_at BETWEEN 0 AND 8640000000000000),
    created_at INTEGER NOT NULL CHECK(created_at BETWEEN 0 AND 9007199254740991),
    updated_at INTEGER NOT NULL CHECK(updated_at BETWEEN 0 AND 9007199254740991),
    CHECK((cron IS NULL) <> (run_at IS NULL)),
    CHECK((mode='inspection') =
          (suppress_active_duplicate IS NOT NULL)),
    CHECK(misfire='catch_up' OR catch_up_limit=1),
    CHECK(enabled=1 OR next_fire_at IS NULL),
    CHECK(enabled=0 OR cron IS NULL OR next_fire_at IS NOT NULL),
    CHECK(run_at IS NULL OR next_fire_at IS NULL
          OR next_fire_at=run_at),
    CHECK(updated_at >= created_at)
  ) STRICT`,
  trigger_runs: `CREATE TABLE IF NOT EXISTS trigger_runs (
    wake_id TEXT PRIMARY KEY NOT NULL,
    trigger_id TEXT NOT NULL
      REFERENCES triggers(trigger_id) ON DELETE RESTRICT,
    scheduled_at INTEGER NOT NULL CHECK(scheduled_at BETWEEN 0 AND 8640000000000000),
    trigger_revision INTEGER NOT NULL CHECK(trigger_revision BETWEEN 1 AND 9007199254740991),
    status TEXT NOT NULL CHECK(status IN (
      'ready','running','suppressed',
      'enqueued','failed','cancelled'
    )),
    attempts INTEGER NOT NULL DEFAULT 0
      CHECK(attempts BETWEEN 0 AND 3),
    retry_at INTEGER NOT NULL DEFAULT 0 CHECK(retry_at BETWEEN 0 AND 9007199254740991),
    lease_until INTEGER CHECK(lease_until BETWEEN 0 AND 9007199254740991),
    inbox_seq INTEGER UNIQUE CHECK(inbox_seq BETWEEN 1 AND 9007199254740991)
      REFERENCES ingress_inbox(inbox_seq) ON DELETE RESTRICT,
    error_code TEXT CHECK(error_code IN ('gate_failed','gate_timeout','gate_invalid_output','gate_unavailable',
      'lease_expired','source_conflict','max_attempts')),
    created_at INTEGER NOT NULL CHECK(created_at BETWEEN 0 AND 9007199254740991),
    updated_at INTEGER NOT NULL CHECK(updated_at BETWEEN 0 AND 9007199254740991),
    UNIQUE(trigger_id, scheduled_at),
    CHECK(wake_id='tw-' || trigger_id || '-' || scheduled_at),
    CHECK((status='running')=(lease_until IS NOT NULL)),
    CHECK(status<>'running'
          OR (attempts>0 AND lease_until>updated_at)),
    CHECK(status<>'ready' OR attempts<3),
    CHECK(status NOT IN ('enqueued','suppressed','failed') OR attempts > 0),
    CHECK((status='enqueued')=(inbox_seq IS NOT NULL)),
    CHECK((status='failed')=(error_code IS NOT NULL)),
    CHECK(updated_at >= created_at)
  ) STRICT`,
  idx_trigger_due: `CREATE INDEX IF NOT EXISTS idx_trigger_due
    ON triggers(space_id, next_fire_at, trigger_id)
    WHERE enabled=1 AND next_fire_at IS NOT NULL`,
  idx_trigger_owner: `CREATE INDEX IF NOT EXISTS idx_trigger_owner
    ON triggers(space_id, principal_id, trigger_id)`,
  idx_trigger_ready: `CREATE INDEX IF NOT EXISTS idx_trigger_ready
    ON trigger_runs(retry_at, scheduled_at, trigger_id)
    WHERE status='ready'`,
  idx_trigger_lease: `CREATE INDEX IF NOT EXISTS idx_trigger_lease
    ON trigger_runs(lease_until, wake_id)
    WHERE status='running'`,
  idx_trigger_running: `CREATE UNIQUE INDEX IF NOT EXISTS idx_trigger_running
    ON trigger_runs(trigger_id)
    WHERE status='running'`,
};

export function installTriggerSchema(db: DatabaseSync): void {
  for (const sql of Object.values(definitions)) db.exec(sql);
}

export function verifyTriggerSchema(db: DatabaseSync): void {
  const definition = db.prepare("SELECT sql FROM main.sqlite_master WHERE name = ? AND type IN ('table','index')");
  for (const [name, sql] of Object.entries(definitions)) {
    const actual = definition.get(name)?.sql;
    // SQLite removes IF NOT EXISTS from persisted definitions.
    const expected = sql.replace(" IF NOT EXISTS", "");
    if (typeof actual !== "string" || JSON.stringify(tokenizeSql(actual)) !== JSON.stringify(tokenizeSql(expected))) {
      throw new Error(`Missing or incompatible trigger schema for ${name}`);
    }
  }
}
