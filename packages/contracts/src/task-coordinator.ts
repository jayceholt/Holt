import { types } from "node:util";
import {
  type ArtifactUri, type NodeId, type TaskId, type TimestampMs, isValidSegmentId, parseArtifactUri,
} from "./primitives.js";
import type { TaskDispatch, TaskRecord, TaskStatus, WorkerReceipt } from "./ledger.js";
import type { WorkerEngine } from "./node.js";
import type { ApprovalGateDecision } from "./guard.js";
import type { AttemptId } from "./task-card.js";
import { validateIngressFence, type IngressFence } from "./card-inbox.js";
import { validateTaskDispatch, validateWorkerReceipt, type ValidationResult } from "./validators.js";
import { clean, failure, fields, integer, only, success } from "./card-validation.js";

export type AttemptStatus = TaskStatus | "superseded";
export const ATTEMPT_TERMINAL_STATUSES = Object.freeze(["done", "failed", "cancelled", "superseded"] as const);

export function isTerminalAttemptStatus(status: unknown): status is (typeof ATTEMPT_TERMINAL_STATUSES)[number] {
  return ATTEMPT_TERMINAL_STATUSES.some(value => value === status);
}

export const ATTEMPT_STATUS_TRANSITIONS: Readonly<Record<AttemptStatus, readonly AttemptStatus[]>> =
  Object.freeze({
    queued: Object.freeze(["running", "superseded", "cancelled", "failed"] as const),
    running: Object.freeze(["waiting_approval", "queued", "done", "superseded", "cancelled", "failed"] as const),
    waiting_approval: Object.freeze(["running", "queued", "superseded", "cancelled", "failed"] as const),
    superseded: Object.freeze([]),
    done: Object.freeze([]),
    failed: Object.freeze([]),
    cancelled: Object.freeze([]),
  });

export function canTransitionAttemptStatus(from: AttemptStatus, to: AttemptStatus): boolean {
  return typeof from === "string" && Object.hasOwn(ATTEMPT_STATUS_TRANSITIONS, from)
    && ATTEMPT_STATUS_TRANSITIONS[from].includes(to);
}

export type SlotPhase = "free" | "starting" | "held" | "draining";
export type QueuePriority = "normal" | "approval_resume";
export const QUEUE_PRIORITY_VALUES = Object.freeze({ normal: 0, approval_resume: 1 } as const);
export type RequeueReason = "approval_resume" | "supersede_and_restart" | "confirmed_recovery";

export function canRequeueCard(from: TaskStatus, reason: RequeueReason): boolean {
  switch (reason) {
    case "approval_resume": return from === "waiting_approval";
    case "confirmed_recovery": return from === "running";
    case "supersede_and_restart":
      return from === "queued" || from === "running" || from === "waiting_approval";
    default: return false;
  }
}

export interface CardSpec {
  readonly taskKind: string;
  readonly acceptanceCriteria: readonly string[];
  readonly expectedHorizon: "short" | "long";
  readonly prefixManifestRef: string;
  readonly staticPrefixHash: string;
}

export type CoordinatorTaskCard = Readonly<TaskRecord> & {
  readonly currentAttemptId: AttemptId;
  readonly revision: number;
  readonly spec: CardSpec;
  readonly queuePosition: number | null;
  readonly queuePriority?: QueuePriority;
};

export interface CoordinatorAttempt {
  readonly attemptId: AttemptId;
  readonly taskId: TaskId;
  readonly attemptNo: number;
  readonly engine: WorkerEngine;
  readonly nodeId: NodeId | null;
  readonly workspaceRef: string;
  readonly baseOid: string;
  readonly status: AttemptStatus;
  readonly slotPhase: SlotPhase;
  readonly runEpoch: number;
  readonly turnNo: number;
  readonly leaseUntil: TimestampMs | null;
  readonly hotUntil: TimestampMs | null;
  readonly summary: string | null;
  readonly artifactRefs: readonly ArtifactUri[];
  readonly createdAt: TimestampMs;
  readonly updatedAt: TimestampMs;
}

export interface RunFence {
  readonly taskId: TaskId;
  readonly attemptId: AttemptId;
  readonly nodeId: NodeId;
  readonly runEpoch: number;
}

