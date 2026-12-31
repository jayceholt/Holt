import type {
  TaskId, AttemptId, ApprovalClock, ApprovalCoordinatorPort, ApprovalExecutionStore, ApprovalRecord, ApprovalResolved,
  ApprovalStore, MailboxEvent, PendingApprovalCursor, ReadyApprovalCursor, TimestampMs,
} from "@holt/contracts";
import { APPROVAL_PUMP_BATCH_LIMIT, type ApprovalDeadlinePump } from "./deadline-pump.js";
import type { ApprovalGateManager } from "./manager.js";

export interface MailboxRecoveryCursor {
  readonly createdAt: TimestampMs;
  readonly eventId: string;
}

export interface ApprovalOutboundMailboxPort {
  listUnconsumedOutbound(limit?: number, after?: MailboxRecoveryCursor): readonly MailboxEvent[];
  /**
   * Delivery is at least once across a crash before acknowledgement (M4 §3.8).
   * Consumers MUST deduplicate idempotently by the stable event.eventId.
   */
  deliver(event: MailboxEvent): Promise<void> | void;
  markConsumed(eventId: string, nowMs: TimestampMs): void;
}

export interface ApprovalRecoveryOptions {
  readonly isAttemptLive?: (taskId: TaskId, attemptId: AttemptId) => boolean | Promise<boolean>;
  readonly approvalStore: ApprovalStore;
  readonly executionStore: ApprovalExecutionStore;
  readonly manager: ApprovalGateManager;
  readonly coordinator: ApprovalCoordinatorPort;
  readonly verifyCoordinatorOwnership: () => boolean | Promise<boolean>;
  readonly mailbox?: ApprovalOutboundMailboxPort;
  readonly clock?: ApprovalClock;
  readonly batchLimit?: number;
  readonly onRecoveryError?: (stage: string, error: unknown) => void;
}

export interface ApprovalRecoveryReport {
  readonly ownershipVerified: boolean;
  readonly dueProcessed: number;
  readonly dueResolved: number;
  readonly dueMarkedOverdue: number;
  readonly startedMarkedUncertain: number;
  readonly pendingFencesReleased: number;
  readonly readyFencesReleased: number;
  readonly readyReplayed: number;
  readonly mailboxReplayed: number;
}

// A legacy port may ignore the cursor and return the same full page repeatedly.
function* scan<T, Cursor>(
  limit: number,
  list: (limit: number, after?: Cursor) => readonly T[],
  key: (item: T) => string,
  cursor: (last: T) => Cursor | undefined,
): Generator<T> {
  const seen = new Set<string>();
  let after: Cursor | undefined;
  for (;;) {
    const page = list(limit, after);
    const before = seen.size;
    for (const item of page) {
      const id = key(item);
      if (seen.has(id)) continue;
      seen.add(id);
      yield item;
    }
    if (seen.size === before || page.length < limit) break;
    after = cursor(page[page.length - 1]!);
    if (!after) break;
  }
}

export function approvalSignal(record: ApprovalRecord): ApprovalResolved {
  const { approvalId, taskId, attemptId, toolCallId, sessionId, nodeId, decidedBy, decidedAt,
    outcome, editedArgs } = record;
  if (!decidedBy?.trim() || decidedAt === null || !Number.isSafeInteger(decidedAt) || decidedAt < 0) {
    throw new Error("Missing approval decision metadata");
  }
  const key = { approvalId, taskId, attemptId, toolCallId, sessionId, nodeId, decidedBy, decidedAt };
  switch (outcome) {
    case "downgrade": return { ...key, source: "timeout", decision: outcome };
    case "edit_args":
      if (!editedArgs) throw new Error("Missing edited arguments");
      return { ...key, source: "human", decision: outcome, editedArgs };
    case "approve":
    case "reject": return { ...key, source: "human", decision: outcome };
    default: throw new Error("Invalid ready approval outcome");
  }
}

export class ApprovalRecovery {
  private readonly batchLimit: number;

  constructor(private readonly options: ApprovalRecoveryOptions) {
    this.batchLimit = options.batchLimit ?? APPROVAL_PUMP_BATCH_LIMIT;
    if (!Number.isSafeInteger(this.batchLimit) || this.batchLimit < 1) throw new RangeError("Invalid batchLimit");
  }

  private reportError(stage: string, error: unknown): void {
    try { this.options.onRecoveryError?.(stage, error); } catch { /* Continue replay. */ }
  }

