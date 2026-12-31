import type { NodeId, RiskLevel, SessionId, TaskId, TimestampMs } from "./primitives.js";
import type { ApprovalDecision, ApprovalGateRequest, ToolHookInput } from "./guard.js";
import type { WorkerDriver } from "./ledger.js";
import type { AttemptId } from "./task-card.js";

export type ToolCallId = string;
/** 36-character UUID identifying the current execution lease. */
export type ApprovalRunFence = string;
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };
export type ToolArgs = Readonly<Record<string, JsonValue>>;
export type ApprovalTimeoutPolicy = "keep_waiting" | "auto_cancel" | "downgrade";

export interface ApprovalCallKey {
  readonly taskId: TaskId;
  readonly attemptId: AttemptId;
  readonly toolCallId: ToolCallId;
}

export type WorkerPreToolInput = Omit<ToolHookInput, "phase" | "caller"> & ApprovalCallKey & {
  readonly phase: "before_tool_call";
  readonly caller: `worker:${TaskId}`;
  readonly runFence: ApprovalRunFence;
};

export interface PendingApproval extends ApprovalGateRequest {
  readonly sessionId: SessionId;
  readonly attemptId: AttemptId;
  readonly toolCallId: ToolCallId;
  readonly toolName: string;
  readonly expiresAt: TimestampMs;
  readonly timeoutPolicy: ApprovalTimeoutPolicy;
  readonly proposalHash?: string;
}

export type WorkerPreToolVerdict =
  | { readonly action: "allow"; readonly args: ToolArgs }
  | { readonly action: "allow_with_modified_args"; readonly modifiedArgs: ToolArgs; readonly reason: string }
  | { readonly action: "deny_silent"; readonly reason: string }
  | { readonly action: "require_human_approval"; readonly request: PendingApproval };

export type ApprovalResolution =
  | { readonly source: "human"; readonly decision: ApprovalDecision }
  | { readonly source: "timeout"; readonly decision: "auto_cancel" | "downgrade" }
  | { readonly source: "task"; readonly decision: "invalidated" };

export type ApprovalOutcome = ApprovalResolution["decision"];
export type ApprovalPhase = "pending" | "ready" | "started" | "done" | "void" | "uncertain";

export type ApprovalResolved = ApprovalCallKey & ApprovalResolution & {
  readonly approvalId: string;
  readonly sessionId: SessionId;
  readonly nodeId: NodeId;
  readonly decidedBy: string;
  readonly decidedAt: TimestampMs;
  readonly editedArgs?: ToolArgs;
};

export type SubmitApprovalResult =
  | { readonly kind: "applied" | "replayed" | "conflict" | "expired"; readonly resolution: ApprovalResolved }
  | { readonly kind: "invalid" | "unavailable"; readonly reason: string };

export interface WorkerPreToolPort {
  beforeToolCall(input: WorkerPreToolInput): Promise<WorkerPreToolVerdict>;
}

export type SecretGuardResult =
  | { readonly kind: "clean" }
  | { readonly kind: "rewrite"; readonly args: ToolArgs; readonly reasonCode: string }
  | { readonly kind: "deny"; readonly reasonCode: string };

export interface SecretGuardPort {
  inspect(toolName: string, args: ToolArgs): Promise<SecretGuardResult>;
}

export interface RiskClassifierPort {
  classify(toolName: string, args: ToolArgs): RiskLevel;
}

export type ApprovalClock = () => TimestampMs;

export interface SafeToolProposal {
  readonly args: ToolArgs;
  readonly rewritten: boolean;
  readonly toolRevision: string;
  readonly policyRevision: string;
  readonly effectScope: string;
  readonly proposedAction: string;
  readonly impactSummary: string;
}

export interface ApprovalWaitingSignal extends ApprovalCallKey {
  readonly approvalId: string;
  readonly runFence: ApprovalRunFence;
  readonly retainUntil: TimestampMs;
}

export type ApprovalResumeReceipt =
  | { readonly kind: "resumed_hot"; readonly taskId: TaskId }
  | { readonly kind: "queued_fast"; readonly taskId: TaskId }
  | { readonly kind: "cancelled"; readonly taskId: TaskId }
  | { readonly kind: "ignored"; readonly reason: "stale_attempt" | "already_consumed" | "terminal" };

