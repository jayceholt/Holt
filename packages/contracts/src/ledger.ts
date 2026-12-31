import type { ArtifactUri, NodeId, SessionId, TaskId, TimestampMs } from "./primitives.js";
import type { WorkerEngine } from "./node.js";

/** Lifecycle states for a dispatched background worker task. */
export type TaskStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "done"
  | "failed"
  | "cancelled";

/** Allowed finite-state-machine transitions keyed by current task status. */
export const TASK_STATUS_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> =
  Object.freeze({
    queued: Object.freeze(["running", "cancelled", "failed"] as const),
    running: Object.freeze(["waiting_approval", "done", "failed", "cancelled"] as const),
    waiting_approval: Object.freeze(["running", "queued", "cancelled", "failed"] as const),
    done: Object.freeze([] as const),
    failed: Object.freeze([] as const),
    cancelled: Object.freeze([] as const),
  });

/**
 * Checks whether transitioning from `from` to `to` is valid according to the task FSM.
 */
export function canTransitionTaskStatus(from: TaskStatus, to: TaskStatus): boolean {
  if (typeof from !== "string" || !Object.hasOwn(TASK_STATUS_TRANSITIONS, from)) {
    return false;
  }
  const allowed = TASK_STATUS_TRANSITIONS[from];
  return allowed ? allowed.includes(to) : false;
}

/**
 * Asserts that a task status transition is valid, throwing an Error otherwise.
 */
export function assertValidTaskTransition(from: TaskStatus, to: TaskStatus): void {
  if (!canTransitionTaskStatus(from, to)) {
    throw new Error(`Invalid task status transition: ${from} -> ${to}`);
  }
}

/** Specification dispatched to start a background worker task. */
export interface TaskDispatch {
  taskId: TaskId;
  sessionId: SessionId;
  nodeId: NodeId;
  engine: WorkerEngine;
  goal: string;
  constraints: string[];
  workspaceRef: string;
  memoryHints: string[];
  createdAt: TimestampMs;
}

/** Structured completion or progress receipt emitted by a worker driver. */
export interface WorkerReceipt {
  taskId: TaskId;
  nodeId: NodeId;
  engine: WorkerEngine;
  status: "done" | "blocked" | "need_approval" | "failed";
  summary: string;
  /** Outputs owned by this receipt's node and task. */
  artifactRefs: ArtifactUri[];
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    costUsd?: number;
  };
  finishedAt: TimestampMs;
}

/** Mid-flight steering message sent to an active worker task. */
export interface SteerMsg {
  steerId: string;
  taskId: TaskId;
  nodeId: NodeId;
  guidance: string;
  interruptCurrentTool: boolean;
  createdAt: TimestampMs;
}

/** Persistent ledger record tracking a task across its lifecycle. */
export interface TaskRecord {
  taskId: TaskId;
  sessionId: SessionId;
  nodeId: NodeId;
  engine: WorkerEngine;
  status: TaskStatus;
  goal: string;
  constraints: string[];
  workspaceRef: string;
  memoryHints: string[];
  summary?: string;
  artifactRefs: ArtifactUri[];
  createdAt: TimestampMs;
  updatedAt: TimestampMs;
}

/** Storage interface for creating, querying, and transitioning task records. */
export interface TaskLedgerStore {
  create(dispatch: TaskDispatch): TaskRecord;
  get(taskId: TaskId): TaskRecord | undefined;
  transition(
    taskId: TaskId,
    toStatus: TaskStatus,
    updatedAt: TimestampMs,
    patch?: { summary?: string; artifactRefs?: ArtifactUri[] },
  ): TaskRecord;
  listBySession(sessionId: SessionId): TaskRecord[];
  listByStatus(status: TaskStatus): TaskRecord[];
}

/** @deprecated Use WorkerDriverV2 from ./engine.js for fenced attempt sessions. */
export interface WorkerDriver {
  readonly engine: WorkerEngine;
  start(dispatch: TaskDispatch): Promise<void>;
  steer?(msg: SteerMsg): Promise<boolean>;
  cancel(taskId: TaskId): Promise<void>;
}
