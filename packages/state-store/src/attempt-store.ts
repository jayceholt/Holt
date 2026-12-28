import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  validateCoordinatorCommand, validateFencedAttemptReceipt, type ArtifactUri, type AttemptId,
  type AttemptStatus, type CoordinatorCommand, type CoordinatorResult, type FencedAttemptReceipt,
  type IngressFence, type MailboxEnqueueInput, type NodeId, type RunFence, type SessionId,
  type TaskId, type TimestampMs, type WorkerEngine,
} from "@holt/contracts";
import { getDbOwner, inImmediateTx as immediate, registerDbOwner } from "./transaction.js";
import { parseJson } from "./sqlite.js";

export type CoordinatorCommandErrorCode = "invalid_command" | "idempotency_conflict" | "stale_ingress_claim"
  | "card_not_found" | "card_terminal" | "attempt_mismatch" | "unknown_external_action" | "stale_receipt";

export class CoordinatorCommandError extends Error {
  readonly isBusinessRejection: boolean;

  constructor(readonly code: CoordinatorCommandErrorCode, message: string) {
    super(message);
    this.name = "CoordinatorCommandError";
    this.isBusinessRejection = ["invalid_command", "card_not_found", "card_terminal", "attempt_mismatch",
      "stale_receipt"].includes(code);
  }
}

