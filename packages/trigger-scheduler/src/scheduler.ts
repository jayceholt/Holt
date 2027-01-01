import type {
  IngressInboxEnqueueInput, ScheduledWake, TriggerClaim, TriggerSettlement, TriggerStorePort,
} from "@holt/contracts";
import { planDueFires } from "./cron.js";
import { ScriptGateError, type ScriptGatePort, validSummary } from "./script-gate.js";

export interface SchedulerClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): () => void;
}
export const systemSchedulerClock: SchedulerClock = {
  now: () => Date.now(),
  setTimeout(callback, ms) {
    const timer = setTimeout(callback, ms).unref();
    return () => clearTimeout(timer);
  },
};
export type EncodeWake = (wake: ScheduledWake) => IngressInboxEnqueueInput;
export type TriggerSchedulerState = "idle" | "running" | "stopping" | "stopped" | "faulted";
const defaults = {
  tickIntervalMs: 1_000, misfireGraceMs: 60_000, leaseMs: 30_000,
  gateTimeoutMs: 5_000, maxConcurrency: 4, dueBatchLimit: 32,
};
export interface TriggerSchedulerOptions extends Partial<typeof defaults> {
  spaceId: string;
  store: TriggerStorePort;
  gate: ScriptGatePort;
  encodeWake: EncodeWake;
  clock?: SchedulerClock;
  onEnqueued?: () => void | Promise<void>;
  onError?: (error: unknown) => void | Promise<void>;
}

export class TriggerScheduler {
  private state: TriggerSchedulerState = "idle";
  private readonly clock: SchedulerClock;
  private readonly limits = { ...defaults };
  private readonly shutdown = new AbortController();
  private readonly inFlight = new Set<Promise<void>>();
  private cancelTick?: () => void;
  private ticking = false;

  constructor(private readonly options: TriggerSchedulerOptions) {
    if (!validSummary(options.spaceId)) throw new RangeError("spaceId");
    this.clock = options.clock ?? systemSchedulerClock;
    for (const key of Object.keys(defaults) as (keyof typeof defaults)[]) {
      const value = options[key] === undefined ? defaults[key] : options[key];
      if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(key);
      this.limits[key] = value;
    }
    const { gateTimeoutMs, leaseMs, tickIntervalMs } = this.limits;
    if (gateTimeoutMs >= leaseMs || Math.max(gateTimeoutMs, tickIntervalMs) > 0x7fffffff)
      throw new RangeError("Invalid scheduler timing");
  }

  getState(): TriggerSchedulerState { return this.state; }

  async start(): Promise<void> {
    if (this.state !== "idle") return;
    this.state = "running";
    await this.pump(true);
  }

  private async pump(initial = false): Promise<void> {
    try {
      await this.tickOnce();
      if (this.state !== "running") return;
      this.cancelTick = this.clock.setTimeout(() => void this.pump(), this.limits.tickIntervalMs);
    } catch (error) {
      this.fault(error);
      if (initial) throw error;
    }
  }

  async tick(): Promise<void> {
    try { await this.tickOnce(); }
    catch (error) { this.fault(error); }
  }

  private async tickOnce(): Promise<void> {
    if (this.state !== "running" || this.ticking) return;
    this.ticking = true;
    try {
      const { store, spaceId } = this.options;
      const { dueBatchLimit, misfireGraceMs, maxConcurrency, leaseMs } = this.limits;
      const now = this.clock.now();
      store.recoverExpired(spaceId, now, dueBatchLimit);
      for (const trigger of store.listDue(spaceId, now, dueBatchLimit)) {
        const plan = planDueFires(trigger, now, misfireGraceMs);
        store.materialize(trigger, plan.scheduledTimes, plan.nextFireAt, now);
      }
      while (this.state === "running" && this.inFlight.size < maxConcurrency) {
        const claim = store.claimNext(spaceId, this.clock.now(), leaseMs);
        if (!claim) break;
        const timeout = new AbortController();
        const cancel = this.clock.setTimeout(() => timeout.abort(), this.limits.gateTimeoutMs);
        const task = Promise.resolve().then(() => this.run(claim, timeout, cancel))
          .catch(error => this.fault(error)).finally(() => this.inFlight.delete(task));
        this.inFlight.add(task);
      }
    } finally { this.ticking = false; }
  }

  private async run(claim: TriggerClaim, timeout: AbortController, cancel: () => void): Promise<void> {
    const { signal } = this.shutdown;
    const { gate, store, encodeWake, onEnqueued } = this.options;
    let settlement: TriggerSettlement | undefined;
    let wake: ScheduledWake | undefined;
    try {
      if (signal.aborted) return;
      const result = await gate.check(claim, AbortSignal.any([signal, timeout.signal]));
      if (signal.aborted) return;
      timeout.signal.throwIfAborted();
      if (result.shouldWake === false) settlement = { kind: "suppressed" };
      else {
        if (result.shouldWake !== true) throw new ScriptGateError("gate_invalid_output", false);
        const { triggerId, suggestedGoal } = claim.trigger;
        const eventSummary = validSummary(result.summary) ? result.summary.trim() : suggestedGoal;
        wake = { wakeId: claim.wakeId, triggerId, suggestedGoal,
          eventSummary, createdAt: this.clock.now() };
      }
    } catch (error) {
      const failure = timeout.signal.aborted ? new ScriptGateError("gate_timeout", true)
        : error instanceof ScriptGateError ? error : new ScriptGateError("gate_failed", true);
      settlement = { kind: "failed", code: failure.code, retryable: failure.retryable };
    } finally { cancel(); }
    if (signal.aborted) return;
    if (wake) {
      try { settlement = { kind: "enqueue", input: encodeWake(wake) }; }
      catch (error) {
        this.reportError(error);
        settlement = { kind: "failed", code: "gate_invalid_output", retryable: false };
      }
    }
    if (!settlement || signal.aborted) return;
    if (store.settle(claim, settlement, this.clock.now()) && settlement.kind === "enqueue" &&
        store.getRunByWakeId(claim.wakeId)?.status === "enqueued") {
      try { await Promise.resolve(onEnqueued?.()); }
      catch (error) { this.reportError(error); }
    }
  }

  private reportError(error: unknown): void {
    try { void Promise.resolve(this.options.onError?.(error)).catch(() => {}); }
    catch { /* Reporting must never interrupt shutdown or settlement. */ }
  }

  private fault(error: unknown): void {
    if (this.state !== "running") return;
    this.state = "faulted";
    this.cancelTick?.();
    this.shutdown.abort();
    this.reportError(error);
  }

  async stop(): Promise<void> {
    if (this.state === "stopped") return;
    this.state = "stopping";
    this.cancelTick?.();
    this.shutdown.abort();
    await Promise.allSettled(this.inFlight);
    this.state = "stopped";
  }
}
