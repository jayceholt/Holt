import type { DatabaseSync } from "node:sqlite";
import {
  validateMailboxEnqueueInput,
  type MailboxDirection,
  type MailboxEnqueueInput,
  type MailboxEvent,
  type MailboxStore,
} from "@holt/contracts";
import { checkTimestamp, parseJson, selectColumns, sqliteText } from "./sqlite.js";

const columns = selectColumns("mailbox_events");

function toEvent(row: Record<string, unknown>): MailboxEvent {
  const validation = validateMailboxEnqueueInput({
    eventId: row.event_id,
    direction: row.direction,
    taskId: row.task_id,
    nodeId: row.node_id,
    payload: parseJson(row.payload_json, "mailbox_events.payload_json"),
    createdAt: row.created_at,
  });
  if (row.has_null_byte || !validation.ok || (row.consumed !== 0 && row.consumed !== 1)) {
    throw new Error("Invalid mailbox_events row");
  }
  checkTimestamp(validation.value.createdAt);
  return { ...validation.value, consumed: row.consumed === 1 };
}

export class SqliteMailboxStore implements MailboxStore {
  constructor(private readonly db: DatabaseSync) {}

  enqueue(event: MailboxEnqueueInput): MailboxEvent {
    const validation = validateMailboxEnqueueInput(event);
    if (!validation.ok) {
      throw new Error(`Invalid MailboxEnqueueInput: ${validation.errors.join("; ")}`);
    }

    const input = validation.value;
    checkTimestamp(input.createdAt);
    const payloadJson = JSON.stringify(input.payload);
    this.db.prepare(`
      INSERT INTO mailbox_events
        (event_id, direction, task_id, node_id, payload_json, consumed, created_at)
      VALUES (?, ?, ?, ?, ?, 0, ?)
    `).run(input.eventId, input.direction, input.taskId, input.nodeId, payloadJson, input.createdAt);

    return {
      eventId: input.eventId,
      direction: input.direction,
      taskId: input.taskId,
      nodeId: input.nodeId,
      payload: JSON.parse(payloadJson) as Record<string, unknown>,
      consumed: false,
      createdAt: input.createdAt,
    };
  }

  get(eventId: string): MailboxEvent | undefined {
    const row = this.db.prepare(`SELECT ${columns} FROM mailbox_events WHERE event_id = ?`)
      .get(sqliteText(eventId));
    return row && toEvent(row);
  }

  listPending(direction?: MailboxDirection, limit?: number): MailboxEvent[] {
    if (direction !== undefined && direction !== "inbound" && direction !== "outbound") {
      throw new RangeError("direction must be 'inbound' or 'outbound'");
    }
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit <= 0)) {
      throw new RangeError("limit must be a positive safe integer");
    }

    let sql = `SELECT ${columns} FROM mailbox_events WHERE consumed = 0`;
    const params: (string | number)[] = [];
    if (direction !== undefined) {
      sql += " AND direction = ?";
      params.push(direction);
    }
    sql += " ORDER BY created_at ASC, event_id ASC";
    if (limit !== undefined) {
      sql += " LIMIT ?";
      params.push(limit);
    }
    return this.db.prepare(sql).all(...params).map(toEvent);
  }

  ack(eventId: string): boolean {
    const result = this.db.prepare(
      `UPDATE mailbox_events SET consumed = 1 WHERE event_id = ? AND consumed = 0
        AND NOT (direction = 'inbound' AND event_id GLOB 'wr1.*')
        AND json_extract(payload_json,'$.kind') IS NOT 'worker.receipt'
        AND NOT EXISTS (SELECT 1 FROM main.worker_receipts r WHERE r.event_id = mailbox_events.event_id)`,
    ).run(sqliteText(eventId));
    return Number(result.changes) > 0;
  }
}
