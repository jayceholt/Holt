import type { DatabaseSync } from "node:sqlite";
import { closeManagedAttempt, hasLegacyApproval, isManagedTask, publishApprovalChange } from "./managed-approval.js";
import { types } from "node:util";
import type {
  ApprovalCallKey, ApprovalClock, ApprovalOverdueEvent, ApprovalRecord, ApprovalRequestedEvent,
  ApprovalResolution, ApprovalResolved, ApprovalResolvedEvent, ApprovalStore, AttemptId,
  CreateApprovalInput, CreateApprovalResult, DueApprovalItem, MarkOverdueResult,
  PendingApprovalCursor, ReadyApprovalCursor, ResolveApprovalInput, SubmitApprovalResult, TaskId, TimestampMs,
} from "@holt/contracts";
import { checkTimestamp, parseJson, sqliteText } from "./sqlite.js";
import { inImmediateTx, registerDbOwner } from "./transaction.js";

const APPROVAL_TTL_MS = 86_400_000;
const DEFAULT_QUERY_LIMIT = 32;
const SYSTEM_TIMEOUT_ACTOR = "system:timeout";
const SYSTEM_TASK_ACTOR = "system:task";

const columns = `*, (${[
  "approval_id", "task_id", "attempt_id", "tool_call_id", "session_id", "node_id",
  "tool_name", "risk_level", "proposal_json", "proposal_hash", "timeout_policy",
  "phase", "outcome", "decided_by", "edited_args_json", "result_json",
].map(name => `COALESCE(instr(${name}, char(0)), 0)`).join(" OR ")}) AS has_null_byte`;

const waiting = `EXISTS (SELECT 1 FROM task_ledger t
  WHERE t.task_id = approval_requests.task_id AND t.active_attempt_id = approval_requests.attempt_id
    AND t.status = 'waiting_approval')`;

export function clean(value: string, length?: number): string {
  if (!sqliteText(value).trim() || (length !== undefined && [...value].length !== length)) {
    throw new RangeError("Invalid approval field");
  }
  return value;
}

export function timestamp(value: number): number {
  checkTimestamp(value);
  if (!Number.isSafeInteger(value)) throw new RangeError("Expected integer milliseconds");
  return value;
}

function queryLimit(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError("Invalid query limit");
  return value;
}

const forbiddenKeys = new Set(["__proto__", "constructor", "prototype", "toJSON"]);

const intrinsicChecks = [
  types.isAnyArrayBuffer, types.isArgumentsObject, types.isArrayBufferView,
  types.isAsyncFunction, types.isBigIntObject, types.isBooleanObject, types.isBoxedPrimitive,
  types.isCryptoKey, types.isDataView, types.isDate, types.isExternal, types.isGeneratorObject,
  types.isKeyObject, types.isMap, types.isMapIterator, types.isModuleNamespaceObject,
  types.isNativeError, types.isNumberObject, types.isPromise, types.isRegExp,
  types.isSet, types.isSetIterator, types.isStringObject, types.isSymbolObject,
  types.isTypedArray, types.isWeakMap, types.isWeakSet,
];

const arrayIterNext = (Object.getPrototypeOf([][Symbol.iterator]()) as { next(): unknown }).next;
const stringIterNext = (Object.getPrototypeOf(""[Symbol.iterator]()) as { next(): unknown }).next;
const regexpIterNext = (Object.getPrototypeOf("".matchAll(/a/g)) as { next(): unknown }).next;
const exoticBrandProbes: ReadonlyArray<(value: object) => void> = [
  value => WeakRef.prototype.deref.call(value),
  value => FinalizationRegistry.prototype.unregister.call(value, {}),
  value => arrayIterNext.call(value),
  value => stringIterNext.call(value),
  value => regexpIterNext.call(value),
];
const isRawJson: ((value: unknown) => boolean) | undefined =
  typeof (JSON as unknown as { isRawJSON?: unknown }).isRawJSON === "function"
    ? (JSON as unknown as { isRawJSON: (value: unknown) => boolean }).isRawJSON
    : undefined;

function isPlainJsonObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype) return false;
  if (Object.getOwnPropertySymbols(value).length || Symbol.toStringTag in value) return false;
  if (intrinsicChecks.some(check => check(value))) return false;
  for (const probe of exoticBrandProbes) {
    try { probe(value); return false; } catch { /* incompatible receiver -> not this exotic brand */ }
  }
  if (isRawJson && isRawJson(value)) return false;
  return Object.prototype.toString.call(value) === "[object Object]";
}

