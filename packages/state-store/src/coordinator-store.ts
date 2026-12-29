import { invalidateInTx } from "./approval-store.js";
import { SqliteSchedulingStore } from "./scheduling-store.js";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import {
  DEFAULT_COORDINATOR_POLICY, validateCoordinatorCommand, isTerminalAttemptStatus,
  type CardSpec, type CoordinatorCommand, type WorkerEngine,
  isAttemptIdHex, isValidSegmentId, type AttemptId, type CoordinatorAttempt, type CoordinatorResult,
  type CoordinatorTaskCard, type NodeId, type SchedulerLimit, type TaskId, type TimestampMs,
} from "@holt/contracts";
import {
  SqliteAttemptStore, CoordinatorCommandError, computeCommandRequestHash,
  checkInboxOwner, type CoordinatorCardInboxTx,
} from "./attempt-store.js";
import { inImmediateTx as immediate, registerDbOwner } from "./transaction.js";
import { parseJson, selectColumns, sqliteText } from "./sqlite.js";
import { decodeTaskRecord, SqliteTaskLedgerStore } from "./task-ledger-store.js";

export function immediate<T>(db: DatabaseSync, action: () => T extends PromiseLike<unknown> ? never : T): T {
  return inImmediateTx<T>(db, action);
}

type Row = Record<string, SQLOutputValue>;

function attempt(row: Row): CoordinatorAttempt {
  return {
    attemptId: row.attempt_id, taskId: row.task_id, attemptNo: row.attempt_no,
    engine: row.engine, nodeId: row.node_id, workspaceRef: row.workspace_ref,
    baseOid: row.base_oid, status: row.status, slotPhase: row.slot_phase,
    runEpoch: row.run_epoch, turnNo: row.turn_no, leaseUntil: row.lease_until,
    hotUntil: row.hot_until, summary: row.summary,
    artifactRefs: parseJson(row.artifact_refs_json, "artifact_refs_json"),
    createdAt: row.created_at, updatedAt: row.updated_at,
  } as CoordinatorAttempt;
}

function decodeLimit(row: Row): SchedulerLimit {
  return {
    scopeId: row.scope_id as string, maxSlots: row.max_slots as number,
    workspaceRefs: parseJson(row.workspace_refs_json, "workspace_refs_json") as string[],
  };
}

export class SqliteCoordinatorStore {
  readonly attempts: SqliteAttemptStore;
  readonly scheduling: SqliteSchedulingStore;
  constructor(private readonly db: DatabaseSync) {
    registerDbOwner(this, db);
    this.attempts = new SqliteAttemptStore(db);
    this.scheduling = new SqliteSchedulingStore(db, this.attempts);
  }

  isManagedCard(taskId: TaskId): boolean {
    if (!isValidSegmentId(taskId)) throw new RangeError("Invalid taskId");
    return !!this.db.prepare("SELECT 1 FROM task_card_schedules WHERE task_id=?").get(taskId);
  }

  getCard(taskId: TaskId): CoordinatorTaskCard | undefined {
    if (!isValidSegmentId(taskId)) throw new RangeError("Invalid taskId");
    const row = this.db.prepare(`
      SELECT l.*, c.revision, c.task_kind, c.expected_horizon, c.acceptance_json, c.static_prefix_hash,
             s.prefix_manifest_ref, s.current_attempt_id, q.queue_position, q.priority
      FROM task_card_schedules s
      JOIN task_cards c ON c.card_id=s.task_id
      JOIN (SELECT ${selectColumns("task_ledger")} FROM task_ledger) l ON l.task_id=s.task_id
      JOIN task_attempt_schedules a ON a.task_id=s.task_id AND a.attempt_id=s.current_attempt_id
      LEFT JOIN task_queue q ON q.attempt_id=a.attempt_id
      WHERE s.task_id=?`).get(taskId);
    if (!row) return undefined;
    return {
      ...decodeTaskRecord(row),
      currentAttemptId: row.current_attempt_id as AttemptId,
      revision: row.revision as number,
      spec: {
        taskKind: row.task_kind as string,
        expectedHorizon: row.expected_horizon as "short" | "long",
        acceptanceCriteria: parseJson(row.acceptance_json, "acceptance_json") as string[],
        prefixManifestRef: row.prefix_manifest_ref as string,
        staticPrefixHash: row.static_prefix_hash as string,
      },
      queuePosition: row.queue_position as number | null,
      ...(row.priority === null ? {} : { queuePriority: row.priority === 1 ? "approval_resume" : "normal" }),
    };
  }