export interface ApprovalCoordinatorPort {
  onApprovalWaiting(signal: ApprovalWaitingSignal): Promise<void>;
  onApprovalResolved(signal: ApprovalResolved): Promise<ApprovalResumeReceipt>;
}

export interface ApprovalResumeIntent {
  readonly eventId: string;
  readonly kind: "approval_resolved";
  readonly taskId: TaskId;
  readonly attemptId: AttemptId;
  readonly approvalId: string;
  readonly priority: "fast";
  readonly createdAt: TimestampMs;
}

export interface TaskRunBinding {
  readonly taskId: TaskId;
  readonly attemptId: AttemptId;
  readonly runFence: ApprovalRunFence | null;
}

export interface TaskExecutionFenceStore {
  getRunBinding(taskId: TaskId): TaskRunBinding | undefined;
  bindRunFence(binding: TaskRunBinding, nowMs: TimestampMs): boolean;
  rotateRunFence(expected: TaskRunBinding, nextFence: ApprovalRunFence | null, nowMs: TimestampMs): boolean;
}

export interface GuardedWorkerDriver extends WorkerDriver {
  readonly supportsPreToolGate: true;
  bindPreToolGate(gate: WorkerPreToolPort): void;
}

export interface ApprovalRecord extends ApprovalCallKey {
  readonly approvalId: string;
  readonly sessionId: SessionId;
  readonly nodeId: NodeId;
  readonly toolName: string;
  readonly riskLevel: ApprovalGateRequest["riskLevel"];
  readonly proposal: SafeToolProposal;
  readonly proposalHash: string;
  readonly requestedAt: TimestampMs;
  readonly expiresAt: TimestampMs;
  readonly timeoutPolicy: ApprovalTimeoutPolicy;
  readonly overdueAt: TimestampMs | null;
  readonly phase: ApprovalPhase;
  readonly outcome: ApprovalOutcome | null;
  readonly decidedBy: string | null;
  readonly decidedAt: TimestampMs | null;
  readonly editedArgs: ToolArgs | null;
  readonly result: Record<string, JsonValue> | null;
}

export interface CreateApprovalInput extends ApprovalCallKey {
  readonly approvalId: string;
  readonly runFence: ApprovalRunFence;
  readonly toolName: string;
  readonly riskLevel: ApprovalGateRequest["riskLevel"];
  readonly proposal: SafeToolProposal;
  readonly proposalHash: string;
  readonly timeoutPolicy: ApprovalTimeoutPolicy;
  readonly nowMs: TimestampMs;
}

export type CreateApprovalResult =
  | { readonly kind: "created" | "existing"; readonly record: ApprovalRecord }
  | { readonly kind: "conflict" | "unavailable"; readonly reason: string };

export type ResolveApprovalInput = ApprovalResolution & {
  readonly approvalId: string;
  readonly actorId: string;
  readonly now: ApprovalClock;
  readonly editedArgs?: ToolArgs;
};

export interface DueApprovalItem {
  readonly approvalId: string;
  readonly timeoutPolicy: ApprovalTimeoutPolicy;
  readonly expiresAt: TimestampMs;
}

export type MarkOverdueResult =
  | { readonly kind: "marked"; readonly record: ApprovalRecord }
  | { readonly kind: "skipped" };

export interface ApprovalStore {
  get(approvalId: string): ApprovalRecord | undefined;
  getByCallKey(key: ApprovalCallKey): ApprovalRecord | undefined;
  listByTask(taskId: TaskId): readonly ApprovalRecord[];
  createRequest(input: CreateApprovalInput): CreateApprovalResult;
  resolve(input: ResolveApprovalInput): SubmitApprovalResult;
  markOverdue(approvalId: string, now: ApprovalClock): MarkOverdueResult;
  listDuePending(nowMs: TimestampMs, limit?: number): readonly DueApprovalItem[];
  nextDueExpiresAt(): TimestampMs | undefined;
  listReady(limit?: number): readonly ApprovalRecord[];
  listStarted(limit?: number): readonly ApprovalRecord[];
  invalidateAttemptApprovals(taskId: TaskId, attemptId: AttemptId, now: ApprovalClock): number;
}