function canonicalJson(value: unknown): string {
  const path = new Set<object>();
  function encode(v: unknown): string {
    if (typeof v === "string") return JSON.stringify(sqliteText(v));
    if (v === null || typeof v === "boolean" || Number.isFinite(v)) return JSON.stringify(v);
    if (typeof v !== "object" || types.isProxy(v) || path.has(v)) throw new TypeError("Invalid JSON value");
    const array = Array.isArray(v);
    if (array ? Object.getPrototypeOf(v) !== Array.prototype : !isPlainJsonObject(v)) {
      throw new TypeError("Expected plain JSON data");
    }
    path.add(v);
    const keys = Object.keys(v);
    if (Reflect.ownKeys(v).length !== keys.length + Number(array) || (array && keys.length !== v.length)) {
      throw new TypeError("Unexpected JSON properties");
    }
    if (!array) keys.sort();
    const parts = keys.map((key, i) => {
      if (!array && forbiddenKeys.has(key)) throw new TypeError("Forbidden JSON key");
      const descriptor = Object.getOwnPropertyDescriptor(v, key)!;
      if (!Object.hasOwn(descriptor, "value") || (array && key !== String(i))) {
        throw new TypeError("Expected JSON data property");
      }
      const item = encode(descriptor.value);
      return array ? item : JSON.stringify(sqliteText(key)) + ":" + item;
    });
    path.delete(v);
    return array ? "[" + parts.join(",") + "]" : "{" + parts.join(",") + "}";
  }
  return encode(value);
}

export function objectJson(value: unknown): string {
  const json = canonicalJson(value);
  if (!json.startsWith("{")) throw new TypeError("Expected JSON object");
  return json;
}

function freezeTree(value: unknown): void {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freezeTree);
    Object.freeze(value);
  }
}

export function readObject<T>(raw: unknown, column: string): T {
  const value = parseJson(raw, column);
  objectJson(value);
  freezeTree(value);
  return value as T;
}

export function readProposal(raw: unknown) {
  const p = readObject<ApprovalRecord["proposal"]>(raw, "proposal_json");
  if (!p.args || typeof p.args !== "object" || Array.isArray(p.args) || typeof p.rewritten !== "boolean") {
    throw new TypeError("Invalid tool proposal");
  }
  for (const field of [p.toolRevision, p.policyRevision, p.effectScope, p.proposedAction, p.impactSummary]) {
    sqliteText(field);
  }
  return p;
}

type Row = Record<string, unknown>;
function decodeRecord(row: Row): ApprovalRecord {
  if (row.has_null_byte !== 0) throw new Error("Invalid approval_requests row");
  return Object.freeze<ApprovalRecord>({
    approvalId: row.approval_id as string, taskId: row.task_id as string,
    attemptId: row.attempt_id as string, toolCallId: row.tool_call_id as string,
    sessionId: row.session_id as string, nodeId: row.node_id as string,
    toolName: row.tool_name as string, riskLevel: row.risk_level as ApprovalRecord["riskLevel"],
    proposal: readProposal(row.proposal_json), proposalHash: row.proposal_hash as string,
    requestedAt: row.requested_at as number, expiresAt: row.expires_at as number,
    timeoutPolicy: row.timeout_policy as ApprovalRecord["timeoutPolicy"],
    overdueAt: row.overdue_at as number | null, phase: row.phase as ApprovalRecord["phase"],
    outcome: row.outcome as ApprovalRecord["outcome"], decidedBy: row.decided_by as string | null,
    decidedAt: row.decided_at as number | null,
    editedArgs: row.edited_args_json === null ? null : readObject(row.edited_args_json, "edited_args_json"),
    result: row.result_json === null ? null : readObject(row.result_json, "result_json"),
  });
}

function decisionOf(decision: ApprovalRecord["outcome"]): ApprovalResolution {
  switch (decision) {
    case "approve": case "reject": case "edit_args": return { source: "human", decision };
    case "auto_cancel": case "downgrade": return { source: "timeout", decision };
    case "invalidated": return { source: "task", decision };
    default: throw new Error("Invalid approval outcome");
  }
}

function identity({ approvalId, taskId, attemptId, sessionId }: ApprovalRecord) {
  return { approvalId, taskId, attemptId, sessionId };
}

function recordToResolved(r: ApprovalRecord): ApprovalResolved {
  return { ...identity(r), nodeId: r.nodeId, toolCallId: r.toolCallId, ...decisionOf(r.outcome),
    decidedBy: r.decidedBy!, decidedAt: r.decidedAt!,
    ...(r.outcome === "edit_args" ? { editedArgs: r.editedArgs! } : {}) };
}

