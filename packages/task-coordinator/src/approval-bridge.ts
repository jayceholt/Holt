import { randomUUID } from "node:crypto";
import type {
  ApprovalClock, ApprovalCoordinatorPort, ApprovalExecutionPath, ApprovalExecutionStore,
  ApprovalResolved, ApprovalResumeIntent, ApprovalResumeReceipt, ApprovalRunFence, ApprovalStore,
  ApprovalWaitingSignal, AttemptId, CancelWaitingTaskInput, JsonValue, RiskClassifierPort, RiskLevel, SafeToolProposal,
  SecretGuardPort, TaskId, ToolArgs, WorkerRunBinding,
} from "@holt/contracts";

interface Attempt {
  readonly taskId: TaskId;
  readonly attemptId: AttemptId;
}

export interface HotSessionHandle extends Attempt {
  readonly runFence: ApprovalRunFence;
  wake(approvalId: string): Promise<"accepted" | "session_lost">;
  release(): Promise<void> | void;
}

export interface HotSessionRegistryPort {
  get(taskId: TaskId, attemptId: AttemptId): HotSessionHandle | undefined;
  releaseSlot(taskId: TaskId, attemptId: AttemptId, runFence: ApprovalRunFence): Promise<void> | void;
}

export interface ColdResumeQueuePort {
  enqueueFast(intent: ApprovalResumeIntent): Promise<void> | void;
}

export interface ToolExecutionRequest extends Attempt {
  readonly approvalId: string;
  readonly toolName: string;
  readonly args: ToolArgs;
  readonly signal?: AbortSignal;
  readonly proposal: SafeToolProposal;
  readonly runFence: ApprovalRunFence;
}

export interface TaskCoordinatorApprovalBridgeOptions {
  readonly approvalStore: ApprovalStore;
  readonly executionStore: ApprovalExecutionStore;
  readonly hotSessions: HotSessionRegistryPort;
  readonly coldQueue: ColdResumeQueuePort;
  readonly riskClassifier?: RiskClassifierPort;
  readonly secretGuard?: SecretGuardPort;
  readonly clock?: ApprovalClock;
  readonly generateRunFence?: () => ApprovalRunFence;
  readonly graceRetryDelayMs?: number;
  readonly maxGraceRetries?: number;
  readonly onTimerError?: (error: unknown) => void;
}

type ToolResult = Readonly<Record<string, JsonValue>>;
interface ExecutionInput extends Attempt {
  readonly binding?: WorkerRunBinding;
  readonly signal?: AbortSignal;
  readonly approvalId: string;
  readonly path: ApprovalExecutionPath;
  readonly runFence?: ApprovalRunFence;
  readonly executeTool: (req: ToolExecutionRequest) => Promise<ToolResult>;
  readonly buildDowngradePreview?: (proposal: SafeToolProposal) => ToolResult;
}

const riskRank: Record<RiskLevel, number> = {
  L0_READ: 0, L1_LOCAL_REVERSIBLE: 1, L2_EXTERNAL_WRITE: 2, L3_HIGH_SENSITIVE: 3,
};

interface Waiting extends ApprovalWaitingSignal {
  readonly requestedAt: number;
  timer?: ReturnType<typeof setTimeout>;
  retryCount: number;
  released: boolean;
}

export class TaskCoordinatorApprovalBridge implements ApprovalCoordinatorPort {
  private readonly waiting = new Map<string, Waiting>();
  private readonly knownFences = new Map<string, ApprovalRunFence>();
  private readonly retryTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly graceRetryDelayMs: number;
  private readonly maxGraceRetries: number;
  private disposed = false;
  private readonly clock: ApprovalClock;
  private readonly generateRunFence: () => ApprovalRunFence;

  constructor(private readonly options: TaskCoordinatorApprovalBridgeOptions) {
    this.graceRetryDelayMs = options.graceRetryDelayMs ?? 50;
    this.maxGraceRetries = options.maxGraceRetries ?? 5;
    if (!Number.isSafeInteger(this.graceRetryDelayMs) || this.graceRetryDelayMs < 1 ||
        !Number.isSafeInteger(this.maxGraceRetries) || this.maxGraceRetries < 0) {
      throw new RangeError("Invalid grace retry options");
    }
    this.clock = options.clock ?? Date.now;
    this.generateRunFence = options.generateRunFence ?? randomUUID;
  }

