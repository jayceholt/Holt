import type { DatabaseSync } from "node:sqlite";
import { tokenizeSql } from "./sql-tokens.js";

export const FEISHU_SCHEMA_VERSION = 9;
export const FEISHU_SCHEMA_NAME = "feishu_bot_v1";

const definitions = {
  feishu_dedup_events: `CREATE TABLE IF NOT EXISTS feishu_dedup_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    scope TEXT NOT NULL,
    event_key TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('webhook','sse','outbound')),
    body_hash TEXT NOT NULL CHECK(length(body_hash) = 64 AND body_hash NOT GLOB '*[^0-9a-f]*'),
    payload_json TEXT CHECK(payload_json IS NULL OR json_valid(payload_json)),
    state TEXT NOT NULL CHECK(state IN ('pending','leased','done','dead')),
    attempts INTEGER NOT NULL CHECK(attempts >= 0),
    ready_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    UNIQUE(scope, event_key)
  ) STRICT`,
  feishu_thread_bindings: `CREATE TABLE IF NOT EXISTS feishu_thread_bindings (
    scope TEXT NOT NULL,
    message_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    thread_id TEXT,
    root_message_id TEXT NOT NULL,
    conversation_key TEXT NOT NULL,
    inbox_seq INTEGER NOT NULL,
    turn_id TEXT NOT NULL,
    card_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(scope, message_id),
    UNIQUE(scope, inbox_seq),
    UNIQUE(scope, turn_id),
    FOREIGN KEY(inbox_seq) REFERENCES ingress_inbox(inbox_seq)
  ) STRICT`,
  feishu_card_bindings: `CREATE TABLE IF NOT EXISTS feishu_card_bindings (
    scope TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('turn','approval','choice','report')),
    ref_id TEXT NOT NULL,
    origin_message_id TEXT NOT NULL,
    open_message_id TEXT,
    revision INTEGER NOT NULL CHECK(revision >= 1),
    state TEXT NOT NULL CHECK(state IN ('sending','active','resolved','expired','stale')),
    actions_json TEXT NOT NULL CHECK(json_valid(actions_json)),
    expires_at INTEGER,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(scope, kind, ref_id),
    UNIQUE(scope, open_message_id),
    FOREIGN KEY(scope, origin_message_id) REFERENCES feishu_thread_bindings(scope, message_id)
  ) STRICT`,
  feishu_stream_cursors: `CREATE TABLE IF NOT EXISTS feishu_stream_cursors (
    scope TEXT NOT NULL PRIMARY KEY,
    last_event_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT`,
  idx_feishu_ready: `CREATE INDEX IF NOT EXISTS idx_feishu_ready ON feishu_dedup_events(state, ready_at, seq)`,
  idx_feishu_expiry: `CREATE INDEX IF NOT EXISTS idx_feishu_expiry ON feishu_dedup_events(expires_at) WHERE state = 'done'`,
  idx_feishu_thread: `CREATE INDEX IF NOT EXISTS idx_feishu_thread ON feishu_thread_bindings(scope, chat_id, thread_id)`,
  idx_feishu_card_route: `CREATE INDEX IF NOT EXISTS idx_feishu_card_route
    ON feishu_thread_bindings(scope, card_id, updated_at DESC) WHERE card_id IS NOT NULL`,
  idx_feishu_action_expiry: `CREATE INDEX IF NOT EXISTS idx_feishu_action_expiry ON feishu_card_bindings(state, expires_at)`,
};

export function installFeishuSchema(db: DatabaseSync): void {
  for (const sql of Object.values(definitions)) db.exec(sql);
}

export function verifyFeishuSchema(db: DatabaseSync): void {
  const definition = db.prepare("SELECT sql FROM main.sqlite_master WHERE name = ? AND type IN ('table','index')");
  for (const [name, sql] of Object.entries(definitions)) {
    const actual = definition.get(name)?.sql;
    // SQLite removes IF NOT EXISTS from persisted definitions.
    const expected = sql.replace(" IF NOT EXISTS", "");
    if (typeof actual !== "string" || JSON.stringify(tokenizeSql(actual)) !== JSON.stringify(tokenizeSql(expected))) {
      throw new Error(`Missing or incompatible feishu schema for ${name}`);
    }
  }
}