export class SqliteApprovalStore implements ApprovalStore {
  readonly hotGraceMs: number;
  constructor(private readonly db: DatabaseSync, options?: { readonly hotGraceMs?: number }) {
    this.hotGraceMs = options?.hotGraceMs ?? 60_000;
    if (!Number.isSafeInteger(this.hotGraceMs) || this.hotGraceMs < 1) throw new RangeError("Invalid hot grace");
    registerDbOwner(this, db);
  }

  get(approvalId: string): ApprovalRecord | undefined {
    const row = this.db.prepare(`SELECT ${columns} FROM approval_requests WHERE approval_id = ?`)
      .get(sqliteText(approvalId));
    return row && decodeRecord(row);
  }

  getByCallKey(key: ApprovalCallKey): ApprovalRecord | undefined {
    const row = this.db.prepare(`SELECT ${columns} FROM approval_requests
      WHERE task_id = ? AND attempt_id = ? AND tool_call_id = ?`)
      .get(sqliteText(key.taskId), sqliteText(key.attemptId), sqliteText(key.toolCallId));
    return row && decodeRecord(row);
  }

  listByTask(taskId: TaskId): readonly ApprovalRecord[] {
    return this.db.prepare(`SELECT ${columns} FROM approval_requests WHERE task_id = ?
      ORDER BY requested_at DESC, approval_id ASC`).all(sqliteText(taskId)).map(decodeRecord);
  }

