import {
  validateDriverStepResult, workerReceiptId, type AttemptWakeReason, type EngineSession, type WorkerDriverV2,
} from "@holt/contracts";
import type { CheckpointOptions, EngineSessionCreateInput, EngineSessionHandle } from "./ports.js";
import { loadVerifiedStaticPrefix, WorkerPrefixMismatchError } from "./prefix-loader.js";

export class WakeLatch {
  private generation = 0;
  private readonly waiters = new Set<() => void>();

  snapshot() { return this.generation; }

  signal() {
    this.generation++;
    for (const resolve of this.waiters) resolve();
  }

  wait(observed: number, timeoutMs?: number): Promise<void> {
    if (observed !== this.generation) return Promise.resolve();
    return new Promise(resolve => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (timer !== undefined) clearTimeout(timer);
        this.waiters.delete(finish);
        resolve();
      };
      this.waiters.add(finish);
      if (timeoutMs !== undefined) {
        timer = setTimeout(finish, Math.max(1, Math.min(timeoutMs, 2_147_483_647)));
      }
    });
  }
}

class ProtocolError extends Error {}

export class CheckpointSessionLoop implements EngineSessionHandle {
  private readonly latch = new WakeLatch();
  private stopped = false;
  private needsStep = true;
  private pendingApprovalWake = false;
  private stopConfirmed = false;
  private stopInFlight?: Promise<"stopped" | "unconfirmed">;
  private session?: EngineSession;
  private running?: Promise<"stopped" | "unconfirmed">;

  constructor(private readonly input: EngineSessionCreateInput, private readonly driver: WorkerDriverV2,
    private readonly options: CheckpointOptions) {}

  async wake(reason: AttemptWakeReason): Promise<"accepted" | "session_lost"> {
    if (this.stopped) return "session_lost";
    if (reason === "approval_resolved") this.pendingApprovalWake = true;
    this.latch.signal();
    if (reason === "run_confirmed") this.running ??= Promise.resolve().then(() => this.run());
    return "accepted";
  }

  async stop(): Promise<"stopped" | "unconfirmed"> {
    this.stopped = true;
    this.latch.signal();
    if (!this.session) return this.running ?? "stopped";
    if (await this.stopSessionOnce() === "unconfirmed") return "unconfirmed";
    await this.running;
    return "stopped";
  }

  private stopSessionOnce(): Promise<"stopped" | "unconfirmed"> {
    const session = this.session;
    if (!session || this.stopConfirmed) return Promise.resolve("stopped");
    if (this.stopInFlight) return this.stopInFlight;
    this.stopInFlight = (async () => {
      try {
        const result = await session.stop();
        if (result === "stopped") this.stopConfirmed = true;
        return result;
      } catch { return "unconfirmed" as const; }
    })().finally(() => { this.stopInFlight = undefined; });
    return this.stopInFlight;
  }

  private async run(): Promise<"stopped" | "unconfirmed"> {
    try {
      if (!this.stopped) await this.checkpoints();
    } catch (error) {
      if (this.stopped) return this.stopSessionOnce();
      this.stopped = true;
      const reason = error instanceof ProtocolError || error instanceof WorkerPrefixMismatchError
        ? "protocol_fault" : "session_lost";
      try {
        const notified = this.options.onSessionFault?.(this.input.start.fence, reason, error);
        void Promise.resolve(notified).catch(() => {});
      } catch { /* An observer must not prevent cleanup. */ }
    }
    this.stopped = true;
    return this.stopSessionOnce();
  }

  private async checkpoints() {
    const { start } = this.input;
    const { fence } = start;
    const { checkpoint, runLookup, prefixLoader, receiptSink, now = Date.now, leaseMs = 30000 } = this.options;
    const initial = runLookup.getActiveRun(fence);
    if (!initial) return;
    if (initial.engine !== this.driver.engine || initial.engine !== start.dispatch.engine) {
      throw new ProtocolError("Engine mismatch");
    }
    const { prefix, model } = initial;
    if (prefix.staticPrefixHash !== start.spec.staticPrefixHash) throw new WorkerPrefixMismatchError();
    const systemStatic = await loadVerifiedStaticPrefix(prefixLoader, prefix);
    if (this.stopped || !runLookup.getActiveRun(fence)) return;
    const tools = this.options.createToolPort?.(initial) ?? {
      async invoke() { return { kind: "denied", code: "TOOLS_DISABLED" } as const; },
    };
    this.session = await this.driver.open({ ...this.input, model, prefix, systemStatic }, tools);

    while (!this.stopped) {
      const observed = this.latch.snapshot();
      const active = runLookup.getActiveRun(fence);
      if (!active) return;
      const { binding, engine } = active;
      const { turnNo } = binding;
      const result = checkpoint.claimWithGuidance(binding, engine, leaseMs);
      if (result.kind === "stale_fence") return;
      if (result.kind === "blocked_head") {
        const delayMs = result.retryAt !== undefined ? Math.max(1, result.retryAt - now()) : undefined;
        await this.latch.wait(observed, delayMs);
        continue;
      }
      if (result.kind === "empty" && !this.needsStep && !this.pendingApprovalWake) {
        await this.latch.wait(observed);
        continue;
      }
      const claimed = result.kind === "claimed" ? result : undefined;
      if (claimed && !checkpoint.beginApply(binding, engine, claimed.token)) continue;
      this.pendingApprovalWake = false;
      this.needsStep = false;
      const raw = await this.session.step({ turnNo, ...(claimed && {
        guidance: { cardSeq: claimed.token.cardSeq, text: claimed.guidance },
      }) });
      if (this.stopped) return;
      const checked = validateDriverStepResult(raw, fence);
      if (!checked.ok) throw new ProtocolError(checked.errors.join(", "));
      const step = checked.value;
      if (claimed && !step.guidanceApplied) throw new ProtocolError("Driver did not apply claimed guidance");
      const { outcome } = await receiptSink.submit({
        version: 1, kind: "worker.receipt", receiptId: workerReceiptId(fence, turnNo), fence, turnNo, engine,
        phase: step.phase, summary: step.summary, artifactRefs: step.artifactRefs, tokenUsage: step.tokenUsage,
        appliedClaim: claimed?.token ?? null, finishedAt: now(),
      });
      if (outcome !== "progress" && outcome !== "continue_card_inbox") return;
      this.needsStep = outcome === "progress";
    }
  }
}