export interface FencedAttemptReceipt {
  readonly fence: RunFence;
  readonly turnNo: number;
  readonly appliedThrough: number;
  readonly receiptId: string;
  readonly receipt: WorkerReceipt;
}

export type CoordinatorCommand = {
  readonly sourceEventId: string;
  readonly ingressFence?: IngressFence;
} & (
  | {
      readonly kind: "dispatch";
      readonly dispatch: TaskDispatch;
      readonly spec: CardSpec;
      readonly baseOid: string;
    }
  | {
      readonly kind: "steer";
      readonly taskId: TaskId;
      readonly guidance: string;
      readonly interruptCurrentTool: boolean;
    }
  | {
      readonly kind: "supersede_and_restart";
      readonly taskId: TaskId;
      readonly expectedAttemptId: AttemptId;
      readonly next: {
        readonly goal: string;
        readonly constraints: readonly string[];
        readonly engine: WorkerEngine;
        readonly preferredNodeId: NodeId;
        readonly baseOid: string;
        readonly spec: CardSpec;
      };
    }
  | {
      readonly kind: "cancel";
      readonly taskId: TaskId;
    }
);

export interface CoordinatorResult {
  readonly taskId: TaskId;
  readonly attemptId: AttemptId;
  readonly revision: number;
  readonly deduplicated: boolean;
}

export interface TaskCoordinatorPort {
  submit(command: CoordinatorCommand): Promise<CoordinatorResult>;
  resolveApproval(decision: ApprovalGateDecision): Promise<CoordinatorResult>;
  getCard(taskId: TaskId): CoordinatorTaskCard | undefined;
}

export interface AttemptStart {
  readonly fence: RunFence;
  readonly dispatch: TaskDispatch;
  readonly spec: CardSpec;
  readonly baseOid: string;
}

export type AttemptWakeReason = "run_confirmed" | "card_inbox" | "approval_resolved";

export interface AttemptWakeSignal {
  readonly kind: "attempt.wake";
  readonly fence: RunFence;
  readonly reason: AttemptWakeReason;
}

export interface AttemptRuntimePort {
  start(input: AttemptStart): Promise<void>;
  wake(fence: RunFence, reason: AttemptWakeReason): Promise<"accepted" | "session_lost">;
  stop(fence: RunFence): Promise<"stopped" | "unconfirmed">;
}

export type ApprovalBindingState = "pending" | "ready" | "executing" | "closed" | "void";

export interface TaskApprovalBinding {
  readonly approvalId: string;
  readonly attemptId: AttemptId;
  readonly actionRef: string;
  readonly requestedTurn: number;
  readonly state: ApprovalBindingState;
  readonly decision: ApprovalGateDecision | null;
  readonly expiresAt: TimestampMs | null;
  readonly createdAt: TimestampMs;
}

export interface SchedulerLimit {
  readonly scopeId: string;
  readonly maxSlots: number;
  readonly workspaceRefs: readonly string[];
}

export interface CoordinatorPolicy {
  readonly nodeFreshMs: number;
  readonly leaseMs: number;
  readonly startTimeoutMs: number;
  readonly approvalHotMs: number;
  readonly queueAgingMs: number;
}

export const DEFAULT_COORDINATOR_POLICY: CoordinatorPolicy = Object.freeze({
  nodeFreshMs: 30_000,
  leaseMs: 30_000,
  startTimeoutMs: 120_000,
  approvalHotMs: 90_000,
  queueAgingMs: 900_000,
});

export function isAttemptIdHex(value: unknown): value is AttemptId {
  return typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
}

export function isGitOid(value: unknown): value is string {
  return typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
}

function segment(value: unknown): value is string {
  return clean(value) && isValidSegmentId(value);
}

function record(input: unknown, ...keys: string[]) {
  if (types.isModuleNamespaceObject(input)) return;
  const data = fields(input);
  if (data && only(data, ...keys)) return data;
}