  createRequest(input: CreateApprovalInput): CreateApprovalResult {
    const { approvalId, runFence, taskId, attemptId, toolCallId, toolName, riskLevel,
      timeoutPolicy, proposalHash, binding } = input;
    clean(approvalId, 36);
    clean(runFence, 36);
    for (const value of [taskId, attemptId, toolCallId, toolName]) clean(value);
    if (!["L2_EXTERNAL_WRITE", "L3_HIGH_SENSITIVE"].includes(riskLevel) ||
        !["keep_waiting", "auto_cancel", "downgrade"].includes(timeoutPolicy) ||
        (riskLevel === "L3_HIGH_SENSITIVE" && timeoutPolicy === "downgrade") ||
        typeof proposalHash !== "string" || !/^[0-9a-f]{64}$/.test(proposalHash)) {
      throw new RangeError("Invalid approval risk, policy or proposal hash");
    }

    const proposalJson = objectJson(input.proposal);
    const proposal = readProposal(proposalJson);
    return inImmediateTx<CreateApprovalResult>(this.db, () => {
      const managed = isManagedTask(this.db, taskId);
      const nowMs = timestamp(managed ? (input.now ?? Date.now)() : input.nowMs);
      const expiresAt = timestamp(nowMs + APPROVAL_TTL_MS);
      if (hasLegacyApproval(this.db, attemptId)) return { kind: "conflict", reason: "Active legacy approval" };
      if (managed && (!binding || binding.fence.taskId !== taskId || binding.fence.attemptId !== attemptId ||
          binding.approvalRunFence !== runFence || !this.db.prepare(`SELECT 1 FROM task_attempt_schedules a
          JOIN worker_runs r USING(attempt_id,run_epoch) JOIN task_ledger l ON l.task_id=a.task_id
          JOIN task_card_schedules c ON c.current_attempt_id=a.attempt_id AND c.task_id=a.task_id
          JOIN task_attempts p ON p.attempt_id=a.attempt_id AND p.phase='ready'
          WHERE a.task_id=? AND a.attempt_id=? AND a.node_id=? AND a.run_epoch=? AND a.turn_no=?
            AND a.slot_phase='held' AND a.lease_until>? AND a.status IN ('running','waiting_approval')
            AND l.active_attempt_id=a.attempt_id AND l.status=a.status AND l.run_fence=r.gate_fence
            AND r.gate_fence=? AND r.stop_reason IS NULL`).get(taskId, attemptId, binding.fence.nodeId,
              binding.fence.runEpoch, binding.turnNo, nowMs, runFence))) {
        return { kind: "unavailable", reason: "Stale managed binding" };
      }
      const existing = this.getByCallKey({ taskId, attemptId, toolCallId });
      if (existing) {
        return existing.proposalHash === proposalHash && existing.toolName === toolName &&
          existing.riskLevel === riskLevel && existing.timeoutPolicy === timeoutPolicy
          ? { kind: "existing", record: existing }
          : { kind: "conflict", reason: "Existing approval for call key has a different proposal" };
      }
      if (this.db.prepare(`SELECT 1 FROM approval_requests WHERE task_id = ?
          AND phase IN ('pending','ready','started')`).get(taskId)) {
        return { kind: "conflict", reason: "Task already has an active blocking approval" };
      }
      if (managed && !this.db.prepare(`UPDATE task_attempt_schedules
        SET status='waiting_approval',hot_until=?,updated_at=max(updated_at,?)
        WHERE task_id=? AND attempt_id=? AND status='running' AND slot_phase='held' AND lease_until>?
          AND EXISTS (SELECT 1 FROM task_card_schedules c JOIN worker_runs r ON r.attempt_id=c.current_attempt_id
            JOIN task_ledger t ON t.task_id=c.task_id AND t.active_attempt_id=c.current_attempt_id
            WHERE c.task_id=task_attempt_schedules.task_id AND c.current_attempt_id=task_attempt_schedules.attempt_id
              AND r.run_epoch=task_attempt_schedules.run_epoch AND r.gate_fence=? AND r.stop_reason IS NULL
              AND t.status='running' AND t.run_fence=r.gate_fence)
        RETURNING attempt_id`).get(timestamp(nowMs + this.hotGraceMs), nowMs, taskId, attemptId, nowMs, runFence)) {
        return { kind: "unavailable", reason: "Managed attempt is not held with an active worker run" };
      }
      const task = this.db.prepare(`UPDATE task_ledger SET status = 'waiting_approval',
        updated_at = MAX(updated_at, ?) WHERE task_id = ? AND status = 'running'
        AND active_attempt_id = ? AND run_fence = ? RETURNING session_id, node_id`)
        .get(nowMs, taskId, attemptId, runFence);
      if (managed && !task) throw new Error("Managed ledger conflict");
      if (!task) return { kind: "unavailable", reason: "Task is not running with the expected attempt and run fence" };
      const record = decodeRecord(this.db.prepare(`INSERT INTO approval_requests
        (approval_id, task_id, attempt_id, tool_call_id, session_id, node_id, tool_name, risk_level,
         proposal_json, proposal_hash, requested_at, expires_at, timeout_policy, phase)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending') RETURNING ${columns}`)
        .get(approvalId, taskId, attemptId, toolCallId, task.session_id!, task.node_id!, toolName,
          riskLevel, proposalJson, proposalHash, nowMs, expiresAt, timeoutPolicy)!);
      if (managed) publishApprovalChange(this.db, taskId, nowMs);
      emit(this.db, record, { type: "approval.requested", ...identity(record), nodeId: record.nodeId,
        riskLevel, toolName, actionSummary: proposal.proposedAction, details: proposal.impactSummary,
        timeoutPolicy, expiresAt, timestamp: nowMs });
      return { kind: "created", record };
    });
  }

  private apply(approvalId: string, nowMs: number, source: string, decision: string,
                actorId: string, edited: string | null): ApprovalResolved | undefined {
    const row = this.db.prepare(`UPDATE approval_requests
      SET outcome = $decision, decided_by = $actor, decided_at = $now, edited_args_json = $edited,
        phase = CASE WHEN $decision IN ('auto_cancel','invalidated') THEN 'void' ELSE 'ready' END
      WHERE approval_id = $id AND phase = 'pending' AND outcome IS NULL
        AND $now >= requested_at AND (overdue_at IS NULL OR $now >= overdue_at)
        AND ${waiting} AND (
          ($source = 'human' AND $decision IN ('approve','edit_args','reject')
            AND ($now < expires_at OR timeout_policy = 'keep_waiting'))
          OR ($source = 'timeout' AND $decision IN ('auto_cancel','downgrade')
            AND $decision = timeout_policy AND $now >= expires_at AND $actor = 'system:timeout')
          OR ($source = 'task' AND $decision = 'invalidated'))
      RETURNING ${columns}`).get({ $id: approvalId, $now: nowMs, $source: source,
        $decision: decision, $actor: actorId, $edited: edited });
    if (!row) return undefined;
    const record = decodeRecord(row);
    if (decision === "auto_cancel") {
      const cancelled = this.db.prepare(`UPDATE task_ledger SET status = 'cancelled', run_fence = NULL,
        updated_at = MAX(updated_at, ?), summary = '审批超时，任务已自动取消'
        WHERE task_id = ? AND active_attempt_id = ? AND status = 'waiting_approval' RETURNING task_id`)
        .get(nowMs, record.taskId, record.attemptId);
      if (!cancelled) throw new Error("Approval cancellation lost its waiting task");
      if (isManagedTask(this.db, record.taskId)) {
        closeManagedAttempt(this.db, record.taskId, record.attemptId, nowMs, "cancelled", true);
      }
    }
    emitResolved(this.db, record);
    return recordToResolved(record);
  }

