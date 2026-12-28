import type { AttemptId, HookVerdictAction, RunFence, TaskId, TimestampMs } from "@holt/contracts";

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
