import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { validateWakePolicy, type TriggerRecord, type TriggerStorePort } from "@holt/contracts";
import type { SqliteIngressInboxStore } from "./ingress-inbox-store.js";
import { getDbOwner, registerDbOwner, requireTransaction } from "./transaction.js";
import { sqliteText } from "./sqlite.js";
import { checkMillis, checkPositive, TriggerRuns } from "./trigger-runs.js";

type Row = Record<string, SQLOutputValue>;

function policy(row: Row) {
  const scope = {
    spaceId: row.space_id, principalId: row.principal_id,
    channel: "cli", conversationKey: `trigger:${row.trigger_id}`,
  };
  const result = validateWakePolicy({
    mode: row.mode, scope,
    ...(row.mode === "inspection" ? { suppressActiveDuplicate: row.suppress_active_duplicate === 1 } : {}),
  });
  if (!result.ok) throw new Error("Invalid stored wake policy");
  return result.value;
}

function record(row: Row): TriggerRecord {
  return {
    triggerId: row.trigger_id as string,
    ...(row.cron === null ? { runAt: row.run_at as number } : { cron: row.cron as string }),
    scriptGateCommand: row.script_gate_command as string, suggestedGoal: row.suggested_goal as string,
    enabled: row.enabled === 1, policy: policy(row), misfire: row.misfire as TriggerRecord["misfire"],
    catchUpLimit: row.catch_up_limit as number, revision: row.revision as number,
    nextFireAt: row.next_fire_at as number | null,
    createdAt: row.created_at as number, updatedAt: row.updated_at as number,
  };
}

function configuration(r: TriggerRecord) {
  return [
    r.cron === undefined ? null : sqliteText(r.cron), r.runAt ?? null,
    sqliteText(r.scriptGateCommand), sqliteText(r.suggestedGoal), Number(r.enabled),
    r.policy.mode, r.policy.mode === "inspection" ? Number(r.policy.suppressActiveDuplicate) : null,
    r.misfire, r.catchUpLimit, r.revision, r.nextFireAt, r.updatedAt,
  ];
}

export class SqliteTriggerStore extends TriggerRuns implements TriggerStorePort {
  constructor(db: DatabaseSync, inbox: SqliteIngressInboxStore) {
    super(db, inbox);
    if (getDbOwner(inbox) !== db) throw new Error("Trigger store and inbox must share a database connection");
    registerDbOwner(this, db);
  }

  get(id: string) {
    const row = this.db.prepare("SELECT * FROM triggers WHERE trigger_id=?").get(sqliteText(id));
    return row && record(row);
  }

  getEnabledPolicy(triggerId: string) {
    const row = this.db.prepare("SELECT * FROM triggers WHERE trigger_id=? AND enabled=1").get(sqliteText(triggerId));
    return row && policy(row);
  }

  list(spaceId: string, principalId: string, after: string | undefined, limit: number) {
    checkPositive(limit);
    return this.db.prepare(`SELECT * FROM triggers WHERE space_id=? AND principal_id=? AND trigger_id>?
      ORDER BY trigger_id LIMIT ?`)
      .all(sqliteText(spaceId), sqliteText(principalId), sqliteText(after === undefined ? "" : after), limit).map(record);
  }

  listDue(spaceId: string, now: number, limit: number) {
    checkMillis(now);
    checkPositive(limit);
    return this.db.prepare(`SELECT * FROM triggers WHERE space_id=? AND enabled=1 AND next_fire_at<=?
      ORDER BY next_fire_at, trigger_id LIMIT ?`).all(sqliteText(spaceId), now, limit).map(record);
  }

  createInTx(r: TriggerRecord): void {
    requireTransaction(this.db);
    this.db.prepare(`INSERT INTO triggers(trigger_id,space_id,principal_id,created_at,
      cron,run_at,script_gate_command,suggested_goal,enabled,mode,suppress_active_duplicate,
      misfire,catch_up_limit,revision,next_fire_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(sqliteText(r.triggerId), sqliteText(r.policy.scope.spaceId), sqliteText(r.policy.scope.principalId),
        r.createdAt, ...configuration(r));
  }

  replaceInTx(r: TriggerRecord, expectedRevision: number): boolean {
    requireTransaction(this.db);
    checkPositive(expectedRevision);
    checkPositive(r.revision);
    if (r.revision !== expectedRevision + 1) throw new RangeError("Revision must advance by one");
    checkMillis(r.updatedAt);
    const triggerId = sqliteText(r.triggerId);
    const updated = this.db.prepare(`UPDATE triggers SET cron=?,run_at=?,script_gate_command=?,suggested_goal=?,
      enabled=?,mode=?,suppress_active_duplicate=?,misfire=?,catch_up_limit=?,revision=?,next_fire_at=?,updated_at=max(updated_at,created_at,?)
      WHERE trigger_id=? AND revision=?`).run(...configuration(r), triggerId, expectedRevision);
    if (!updated.changes) return false;
    this.db.prepare(`UPDATE trigger_runs SET status='cancelled', lease_until=NULL, updated_at=max(updated_at,created_at,?)
      WHERE trigger_id=? AND status IN ('ready','running')`)
      .run(r.updatedAt, triggerId);
    return true;
  }
}