  resolve(input: ResolveApprovalInput): SubmitApprovalResult {
    return inImmediateTx(this.db, () => this.resolveInTx(input));
  }

  resolveInTx(input: ResolveApprovalInput, expected?: ApprovalRecord): SubmitApprovalResult {
    if (!this.db.isTransaction) throw new Error("Expected approval transaction");
    const { approvalId, actorId, source, decision, editedArgs, now } = input;
    let edited: string | null = null;
    try {
      clean(approvalId, 36);
      clean(actorId);
      if (decisionOf(decision).source !== source || (source === "timeout" && actorId !== SYSTEM_TIMEOUT_ACTOR) ||
          (decision !== "edit_args" && editedArgs !== undefined) || typeof now !== "function") {
        return { kind: "invalid", reason: "Invalid resolution source, actor, clock or arguments" };
      }
      if (decision === "edit_args") edited = objectJson(editedArgs);
    } catch {
      return { kind: "invalid", reason: "Invalid approval resolution" };
    }
    {
      const nowMs = now();
      try { timestamp(nowMs); } catch { return { kind: "invalid", reason: "Invalid approval timestamp" }; }
      const current = this.get(approvalId);
      if (expected && (current?.phase !== "pending" || current.proposalHash !== expected.proposalHash ||
          JSON.stringify(current) !== JSON.stringify(expected))) {
        return { kind: "unavailable", reason: "Approval changed" };
      }
      if (!current) return { kind: "unavailable", reason: "Approval not found" };
      const applied = this.apply(approvalId, nowMs, source, decision, actorId, edited);
      if (applied) return { kind: "applied", resolution: applied };

      const record = this.get(approvalId)!;
      if (record.outcome !== null) {
        const resolution = recordToResolved(record);
        const previous = record.editedArgs === null ? null : canonicalJson(record.editedArgs);
        const same = resolution.source === source && resolution.decision === decision &&
          resolution.decidedBy === actorId && previous === edited;
        return { kind: same ? "replayed" : "conflict", resolution };
      }
      if (!this.db.prepare(`SELECT 1 FROM approval_requests WHERE approval_id = ? AND ${waiting}`).get(approvalId)) {
        return { kind: "unavailable", reason: "Task attempt is no longer waiting for approval" };
      }
      if (source === "human" && nowMs >= record.expiresAt && record.timeoutPolicy !== "keep_waiting") {
        const resolution = this.apply(approvalId, nowMs, "timeout", record.timeoutPolicy, SYSTEM_TIMEOUT_ACTOR, null);
        if (!resolution) throw new Error("Failed to enforce approval expiry");
        return { kind: "expired", resolution };
      }
      return { kind: "invalid", reason: "Approval resolution precondition not met" };
    }
  }

  markOverdue(approvalId: string, now: ApprovalClock): MarkOverdueResult {
    return inImmediateTx<MarkOverdueResult>(this.db, () => {
      const nowMs = timestamp(now());
      const row = this.db.prepare(`UPDATE approval_requests SET overdue_at = ?
        WHERE approval_id = ? AND phase = 'pending' AND timeout_policy = 'keep_waiting'
          AND overdue_at IS NULL AND expires_at <= ? AND ${waiting} RETURNING ${columns}`)
        .get(nowMs, sqliteText(approvalId), nowMs);
      if (!row) return { kind: "skipped" };
      const record = decodeRecord(row);
      emit(this.db, record, { type: "approval.overdue", ...identity(record), timeoutPolicy: "keep_waiting",
        expiresAt: record.expiresAt, timestamp: nowMs });
      return { kind: "marked", record };
    });
  }

  listDuePending(nowMs: TimestampMs, limit = DEFAULT_QUERY_LIMIT): readonly DueApprovalItem[] {
    return this.db.prepare(`SELECT approval_id, timeout_policy, expires_at FROM approval_requests
      WHERE phase = 'pending' AND overdue_at IS NULL AND expires_at <= ?
      ORDER BY expires_at, approval_id LIMIT ?`).all(timestamp(nowMs), queryLimit(limit))
      .map(row => ({ approvalId: row.approval_id as string, expiresAt: row.expires_at as number,
        timeoutPolicy: row.timeout_policy as DueApprovalItem["timeoutPolicy"] }));
  }