export function computeCommandRequestHash(command: CoordinatorCommand): string {
  const checked = validateCoordinatorCommand(command);
  if (!checked.ok) throw new CoordinatorCommandError("invalid_command", checked.errors.join(", "));
  // Exclude transient Ingress claim fencing (attempts increments on retry) from the business hash.
  const { ingressFence: _ignored, ...stable } = checked.value;
  const json = JSON.stringify(stable, (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  return createHash("sha256").update(json).digest("hex");
}

export interface CoordinatorCardInboxTx {
  appendOnce(input: {
    readonly taskId: TaskId;
    readonly sourceEventId: string;
    readonly guidance: string;
    readonly interruptCurrentTool: boolean;
    readonly createdAt: TimestampMs;
  }): {
    readonly cardSeq: number;
    readonly deduplicated: boolean;
  };
  revokeClaims(fence: RunFence): void;
  canSettle(fence: RunFence, turnNo: number, appliedThrough: number): boolean;
  hasPending(taskId: TaskId): boolean;
}

export function checkInboxOwner(db: DatabaseSync, inbox: CoordinatorCardInboxTx): void {
  if (getDbOwner(inbox) !== db) {
    throw new Error("Card inbox must be registered on the coordinator SQLite connection");
  }
}

export class SqliteCoordinatorCardInboxTx implements CoordinatorCardInboxTx {
  constructor(private readonly db: DatabaseSync) {
    registerDbOwner(this, db);
  }

  appendOnce(input: Parameters<CoordinatorCardInboxTx["appendOnce"]>[0]): ReturnType<CoordinatorCardInboxTx["appendOnce"]> {
    if (!this.db.isTransaction) return immediate(this.db, () => this.appendOnce(input));
    const { taskId, sourceEventId, guidance, interruptCurrentTool, createdAt } = input;
    const ingress = this.db.prepare("SELECT inbox_seq FROM ingress_inbox WHERE source_event_id=?").get(sourceEventId);
    const seq = ingress?.inbox_seq ?? this.db.prepare(`INSERT INTO ingress_inbox
      (source_event_id,lane_key,priority,category,payload_json,status,created_at,updated_at)
      VALUES (?,?,'normal','prompt',?,'done',?,?)`).run(sourceEventId, "card:" + taskId,
        JSON.stringify({ guidance, interruptCurrentTool }), createdAt, createdAt).lastInsertRowid;
    const root = this.db.prepare(`SELECT card_seq FROM card_inbox
      WHERE ingress_seq=? AND card_id=? AND parent_seq IS NULL`).get(seq, taskId);
    if (root) return { cardSeq: root.card_seq as number, deduplicated: true };
    const row = this.db.prepare(`INSERT INTO card_inbox
      (ingress_seq,card_id,parent_seq,mode,guidance,status,created_at,updated_at)
      VALUES (?,?,NULL,'direct',?,'queued',?,?)`).run(seq, taskId, guidance, createdAt, createdAt);
    return { cardSeq: Number(row.lastInsertRowid), deduplicated: false };
  }

  revokeClaims(fence: RunFence): void {
    // Re-queue unstarted claims so replacement attempts can process them.
    this.db.prepare(`UPDATE card_inbox SET status='queued',attempt_id=NULL,claim_epoch=0,lease_until=NULL,
      updated_at=max(updated_at,(SELECT updated_at FROM task_attempt_schedules WHERE attempt_id=?))
      WHERE card_id=? AND attempt_id=? AND status='claimed' AND applying_at IS NULL`)
      .run(fence.attemptId, fence.taskId, fence.attemptId);
    // Mark already-applying claims on the retired attempt as abandoned (never re-queued, never stranding replacement).
    this.db.prepare(`UPDATE card_inbox SET status='withdrawn',withdraw_reason='abandoned',
      lease_until=NULL,applying_at=NULL,
      updated_at=max(updated_at,(SELECT updated_at FROM task_attempt_schedules WHERE attempt_id=?))
      WHERE card_id=? AND attempt_id=? AND status='claimed' AND applying_at IS NOT NULL`)
      .run(fence.attemptId, fence.taskId, fence.attemptId);
  }

  canSettle(fence: RunFence, _turnNo: number, appliedThrough: number): boolean {
    return !this.hasPending(fence.taskId) && !this.db.prepare(`SELECT 1 FROM card_inbox
      WHERE card_id=? AND status='acted' AND card_seq>? LIMIT 1`).get(fence.taskId, appliedThrough);
  }

  hasPending(taskId: TaskId): boolean {
    return !!this.db.prepare(`SELECT 1 FROM card_inbox WHERE card_id=? AND status IN ('queued','claimed') LIMIT 1`)
      .get(taskId);
  }
}

export interface AttemptArtifactView {
  readonly attemptId: AttemptId;
  readonly attemptNo: number;
  readonly status: AttemptStatus;
  readonly artifactRefs: readonly ArtifactUri[];
  readonly superseded: boolean;
  readonly isCurrent: boolean;
}

export type CompletionReceiptResult =
  | { readonly kind: "settled"; readonly taskId: TaskId; readonly attemptId: AttemptId; readonly revision: number }
  | { readonly kind: "continue_card_inbox" }
  | { readonly kind: "rejected"; readonly reason: string };

export class SqliteAttemptStore {
  constructor(private readonly db: DatabaseSync) {
    registerDbOwner(this, db);
  }

  assertIngressClaim(fence: IngressFence): void {
    if (!this.db.prepare(`SELECT 1 FROM ingress_inbox WHERE inbox_seq=? AND source_event_id=?
      AND status='processing' AND attempts=?`).get(fence.inboxSeq, fence.sourceEventId, fence.expectedAttempts)) {
      throw new CoordinatorCommandError("stale_ingress_claim", "Ingress claim is no longer current");
    }
  }

  lookupIdempotentResult(sourceEventId: string, requestHash: string): CoordinatorResult | undefined {
    const row = this.db.prepare("SELECT * FROM task_command_results WHERE source_event_id=?").get(sourceEventId);
    if (!row) return;
    if (row.request_hash !== requestHash) {
      throw new CoordinatorCommandError("idempotency_conflict", "Source event already used for another command");
    }
    return { taskId: row.task_id as TaskId, attemptId: row.attempt_id as AttemptId,
      revision: row.revision as number, deduplicated: true };
  }

  recordCommandResult(input: Omit<CoordinatorResult, "deduplicated"> & {
    sourceEventId: string; requestHash: string; createdAt: TimestampMs;
  }): void {
    this.db.prepare(`INSERT INTO task_command_results
      (source_event_id,request_hash,task_id,attempt_id,revision,created_at) VALUES (?,?,?,?,?,?)`)
      .run(input.sourceEventId, input.requestHash, input.taskId, input.attemptId, input.revision, input.createdAt);
  }

  enqueueMailboxOnce(event: MailboxEnqueueInput): void {
    this.db.prepare(`INSERT OR IGNORE INTO mailbox_events
      (event_id,direction,task_id,node_id,payload_json,consumed,created_at) VALUES (?,?,?,?,?,0,?)`)
      .run(event.eventId, event.direction, event.taskId, event.nodeId, JSON.stringify(event.payload), event.createdAt);
  }

  emitStop(fence: RunFence, createdAt: TimestampMs): void {
    this.enqueueMailboxOnce({ eventId: JSON.stringify(["attempt.stop", fence.attemptId, fence.runEpoch]),
      direction: "outbound", taskId: fence.taskId, nodeId: fence.nodeId, payload: { kind: "attempt.stop", fence }, createdAt });
  }

  emitTaskUpdated(taskId: TaskId, createdAt: TimestampMs): void {
    const row = this.db.prepare(`SELECT l.node_id,l.status,l.engine,l.session_id,l.summary,l.artifact_refs_json,
      c.revision,s.current_attempt_id,q.queue_position,q.priority
      FROM task_ledger l JOIN task_cards c ON c.card_id=l.task_id JOIN task_card_schedules s ON s.task_id=l.task_id
      LEFT JOIN task_queue q ON q.attempt_id=s.current_attempt_id WHERE l.task_id=?`).get(taskId)!;
    this.enqueueMailboxOnce({ eventId: JSON.stringify(["task.updated", taskId, row.revision]),
      direction: "outbound", taskId, nodeId: row.node_id as NodeId, createdAt,
      payload: { kind: "task.updated", type: "task.updated", sessionId: row.session_id, timestamp: createdAt,
        summary: row.summary ?? "", artifactRefs: parseJson(row.artifact_refs_json, "artifact_refs_json"),
        taskId, status: row.status, engine: row.engine, nodeId: row.node_id,
        attemptId: row.current_attempt_id, revision: row.revision, queuePosition: row.queue_position,
        queuePriority: row.priority === null ? undefined : row.priority === 1 ? "approval_resume" : "normal" } });
  }

  bumpRevision(taskId: TaskId): number {
    return this.db.prepare("UPDATE task_cards SET revision=revision+1 WHERE card_id=? RETURNING revision")
      .get(taskId)!.revision as number;
  }

  recomputeQueuePositions(nowMs: TimestampMs, queueAgingMs: number, skipRevisionBumpTaskIds?: ReadonlySet<TaskId>):
    readonly { taskId: TaskId; attemptId: AttemptId; queuePosition: number }[] {
    const changed = this.db.prepare(`WITH ranked AS MATERIALIZED (
      SELECT ticket, row_number() OVER (ORDER BY
        CASE WHEN ? - enqueued_at >= ? THEN 1 ELSE priority END DESC, ticket ASC) AS pos FROM task_queue
    ) UPDATE task_queue SET queue_position = ranked.pos FROM ranked
      WHERE task_queue.ticket = ranked.ticket AND task_queue.queue_position IS NOT ranked.pos
      RETURNING attempt_id, queue_position`).all(nowMs, queueAgingMs);
    const lookup = this.db.prepare("SELECT task_id FROM task_attempt_schedules WHERE attempt_id=?");
    return changed.map(row => {
      const attemptId = row.attempt_id as AttemptId;
      const taskId = lookup.get(attemptId)!.task_id as TaskId;
      if (!skipRevisionBumpTaskIds?.has(taskId)) {
        this.bumpRevision(taskId);
        this.emitTaskUpdated(taskId, nowMs);
      }
      return { taskId, attemptId, queuePosition: row.queue_position as number };
    });
  }

  updateRouteProjection(taskId: TaskId, sessionId: SessionId, nodeId: NodeId, engine: WorkerEngine, nowMs: TimestampMs): void {
    this.db.prepare(`UPDATE route_entries SET node_id = ?, engine = ?, updated_at = max(updated_at, ?)
      WHERE active_task_id = ? AND session_id = ? AND target_kind = 'worker_task'
      AND (binding_type <> 'sticky_dm' OR sticky_until >= ?)`).run(nodeId, engine, nowMs, taskId, sessionId, nowMs);
  }

  listAttemptArtifacts(taskId: TaskId): readonly AttemptArtifactView[] {
    return this.db.prepare(`SELECT a.attempt_id,a.attempt_no,a.status,a.artifact_refs_json,s.current_attempt_id
      FROM task_attempt_schedules a JOIN task_card_schedules s ON s.task_id=a.task_id
      WHERE a.task_id=? ORDER BY a.attempt_no ASC`).all(taskId).map(row => ({
        attemptId: row.attempt_id as AttemptId, attemptNo: row.attempt_no as number, status: row.status as AttemptStatus,
        artifactRefs: parseJson(row.artifact_refs_json, "artifact_refs_json") as ArtifactUri[],
        superseded: row.status === "superseded", isCurrent: row.attempt_id === row.current_attempt_id,
      }));
  }

  applyCompletionReceipt(
    input: FencedAttemptReceipt,
    now: TimestampMs | (() => TimestampMs),
    cardInbox: CoordinatorCardInboxTx,
  ): CompletionReceiptResult {
    const checked = validateFencedAttemptReceipt(input);
    if (!checked.ok) throw new CoordinatorCommandError("invalid_command", checked.errors.join(", "));
    const { fence, turnNo, appliedThrough, receipt } = checked.value;
    const { taskId, attemptId, nodeId, runEpoch } = fence;
    return immediate<CompletionReceiptResult>(this.db, () => {
      if (receipt.status !== "done") {
        throw new CoordinatorCommandError("invalid_command", "applyCompletionReceipt only handles done receipts");
      }
      // Sample authoritative clock after acquiring the BEGIN IMMEDIATE write lock.
      const nowMs = typeof now === "function" ? now() : now;
      const predicate = `task_id=? AND attempt_id=? AND node_id=? AND engine=? AND run_epoch=? AND turn_no=?
        AND status='running' AND slot_phase='held' AND lease_until>?
        AND EXISTS (SELECT 1 FROM task_card_schedules WHERE task_id=? AND current_attempt_id=?)`;
      const args = [taskId, attemptId, nodeId, receipt.engine, runEpoch, turnNo, nowMs, taskId, attemptId];
      const stale = { kind: "rejected", reason: "stale_fence" } as const;
      if (!this.db.prepare("SELECT 1 FROM task_attempt_schedules WHERE " + predicate).get(...args)) return stale;
      checkInboxOwner(this.db, cardInbox);
      if (!cardInbox.canSettle(fence, turnNo, appliedThrough)) return { kind: "continue_card_inbox" };
      const refs = JSON.stringify(receipt.artifactRefs);
      if (!this.db.prepare(`UPDATE task_attempt_schedules SET status='done',slot_phase='draining',
        lease_until=NULL,hot_until=NULL,summary=?,artifact_refs_json=?,updated_at=max(updated_at,?)
        WHERE ${predicate} RETURNING attempt_id`).get(receipt.summary, refs, nowMs, ...args)) return stale;
      this.db.prepare(`UPDATE task_attempts SET phase='closed',artifact_refs_json=?,updated_at=max(updated_at,?)
        WHERE attempt_id=?`).run(refs, nowMs, attemptId);
      this.db.prepare(`UPDATE task_ledger SET status='done',summary=?,artifact_refs_json=?,updated_at=max(updated_at,?)
        WHERE task_id=?`).run(receipt.summary, refs, nowMs, taskId);
      const revision = this.bumpRevision(taskId);
      this.emitStop(fence, nowMs);
      this.emitTaskUpdated(taskId, nowMs);
      return { kind: "settled", taskId, attemptId, revision };
    });
  }
}