  private clearGrace(entry: Waiting) {
    clearTimeout(entry.timer);
    if (this.waiting.get(entry.approvalId) === entry) this.waiting.delete(entry.approvalId);
  }

  async onApprovalWaiting(signal: ApprovalWaitingSignal): Promise<void> {
    const { approvalId, taskId, attemptId, runFence } = signal;
    const record = this.options.approvalStore.get(approvalId);
    const binding = this.options.executionStore.getRunBinding(taskId);
    if (!record || record.taskId !== taskId || record.attemptId !== attemptId ||
        (record.phase !== "pending" && record.phase !== "ready") ||
        binding?.attemptId !== attemptId || binding.runFence !== runFence) return;
    this.knownFences.set(approvalId, runFence);
    const previous = this.waiting.get(approvalId);
    if (previous) this.clearGrace(previous);
    const entry = { ...signal, requestedAt: record.requestedAt, retryCount: 0, released: false };
    this.waiting.set(approvalId, entry);
    this.scheduleGrace(entry);
  }

  private retryDelay(count: number) {
    return Math.min(5_000, this.graceRetryDelayMs * (2 ** (count - 1)));
  }

  private scheduleGrace(entry: Waiting, overrideDelayMs?: number) {
    const remaining = overrideDelayMs ?? (this.options.executionStore.hotGraceMs - (this.clock() - entry.requestedAt));
    entry.timer = setTimeout(() => {
      void this.expireGrace(entry).catch(() => {
        this.options.onTimerError?.(new Error("Approval grace expiry failed"));
        if (!this.disposed && this.waiting.get(entry.approvalId) === entry && !entry.released &&
            entry.retryCount < this.maxGraceRetries) {
          entry.retryCount += 1;
          this.scheduleGrace(entry, this.retryDelay(entry.retryCount));
        }
      });
    }, Math.min(2_147_483_647, Math.max(0, remaining)));
    entry.timer.unref();
  }

  private async expireGrace(entry: Waiting) {
    if (this.waiting.get(entry.approvalId) !== entry) return;
    if (this.clock() - entry.requestedAt < this.options.executionStore.hotGraceMs) {
      this.scheduleGrace(entry);
      return;
    }
    const record = this.options.approvalStore.get(entry.approvalId);
    const binding = this.options.executionStore.getRunBinding(entry.taskId);
    if (!record || record.phase === "void" || binding?.status === "cancelled") {
      await this.releaseWaitingFenceOnce(entry);
      return;
    }
    if (await this.releaseExpiredGrace(entry.approvalId)) await this.dispatchAfterExpiry(entry);
  }

  private async dispatchAfterExpiry(entry: Waiting, retries = 0): Promise<void> {
    if (this.disposed) return;
    try {
      await this.dispatchCold(entry);
    } catch {
      this.options.onTimerError?.(new Error("Approval grace expiry failed"));
      if (this.disposed || retries >= this.maxGraceRetries) return;
      const timer = setTimeout(() => {
        this.retryTimers.delete(timer);
        void this.dispatchAfterExpiry(entry, retries + 1);
      }, this.retryDelay(retries + 1));
      this.retryTimers.add(timer);
      timer.unref();
    }
  }

  private async releaseWaitingFenceOnce(entry: Waiting) {
    if (entry.released) return;
    entry.released = true;
    this.clearGrace(entry);
    await this.releaseSlot(entry, entry.runFence);
  }

  async cancelWaitingTask(input: CancelWaitingTaskInput): Promise<boolean> {
    const entries = [...this.waiting.values()].filter(entry =>
      entry.taskId === input.taskId && entry.attemptId === input.attemptId);
    const cancelled = this.options.executionStore.cancelWaitingTask(input);
    if (cancelled) await Promise.all(entries.map(entry => this.releaseWaitingFenceOnce(entry)));
    return cancelled;
  }

  private async releaseSlot({ taskId, attemptId }: Attempt, fence: ApprovalRunFence) {
    const { hotSessions } = this.options;
    const session = hotSessions.get(taskId, attemptId);
    try {
      if (session?.runFence === fence) await session.release();
    } finally {
      await hotSessions.releaseSlot(taskId, attemptId, fence);
    }
  }

