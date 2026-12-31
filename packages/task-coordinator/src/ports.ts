import type { ApprovalGateDecision, ApprovalGateRequest, TaskApprovalBinding, AttemptStatus, MailboxEvent,
  CardSpec, TaskDispatch, CoordinatorPolicy, CoordinatorAttempt, CoordinatorCommand, CoordinatorResult, CoordinatorTaskCard, FencedAttemptReceipt, AttemptId, HookVerdictAction, RunFence, TaskId, TimestampMs } from "@holt/contracts";

export interface CardInboxTx {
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

export type CoordinatorClock = () => TimestampMs;

export interface ApprovalEditGuardPort {
  evaluateEditedArgs(input: {
    readonly taskId: TaskId;
    readonly attemptId: AttemptId;
    readonly actionRef: string;
    readonly editedArgs: Readonly<Record<string, unknown>>;
  }): HookVerdictAction;
}

type Command<K extends CoordinatorCommand["kind"]> = Extract<CoordinatorCommand, { kind: K }>;
type Options = { nowMs: TimestampMs };
type InboxOptions = Options & { cardInbox: CardInboxTx };

export interface CoordinatorCommandStorePort {
  getCard(taskId: TaskId): CoordinatorTaskCard | undefined;
  listAttempts(taskId: TaskId): readonly CoordinatorAttempt[];
  dispatchCard(command: Command<"dispatch">, opts: Options & {
    attemptId: AttemptId; queueAgingMs?: number;
  }): CoordinatorResult;
  steerCard(command: Command<"steer">, opts: InboxOptions): CoordinatorResult;
  supersedeAndRestartCard(command: Command<"supersede_and_restart">, opts: InboxOptions & {
    newAttemptId: AttemptId; queueAgingMs?: number;
  }): CoordinatorResult;
  cancelCard(command: Command<"cancel">, opts: InboxOptions & { agingMs?: number }): CoordinatorResult;
  readonly attempts: {
    getApprovalBinding(approvalId: string): TaskApprovalBinding | undefined;
    listApprovalBindings(attemptId: AttemptId): readonly TaskApprovalBinding[];
    requestApproval(input: RequestApprovalInput): RequestApprovalResult;
    resolveApproval(decision: ApprovalGateDecision, opts: RecoveryOptions & {
      now: Time; editGuard?: ApprovalEditGuardPort; reapprovalId?: string;
    }): ResolveApprovalResult;
    beginExecutingApproval(approvalId: string, fence: RunFence, now: Time): BeginExecutingApprovalResult;
    closeApproval(approvalId: string, attemptId: AttemptId): boolean;
    applyAttemptReceipt(input: FencedAttemptReceipt, now: Time, cardInbox: CardInboxTx): AttemptReceiptResult;
    listAttemptArtifacts(taskId: TaskId): readonly (Pick<CoordinatorAttempt,
      "attemptId" | "attemptNo" | "status" | "artifactRefs"> & {
        readonly superseded: boolean; readonly isCurrent: boolean;
      })[];
    applyCompletionReceipt(
      receipt: FencedAttemptReceipt,
      now: TimestampMs | CoordinatorClock,
      cardInbox: CardInboxTx,
    ):
      | { readonly kind: "settled"; readonly taskId: TaskId; readonly attemptId: AttemptId; readonly revision: number }
      | { readonly kind: "continue_card_inbox" }
      | { readonly kind: "rejected"; readonly reason: string };
  };
}

export interface ReservedAttemptSlot {
  readonly fence: RunFence;
  readonly dispatch: TaskDispatch;
  readonly spec: CardSpec;
  readonly baseOid: string;
  readonly ticket: number;
  readonly revision: number;
  readonly startDeadline: TimestampMs;
  readonly gateFence?: string;
  readonly startEventId: string;
}

export type ConfirmStartedResult =
  | { readonly ok: true; readonly gateFence?: string; readonly turnNo: number; readonly leaseUntil: TimestampMs }
  | { readonly ok: false; readonly reason: "stale_or_expired" };

export interface SchedulerStorePort {
  readonly scheduling: {
    heartbeatAttempt(fence: RunFence, now: Time, leaseMs?: number): HeartbeatResult;
    sweepExpiredLeasesAndHot(now: Time): readonly SweptAttempt[];
    markDrainingForSessionLost(fence: RunFence, now: Time, stopReason?: "session_lost" | "protocol_fault"): boolean;
    confirmStopped(fence: RunFence, now: Time, opts?: RecoveryOptions & {
      recoveryStatus?: "queued" | "failed";
    }): ConfirmStoppedResult;
    verifyAndRepairOnStartup(now: Time, opts?: RecoveryOptions): StartupRepairResult;
    reserveNextSlot(now: TimestampMs | CoordinatorClock, policy?: Partial<CoordinatorPolicy>, options?: { workerRuntime?: boolean }): ReservedAttemptSlot | undefined;
    confirmStarted(fence: RunFence, now: TimestampMs | CoordinatorClock, leaseMs?: number, options?: { workerRuntime?: boolean }): ConfirmStartedResult;
    recomputeQueuePositions(now: TimestampMs | CoordinatorClock, queueAgingMs?: number):
      readonly { taskId: TaskId; attemptId: AttemptId; queuePosition: number }[];
  };
}

export interface MailboxPort {
  get?(eventId: string): MailboxEvent | undefined;
  listPending(direction?: "inbound" | "outbound", limit?: number): MailboxEvent[];
  ack(eventId: string): boolean;
}

export type LifecycleStorePort = CoordinatorCommandStorePort & SchedulerStorePort;
type Time = TimestampMs | CoordinatorClock;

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

export type HeartbeatResult = { ok: true; leaseUntil: TimestampMs } | { ok: false; reason: "stale_or_expired" };
export type SweptAttempt = RunFence & { readonly status: AttemptStatus };
export type WorkerRecoveryMode = "resume_approval" | "replace_attempt" | "fail_uncertain" | "finish_terminal";
export type ConfirmStoppedResult =
  | { readonly ok: true; readonly taskId: TaskId; readonly attemptId: AttemptId;
      readonly status: AttemptStatus; readonly requeued: boolean;
      readonly recoveryMode?: WorkerRecoveryMode; readonly replacementAttemptId?: AttemptId }
  | { readonly ok: false; readonly reason: "stale_or_not_draining" };
export interface StartupRepairResult {
  readonly starting: readonly RunFence[];
  readonly held: readonly RunFence[];
  readonly draining: readonly RunFence[];
  readonly repairedQueueCount: number;
  readonly revokedClaimAttempts: number;
}
export interface RecoveryOptions {
  cardInbox?: CardInboxTx;
  queueAgingMs?: number;
}
