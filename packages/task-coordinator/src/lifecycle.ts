import {
  DEFAULT_COORDINATOR_POLICY, validateRunFence, type AttemptRuntimePort, type AttemptStart, type AttemptWakeReason,
  type CoordinatorPolicy, type MailboxEvent, type NodeId, type RunFence,
} from "@holt/contracts";
import type { TaskCoordinator } from "./coordinator.js";
import type { TaskScheduler, ScheduleDispatchResult } from "./scheduler.js";
import type { CardInboxTx, CoordinatorClock, LifecycleStorePort, MailboxPort, StartupRepairResult, SweptAttempt } from "./ports.js";

export interface CoordinatorLifecycleOptions {
  workerRuntime?: boolean;
  coordinator: TaskCoordinator;
  scheduler: TaskScheduler;
  store: LifecycleStorePort;
  mailbox: MailboxPort;
  cardInbox: CardInboxTx;
  resolveRuntime: (nodeId: NodeId) => AttemptRuntimePort | undefined;
  now?: CoordinatorClock;
  policy?: Partial<CoordinatorPolicy>;
  verifySchema?: () => void;
  onBroadcastEvent?: (event: MailboxEvent) => Promise<void> | void;
}

export interface MailboxReplayResult {
  started: number;
  woken: number;
  stopped: number;
  broadcasted: number;
  skipped: number;
  errors: number;
}

export interface LifecycleTickResult {
  swept: readonly SweptAttempt[];
  replayed: MailboxReplayResult;
  dispatched: readonly ScheduleDispatchResult[];
}

export interface StartupRecoveryResult extends LifecycleTickResult {
  repaired: StartupRepairResult;
}

export class CoordinatorLifecycle {
  private readonly now: CoordinatorClock;
  private readonly policy: CoordinatorPolicy;

  constructor(private readonly options: CoordinatorLifecycleOptions) {
    this.now = options.now ?? Date.now;
    this.policy = { ...DEFAULT_COORDINATOR_POLICY, ...options.policy };
  }

  heartbeatAttempt(fence: RunFence) {
    return this.options.store.scheduling.heartbeatAttempt(fence, this.now, this.policy.leaseMs);
  }

  sweepTimeouts() {
    return this.options.store.scheduling.sweepExpiredLeasesAndHot(this.now);
  }

  confirmStopped(fence: RunFence, options?: "queued" | "failed" | {
    recoveryStatus?: "queued" | "failed";
  }) {
    return this.options.store.scheduling.confirmStopped(fence, this.now, {
      ...(typeof options === "string" ? { recoveryStatus: options } : options),
      cardInbox: this.options.cardInbox, queueAgingMs: this.policy.queueAgingMs,
    });
  }

  private replayTail = Promise.resolve();

  // Recovery evidence also applies to subsequent retries of this generation.
  private protectedRuns: readonly RunFence[] = [];

  replayOutboundMailbox(protectedRuns?: readonly RunFence[]): Promise<MailboxReplayResult> {
    const replay = this.replayTail.then(() => {
      if (protectedRuns) this.protectedRuns = protectedRuns;
      return this.replayPending();
    });
    this.replayTail = replay.then(() => undefined, () => undefined);
    return replay;
  }