  private async dispatchCold({ approvalId, taskId, attemptId }: Attempt & { approvalId: string }) {
    const queued = this.options.executionStore.enqueueColdResume({ approvalId, taskId, attemptId, now: this.clock });
    if (queued.kind === "skipped") return;
    await this.options.coldQueue.enqueueFast(queued.intent);
    return queued.intent;
  }

  async releaseExpiredGrace(approvalId: string, options?: { sessionLost?: boolean }): Promise<boolean> {
    const { approvalStore, executionStore, hotSessions } = this.options;
    const record = approvalStore.get(approvalId);
    const waiting = this.waiting.get(approvalId);
    const binding = record && executionStore.getRunBinding(record.taskId);
    if (waiting && (!record || record.phase === "void" || binding?.status === "cancelled")) {
      await this.releaseWaitingFenceOnce(waiting);
      return false;
    }
    if (!record || !binding || binding.runFence === null) return false;
    const expectedFence = waiting?.runFence ?? this.knownFences.get(approvalId);
    if (expectedFence !== undefined && expectedFence !== binding.runFence) {
      if (waiting) this.clearGrace(waiting);
      return false;
    }
    const { taskId, attemptId } = record;
    if (binding.attemptId !== attemptId) return false;
    const session = hotSessions.get(taskId, attemptId);
    if (session && session.runFence !== binding.runFence) return false;
    return this.releaseFence(record, binding.runFence, waiting, !session && options?.sessionLost === true);
  }

  private async releaseFence({ approvalId, taskId, attemptId }: Attempt & { approvalId: string },
      expectedFence: ApprovalRunFence, waiting?: Waiting, sessionLost = false) {
    const released = this.options.executionStore.releaseHotGrace({
      approvalId, taskId, attemptId, expectedFence, sessionLost, now: this.clock,
    });
    if (released) {
      if (waiting) await this.releaseWaitingFenceOnce(waiting);
      else await this.releaseSlot({ taskId, attemptId }, expectedFence);
    }
    return released;
  }

  async onApprovalResolved(signal: ApprovalResolved, options?: { preserveOwner?: boolean }): Promise<ApprovalResumeReceipt> {
    const { approvalId, taskId, attemptId } = signal;
    const { approvalStore, executionStore, hotSessions } = this.options;
    const record = approvalStore.get(approvalId);
    const ineligible = { kind: "ignored", reason: "not_eligible" } as const;
    if (!record || record.taskId !== taskId || record.attemptId !== attemptId) return ineligible;
    const waiting = this.waiting.get(approvalId);
    if (signal.decision === "auto_cancel" || signal.decision === "invalidated") {
      if (record.phase !== "void" || record.outcome !== signal.decision) return ineligible;
      if (waiting) await this.releaseWaitingFenceOnce(waiting);
      return { kind: "cancelled", taskId };
    }
    const binding = executionStore.getRunBinding(taskId);
    if (record.phase === "void" && binding?.status === "cancelled" && waiting) {
      await this.releaseWaitingFenceOnce(waiting);
      return { kind: "cancelled", taskId };
    }
    if (record.phase !== "ready") return { kind: "ignored", reason: "already_consumed" };
    if (!binding || binding.attemptId !== attemptId) {
      if (waiting) this.clearGrace(waiting);
      return { kind: "ignored", reason: "stale_attempt" };
    }
    if (binding.runFence !== null) {
      const expectedFence = waiting?.runFence ?? this.knownFences.get(approvalId);
      if (expectedFence !== undefined && expectedFence !== binding.runFence) {
        if (waiting) this.clearGrace(waiting);
        return { kind: "ignored", reason: "stale_fence" };
      }
      if (binding.status !== "waiting_approval") return ineligible;
      let session = hotSessions.get(taskId, attemptId);
      let lost = false;
      if (session && session.runFence !== binding.runFence) return { kind: "ignored", reason: "stale_fence" };
      if (session && this.clock() - record.requestedAt < executionStore.hotGraceMs) {
        if (await session.wake(approvalId) === "accepted") return { kind: "resumed_hot", taskId };
        lost = true;
        session = hotSessions.get(taskId, attemptId);
        if (session && session.runFence !== binding.runFence) return { kind: "ignored", reason: "stale_fence" };
      }
      const managed = executionStore.isManagedTask?.(taskId);
      if (options?.preserveOwner || (managed && !session && !lost)) return ineligible;
      if (!await this.releaseFence(signal, binding.runFence, waiting, managed ? lost : !session)) return ineligible;
    }
    if (!await this.dispatchCold(signal)) return { kind: "ignored", reason: "already_consumed" };
    return { kind: "queued_fast", taskId };
  }