  getAttempt(attemptId: AttemptId): CoordinatorAttempt | undefined {
    if (!isAttemptIdHex(attemptId)) throw new RangeError("Invalid attemptId");
    const row = this.db.prepare("SELECT * FROM task_attempt_schedules WHERE attempt_id=?").get(attemptId);
    return row && attempt(row);
  }

  getCurrentAttempt(taskId: TaskId): CoordinatorAttempt | undefined {
    if (!isValidSegmentId(taskId)) throw new RangeError("Invalid taskId");
    const row = this.db.prepare(`SELECT a.* FROM task_card_schedules s JOIN task_attempt_schedules a
      ON s.task_id=a.task_id AND s.current_attempt_id=a.attempt_id WHERE s.task_id=?`).get(taskId);
    return row && attempt(row);
  }

  listAttempts(taskId: TaskId): readonly CoordinatorAttempt[] {
    if (!isValidSegmentId(taskId)) throw new RangeError("Invalid taskId");
    return this.db.prepare("SELECT * FROM task_attempt_schedules WHERE task_id=? ORDER BY attempt_no")
      .all(taskId).map(attempt);
  }

  getLimit(scopeId: string): SchedulerLimit | undefined {
    if (scopeId !== "*" && !isValidSegmentId(scopeId)) throw new RangeError("Invalid scopeId");
    const row = this.db.prepare("SELECT * FROM scheduler_limits WHERE scope_id=?").get(scopeId);
    return row && decodeLimit(row);
  }

  listLimits(): readonly SchedulerLimit[] {
    return this.db.prepare("SELECT * FROM scheduler_limits ORDER BY scope_id").all().map(decodeLimit);
  }

  setLimit({ scopeId, maxSlots, workspaceRefs }: SchedulerLimit): SchedulerLimit {
    if (scopeId !== "*" && !isValidSegmentId(scopeId)) throw new RangeError("Invalid scopeId");
    if (!Number.isSafeInteger(maxSlots) || maxSlots < 0) throw new RangeError("Invalid maxSlots");
    if (!Array.isArray(workspaceRefs)) throw new TypeError("Invalid workspaceRefs");
    const refs = [...workspaceRefs];
    if (refs.some(ref => !sqliteText(ref).trim()) || new Set(refs).size !== refs.length) {
      throw new RangeError("Invalid workspaceRefs");
    }
    return immediate(this.db, () => decodeLimit(this.db.prepare(`
      INSERT INTO scheduler_limits(scope_id,max_slots,workspace_refs_json) VALUES (?,?,?)
      ON CONFLICT(scope_id) DO UPDATE SET max_slots=excluded.max_slots,
        workspace_refs_json=excluded.workspace_refs_json RETURNING *`).get(scopeId, maxSlots, JSON.stringify(refs))!));
  }

  countOccupiedSlots(nodeId?: NodeId): number {
    if (nodeId !== undefined && !isValidSegmentId(nodeId)) throw new RangeError("Invalid nodeId");
    const query = "SELECT count(*) AS n FROM task_attempt_schedules WHERE slot_phase <> 'free'";
    const row = nodeId === undefined ? this.db.prepare(query).get()
      : this.db.prepare(query + " AND node_id=?").get(nodeId);
    return row!.n as number;
  }

  getCommandResult(sourceEventId: string): (CoordinatorResult & {
    readonly requestHash: string; readonly createdAt: TimestampMs;
  }) | undefined {
    if (!sqliteText(sourceEventId).trim()) throw new RangeError("Invalid sourceEventId");
    const row = this.db.prepare("SELECT * FROM task_command_results WHERE source_event_id=?").get(sourceEventId);
    return row && {
      taskId: row.task_id as TaskId, attemptId: row.attempt_id as AttemptId,
      revision: row.revision as number, deduplicated: true,
      requestHash: row.request_hash as string, createdAt: row.created_at as TimestampMs,
    };
  }