  private async replayPending(): Promise<MailboxReplayResult> {
    const { mailbox, coordinator, store, resolveRuntime, onBroadcastEvent } = this.options;
    const counts = { started: 0, woken: 0, stopped: 0, broadcasted: 0, skipped: 0, errors: 0 };
    const failedFences = new Set<string>();
    const broadcasts: MailboxEvent[] = [];
    const pending = [...mailbox.listPending("outbound")];
    for (const event of pending) {
      if (event.eventId.startsWith("approval:")) continue;
      const { kind } = event.payload;
      if (kind === "task.updated" || kind === "approval.requested" || kind === "approval.resolved") {
        broadcasts.push(event);
        continue;
      }
      if (kind !== "attempt.start" && kind !== "attempt.wake" && kind !== "attempt.stop") {
        counts.skipped++;
        continue;
      }
      let key: string | undefined;
      try {
        const checkedFence = validateRunFence(event.payload.fence);
        if (!checkedFence.ok) {
          counts.errors++;
          counts.skipped++;
          continue;
        }
        const fence: RunFence = {
          taskId: checkedFence.value.taskId,
          attemptId: checkedFence.value.attemptId,
          nodeId: checkedFence.value.nodeId,
          runEpoch: checkedFence.value.runEpoch,
        };
        key = `${fence.attemptId}:${fence.runEpoch}`;
        if (failedFences.has(key)) {
          counts.skipped++;
          continue;
        }
        const fail = () => {
          if (key) failedFences.add(key);
          counts.errors++;
          counts.skipped++;
        };
        if (kind !== "attempt.stop") {
          const card = coordinator.getCard(fence.taskId);
          const attempt = coordinator.listAttempts(fence.taskId).find(a => a.attemptId === fence.attemptId);
          const current = card?.currentAttemptId === fence.attemptId && attempt?.status === "running" &&
            attempt.nodeId === fence.nodeId && attempt.runEpoch === fence.runEpoch;
          // A held start is already confirmed. Only a live held writer may receive a wake.
          const eligible = current && (kind === "attempt.start" ? attempt.slotPhase === "starting" :
            attempt.slotPhase === "held" && attempt.leaseUntil !== null && attempt.leaseUntil > this.now() &&
            ((event.payload.reason !== "approval_resolved" &&
              (event.payload.reason !== "run_confirmed" || event.payload.turnNo === undefined)) ||
              (Number.isSafeInteger(event.payload.turnNo) && attempt.turnNo === event.payload.turnNo)));
          if (!eligible) {
            mailbox.ack(event.eventId);
            counts.skipped++;
            continue;
          }
        }
        const runtime = resolveRuntime(fence.nodeId);
        if (!runtime) {
          fail();
          continue;
        }
        if (kind === "attempt.start") {
          const { dispatch, spec, baseOid } = event.payload as unknown as AttemptStart;
          try {
            await runtime.start({ fence, dispatch, spec, baseOid });
          } catch (error) {
            if ((error as { code?: string } | null)?.code === "stale_epoch") mailbox.ack(event.eventId);
            fail();
            continue;
          }
          const confirmed = store.scheduling.confirmStarted(fence, this.now, this.policy.leaseMs,
            { workerRuntime: this.options.workerRuntime });
          if (confirmed.ok) {
            counts.started++;
            if (confirmed.gateFence) {
              const id = JSON.stringify(["attempt.wake", fence.attemptId, fence.runEpoch, "run_confirmed"]);
              const wake = mailbox.get ? mailbox.get(id) : mailbox.listPending("outbound").find(item => item.eventId === id);
              if (wake && !wake.consumed && wake.direction === "outbound") pending.push(wake);
            }
          } else {
            const latest = coordinator.listAttempts(fence.taskId).find(a => a.attemptId === fence.attemptId);
            const latestCard = coordinator.getCard(fence.taskId);
            const alreadyHeld = latestCard?.currentAttemptId === fence.attemptId &&
              latest?.slotPhase === "held" && latest.runEpoch === fence.runEpoch &&
              (latest.status === "running" || latest.status === "waiting_approval");
            if (!alreadyHeld) {
              if (await runtime.stop(fence) !== "stopped") { fail(); continue; }
            }
            counts.skipped++;
          }
        } else if (kind === "attempt.wake") {
          const result = await runtime.wake(fence, event.payload.reason as AttemptWakeReason);
          if (result === "session_lost") {
            if (this.protectedRuns.some(r => r.attemptId === fence.attemptId && r.runEpoch === fence.runEpoch &&
                r.nodeId === fence.nodeId && r.taskId === fence.taskId)) {
              counts.skipped++;
              continue;
            }
            store.scheduling.markDrainingForSessionLost(fence, this.now);
            if (event.payload.reason === "run_confirmed") { fail(); continue; }
          } else if (result === "accepted") {
            counts.woken++;
          } else {
            fail();
            continue;
          }
        } else {
          if (await runtime.stop(fence) !== "stopped") { fail(); continue; }
          this.confirmStopped(fence);
          counts.stopped++;
        }
        mailbox.ack(event.eventId);
      } catch {
        if (key) failedFences.add(key);
        counts.errors++;
        counts.skipped++;
      }
    }
    for (const event of broadcasts) {
      if (!onBroadcastEvent) { counts.skipped++; continue; }
      try {
        await onBroadcastEvent(event);
        mailbox.ack(event.eventId);
        counts.broadcasted++;
      } catch {
        counts.errors++;
      }
    }
    return counts;
  }

  markLost(fence: RunFence) {
    return this.options.store.scheduling.markDrainingForSessionLost(fence, this.now);
  }

  repairQueuesAndClaims() {
    return this.options.store.scheduling.verifyAndRepairOnStartup(this.now, {
      cardInbox: this.options.cardInbox, queueAgingMs: this.policy.queueAgingMs,
    });
  }

  async recoverOnStartup(): Promise<StartupRecoveryResult> {
    this.options.verifySchema?.();
    const repaired = this.repairQueuesAndClaims();
    return { repaired, ...await this.tick() };
  }

  async tick(): Promise<LifecycleTickResult> {
    const swept = this.sweepTimeouts();
    const replayed = await this.replayOutboundMailbox();
    const dispatched = await this.options.scheduler.dispatchAll();
    return { swept, replayed, dispatched };
  }
}
