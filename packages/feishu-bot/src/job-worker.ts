import { deliverJob, type DeliveryContext } from "./delivery.js";

export function computeRetryDelayMs(attempt: number, random = Math.random) {
  return Math.min(60_000, 1000 * 2 ** (attempt - 1)) + Math.floor(random() * 1000);
}
export interface JobWorkerOptions extends DeliveryContext {
  batchSize?: number; leaseMs?: number; maxAttempts?: number; pruneIntervalMs?: number;
  pollMs?: number; random?: () => number;
}
export interface JobWorker {
  step(): Promise<number>;
  wake(): void;
  start(): void;
  close(): Promise<void>;
}
export function runJobWorker(options: JobWorkerOptions): JobWorker {
  const { store, now = Date.now, batchSize = 10, leaseMs = 30_000, maxAttempts = 8,
    pruneIntervalMs = 3_600_000, pollMs = 1000, random } = options;
  let nextPrune = now() + pruneIntervalMs;
  let closed = false, started = false, pending = false;
  let active: Promise<number> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function batch() {
    const time = now();
    if (time >= nextPrune) {
      store.pruneCompleted(time, 100);
      nextPrune = time + pruneIntervalMs;
    }
    const jobs = store.claimBatch(time, batchSize, leaseMs);
    for (const job of jobs) {
      const { seq, claimNo } = job;
      if (claimNo > maxAttempts) { store.deadLetter(seq, claimNo); continue; }
      const outcome = await deliverJob(options, job);
      if (outcome === "done") store.complete(seq, claimNo, now());
      else if (outcome === "retry" && claimNo < maxAttempts)
        store.retry(seq, claimNo, now() + computeRetryDelayMs(claimNo, random));
      else store.deadLetter(seq, claimNo);
    }
    return jobs.length;
  }
  function step() {
    if (closed) return Promise.resolve(0);
    return active ??= batch().finally(() => { active = undefined; });
  }
  function schedule(delay: number) {
    if (closed || !started) return;
    clearTimeout(timer);
    timer = setTimeout(async () => {
      pending = false;
      // Store failures leave claims recoverable after the lease.
      const count = await step().catch(() => 0);
      schedule(pending || count === batchSize ? 0 : pollMs);
    }, delay);
  }
  function wake() {
    pending = true;
    if (!active) schedule(0);
  }
  return {
    step, wake,
    start() { if (!started) { started = true; schedule(0); } },
    async close() {
      closed = true;
      clearTimeout(timer);
      await active;
    },
  };
}