  nextDueExpiresAt(): TimestampMs | undefined {
    return this.db.prepare(`SELECT expires_at FROM approval_requests WHERE phase = 'pending'
      AND overdue_at IS NULL ORDER BY expires_at, approval_id LIMIT 1`).get()?.expires_at as number | undefined;
  }

  listPending(limit = DEFAULT_QUERY_LIMIT, after?: PendingApprovalCursor): readonly ApprovalRecord[] {
    if (after) {
      const at = timestamp(after.expiresAt);
      const id = clean(after.approvalId, 36);
      return this.db.prepare(`SELECT ${columns} FROM approval_requests WHERE phase = 'pending'
        AND (expires_at > ? OR (expires_at = ? AND approval_id > ?))
        ORDER BY expires_at, approval_id LIMIT ?`).all(at, at, id, queryLimit(limit)).map(decodeRecord);
    }
    return this.db.prepare(`SELECT ${columns} FROM approval_requests WHERE phase = 'pending'
      ORDER BY expires_at, approval_id LIMIT ?`).all(queryLimit(limit)).map(decodeRecord);
  }

  listReady(limit = DEFAULT_QUERY_LIMIT, after?: ReadyApprovalCursor): readonly ApprovalRecord[] {
    if (after) {
      const at = timestamp(after.decidedAt);
      const id = clean(after.approvalId, 36);
      return this.db.prepare(`SELECT ${columns} FROM approval_requests WHERE phase = 'ready'
        AND (decided_at > ? OR (decided_at = ? AND approval_id > ?))
        ORDER BY decided_at, approval_id LIMIT ?`).all(at, at, id, queryLimit(limit)).map(decodeRecord);
    }
    return this.db.prepare(`SELECT ${columns} FROM approval_requests WHERE phase = 'ready'
      ORDER BY decided_at, approval_id LIMIT ?`).all(queryLimit(limit)).map(decodeRecord);
  }

  listStarted(limit = DEFAULT_QUERY_LIMIT): readonly ApprovalRecord[] {
    return this.db.prepare(`SELECT ${columns} FROM approval_requests WHERE phase = 'started'
      ORDER BY task_id, attempt_id LIMIT ?`).all(queryLimit(limit)).map(decodeRecord);
  }

  invalidateAttemptApprovals(taskId: TaskId, attemptId: AttemptId, now: ApprovalClock): number {
    return inImmediateTx(this.db, () => {
      const nowMs = timestamp(now());
      return invalidateInTx(this.db, taskId, attemptId, nowMs);
    });
  }
}

export function invalidateInTx(db: DatabaseSync, taskId: TaskId, attemptId: AttemptId, nowMs: number) {
  const rows = db.prepare(`UPDATE approval_requests SET outcome = 'invalidated',
    decided_by = ?, decided_at = MAX(COALESCE(overdue_at, requested_at), ?), phase = 'void'
    WHERE task_id = ? AND attempt_id = ? AND phase = 'pending' RETURNING ${columns}`)
    .all(SYSTEM_TASK_ACTOR, nowMs, sqliteText(taskId), sqliteText(attemptId));
  for (const row of rows) emitResolved(db, decodeRecord(row));
  const ready = db.prepare(`UPDATE approval_requests SET phase = 'void'
    WHERE task_id = ? AND attempt_id = ? AND phase = 'ready'`).run(taskId, attemptId);
  return rows.length + Number(ready.changes);
}

function emit(db: DatabaseSync, r: ApprovalRecord, event: ApprovalRequestedEvent | ApprovalResolvedEvent | ApprovalOverdueEvent) {
  const id = `approval:${r.approvalId}:${event.type.split(".")[1]}`;
  const result = db.prepare(`INSERT INTO mailbox_events
    (event_id, direction, task_id, node_id, payload_json, consumed, created_at)
    VALUES (?, 'outbound', ?, ?, ?, 0, ?)`)
    .run(id, r.taskId, r.nodeId, JSON.stringify(event), event.timestamp);
  if (result.changes !== 1) throw new Error("Approval event insertion failed");
}

function emitResolved(db: DatabaseSync, r: ApprovalRecord) {
  emit(db, r, { type: "approval.resolved", ...identity(r), ...decisionOf(r.outcome),
    decidedBy: r.decidedBy!, timestamp: r.decidedAt! });
}