  private execute<K extends CoordinatorCommand["kind"]>(
    kind: K, input: Command<K>, opts: CommandOptions,
    mutate: (command: Command<K>) => Omit<CoordinatorResult, "deduplicated">,
  ): CoordinatorResult {
    return immediate(this.db, () => {
      const checked = validateCoordinatorCommand(input);
      if (!checked.ok || checked.value.kind !== kind) {
        throw new CoordinatorCommandError("invalid_command", checked.ok ? "Wrong command kind" : checked.errors.join(", "));
      }
      const command = checked.value as Command<K>;
      const { sourceEventId, ingressFence } = command;
      if (sourceEventId.startsWith("worker-recovery:") || sourceEventId.startsWith("worker-tool-call:")) {
        throw new CoordinatorCommandError("invalid_command", "Reserved worker event");
      }
      const requestHash = computeCommandRequestHash(command);
      const cached = this.attempts.lookupIdempotentResult(sourceEventId, requestHash);
      if (cached) return cached;
      if (ingressFence) this.attempts.assertIngressClaim(ingressFence);
      if (opts.cardInbox) checkInboxOwner(this.db, opts.cardInbox);
      const result = mutate(command);
      this.attempts.recordCommandResult({ ...result, sourceEventId, requestHash, createdAt: opts.nowMs });
      if (kind !== "steer") {
        const aging = opts.queueAgingMs ?? opts.agingMs ?? DEFAULT_COORDINATOR_POLICY.queueAgingMs;
        this.attempts.recomputeQueuePositions(opts.nowMs, aging, new Set([result.taskId]));
        this.attempts.emitTaskUpdated(result.taskId, opts.nowMs);
      }
      return { ...result, deduplicated: false };
    });
  }

  private assertNoExecutingApproval(attemptId: AttemptId) {
    if (this.db.prepare(`SELECT 1 FROM task_approval_bindings WHERE attempt_id=? AND state='executing'
      UNION ALL SELECT 1 FROM approval_requests WHERE attempt_id=? AND phase='started'`).get(attemptId, attemptId)) {
      throw new CoordinatorCommandError("unknown_external_action", "An approved action is executing");
    }
  }

  private active(taskId: TaskId) {
    const card = this.getCard(taskId);
    if (!card) throw new CoordinatorCommandError("card_not_found", "Card not found");
    const current = this.getCurrentAttempt(taskId)!;
    if (isTerminalAttemptStatus(card.status) || isTerminalAttemptStatus(current.status)) {
      throw new CoordinatorCommandError("card_terminal", "Card is terminal");
    }
    return { card, current };
  }

  private prepareAttempt(input: {
    taskId: TaskId; attemptId: AttemptId; attemptNo: number; revision: number; nodeId: NodeId;
    engine: WorkerEngine; workspaceRef: string; baseOid: string; spec: CardSpec; nowMs: TimestampMs;
  }): void {
    const { taskId, attemptId, attemptNo, revision, nodeId, engine, workspaceRef, baseOid, spec, nowMs } = input;
    const prefix = JSON.stringify({ staticPrefixHash: spec.staticPrefixHash, promptVersion: "v1",
      toolsetVersion: "v1", staticInputsRef: spec.prefixManifestRef });
    this.db.prepare(`INSERT INTO task_attempts (attempt_id,card_id,card_revision,node_id,engine,model,
      worktree_ref,phase,prefix_json,created_at,updated_at) VALUES (?,?,?,?,?,'default',?,'preparing',?,?,?)`)
      .run(attemptId, taskId, revision, nodeId, engine, "a-" + attemptId, prefix, nowMs, nowMs);
    this.db.prepare(`INSERT INTO task_attempt_schedules
      (attempt_id,task_id,attempt_no,engine,workspace_ref,base_oid,status,created_at,updated_at)
      VALUES (?,?,?,?,?,?,'queued',?,?)`).run(attemptId, taskId, attemptNo, engine, workspaceRef, baseOid, nowMs, nowMs);
  }

  private enqueue(attemptId: AttemptId, nowMs: TimestampMs): void {
    this.db.prepare("INSERT INTO task_queue(attempt_id,priority,enqueued_at) VALUES (?,0,?)").run(attemptId, nowMs);
  }

