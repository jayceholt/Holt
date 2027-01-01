import { FeishuBindings } from "./feishu-bindings.js";
import type { DatabaseSync } from "node:sqlite";
import { integer, nonblank } from "./control-json.js";
import { parseJson, sqliteText } from "./sqlite.js";
import { inImmediateTx, registerDbOwner } from "./transaction.js";

const kinds = ["webhook", "sse", "outbound"] as const;
export type FeishuEventKind = typeof kinds[number];
export type FeishuJobState = "pending" | "leased" | "done" | "dead";
export type AcceptFeishuEventResult = "inserted" | "duplicate" | "conflict";

export interface AcceptFeishuEventInput {
  readonly scope: string;
  readonly eventKey: string;
  readonly kind: FeishuEventKind;
  readonly bodyHash: string;
  readonly payloadJson: string;
  readonly now: number;
  readonly readyAt?: number;
}

export interface AcceptStreamEventInput extends Omit<AcceptFeishuEventInput, "kind" | "eventKey"> {
  readonly eventId: string;
}

export interface FeishuJob extends Omit<AcceptFeishuEventInput, "now"> {
  readonly seq: number;
  readonly state: "leased";
  readonly claimNo: number;
  readonly readyAt: number;
  readonly createdAt: number;
}

function deadline(now: number, duration: number): number {
  integer(now);
  integer(duration);
  integer(now + duration);
  return now + duration;
}

export class SqliteFeishuBotStore extends FeishuBindings {
  constructor(db: DatabaseSync) {
    super(db);
    registerDbOwner(this, db);
  }

  // Keep the insert and hash lookup together even when pruning runs on another connection.
  private acceptAtomically(run: () => AcceptFeishuEventResult): AcceptFeishuEventResult {
    this.db.exec("SAVEPOINT feishu_accept");
    try {
      const result = run();
      if (result === "conflict") this.db.exec("ROLLBACK TO feishu_accept");
      this.db.exec("RELEASE feishu_accept");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK TO feishu_accept; RELEASE feishu_accept");
      throw error;
    }
  }

  acceptEvent(input: AcceptFeishuEventInput): AcceptFeishuEventResult {
    const { scope, eventKey, kind, bodyHash, payloadJson, now, readyAt = now } = input;
    nonblank(scope);
    nonblank(eventKey);
    integer(now);
    integer(readyAt);
    if (!kinds.includes(kind)) throw new TypeError("Invalid Feishu event kind");
    if (typeof bodyHash !== "string" || !/^[0-9a-f]{64}$/.test(bodyHash)) throw new TypeError("Invalid body hash");
    parseJson(sqliteText(payloadJson), "payload_json");
    return this.acceptAtomically(() => {
      const result = this.db.prepare(`INSERT INTO feishu_dedup_events
        (scope,event_key,kind,body_hash,payload_json,state,attempts,ready_at,created_at)
        VALUES (?,?,?,?,?,'pending',0,?,?) ON CONFLICT(scope,event_key) DO NOTHING`)
        .run(scope, eventKey, kind, bodyHash, payloadJson, readyAt, now);
      if (result.changes === 1) return "inserted";
      const row = this.db.prepare("SELECT body_hash FROM feishu_dedup_events WHERE scope=? AND event_key=?")
        .get(scope, eventKey);
      return row?.body_hash === bodyHash ? "duplicate" : "conflict";
    });
  }

  claimBatch(now: number, limit: number, leaseMs: number): readonly FeishuJob[] {
    integer(limit);
    integer(leaseMs, 1);
    const until = deadline(now, leaseMs);
    return inImmediateTx(this.db, () => {
      const jobs = this.db.prepare(`UPDATE feishu_dedup_events
        SET state='leased', attempts=attempts+1, ready_at=?
        WHERE seq IN (SELECT seq FROM feishu_dedup_events
          WHERE state IN ('pending','leased') AND ready_at <= ? ORDER BY seq LIMIT ?)
        RETURNING seq, scope, event_key AS eventKey, kind, body_hash AS bodyHash, payload_json AS payloadJson,
          attempts AS claimNo, created_at AS createdAt`).all(until, now, limit);
      // RETURNING does not guarantee the selection order.
      return jobs.map(row => {
        if (typeof row.payloadJson !== "string") throw new Error("Missing Feishu job payload");
        integer(row.seq, 1);
        integer(row.claimNo, 1);
        integer(row.createdAt);
        return {
          seq: row.seq, scope: String(row.scope), eventKey: String(row.eventKey), kind: row.kind as FeishuEventKind,
          bodyHash: String(row.bodyHash), payloadJson: row.payloadJson, state: "leased" as const,
          claimNo: row.claimNo, readyAt: until, createdAt: row.createdAt,
        };
      }).sort((a, b) => a.seq - b.seq);
    });
  }

  private finish(seq: number, claimNo: number, assignment: string, ...values: number[]): boolean {
    integer(seq, 1);
    integer(claimNo, 1);
    return this.db.prepare(`UPDATE feishu_dedup_events SET ${assignment}
      WHERE seq=? AND state='leased' AND attempts=?`).run(...values, seq, claimNo).changes === 1;
  }

  complete(seq: number, claimNo: number, now: number, ttlMs = 7 * 86_400_000): boolean {
    return this.finish(seq, claimNo, "state='done', payload_json=NULL, expires_at=?", deadline(now, ttlMs));
  }

  retry(seq: number, claimNo: number, readyAt: number): boolean {
    integer(readyAt);
    return this.finish(seq, claimNo, "state='pending', ready_at=?", readyAt);
  }

  deadLetter(seq: number, claimNo: number): boolean {
    return this.finish(seq, claimNo, "state='dead'");
  }

  pruneCompleted(now: number, limit: number): number {
    integer(now);
    integer(limit);
    return Number(this.db.prepare(`DELETE FROM feishu_dedup_events WHERE seq IN (
      SELECT seq FROM feishu_dedup_events WHERE state='done' AND expires_at IS NOT NULL
        AND expires_at <= ? ORDER BY seq LIMIT ?)`).run(now, limit).changes);
  }

  getCursor(scope: string): string | undefined {
    nonblank(scope);
    return this.db.prepare("SELECT last_event_id FROM feishu_stream_cursors WHERE scope=?")
      .get(scope)?.last_event_id as string | undefined;
  }

  acceptStreamEventInTx(input: AcceptStreamEventInput): AcceptFeishuEventResult {
    const { eventId, scope, now } = input;
    nonblank(eventId);
    return this.acceptAtomically(() => {
      const result = this.acceptEvent({ ...input, scope, now, kind: "sse", eventKey: `sse:${eventId}` });
      if (result !== "conflict") {
        this.db.prepare(`INSERT INTO feishu_stream_cursors(scope,last_event_id,updated_at) VALUES (?,?,?)
          ON CONFLICT(scope) DO UPDATE SET last_event_id=excluded.last_event_id, updated_at=excluded.updated_at`)
          .run(scope, eventId, now);
      }
      return result;
    });
  }
}