  async recoverOnStartup(stage: "all" | "started" | "remaining" = "all",
    confirmedLost?: (taskId: TaskId, attemptId: AttemptId) => boolean): Promise<ApprovalRecoveryReport> {
    const report = {
      ownershipVerified: (await this.options.verifyCoordinatorOwnership()) === true,
      dueProcessed: 0, dueResolved: 0, dueMarkedOverdue: 0, startedMarkedUncertain: 0,
      pendingFencesReleased: 0, readyFencesReleased: 0, readyReplayed: 0, mailboxReplayed: 0,
    };
    if (!report.ownershipVerified) return Object.freeze(report);
    const { manager, approvalStore, executionStore, clock = Date.now, coordinator, mailbox } = this.options;
    const limit = this.batchLimit;
    if (stage !== "started") for (;;) {
      const summary = await manager.resolveDue(limit, { deferReadyReplay: true });
      report.dueProcessed += summary.processed;
      report.dueResolved += summary.resolved;
      report.dueMarkedOverdue += summary.markedOverdue;
      if (summary.processed < limit || summary.resolved + summary.markedOverdue === 0) break;
    }

    const seenStarted = new Set<string>();
    // Live rows stay at the head of this cursorless query. Read past them on the next batch.
    let retained = 0;
    if (stage !== "remaining") for (;;) {
      const records = approvalStore.listStarted(limit + retained).filter(r => !seenStarted.has(r.approvalId));
      if (!records.length) break;
      for (const { approvalId, taskId, attemptId } of records) {
        seenStarted.add(approvalId);
        const live = await this.options.isAttemptLive?.(taskId, attemptId);
        if (stage === "started" ? live === true || confirmedLost?.(taskId, attemptId) !== true :
            live ?? executionStore.isManagedTask?.(taskId)) {
          retained++;
          continue;
        }
        if (executionStore.markStartedUncertain({ approvalId, taskId, attemptId, now: clock })) {
          report.startedMarkedUncertain++;
        }
      }
    }

    if (stage === "started") return Object.freeze(report);
    const { isAttemptLive } = this.options;
    async function release({ approvalId, taskId, attemptId }: ApprovalRecord) {
      // Without an authoritative registry, absence of a managed session proves nothing.
      if (stage === "remaining" && !confirmedLost?.(taskId, attemptId)) return "retained";
      if (await isAttemptLive?.(taskId, attemptId) ?? executionStore.isManagedTask?.(taskId)) return "retained";
      const binding = executionStore.getRunBinding(taskId);
      return binding && binding.attemptId === attemptId && binding.status === "waiting_approval" &&
        binding.runFence !== null && executionStore.releaseHotGrace({
          approvalId, taskId, attemptId, expectedFence: binding.runFence, sessionLost: true, now: clock,
        });
    }

    if (!approvalStore.listPending) {
      this.reportError("pending_scan", new Error("ApprovalStore does not support listPending"));
    } else {
      for (const record of scan<ApprovalRecord, PendingApprovalCursor>(
        limit, approvalStore.listPending.bind(approvalStore), r => r.approvalId,
        ({ expiresAt, approvalId }) => ({ expiresAt, approvalId }),
      )) {
        if (await release(record) === true) report.pendingFencesReleased++;
      }
    }
    for (const record of scan<ApprovalRecord, ReadyApprovalCursor>(
      limit, approvalStore.listReady.bind(approvalStore), r => r.approvalId,
      ({ decidedAt, approvalId }) => decidedAt === null ? undefined : { decidedAt, approvalId },
    )) {
      try {
        const released = await release(record);
        if (released === true) report.readyFencesReleased++;
        await coordinator.onApprovalResolved(approvalSignal(record), { preserveOwner: released === "retained" });
        report.readyReplayed++;
      } catch (error) {
        this.reportError("ready_replay", error);
      }
    }
    if (mailbox) {
      for (const event of scan<MailboxEvent, MailboxRecoveryCursor>(
        limit, mailbox.listUnconsumedOutbound.bind(mailbox), e => e.eventId,
        ({ createdAt, eventId }) => ({ createdAt, eventId }),
      )) {
        if (event.direction !== "outbound" || !event.eventId.startsWith("approval:")) continue;
        try {
          await mailbox.deliver(event);
          mailbox.markConsumed(event.eventId, clock());
          report.mailboxReplayed++;
        } catch (error) {
          this.reportError("mailbox_replay", error);
        }
      }
    }
    return Object.freeze(report);
  }
}

type ShutdownHook = () => void | Promise<void>;
export interface GracefulApprovalShutdownOptions {
  readonly stopAcceptingToolCalls?: ShutdownHook;
  readonly deadlinePump: Pick<ApprovalDeadlinePump, "stop" | "drain">;
  readonly stopClaimingRecoveryTasks?: ShutdownHook;
  readonly drainInFlightTransactions?: ShutdownHook;
  readonly releaseHotSessionsAndSlots?: ShutdownHook;
  readonly closeStateStore: ShutdownHook;
}

export async function shutdownApprovalSystem(options: GracefulApprovalShutdownOptions): Promise<void> {
  const errors: unknown[] = [];
  for (const step of [
    () => options.stopAcceptingToolCalls?.(),
    () => options.deadlinePump.stop(),
    () => options.deadlinePump.drain(),
    () => options.stopClaimingRecoveryTasks?.(),
    () => options.drainInFlightTransactions?.(),
    () => options.releaseHotSessionsAndSlots?.(),
    () => options.closeStateStore(),
  ]) {
    try { await step(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw errors[0];
}