  dispatchCard(command: Command<"dispatch">, opts: BaseOptions & { attemptId: AttemptId; queueAgingMs?: number }) {
    return this.execute("dispatch", command, opts, ({ dispatch, spec, baseOid }) => {
      const { taskId, nodeId, engine, workspaceRef, goal } = dispatch;
      const { attemptId, nowMs } = opts;
      new SqliteTaskLedgerStore(this.db).create(dispatch);
      this.db.prepare(`INSERT INTO task_cards (card_id,revision,task_kind,expected_horizon,scope_summary,
        acceptance_json,preferred_engine,preferred_model,fallbacks_json,static_prefix_hash,prompt_version,
        toolset_version,static_inputs_ref) VALUES (?,1,?,?,?,?,?,'default','[]',?,'v1','v1',?)`)
        .run(taskId, spec.taskKind, spec.expectedHorizon, scope(goal), JSON.stringify(spec.acceptanceCriteria),
          engine, spec.staticPrefixHash, spec.prefixManifestRef);
      this.prepareAttempt({ taskId, attemptId, attemptNo: 1, revision: 1, nodeId, engine, workspaceRef, baseOid, spec, nowMs });
      this.db.prepare("INSERT INTO task_card_schedules(task_id,current_attempt_id,prefix_manifest_ref) VALUES (?,?,?)")
        .run(taskId, attemptId, spec.prefixManifestRef);
      this.enqueue(attemptId, nowMs);
      return { taskId, attemptId, revision: 1 };
    });
  }

  steerCard(command: Command<"steer">, opts: InboxOptions) {
    return this.execute("steer", command, opts, ({ taskId, sourceEventId, guidance, interruptCurrentTool }) => {
      const { card, current } = this.active(taskId);
      const { attemptId, nodeId, runEpoch } = current;
      opts.cardInbox.appendOnce({ taskId, sourceEventId, guidance, interruptCurrentTool, createdAt: opts.nowMs });
      if (current.status === "running" && current.slotPhase === "held" && nodeId !== null && runEpoch > 0) {
        this.attempts.enqueueMailboxOnce({
          eventId: JSON.stringify(["attempt.wake", attemptId, runEpoch, sourceEventId]),
          taskId, nodeId, direction: "outbound", createdAt: opts.nowMs,
          payload: { kind: "attempt.wake", fence: { taskId, attemptId, nodeId, runEpoch }, reason: "card_inbox" },
        });
      }
      return { taskId, attemptId, revision: card.revision };
    });
  }

  private stopOld(old: CoordinatorAttempt, opts: InboxOptions): void {
    const { taskId, attemptId, nodeId, runEpoch } = old;
    if (nodeId === null || runEpoch <= 0) return;
    const fence = { taskId, attemptId, nodeId, runEpoch };
    opts.cardInbox.revokeClaims(fence);
    if (old.slotPhase !== "free") this.attempts.emitStop(fence, opts.nowMs);
  }