// Never iterate an untrusted array or resolve holes through its prototype.
export function validatedStrings(input: unknown): readonly string[] | undefined {
  if (types.isProxy(input) || !Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype) return;
  if (Reflect.ownKeys(input).length !== input.length + 1) return;
  const result: string[] = [];
  for (let i = 0; i < input.length; i++) {
    const item = Object.getOwnPropertyDescriptor(input, i);
    if (!item?.enumerable || !Object.hasOwn(item, "value") || !clean(item.value)) return;
    Object.defineProperty(result, i, { value: item.value, enumerable: true, writable: true, configurable: true });
  }
  return Object.freeze(result);
}

export function validateCardSpec(input: unknown): ValidationResult<CardSpec> {
  const data = record(input, "taskKind", "acceptanceCriteria", "expectedHorizon", "prefixManifestRef", "staticPrefixHash");
  if (!data) return failure("Invalid CardSpec");
  const { taskKind, expectedHorizon, prefixManifestRef, staticPrefixHash } = data;
  const acceptanceCriteria = validatedStrings(data.acceptanceCriteria);
  if (!clean(taskKind) || !acceptanceCriteria?.length || !clean(prefixManifestRef)
      || (expectedHorizon !== "short" && expectedHorizon !== "long")
      || typeof staticPrefixHash !== "string" || !/^[0-9a-f]{64}$/.test(staticPrefixHash)) {
    return failure("Invalid CardSpec fields");
  }
  return success({ taskKind, acceptanceCriteria, expectedHorizon, prefixManifestRef, staticPrefixHash });
}

export function validateRunFence(input: unknown): ValidationResult<RunFence> {
  const data = record(input, "taskId", "attemptId", "nodeId", "runEpoch");
  if (!data) return failure("Invalid RunFence");
  const { taskId, attemptId, nodeId, runEpoch } = data;
  if (!segment(taskId) || !isAttemptIdHex(attemptId) || !segment(nodeId) || !integer(runEpoch, 1)) {
    return failure("Invalid RunFence fields");
  }
  return success({ taskId, attemptId, nodeId, runEpoch });
}

export function validateAttemptScopedArtifactRefs(
  input: unknown, taskId: TaskId, nodeId: NodeId, attemptId: AttemptId,
): ValidationResult<readonly ArtifactUri[]> {
  const refs = validatedStrings(input);
  if (!refs || !segment(taskId) || !segment(nodeId) || !isAttemptIdHex(attemptId)) {
    return failure("Invalid artifact references or scope");
  }
  const prefix = "attempts/" + attemptId + "/";
  for (const ref of refs) {
    try {
      const parsed = parseArtifactUri(ref);
      if (parsed.nodeId !== nodeId || parsed.taskId !== taskId ||
          !parsed.relativePath.startsWith(prefix) || parsed.relativePath.length <= prefix.length) {
        return failure("Artifact outside attempt scope");
      }
    } catch {
      return failure("Invalid artifact URI");
    }
  }
  return { ok: true, value: refs as readonly ArtifactUri[] };
}

export function validateFencedAttemptReceipt(input: unknown): ValidationResult<FencedAttemptReceipt> {
  const data = record(input, "fence", "turnNo", "appliedThrough", "receiptId", "receipt");
  if (!data) return failure("Invalid FencedAttemptReceipt");
  const { turnNo, appliedThrough, receiptId } = data;
  const fence = validateRunFence(data.fence);
  if (!fence.ok) return fence;
  if (!integer(turnNo, 1) || !integer(appliedThrough) || !clean(receiptId)) return failure("Invalid receipt metadata");

  const receipt = record(data.receipt, "taskId", "nodeId", "engine", "status", "summary", "artifactRefs", "usage", "finishedAt");
  if (!receipt || !clean(receipt.summary) || !integer(receipt.finishedAt, 0)) return failure("Invalid receipt");
  if (receipt.usage !== undefined) {
    const usage = record(receipt.usage, "inputTokens", "outputTokens", "cacheReadTokens", "costUsd");
    if (!usage) return failure("Invalid receipt usage");
    receipt.usage = Object.freeze(usage);
  }
  const { taskId, nodeId, attemptId } = fence.value;
  if (receipt.taskId !== taskId || receipt.nodeId !== nodeId) return failure("Receipt does not match fence");
  const refs = validateAttemptScopedArtifactRefs(receipt.artifactRefs, taskId, nodeId, attemptId);
  if (!refs.ok) return refs;
  receipt.artifactRefs = refs.value;
  const checked = validateWorkerReceipt(Object.freeze(receipt));
  if (!checked.ok) return checked;
  return success({ fence: fence.value, turnNo, appliedThrough, receiptId, receipt: checked.value });
}

