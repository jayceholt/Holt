import type { ApprovalClock, TimestampMs } from "@holt/contracts";
import type { ApprovalGateManager } from "./manager.js";

export const APPROVAL_PUMP_IDLE_MS = 30_000;
export const APPROVAL_PUMP_YIELD_MS = 5;
export const APPROVAL_PUMP_BATCH_LIMIT = 32;

export interface ApprovalDeadlineSweepResult {
  readonly count: number;
  readonly nextAt?: TimestampMs;
}

export interface ApprovalDeadlinePumpOptions {
  readonly sweep: () => ApprovalDeadlineSweepResult | Promise<ApprovalDeadlineSweepResult>;
  readonly clock?: ApprovalClock;
  readonly onError?: (error: unknown) => void;
  readonly batchLimit?: number;
  readonly idleMs?: number;
  readonly yieldMs?: number;
}

export class ApprovalDeadlinePump {
  private timer?: NodeJS.Timeout;
  private inFlight?: Promise<void>;
  private running = false;
  private referenced = false;
  private generation = 0;
  private readonly clock: ApprovalClock;
  private readonly batchLimit: number;
  private readonly idleMs: number;
  private readonly yieldMs: number;

  constructor(private readonly options: ApprovalDeadlinePumpOptions) {
    const { clock = Date.now, batchLimit = APPROVAL_PUMP_BATCH_LIMIT,
      idleMs = APPROVAL_PUMP_IDLE_MS, yieldMs = APPROVAL_PUMP_YIELD_MS } = options;
    if (typeof options.sweep !== "function" || typeof clock !== "function") throw new TypeError("Invalid sweep or clock");
    if (!Number.isSafeInteger(batchLimit) || batchLimit < 1) throw new RangeError("Invalid batchLimit");
    if (!Number.isSafeInteger(idleMs) || idleMs < 1) throw new RangeError("Invalid idleMs");
    if (!Number.isSafeInteger(yieldMs) || yieldMs < 0) throw new RangeError("Invalid yieldMs");
    this.clock = clock;
    this.batchLimit = batchLimit;
    this.idleMs = idleMs;
    this.yieldMs = yieldMs;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.generation++;
    if (!this.inFlight) this.arm(0);
  }

  stop(): void {
    this.running = false;
    this.generation++;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  async drain(): Promise<void> {
    await this.inFlight;
  }

  ref(): this {
    this.referenced = true;
    this.timer?.ref();
    return this;
  }

  unref(): this {
    this.referenced = false;
    this.timer?.unref();
    return this;
  }

  isRunning(): boolean { return this.running; }

  private arm(delay: number): void {
    const generation = this.generation;
    this.timer = setTimeout(() => {
      if (!this.running || generation !== this.generation || this.inFlight) return;
      this.timer = undefined;
      // Publish the promise before calling user code, even for a synchronous sweep.
      this.inFlight = Promise.resolve().then(() => this.tick(generation));
    }, Math.max(0, Math.min(2_147_483_647, delay)));
    if (!this.referenced) this.timer.unref();
  }

  private async tick(generation: number): Promise<void> {
    let delay = this.idleMs;
    try {
      if (!this.running || generation !== this.generation) return;
      const result = await this.options.sweep();
      if (result.count >= this.batchLimit) delay = this.yieldMs;
      else if (result.nextAt !== undefined && Number.isFinite(result.nextAt)) {
        delay = Math.max(this.yieldMs, Math.min(this.idleMs, result.nextAt - this.clock()));
      }
    } catch (error) {
      try { this.options.onError?.(error); } catch { /* Diagnostics cannot stop scheduling. */ }
    } finally {
      this.inFlight = undefined;
      // A stop/start during this sweep owes the new generation an immediate tick.
      if (this.running) this.arm(generation === this.generation ? delay : 0);
    }
  }
}

export function createManagerDeadlinePump(manager: ApprovalGateManager,
  options?: Omit<ApprovalDeadlinePumpOptions, "sweep">): ApprovalDeadlinePump {
  const batchLimit = options?.batchLimit ?? APPROVAL_PUMP_BATCH_LIMIT;
  return new ApprovalDeadlinePump({ ...options, batchLimit, async sweep() {
    const summary = await manager.resolveDue(batchLimit);
    return { count: summary.processed, nextAt: summary.nextAt };
  } });
}