  supersedeAndRestartCard(command: Command<"supersede_and_restart">,
    opts: InboxOptions & { newAttemptId: AttemptId; queueAgingMs?: number }) {
    return this.execute("supersede_and_restart", command, opts, ({ taskId, expectedAttemptId, next }) => {
      const { card, current } = this.active(taskId);
      const { nowMs, newAttemptId: attemptId } = opts;
      const { spec, goal, engine, preferredNodeId: nodeId, baseOid } = next;
      if (current.attemptId !== expectedAttemptId) {
        throw new CoordinatorCommandError("attempt_mismatch", "Expected attempt is no longer current");
      }
      this.assertNoExecutingApproval(expectedAttemptId);
      retireAttemptInTx(this.db, current, "superseded", nowMs);
      const revision = this.db.prepare(`UPDATE task_cards SET revision=revision+1,task_kind=?,expected_horizon=?,
        scope_summary=?,acceptance_json=?,preferred_engine=?,static_prefix_hash=?,static_inputs_ref=?
        WHERE card_id=? RETURNING revision`).get(spec.taskKind, spec.expectedHorizon, scope(goal),
          JSON.stringify(spec.acceptanceCriteria), engine, spec.staticPrefixHash, spec.prefixManifestRef, taskId)!.revision as number;
      this.prepareAttempt({ taskId, attemptId, attemptNo: current.attemptNo + 1, revision, nodeId, engine,
        workspaceRef: current.workspaceRef, baseOid, spec, nowMs });
      const switched = this.db.prepare(`UPDATE task_card_schedules SET current_attempt_id=?,prefix_manifest_ref=?
        WHERE task_id=? AND current_attempt_id=?`).run(attemptId, spec.prefixManifestRef, taskId, expectedAttemptId);
      if (!switched.changes) throw new CoordinatorCommandError("attempt_mismatch", "Attempt changed");
      this.db.prepare(`UPDATE task_ledger SET status='queued',goal=?,constraints_json=?,engine=?,node_id=?,
        summary=NULL,artifact_refs_json='[]',updated_at=max(updated_at,?) WHERE task_id=?`)
        .run(goal, JSON.stringify(next.constraints), engine, nodeId, nowMs, taskId);
      this.enqueue(attemptId, nowMs);
      this.stopOld(current, opts);
      this.attempts.updateRouteProjection(taskId, card.sessionId, nodeId, engine, nowMs);
      return { taskId, attemptId, revision };
    });
  }

  cancelCard(command: Command<"cancel">, opts: InboxOptions & { agingMs?: number }) {
    return this.execute("cancel", command, opts, ({ taskId }) => {
      const { current } = this.active(taskId);
      this.assertNoExecutingApproval(current.attemptId);
      retireAttemptInTx(this.db, current, "cancelled", opts.nowMs);
      this.db.prepare("UPDATE task_ledger SET status='cancelled',updated_at=max(updated_at,?) WHERE task_id=?")
        .run(opts.nowMs, taskId);
      const revision = this.attempts.bumpRevision(taskId);
      this.stopOld(current, opts);
      return { taskId, attemptId: current.attemptId, revision };
    });
  }
}

type Command<K extends CoordinatorCommand["kind"]> = Extract<CoordinatorCommand, { kind: K }>;
type BaseOptions = { nowMs: TimestampMs };
type InboxOptions = BaseOptions & { cardInbox: CoordinatorCardInboxTx };
type CommandOptions = BaseOptions & { cardInbox?: CoordinatorCardInboxTx; agingMs?: number; queueAgingMs?: number };

function scope(goal: string): string {
  return Array.from(goal.trim()).slice(0, 512).join("").trimEnd();
}

export function retireAttemptInTx(db: DatabaseSync, old: CoordinatorAttempt, status: "superseded" | "cancelled", nowMs: TimestampMs): void {
  const { taskId, attemptId } = old;
  const changed = db.prepare(`UPDATE task_attempt_schedules SET status=?,
    slot_phase=CASE WHEN slot_phase='free' THEN 'free' ELSE 'draining' END,
    lease_until=NULL,hot_until=NULL,updated_at=max(updated_at,?)
    WHERE task_id=? AND attempt_id=? AND status IN ('queued','running','waiting_approval')
    AND EXISTS (SELECT 1 FROM task_card_schedules WHERE task_id=? AND current_attempt_id=?)`)
    .run(status, nowMs, taskId, attemptId, taskId, attemptId);
  if (!changed.changes) throw new CoordinatorCommandError("attempt_mismatch", "Attempt changed");
  invalidateInTx(db, taskId, attemptId, nowMs);
  db.prepare("UPDATE worker_runs SET stop_reason=?,updated_at=max(updated_at,?) WHERE attempt_id=? AND stop_reason IS NULL")
    .run(status, nowMs, attemptId);
  db.prepare("UPDATE task_ledger SET run_fence=NULL WHERE task_id=?").run(taskId);
  db.prepare("UPDATE task_attempts SET phase=?,updated_at=max(updated_at,?) WHERE attempt_id=?")
    .run(status === "cancelled" ? "closed" : status, nowMs, attemptId);
  db.prepare("DELETE FROM task_queue WHERE attempt_id=?").run(attemptId);
  db.prepare("UPDATE task_approval_bindings SET state='void' WHERE attempt_id=? AND state IN ('pending','ready')")
    .run(attemptId);
}