function dispatchSnapshot(input: unknown): ValidationResult<TaskDispatch> {
  const data = record(input, "taskId", "sessionId", "nodeId", "engine", "goal", "constraints",
    "workspaceRef", "memoryHints", "createdAt");
  if (!data || !clean(data.goal) || !clean(data.sessionId) || !clean(data.workspaceRef)
      || !segment(data.taskId) || !segment(data.nodeId) || !integer(data.createdAt, 0)) return failure("Invalid dispatch");
  data.constraints = validatedStrings(data.constraints);
  data.memoryHints = validatedStrings(data.memoryHints);
  return validateTaskDispatch(Object.freeze(data));
}

export function validateCoordinatorCommand(input: unknown): ValidationResult<CoordinatorCommand> {
  const data = fields(input);
  if (!data || !clean(data.sourceEventId)) return failure("Invalid command or sourceEventId");
  const { sourceEventId, kind, taskId } = data;
  let ingressFence: IngressFence | undefined;
  if (data.ingressFence !== undefined) {
    const ingress = validateIngressFence(record(data.ingressFence, "sourceEventId", "expectedAttempts", "inboxSeq"));
    if (!ingress.ok || ingress.value.sourceEventId !== sourceEventId) return failure("Invalid ingressFence");
    ingressFence = ingress.value;
  }
  const common = ingressFence !== undefined ? { sourceEventId, ingressFence } : { sourceEventId };
  const allowed = (...keys: string[]) => only(data, "kind", "sourceEventId", "ingressFence", ...keys);
  if (kind === "dispatch") {
    if (!allowed("dispatch", "spec", "baseOid") || !isGitOid(data.baseOid)) return failure("Invalid dispatch command");
    const spec = validateCardSpec(data.spec);
    if (!spec.ok) return spec;
    const dispatch = dispatchSnapshot(data.dispatch);
    if (!dispatch.ok) return dispatch;
    return success<CoordinatorCommand>({ ...common, kind, dispatch: dispatch.value, spec: spec.value, baseOid: data.baseOid });
  }
  if (!segment(taskId)) return failure("Invalid taskId");
  switch (kind) {
    case "cancel":
      if (!allowed("taskId")) return failure("Invalid cancel command");
      return success<CoordinatorCommand>({ ...common, kind, taskId });
    case "steer": {
      const { guidance, interruptCurrentTool } = data;
      if (!allowed("taskId", "guidance", "interruptCurrentTool") || !clean(guidance)
          || typeof interruptCurrentTool !== "boolean") return failure("Invalid steer command");
      return success<CoordinatorCommand>({ ...common, kind, taskId, guidance, interruptCurrentTool });
    }
    case "supersede_and_restart": {
      const { expectedAttemptId } = data;
      const next = record(data.next, "goal", "constraints", "engine", "preferredNodeId", "baseOid", "spec");
      if (!allowed("taskId", "expectedAttemptId", "next") || !isAttemptIdHex(expectedAttemptId) || !next) {
        return failure("Invalid restart command");
      }
      const { goal, engine, preferredNodeId, baseOid } = next;
      const constraints = validatedStrings(next.constraints);
      if (!clean(goal) || !constraints || !segment(preferredNodeId) || !isGitOid(baseOid)
          || (engine !== "pi" && engine !== "codex" && engine !== "agy")) return failure("Invalid restart parameters");
      const spec = validateCardSpec(next.spec);
      if (!spec.ok) return spec;
      return success<CoordinatorCommand>({
        ...common, kind, taskId, expectedAttemptId,
        next: Object.freeze({ goal, engine, preferredNodeId, baseOid, constraints, spec: spec.value }),
      });
    }
    default: return failure("Unknown command kind");
  }
}
