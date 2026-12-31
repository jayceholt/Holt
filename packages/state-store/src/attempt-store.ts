import { SqliteMailboxStore } from "./mailbox-store.js";
import { invalidateInTx } from "./approval-store.js";
import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual, types } from "node:util";
import type { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_COORDINATOR_POLICY, validateRunFence, type ApprovalGateDecision, type ApprovalGateRequest,
  type HookVerdictAction, type TaskApprovalBinding, validateCoordinatorCommand, validateFencedAttemptReceipt, type ArtifactUri, type AttemptId,
  type AttemptStatus, type CoordinatorCommand, type CoordinatorResult, type FencedAttemptReceipt,
  type IngressFence, type MailboxEnqueueInput, type NodeId, type RunFence, type SessionId,
  type TaskId, type TimestampMs, type WorkerEngine,
} from "@holt/contracts";
import { getDbOwner, inImmediateTx as immediate, registerDbOwner } from "./transaction.js";
import { parseJson } from "./sqlite.js";

export type CoordinatorCommandErrorCode = "invalid_command" | "idempotency_conflict" | "stale_ingress_claim"
  | "storage_conflict" | "card_not_found" | "card_terminal" | "attempt_mismatch" | "unknown_external_action" | "stale_receipt"
  | "approval_not_found" | "approval_conflict" | "approval_expired" | "approval_denied" | "approval_requires_reapproval";

export class CoordinatorCommandError extends Error {
  readonly isBusinessRejection: boolean;

  constructor(readonly code: CoordinatorCommandErrorCode, message: string) {
    super(message);
    this.name = "CoordinatorCommandError";
    this.isBusinessRejection = ["invalid_command", "card_not_found", "card_terminal", "attempt_mismatch",
      "stale_receipt", "approval_not_found", "approval_conflict", "approval_expired", "approval_denied", "approval_requires_reapproval"].includes(code);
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
    this.revokeAttemptClaims(fence);
  }

