import type { DatabaseSync } from "node:sqlite";
import { tokenizeSql } from "./sql-tokens.js";

export const CONTROL_SCHEMA_VERSION = 8;
export const CONTROL_SCHEMA_NAME = "control_plane_v1";

const definitions = {
  control_turn_results: `CREATE TABLE IF NOT EXISTS control_turn_results (
    inbox_seq INTEGER PRIMARY KEY REFERENCES ingress_inbox(inbox_seq),
    claim_no INTEGER NOT NULL CHECK(claim_no BETWEEN 1 AND 9007199254740991),
    revision INTEGER NOT NULL DEFAULT 1 CHECK(revision IN (1, 2)),
    result_json TEXT NOT NULL CHECK(instr(result_json, char(0)) = 0 AND json_valid(result_json)
      AND json_type(result_json) = 'object' AND coalesce(json_extract(result_json, '$.kind') IN ('quick', 'posted', 'choose', 'failed'), 0)),
    created_at INTEGER NOT NULL CHECK(created_at BETWEEN 0 AND 9007199254740991),
    updated_at INTEGER NOT NULL CHECK(updated_at BETWEEN created_at AND 9007199254740991)
  ) STRICT`,
  idx_control_choice_id: `CREATE UNIQUE INDEX IF NOT EXISTS idx_control_choice_id
    ON control_turn_results(json_extract(result_json, '$.choiceId')) WHERE json_extract(result_json, '$.kind') = 'choose'`,
  idx_control_choice_expiry: `CREATE INDEX IF NOT EXISTS idx_control_choice_expiry
    ON control_turn_results(json_extract(result_json, '$.expiresAt')) WHERE json_extract(result_json, '$.kind') = 'choose'`,
  idx_control_recent: `CREATE INDEX IF NOT EXISTS idx_control_recent ON control_turn_results(updated_at DESC, inbox_seq DESC)`,
  control_command_replays: `CREATE TABLE IF NOT EXISTS control_command_replays (
    actor_id TEXT NOT NULL CHECK(length(actor_id) BETWEEN 1 AND 256),
    request_key TEXT NOT NULL CHECK(length(request_key) BETWEEN 1 AND 128),
    request_hash TEXT NOT NULL CHECK(length(request_hash) = 64 AND request_hash NOT GLOB '*[^0-9a-f]*'),
    response_json TEXT NOT NULL CHECK(json_valid(response_json) AND json_type(response_json) = 'object'),
    created_at INTEGER NOT NULL CHECK(created_at BETWEEN 0 AND 9007199254740991),
    PRIMARY KEY(actor_id, request_key)
  ) STRICT`,
  idx_control_replay_created: `CREATE INDEX IF NOT EXISTS idx_control_replay_created ON control_command_replays(created_at)`,
  control_stream_clock: `CREATE TABLE IF NOT EXISTS control_stream_clock (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    epoch INTEGER NOT NULL CHECK(epoch BETWEEN 0 AND 9007199254740991)
  ) STRICT`,
};

export function installControlSchema(db: DatabaseSync): void {
  for (const sql of Object.values(definitions)) db.exec(sql);
  db.exec("INSERT INTO control_stream_clock(singleton, epoch) VALUES (1, 0) ON CONFLICT(singleton) DO NOTHING");
}

export function verifyControlSchema(db: DatabaseSync): void {
  const definition = db.prepare("SELECT sql FROM main.sqlite_master WHERE name = ? AND type IN ('table','index')");
  for (const [name, sql] of Object.entries(definitions)) {
    const actual = definition.get(name)?.sql;
    // SQLite removes IF NOT EXISTS from persisted definitions.
    const expected = sql.replace(" IF NOT EXISTS", "");
    if (typeof actual !== "string" || JSON.stringify(tokenizeSql(actual)) !== JSON.stringify(tokenizeSql(expected))) {
      throw new Error(`Missing or incompatible control schema for ${name}`);
    }
  }
}