  createApprovalResolver(executeTool: ExecutionInput["executeTool"]) {
    return async ({ binding, approvalId, path }: {
      binding: WorkerRunBinding; approvalId: string; path: ApprovalExecutionPath;
    }, signal: AbortSignal) => {
      const { taskId, attemptId } = binding.fence;
      if (!this.options.secretGuard || !this.options.riskClassifier) throw new Error("Missing approval verification");
      const outcome = await this.claimAndExecute({ taskId, attemptId, approvalId, path, binding,
        runFence: binding.approvalRunFence, signal, executeTool });
      if (outcome.kind === "blocked") throw new Error(outcome.reason);
      if (outcome.kind === "executed" || outcome.kind === "denied" || outcome.kind === "downgraded") {
        return { approvalId, result: outcome.result };
      }
    };
  }

  async claimAndExecute(input: ExecutionInput) {
    const { approvalId, taskId, attemptId, path } = input;
    const { approvalStore, executionStore, secretGuard, riskClassifier } = this.options;
    const record = approvalStore.get(approvalId);
    if (!record || record.taskId !== taskId || record.attemptId !== attemptId || record.phase !== "ready") {
      return { kind: "rejected", reason: "already_claimed" } as const;
    }
    if (record.outcome === "approve" || record.outcome === "edit_args") {
      const args = record.outcome === "approve" ? record.proposal.args : record.editedArgs;
      if (!args || (secretGuard && (await secretGuard.inspect(record.toolName, args)).kind !== "clean") ||
          (riskClassifier && !(riskRank[riskClassifier.classify(record.toolName, args)] <= riskRank[record.riskLevel]))) {
        return { kind: "blocked", reason: "Re-verification failed before execution" } as const;
      }
    }
    const nextFence = input.runFence ?? (path === "cold" ? this.generateRunFence() : undefined);
    if (!nextFence) return { kind: "rejected", reason: "stale_or_ineligible" } as const;
    const key = { approvalId, taskId, attemptId };
    if (input.signal?.aborted) return { kind: "rejected", reason: "stale_or_ineligible" } as const;
    const claimed = executionStore.claimApprovedExecution({ ...key, path, nextFence, now: this.clock,
      ...(input.binding && { binding: input.binding }) });
    const waiting = this.waiting.get(approvalId);
    if (!claimed.ok) {
      // SQLite rechecks attempt, waiting status, deadline and the worker's original fence.
      if (path === "hot" && claimed.reason === "stale_or_ineligible" &&
          (!waiting || waiting.runFence === nextFence) &&
          this.clock() - record.requestedAt >= executionStore.hotGraceMs &&
          approvalStore.get(approvalId)?.phase === "ready" &&
          await this.releaseFence(key, nextFence, waiting)) {
        const intent = await this.dispatchCold(key);
        if (intent) return { kind: "fallback_cold", intent } as const;
      }
      return { kind: "rejected", reason: claimed.reason } as const;
    }
    if (this.knownFences.get(approvalId) === nextFence) this.knownFences.delete(approvalId);
    if (path === "hot" && waiting?.runFence === nextFence) this.clearGrace(waiting);
    const { runFence, proposal } = claimed;
    if (claimed.outcome === "reject") return { kind: "denied", result: claimed.result!, runFence } as const;
    if (claimed.outcome === "downgrade") {
      return { kind: "downgraded", result: claimed.result!, preview: input.buildDowngradePreview?.(proposal), runFence } as const;
    }
    const result = await input.executeTool({ ...key, ...(input.signal && { signal: input.signal }), toolName: record.toolName, args: claimed.effectiveArgs!, proposal, runFence });
    const completed = executionStore.completeApprovedExecution({ ...key, runFence, result, now: this.clock });
    return { kind: completed ? "executed" : "stale_completion", result, runFence } as const;
  }

  dispose(): void {
    this.disposed = true;
    this.knownFences.clear();
    for (const timer of this.retryTimers) clearTimeout(timer);
    this.retryTimers.clear();
    for (const entry of this.waiting.values()) this.clearGrace(entry);
  }
}