  revokeAttemptClaims(fence: Pick<RunFence, "taskId" | "attemptId">, preserveParked?: { runEpoch?: number }): void {
    const epoch = preserveParked?.runEpoch ?? null;
    // Re-queue unstarted claims so replacement attempts can process them.
    this.db.prepare(`UPDATE card_inbox SET status='queued',attempt_id=NULL,claim_epoch=0,lease_until=NULL,
      updated_at=max(updated_at,(SELECT updated_at FROM task_attempt_schedules WHERE attempt_id=?))
      WHERE card_id=? AND attempt_id=? AND status='claimed' AND applying_at IS NULL`)
      .run(fence.attemptId, fence.taskId, fence.attemptId);
    // Mark already-applying claims on the retired attempt as abandoned (never re-queued, never stranding replacement).
    this.db.prepare(`UPDATE card_inbox SET status='withdrawn',withdraw_reason='abandoned',
      lease_until=NULL,applying_at=NULL,
      updated_at=max(updated_at,(SELECT updated_at FROM task_attempt_schedules WHERE attempt_id=?))
      WHERE card_id=? AND attempt_id=? AND status='claimed' AND applying_at IS NOT NULL
        AND (?=0 OR NOT EXISTS (SELECT 1 FROM worker_runs r WHERE r.attempt_id=card_inbox.attempt_id
          AND r.stop_reason='approval_park' AND (? IS NULL OR r.run_epoch=?) AND r.parked_card_seq=card_inbox.card_seq
          AND r.parked_claim_epoch=card_inbox.claim_epoch))`)
      .run(fence.attemptId, fence.taskId, fence.attemptId, Number(!!preserveParked), epoch, epoch);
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

export type RequestApprovalResult =
  | { readonly kind: "waiting_approval"; readonly taskId: TaskId; readonly attemptId: AttemptId;
      readonly approvalId: string; readonly revision: number; readonly hotUntil: TimestampMs }
  | { readonly kind: "rejected"; readonly reason: "stale_fence" };

export type ResolveApprovalResult = CoordinatorResult & {
  readonly mode: "hot" | "cold" | "rejected" | "reapproval_required" | "deduplicated";
  readonly reapprovalId?: string;
};

export type BeginExecutingApprovalResult =
  | { readonly ok: true; readonly actionRef: string; readonly decision: ApprovalGateDecision;
      readonly effectiveArgs?: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly reason: "not_ready_or_stale" };

export type AttemptReceiptResult =
  | { readonly kind: "settled"; readonly taskId: TaskId; readonly attemptId: AttemptId;
      readonly status: "done" | "failed"; readonly revision: number }
  | { readonly kind: "continue_card_inbox" }
  | { readonly kind: "rejected"; readonly reason: string };

export interface RequestApprovalInput {
  fence: RunFence;
  turnNo: number;
  request: ApprovalGateRequest;
  actionRef: string;
  expiresAt?: TimestampMs | null;
  now: TimestampMs | (() => TimestampMs);
  approvalHotMs?: number;
}

export interface ApprovalEditGuard {
  evaluateEditedArgs(input: {
    readonly taskId: TaskId;
    readonly attemptId: AttemptId;
    readonly actionRef: string;
    readonly editedArgs: Readonly<Record<string, unknown>>;
  }): HookVerdictAction;
}

function valid(ok: boolean): asserts ok {
  if (!ok) throw new CoordinatorCommandError("invalid_command", "Invalid approval input");
}

function integer(n: number, min = 0) {
  return Number.isSafeInteger(n) && n >= min;
}

function sample(now: RequestApprovalInput["now"]) {
  const n = typeof now === "function" ? now() : now;
  valid(integer(n));
  return n;
}

function text(s: unknown) {
  return typeof s === "string" && !!s.trim() && !s.includes("\0");
}

function plainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !types.isProxy(v) && !types.isModuleNamespaceObject(v) &&
    [null, Object.prototype].includes(Object.getPrototypeOf(v));
}

const unsafeKeys = new Set(["__proto__", "constructor", "prototype", "toJSON"]);

// Bound the expanded tree too, since shared references can grow exponentially in JSON.
function snapshotJson(value: unknown, depth = 0, budget = { remaining: 100_000 }): unknown {
  valid(depth <= 32 && --budget.remaining >= 0);
  if (typeof value === "string") {
    valid(!value.includes("\0"));
    return value;
  }
  if (value === null || typeof value === "boolean" || Number.isFinite(value)) return value;
  valid(typeof value === "object" && !types.isProxy(value));
  const array = Array.isArray(value);
  valid(array ? Object.getPrototypeOf(value) === Array.prototype : plainObject(value));
  const keys = Reflect.ownKeys(value);
  if (array) valid(keys.length === value.length + 1);
  const copy: Record<string, unknown> = {};
  const items: unknown[] = [];
  for (const key of keys) {
    if (array && key === "length") continue;
    valid(typeof key === "string" && !key.includes("\0") && !unsafeKeys.has(key));
    const prop = Object.getOwnPropertyDescriptor(value, key);
    valid(!!prop?.enumerable && Object.hasOwn(prop, "value"));
    if (array) {
      valid(key === String(items.length));
      items.push(snapshotJson(prop.value, depth + 1, budget));
    } else {
      copy[key] = snapshotJson(prop.value, depth + 1, budget);
    }
  }
  return Object.freeze(array ? items : copy);
}

function snapshotDecision(input: unknown): ApprovalGateDecision {
  valid(plainObject(input));
  const allowed = ["approvalId", "decision", "decidedBy", "decidedAt", "editedArgs"];
  valid(allowed.slice(0, 4).every(key => Object.hasOwn(input, key)));
  valid(Reflect.ownKeys(input).every(key => typeof key === "string" && allowed.includes(key)));
  const snapshot = snapshotJson(input) as ApprovalGateDecision;
  valid(text(snapshot.approvalId) && text(snapshot.decidedBy) && integer(snapshot.decidedAt));
  if (snapshot.decision === "edit_args") valid(Object.hasOwn(snapshot, "editedArgs") && plainObject(snapshot.editedArgs));
  else valid((snapshot.decision === "approve" || snapshot.decision === "reject") && !Object.hasOwn(snapshot, "editedArgs"));
  return snapshot;
}

function encodeEditedActionRef(actionRef: string, editedArgs: Readonly<Record<string, unknown>>) {
  return JSON.stringify({ __holtEditedAction: true, actionRef, editedArgs });
}

function decodeEditedActionRef(ref: string) {
  let parsed;
  try { parsed = JSON.parse(ref); } catch { return undefined; }
  if (parsed?.__holtEditedAction !== true) return undefined;
  valid(text(parsed.actionRef) && plainObject(parsed.editedArgs));
  return { actionRef: parsed.actionRef as string, editedArgs: snapshotJson(parsed.editedArgs) as Record<string, unknown> };
}

function decisionKey({ decision, editedArgs, decidedBy }: ApprovalGateDecision) {
  return JSON.stringify([decision, editedArgs, decidedBy], (_, v) => plainObject(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
}

function decodeBinding(row: Record<string, unknown>): TaskApprovalBinding {
  return { approvalId: row.approval_id, attemptId: row.attempt_id, actionRef: row.action_ref,
    requestedTurn: row.requested_turn, state: row.state, expiresAt: row.expires_at, createdAt: row.created_at,
    decision: row.decision_json === null ? null : parseJson(row.decision_json, "decision_json") } as TaskApprovalBinding;
}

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
    const inserted = this.db.prepare(`INSERT OR IGNORE INTO mailbox_events
      (event_id,direction,task_id,node_id,payload_json,consumed,created_at) VALUES (?,?,?,?,?,0,?)`)
      .run(event.eventId, event.direction, event.taskId, event.nodeId, JSON.stringify(event.payload), event.createdAt);
    if (inserted.changes === 1) return;
    const existing = new SqliteMailboxStore(this.db).get(event.eventId);
    if (!existing || existing.consumed || existing.direction !== event.direction ||
        existing.taskId !== event.taskId || existing.nodeId !== event.nodeId ||
        !isDeepStrictEqual(existing.payload, JSON.parse(JSON.stringify(event.payload)))) {
      throw new CoordinatorCommandError("storage_conflict", "Conflicting mailbox event");
    }
  }

  emitStop(fence: RunFence, createdAt: TimestampMs, reason?: "user"): void {
    const eventId = JSON.stringify(["attempt.stop", fence.attemptId, fence.runEpoch]);
    const existing = new SqliteMailboxStore(this.db).get(eventId);
    // Reuse only the original reason. enqueueMailboxOnce still checks the entire fence and pending state.
    if (existing) reason = existing.payload.reason === "user" ? "user" : undefined;
    this.enqueueMailboxOnce({ eventId,
      direction: "outbound", taskId: fence.taskId, nodeId: fence.nodeId, payload: { kind: "attempt.stop", fence, ...(reason && { reason }) }, createdAt });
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

  getApprovalBinding(approvalId: string): TaskApprovalBinding | undefined {
    const row = this.db.prepare("SELECT * FROM task_approval_bindings WHERE approval_id=?").get(approvalId);
    return row && decodeBinding(row);
  }

  listApprovalBindings(attemptId: AttemptId): readonly TaskApprovalBinding[] {
    return this.db.prepare("SELECT * FROM task_approval_bindings WHERE attempt_id=? ORDER BY created_at,rowid")
      .all(attemptId).map(decodeBinding);
  }

  private insertPending(request: ApprovalGateRequest, attemptId: AttemptId, actionRef: string,
    turnNo: number, expiresAt: number | null, now: number) {
    const { taskId, nodeId, approvalId } = request;
    this.db.prepare(`INSERT INTO task_approval_bindings
      (approval_id,attempt_id,action_ref,requested_turn,state,decision_json,expires_at,created_at)
      VALUES (?,?,?,?,'pending',NULL,?,?)`).run(approvalId, attemptId, actionRef, turnNo, expiresAt, now);
    this.enqueueMailboxOnce({ eventId: JSON.stringify(["approval.requested", approvalId]),
      direction: "outbound", taskId, nodeId, createdAt: now,
      payload: { kind: "approval.requested", type: "approval.requested", request, attemptId, taskId, nodeId, timestamp: now } });
  }

  requestApproval(input: RequestApprovalInput): RequestApprovalResult {
    const { fence, request, actionRef, turnNo, expiresAt = null,
      approvalHotMs = DEFAULT_COORDINATOR_POLICY.approvalHotMs } = input;
    valid(validateRunFence(fence).ok && integer(turnNo, 1) && text(request?.approvalId) &&
      request.taskId === fence.taskId && request.nodeId === fence.nodeId &&
      ["L2_EXTERNAL_WRITE","L3_HIGH_SENSITIVE"].includes(request.riskLevel) &&
      text(request.proposedAction) && text(request.impactSummary) && integer(request.requestedAt) &&
      text(actionRef) && !decodeEditedActionRef(actionRef) && (expiresAt === null || integer(expiresAt)) && integer(approvalHotMs, 1));
    const { taskId, attemptId, nodeId, runEpoch } = fence;
    return immediate<RequestApprovalResult>(this.db, () => {
      const now = sample(input.now);
      if (expiresAt !== null && expiresAt <= now) {
        throw new CoordinatorCommandError("approval_expired", "Approval expiration must be in the future");
      }
      if (this.legacyApprovalBlocked(attemptId)) return { kind: "rejected", reason: "stale_fence" };
      if (this.hasExecutingApproval(attemptId)) {
        throw new CoordinatorCommandError("unknown_external_action", "An approved action is already executing");
      }
      const hotUntil = now + approvalHotMs;
      valid(integer(hotUntil));
      if (!this.db.prepare(`UPDATE task_attempt_schedules SET status='waiting_approval',hot_until=?,updated_at=max(updated_at,?)
        WHERE task_id=? AND attempt_id=? AND node_id=? AND run_epoch=? AND turn_no=? AND status='running'
          AND slot_phase='held' AND lease_until>? AND EXISTS
          (SELECT 1 FROM task_card_schedules WHERE task_id=? AND current_attempt_id=?) RETURNING attempt_id`)
        .get(hotUntil, now, taskId, attemptId, nodeId, runEpoch, turnNo, now, taskId, attemptId)) {
        return { kind: "rejected", reason: "stale_fence" };
      }
      this.db.prepare("UPDATE task_ledger SET status='waiting_approval',updated_at=max(updated_at,?) WHERE task_id=?")
        .run(now, taskId);
      this.insertPending(request, attemptId, actionRef, turnNo, expiresAt, now);
      const revision = this.bumpRevision(taskId);
      this.emitTaskUpdated(taskId, now);
      return { kind: "waiting_approval", taskId, attemptId, approvalId: request.approvalId, revision, hotUntil };
    });
  }

  private legacyApprovalBlocked(attemptId: AttemptId) {
    return !!this.db.prepare(`SELECT 1 FROM worker_runs WHERE attempt_id=?
      UNION ALL SELECT 1 FROM approval_requests WHERE attempt_id=? AND phase IN ('pending','ready','started')`)
      .get(attemptId, attemptId);
  }

  private hasExecutingApproval(attemptId: AttemptId) {
    return !!this.db.prepare("SELECT 1 FROM task_approval_bindings WHERE attempt_id=? AND state='executing' LIMIT 1")
      .get(attemptId);
  }

  resolveApproval(input: ApprovalGateDecision, opts: {
    now: RequestApprovalInput["now"]; editGuard?: ApprovalEditGuard; queueAgingMs?: number;
    cardInbox?: CoordinatorCardInboxTx; reapprovalId?: string;
  }): ResolveApprovalResult {
    const decision = snapshotDecision(input);
    const { approvalId } = decision;
    const aging = opts.queueAgingMs ?? DEFAULT_COORDINATOR_POLICY.queueAgingMs;
    valid(integer(aging, 1));
    return immediate<ResolveApprovalResult>(this.db, () => {
      const now = sample(opts.now);
      const binding = this.getApprovalBinding(approvalId);
      if (!binding) throw new CoordinatorCommandError("approval_not_found", "Approval binding not found");
      const { attemptId, requestedTurn, expiresAt } = binding;
      if (this.legacyApprovalBlocked(attemptId)) throw new CoordinatorCommandError("approval_conflict", "Managed approval");
      const actionRef = decodeEditedActionRef(binding.actionRef)?.actionRef ?? binding.actionRef;
      const row = this.db.prepare(`SELECT a.*,c.current_attempt_id,t.revision FROM task_attempt_schedules a
        JOIN task_card_schedules c USING(task_id) JOIN task_cards t ON t.card_id=a.task_id WHERE a.attempt_id=?`)
        .get(attemptId)!;
      const taskId = row.task_id as string;
      const nodeId = row.node_id as string;
      const runEpoch = Number(row.run_epoch);
      const fence = { taskId, attemptId, nodeId, runEpoch };
      if (binding.state !== "pending") {
        if (binding.decision && decisionKey(binding.decision) === decisionKey(decision)) {
          return { taskId, attemptId, revision: Number(row.revision), deduplicated: true, mode: "deduplicated" };
        }
        throw new CoordinatorCommandError("approval_conflict", "Approval binding is already finalized or voided");
      }
      if (expiresAt !== null && expiresAt <= now) {
        throw new CoordinatorCommandError("approval_expired", "Approval request has expired");
      }
      if (row.current_attempt_id !== attemptId || row.status !== "waiting_approval") {
        throw new CoordinatorCommandError("approval_conflict", "Target attempt is no longer waiting for approval");
      }
      if (this.hasExecutingApproval(attemptId)) {
        throw new CoordinatorCommandError("unknown_external_action", "Cannot resolve approval while an external action is executing");
      }
      const finalize = (state: "closed" | "void" | "ready") => {
        this.db.prepare("UPDATE task_approval_bindings SET state=?,decision_json=? WHERE approval_id=? AND state='pending'")
          .run(state, JSON.stringify(decision), approvalId);
      };
      if (decision.decision === "edit_args") {
        if (!opts.editGuard) throw new CoordinatorCommandError("invalid_command", "editGuard is required for edit_args");
        const verdict = opts.editGuard.evaluateEditedArgs({ taskId, attemptId, actionRef, editedArgs: decision.editedArgs! });
        if (verdict === "require_human_approval") {
          const { reapprovalId } = opts;
          const nextId = reapprovalId === undefined ? `${approvalId}:reapprove:${randomBytes(6).toString("hex")}` : reapprovalId;
          valid(text(nextId));
          if (this.db.prepare("SELECT 1 FROM task_approval_bindings WHERE approval_id=?").get(nextId)) {
            throw new CoordinatorCommandError("approval_conflict", "Reapproval ID already exists");
          }
          const nextActionRef = encodeEditedActionRef(actionRef, decision.editedArgs!);
          finalize("void");
          this.insertPending({ approvalId: nextId, taskId, nodeId, riskLevel: "L3_HIGH_SENSITIVE",
            proposedAction: actionRef, impactSummary: JSON.stringify(decision.editedArgs), requestedAt: now },
            attemptId, nextActionRef, requestedTurn, expiresAt, now);
          const revision = this.bumpRevision(taskId);
          this.emitTaskUpdated(taskId, now);
          return { taskId, attemptId, revision, deduplicated: false, mode: "reapproval_required", reapprovalId: nextId };
        }
        if (verdict !== "allow") throw new CoordinatorCommandError("approval_denied", "Edited arguments denied by guard");
      }
      let mode: "hot" | "cold" | "rejected";
      if (decision.decision === "reject") {
        mode = "rejected";
        finalize("closed");
        this.db.prepare(`UPDATE task_attempt_schedules SET status='cancelled',
          slot_phase=CASE WHEN slot_phase='free' THEN 'free' ELSE 'draining' END,
          lease_until=NULL,hot_until=NULL,updated_at=max(updated_at,?) WHERE attempt_id=?`).run(now, attemptId);
        this.db.prepare("UPDATE task_attempts SET phase='closed',updated_at=max(updated_at,?) WHERE attempt_id=?")
          .run(now, attemptId);
        this.db.prepare("DELETE FROM task_queue WHERE attempt_id=?").run(attemptId);
        if (nodeId && runEpoch > 0) {
          if (opts.cardInbox) {
            checkInboxOwner(this.db, opts.cardInbox);
            opts.cardInbox.revokeClaims(fence);
          }
          if (row.slot_phase !== "free") this.emitStop(fence, now);
        }
      } else {
        finalize("ready");
        const hot = this.db.prepare(`UPDATE task_attempt_schedules SET status='running',hot_until=NULL,
          turn_no=turn_no+1,updated_at=max(updated_at,?) WHERE attempt_id=? AND run_epoch=?
          AND status='waiting_approval' AND slot_phase='held' AND lease_until>? AND hot_until>?
          RETURNING node_id,run_epoch,turn_no`).get(now, attemptId, runEpoch, now, now);
        if (hot) {
          mode = "hot";
          this.enqueueMailboxOnce({ eventId: JSON.stringify(["attempt.wake", attemptId, runEpoch, "approval:" + approvalId]),
            direction: "outbound", taskId, nodeId, createdAt: now,
            payload: { kind: "attempt.wake", fence, reason: "approval_resolved", turnNo: Number(hot.turn_no) } });
        } else {
          mode = "cold";
          if (!this.db.prepare(`UPDATE task_attempt_schedules SET status='queued',
            slot_phase=CASE WHEN slot_phase='held' THEN 'draining' ELSE slot_phase END,
            lease_until=NULL,hot_until=NULL,updated_at=max(updated_at,?) WHERE attempt_id=?
            AND status='waiting_approval' AND slot_phase IN ('free','draining','held')
            RETURNING slot_phase,node_id,run_epoch`).get(now, attemptId)) {
            throw new CoordinatorCommandError("approval_conflict", "Cold resume failed");
          }
          this.db.prepare("INSERT INTO task_queue(attempt_id,priority,enqueued_at) VALUES (?,1,?)").run(attemptId, now);
          if (row.slot_phase === "held" && nodeId && runEpoch > 0) this.emitStop(fence, now);
        }
      }
      this.db.prepare("UPDATE task_ledger SET status=?,updated_at=max(updated_at,?) WHERE task_id=?")
        .run(mode === "hot" ? "running" : mode === "cold" ? "queued" : "cancelled", now, taskId);
      const revision = this.bumpRevision(taskId);
      if (mode !== "hot") this.recomputeQueuePositions(now, aging, new Set([taskId]));
      this.enqueueMailboxOnce({ eventId: JSON.stringify(["approval.resolved", approvalId]),
        direction: "outbound", taskId, nodeId, createdAt: now,
        payload: { kind: "approval.resolved", type: "approval.resolved", approvalId, taskId, attemptId, nodeId, decision, timestamp: now } });
      this.emitTaskUpdated(taskId, now);
      return { taskId, attemptId, revision, deduplicated: false, mode };
    });
  }

  beginExecutingApproval(approvalId: string, fence: RunFence, now: RequestApprovalInput["now"]): BeginExecutingApprovalResult {
    valid(text(approvalId) && validateRunFence(fence).ok);
    const { taskId, attemptId, nodeId, runEpoch } = fence;
    return immediate<BeginExecutingApprovalResult>(this.db, () => {
      const time = sample(now);
      if (this.legacyApprovalBlocked(attemptId)) return { ok: false, reason: "not_ready_or_stale" };
      const row = this.db.prepare(`UPDATE task_approval_bindings SET state='executing'
        WHERE approval_id=? AND attempt_id=? AND state='ready' AND EXISTS (
          SELECT 1 FROM task_attempt_schedules a JOIN task_card_schedules c USING(task_id)
          WHERE a.task_id=? AND a.attempt_id=? AND a.node_id=? AND a.run_epoch=? AND c.current_attempt_id=a.attempt_id
            AND a.status='running' AND a.slot_phase='held' AND a.lease_until>?) RETURNING action_ref,decision_json`)
        .get(approvalId, attemptId, taskId, attemptId, nodeId, runEpoch, time);
      if (!row) return { ok: false, reason: "not_ready_or_stale" };
      const decision = snapshotDecision(parseJson(row.decision_json, "decision_json"));
      const ref = row.action_ref as string;
      const decoded = decodeEditedActionRef(ref);
      const effectiveArgs = decision.decision === "edit_args" ? decision.editedArgs : decoded?.editedArgs;
      return { ok: true, actionRef: decoded?.actionRef ?? ref, decision, ...(effectiveArgs && { effectiveArgs }) };
    });
  }

  closeApproval(approvalId: string, attemptId: AttemptId): boolean {
    return immediate(this.db, () => !this.legacyApprovalBlocked(attemptId) &&
      this.db.prepare(`UPDATE task_approval_bindings SET state='closed'
      WHERE approval_id=? AND attempt_id=? AND state='executing'`).run(approvalId, attemptId).changes === 1);
  }

  applyCompletionReceipt(
    input: FencedAttemptReceipt,
    now: TimestampMs | (() => TimestampMs),
    cardInbox: CoordinatorCardInboxTx,
  ): CompletionReceiptResult {
    const result = immediate(this.db, () => this.settleInTx(input, sample(now), cardInbox, true));
    if (result.kind !== "settled") return result;
    const { status: _, ...completion } = result;
    return completion;
  }

  applyAttemptReceipt(input: FencedAttemptReceipt, now: RequestApprovalInput["now"],
    cardInbox: CoordinatorCardInboxTx): AttemptReceiptResult {
    return immediate(this.db, () => this.settleInTx(input, sample(now), cardInbox, false));
  }

  settleInTx(input: FencedAttemptReceipt, nowMs: TimestampMs,
    cardInbox: CoordinatorCardInboxTx, doneOnly = false, allowWorkerRun = false): AttemptReceiptResult {
    if (!this.db.isTransaction) throw new Error("Settlement requires a transaction");
    valid(integer(nowMs));
    const checked = validateFencedAttemptReceipt(input);
    if (!checked.ok) throw new CoordinatorCommandError("invalid_command", checked.errors.join(", "));
    const { fence, turnNo, appliedThrough, receipt } = checked.value;
    const { taskId, attemptId, nodeId, runEpoch } = fence;
    if (doneOnly && receipt.status !== "done") {
      throw new CoordinatorCommandError("invalid_command", "applyCompletionReceipt only handles done receipts");
    }
    if (receipt.status === "need_approval") {
      throw new CoordinatorCommandError("invalid_command", "Use requestApproval for need_approval receipts");
    }
    const status = receipt.status === "done" ? "done" : "failed";
    const predicate = `task_id=? AND attempt_id=? AND node_id=? AND engine=? AND run_epoch=? AND turn_no=?
      AND status='running' AND slot_phase='held' AND lease_until>?
      AND EXISTS (SELECT 1 FROM task_card_schedules WHERE task_id=? AND current_attempt_id=?)
      ${allowWorkerRun ? "" : "AND NOT EXISTS (SELECT 1 FROM main.worker_runs wr WHERE wr.attempt_id=?)"}`;
    const args = [taskId, attemptId, nodeId, receipt.engine, runEpoch, turnNo, nowMs, taskId, attemptId];
    if (!allowWorkerRun) args.push(attemptId);
    const stale = { kind: "rejected", reason: "stale_fence" } as const;
    if (!this.db.prepare("SELECT 1 FROM task_attempt_schedules WHERE " + predicate).get(...args)) return stale;
    checkInboxOwner(this.db, cardInbox);
    if (status === "done" && !cardInbox.canSettle(fence, turnNo, appliedThrough)) return { kind: "continue_card_inbox" };
    const refs = JSON.stringify(receipt.artifactRefs);
    if (!this.db.prepare(`UPDATE task_attempt_schedules SET status=?,slot_phase='draining',
      lease_until=NULL,hot_until=NULL,summary=?,artifact_refs_json=?,updated_at=max(updated_at,?)
      WHERE ${predicate} RETURNING attempt_id`).get(status, receipt.summary, refs, nowMs, ...args)) {
      // The predicate already matched in this write transaction. A suppressed
      // update is a storage fault and must not finalize a durable receipt.
      throw new CoordinatorCommandError("storage_conflict", "Attempt settlement update missed");
    }
    function requireTransition(changes: number | bigint) {
      if (changes !== 1) throw new CoordinatorCommandError("storage_conflict", "Expected one settlement update");
    }
    requireTransition(this.db.prepare(`UPDATE task_attempts SET phase='closed',artifact_refs_json=?,updated_at=max(updated_at,?)
      WHERE attempt_id=?`).run(refs, nowMs, attemptId).changes);
    requireTransition(this.db.prepare(`UPDATE task_ledger SET run_fence=NULL,status=?,summary=?,artifact_refs_json=?,updated_at=max(updated_at,?)
      WHERE task_id=?`).run(status, receipt.summary, refs, nowMs, taskId).changes);
    if (allowWorkerRun) {
      requireTransition(this.db.prepare(`UPDATE worker_runs SET stop_reason='terminal',updated_at=max(updated_at,?)
        WHERE attempt_id=? AND run_epoch=? AND stop_reason IS NULL`).run(nowMs, attemptId, runEpoch).changes);
    }
    this.db.prepare("UPDATE task_approval_bindings SET state='void' WHERE attempt_id=? AND state IN ('pending','ready')")
      .run(attemptId);
    invalidateInTx(this.db, taskId, attemptId, nowMs);
    if (status === "failed") cardInbox.revokeClaims(fence);
    const revision = this.bumpRevision(taskId);
    this.emitStop(fence, nowMs);
    this.emitTaskUpdated(taskId, nowMs);
    return { kind: "settled", taskId, attemptId, revision, status };
  }
}
