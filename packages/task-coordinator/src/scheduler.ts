import {
  DEFAULT_COORDINATOR_POLICY, type AttemptRuntimePort, type CoordinatorPolicy, type RunFence, type TimestampMs,
} from "@holt/contracts";
import type { CoordinatorClock, ReservedAttemptSlot, SchedulerStorePort } from "./ports.js";

export type ScheduleDispatchResult =
  | { readonly slot: ReservedAttemptSlot; readonly started: false; readonly lateStartStopped?: true }
  | { readonly slot: ReservedAttemptSlot; readonly started: true; readonly turnNo: number; readonly leaseUntil: TimestampMs };

export interface TaskSchedulerOptions {
  store: SchedulerStorePort;
  runtime?: AttemptRuntimePort;
  now?: CoordinatorClock;
  policy?: Partial<CoordinatorPolicy>;
  workerRuntime?: boolean;
}

export class TaskScheduler {
  private readonly store: SchedulerStorePort;
  private readonly runtime: AttemptRuntimePort | undefined;
  private readonly now: CoordinatorClock;
  private readonly policy: CoordinatorPolicy;

  constructor(private readonly options: TaskSchedulerOptions) {
    this.store = options.store;
    this.runtime = options.runtime;
    this.now = options.now ?? Date.now;
    this.policy = { ...DEFAULT_COORDINATOR_POLICY, ...options.policy };
  }

  reserveNext() {
    return this.store.scheduling.reserveNextSlot(this.now, this.policy, { workerRuntime: this.options.workerRuntime });
  }

  confirmStarted(fence: RunFence) {
    return this.store.scheduling.confirmStarted(fence, this.now, this.policy.leaseMs, { workerRuntime: this.options.workerRuntime });
  }

  recomputeQueue() {
    return this.store.scheduling.recomputeQueuePositions(this.now, this.policy.queueAgingMs);
  }

  async dispatchOnce(): Promise<ScheduleDispatchResult | undefined> {
    const slot = this.reserveNext();
    if (!slot) return undefined;
    if (!this.runtime) return { slot, started: false };

    const { fence, dispatch, spec, baseOid } = slot;
    // The durable start event remains pending for replay on a transport failure.
    try { await this.runtime.start({ fence, dispatch, spec, baseOid }); }
    catch { return { slot, started: false }; }
    let confirm;
    try {
      confirm = this.confirmStarted(fence);
    } catch (error) {
      try {
        await this.runtime.stop(fence);
      } catch {
        // Preserve the primary confirmation error while still attempting teardown.
      }
      throw error;
    }
    if (!confirm.ok) {
      try {
        if (await this.runtime.stop(fence) === "stopped") return { slot, started: false, lateStartStopped: true };
      } catch { /* Lease sweep will enqueue a durable stop. */ }
      return { slot, started: false };
    }
    return { slot, started: true, turnNo: confirm.turnNo, leaseUntil: confirm.leaseUntil };
  }

  dispatchAll(maxDispatches = 1000) {
    return this.scheduleAll(maxDispatches);
  }

  async scheduleAll(maxDispatches = 1000): Promise<readonly ScheduleDispatchResult[]> {
    const results: ScheduleDispatchResult[] = [];
    while (results.length < maxDispatches) {
      const result = await this.dispatchOnce();
      if (!result) break;
      results.push(result);
    }
    return results;
  }
}
