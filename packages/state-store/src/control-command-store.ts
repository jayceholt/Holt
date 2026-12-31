import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { canonicalJson, integer, nonblank, object } from "./control-json.js";
import { parseJson } from "./sqlite.js";
import { inImmediateTx, registerDbOwner, requireTransaction, runSync } from "./transaction.js";

export class IdempotencyConflictError extends Error {
  override name = "IdempotencyConflictError";
  constructor(readonly actorId: string, readonly requestKey: string,
    readonly expectedHash: string, readonly actualHash: string) {
    super("Command request key already used for a different request");
  }
}

export function computeCommandRequestHash({ method, canonicalPath, normalizedBody }: {
  method: string; canonicalPath: string; normalizedBody: unknown;
}): string {
  nonblank(method);
  nonblank(canonicalPath);
  return createHash("sha256").update(canonicalJson({ method, canonicalPath, normalizedBody })).digest("hex");
}

export interface ControlCommandInput<T extends object> {
  actorId: string;
  requestKey: string;
  requestHash: string;
  now: number;
  apply: () => T;
}

export interface ControlCommandExecution<T extends object> {
  replayed: boolean;
  response: T;
}

export class SqliteControlCommandStore {
  constructor(private readonly db: DatabaseSync) {
    registerDbOwner(this, db);
  }

  execute<T extends object>(input: ControlCommandInput<T>): ControlCommandExecution<T> {
    return inImmediateTx(this.db, () => this.executeInTx(input));
  }

  executeInTx<T extends object>(input: ControlCommandInput<T>): ControlCommandExecution<T> {
    requireTransaction(this.db);
    const { actorId, requestKey, requestHash, now, apply } = input;
    nonblank(actorId);
    nonblank(requestKey);
    integer(now);
    if ([...actorId].length > 256 || [...requestKey].length > 128 ||
        typeof requestHash !== "string" || !/^[0-9a-f]{64}$/.test(requestHash)) {
      throw new TypeError("Invalid command identity");
    }
    const saved = this.db.prepare(`SELECT request_hash, response_json, instr(response_json, char(0)) AS nul
      FROM control_command_replays WHERE actor_id = ? AND request_key = ?`).get(actorId, requestKey);
    if (saved) {
      if (typeof saved.request_hash !== "string" || saved.nul !== 0) throw new Error("Invalid command replay");
      if (saved.request_hash !== requestHash) {
        throw new IdempotencyConflictError(actorId, requestKey, saved.request_hash, requestHash);
      }
      const response = parseJson(saved.response_json, "response_json");
      object(response);
      canonicalJson(response);
      return { replayed: true, response: response as T };
    }
    const response = runSync(apply);
    object(response);
    const json = canonicalJson(response);
    this.db.prepare(`INSERT INTO control_command_replays
      (actor_id, request_key, request_hash, response_json, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(actorId, requestKey, requestHash, json, now);
    return { replayed: false, response };
  }
}
