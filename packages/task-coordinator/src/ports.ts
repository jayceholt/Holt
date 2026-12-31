import type { CardSpec, TaskDispatch, CoordinatorPolicy, CoordinatorAttempt, CoordinatorCommand, CoordinatorResult, CoordinatorTaskCard, FencedAttemptReceipt, AttemptId, HookVerdictAction, RunFence, TaskId, TimestampMs } from "@holt/contracts";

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
  readonly startEventId: string;
}

export type ConfirmStartedResult =
  | { readonly ok: true; readonly turnNo: number; readonly leaseUntil: TimestampMs }
  | { readonly ok: false; readonly reason: "stale_or_expired" };

export interface SchedulerStorePort {
  readonly scheduling: {
    reserveNextSlot(now: TimestampMs | CoordinatorClock, policy?: Partial<CoordinatorPolicy>): ReservedAttemptSlot | undefined;
    confirmStarted(fence: RunFence, now: TimestampMs | CoordinatorClock, leaseMs?: number): ConfirmStartedResult;
    recomputeQueuePositions(now: TimestampMs | CoordinatorClock, queueAgingMs?: number):
      readonly { taskId: TaskId; attemptId: AttemptId; queuePosition: number }[];
  };
}
