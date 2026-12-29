import { ProtocolFault } from "./adapters/ndjson.js";
import { AsyncLocalStorage } from "node:async_hooks";
import type { DriverStepInput, WorkerRunBinding } from "@holt/contracts";
import {
  validateDriverStepIntake, workerReceiptId, type CardClaimToken, type AttemptWakeReason, type EngineSession, type WorkerDriverV2,
} from "@holt/contracts";
import type { ApprovalRunSnapshot, CheckpointOptions, EngineSessionCreateInput, EngineSessionHandle } from "./ports.js";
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

function sameBinding(a: WorkerRunBinding, b: WorkerRunBinding) {
  return a.turnNo === b.turnNo && a.approvalRunFence === b.approvalRunFence &&
    a.fence.taskId === b.fence.taskId && a.fence.attemptId === b.fence.attemptId &&
    a.fence.nodeId === b.fence.nodeId && a.fence.runEpoch === b.fence.runEpoch;
}

class ProtocolError extends Error {}

export class CheckpointSessionLoop implements EngineSessionHandle {
  private readonly latch = new WakeLatch();
  private stopped = false;
  private readonly abort = new AbortController();
  private recovering = false;

  private readonly pendingTools = new Set<Promise<unknown>>();

  private async recover<T>(work: () => Promise<T>) {
    this.recovering = true;
    const { signal } = this.abort;
    let cancel!: () => void;
    const cancelled = new Promise<undefined>(resolve => {
      cancel = () => resolve(undefined);
      if (signal.aborted) cancel();
      else signal.addEventListener("abort", cancel, { once: true });
    });
    try {
      return await Promise.race([Promise.resolve().then(() => signal.aborted ? undefined : work()).finally(() => { this.recovering = false; }), cancelled]);
    } finally { signal.removeEventListener("abort", cancel); }
  }
  private needsStep = true;
  private stopConfirmed = false;
  private stopInFlight?: Promise<"stopped" | "unconfirmed">;
  private session?: EngineSession;
  private running?: Promise<"stopped" | "unconfirmed">;

  constructor(private readonly input: EngineSessionCreateInput, private readonly driver: WorkerDriverV2,
    private readonly options: CheckpointOptions) {}

  async wake(reason: AttemptWakeReason): Promise<"accepted" | "session_lost"> {
    if (this.stopped) return "session_lost";
    this.latch.signal();
    if (reason === "run_confirmed") this.running ??= Promise.resolve().then(() => this.run());
    return "accepted";
  }

  async stop(): Promise<"stopped" | "unconfirmed"> {
    this.stopped = true;
    this.abort.abort();
    this.latch.signal();
    if (this.recovering || this.pendingTools.size) {
      // A resolver may still own an external operation even if the driver has exited.
      void this.stopSessionOnce();
      return "unconfirmed";
    }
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
      const reason = error instanceof ProtocolFault || error instanceof ProtocolError || error instanceof WorkerPrefixMismatchError
        ? "protocol_fault" : "session_lost";
      // A supervisor callback may re-enter stop(). Never join it from the running loop.
      const fence = this.input.start.fence;
      void Promise.resolve().then(() => this.options.onSessionFault?.(fence, reason, error))
        .catch(cause => {
          if (this.options.onFaultNotificationError) return this.options.onFaultNotificationError(cause, fence);
          console.error("Session fault delivery failed, awaiting lease expiry", cause);
        }).catch(cause => console.error("Session fault observer failed", cause));
    }
    this.stopped = true;
    return this.stopSessionOnce();
  }

  private async checkpoints() {
    const { start } = this.input;
    const { fence } = start;
    const { checkpoint, runLookup, prefixLoader, receiptSink, now = Date.now, leaseMs = 30000 } = this.options;
    const consumed = new Set<string>();
    const blockingId = (parked?: string) => {
      const id = parked ?? runLookup.getWaitingApprovalId?.(fence);
      if (!id?.trim()) throw new ProtocolError("Missing blocking approval ID");
      if (consumed.has(id)) throw new ProtocolError("Retried consumed approval");
      return id;
    };
    let recovered: DriverStepInput["resumedToolResult"];
    let verified: readonly string[] | undefined;
    const verify = async ({ engine, prefix }: Pick<ApprovalRunSnapshot, "engine" | "prefix">) => {
      if (engine !== this.driver.engine || engine !== start.dispatch.engine) throw new ProtocolError("Engine mismatch");
      if (prefix.staticPrefixHash !== start.spec.staticPrefixHash) throw new WorkerPrefixMismatchError();
      return verified ??= await loadVerifiedStaticPrefix(prefixLoader, prefix);
    };
    const resume = async (id: string) => {
      const snapshot = runLookup.getApprovalRun?.(fence, now);
      if (!snapshot || snapshot.approvalId !== id || !this.options.executeApproval) return;
      await verify(snapshot);
      if (this.stopped) return;
      const result = await this.recover(() => this.options.executeApproval!(snapshot, this.abort.signal));
      if (this.stopped || !result || result.approvalId !== id) return;
      const active = runLookup.getActiveRun(fence);
      if (!active || !sameBinding(snapshot.binding, active.binding)) return;
      recovered = result;
      return active;
    };
    let waitingAtStartup: string | undefined;
    let initial = runLookup.getActiveRun(fence);
    while (!initial && !this.stopped && runLookup.isWaitingApproval?.(fence)) {
      const observed = this.latch.snapshot();
      waitingAtStartup ??= blockingId();
      const resumed = await resume(waitingAtStartup);
      if (resumed) { initial = resumed; break; }
      await this.latch.wait(observed);
      initial = runLookup.getActiveRun(fence);
    }
    if (this.stopped) return;
    if (!initial) return;
    const { prefix, model } = initial;
    const systemStatic = await verify(initial);
    while (!this.stopped && !runLookup.getActiveRun(fence)) {
      if (!runLookup.isWaitingApproval?.(fence)) return;
      const observed = this.latch.snapshot();
      waitingAtStartup ??= blockingId();
      const resumed = await resume(waitingAtStartup);
      if (resumed) { initial = resumed; break; }
      await this.latch.wait(observed);
    }
    if (this.stopped) return;
    // Async descendants retain the port of the step that created them, including late callbacks.
    const pending = this.pendingTools;
    const { signal } = this.abort;
    const scope = new AsyncLocalStorage<{ port?: ReturnType<NonNullable<CheckpointOptions["createToolPort"]>>; closed: boolean; parked?: string }>();
    this.session = await this.driver.open({ ...this.input, model, prefix, systemStatic }, {
      invoke(call) {
        const turn = scope.getStore();
        if (!turn?.port || turn.closed || signal.aborted) return Promise.resolve({ kind: "denied", code: "TOOLS_DISABLED" });
        const port = turn.port;
        const isOpen = () => !turn.closed && !signal.aborted;
        const work = Promise.resolve().then(async () => {
          if (!isOpen()) return { kind: "denied", code: "TOOLS_DISABLED" } as const;
          const result = await port.invoke(call, isOpen);
          if (result.kind === "parked") turn.parked = result.approvalId;
          return result;
        });
        pending.add(work);
        const remove = () => pending.delete(work);
        void work.then(remove, remove);
        return work;
      },
    });

    const fault = "fault" in this.session && this.session.fault instanceof AbortSignal ? this.session.fault : undefined;
    fault?.addEventListener("abort", () => this.latch.signal(), { once: true });
    let suspended: { id: string; claim: CardClaimToken | undefined; turnNo: number } | undefined;
    if (waitingAtStartup || initial.parkedApprovalId || initial.parkedClaim) {
      suspended = { id: blockingId(waitingAtStartup ?? initial.parkedApprovalId), claim: initial.parkedClaim, turnNo: initial.binding.turnNo };
    }
    while (!this.stopped) {
      fault?.throwIfAborted();
      const observed = this.latch.snapshot();
      let active = runLookup.getActiveRun(fence);
      if (!active) {
        if (!runLookup.isWaitingApproval?.(fence)) return;
        suspended ??= { id: blockingId(), claim: undefined, turnNo: initial.binding.turnNo };
        active = await resume(suspended.id);
        if (!active) {
          if (this.stopped || !runLookup.isWaitingApproval?.(fence)) return;
          await this.latch.wait(observed);
          continue;
        }
      }
      const { binding, engine } = active;
      const { turnNo } = binding;
      if (suspended && suspended.turnNo !== turnNo) return;
      const parkedClaim = suspended?.claim;
      const result = suspended ? { kind: "empty" } as const :
        checkpoint.claimWithGuidance(binding, engine, leaseMs);
      if (result.kind === "stale_fence") return;
      if (result.kind === "blocked_head") {
        const delayMs = result.retryAt !== undefined ? Math.max(1, result.retryAt - now()) : undefined;
        await this.latch.wait(observed, delayMs);
        continue;
      }
      if (result.kind === "empty" && !this.needsStep && !suspended) {
        await this.latch.wait(observed);
        continue;
      }
      const claimed = result.kind === "claimed" ? result : undefined;
      if (claimed && !checkpoint.beginApply(binding, engine, claimed.token)) continue;
      this.needsStep = false;
      let resumedToolResult: DriverStepInput["resumedToolResult"];
      if (suspended) {
        resumedToolResult = recovered ?? (this.options.resolveResumedApproval &&
          await this.recover(() => this.options.resolveResumedApproval!(active, this.abort.signal)));
        recovered = undefined;
        if (this.stopped) return;
        if (!resumedToolResult || consumed.has(resumedToolResult.approvalId) ||
            suspended.id !== resumedToolResult.approvalId) {
          await this.latch.wait(observed);
          continue;
        }
        const fresh = runLookup.getActiveRun(fence);
        if (!fresh || !sameBinding(binding, fresh.binding)) return;
        consumed.add(suspended.id);
      }
      const port = this.options.createToolPort?.(active);
      for (const id of consumed) port?.markApprovalConsumed?.(id);
      const turn = { port, closed: false, parked: undefined as string | undefined };
      const raw = await scope.run(turn, async () => this.session!.step({ turnNo, ...(resumedToolResult && { resumedToolResult }), ...(claimed && {
        guidance: { cardSeq: claimed.token.cardSeq, text: claimed.guidance },
      }) })).finally(async () => {
        turn.closed = true;
        await Promise.allSettled(pending);
      });
      const parkedDuringStep = turn.parked;
      if (this.stopped) return;
      const checked = validateDriverStepIntake(raw);
      if (!checked.ok) throw new ProtocolError(checked.errors.join(", "));
      const step = checked.value;
      if (claimed && !step.guidanceApplied) throw new ProtocolError("Driver did not apply claimed guidance");
      if (parkedDuringStep !== undefined || (step.phase === "progress" && runLookup.isWaitingApproval?.(fence))) {
        suspended = { id: blockingId(parkedDuringStep), claim: claimed?.token ?? parkedClaim, turnNo };
        continue;
      }
      suspended = undefined;
      const envelope = {
        version: 1, kind: "worker.receipt", receiptId: workerReceiptId(fence, turnNo), fence, turnNo, engine,
        phase: step.phase, summary: step.summary, artifactRefs: step.artifactRefs, tokenUsage: step.tokenUsage,
        appliedClaim: claimed?.token ?? parkedClaim ?? null, finishedAt: now(),
      } as const;
      let { outcome } = await receiptSink.submit(envelope);
      // Poll the same durable checkpoint without re-entering the driver.
      while (outcome === "received" && !this.stopped) {
        await this.latch.wait(this.latch.snapshot(), 1000);
        if (this.stopped) return;
        outcome = (await receiptSink.submit(envelope)).outcome;
      }
      if (outcome !== "progress" && outcome !== "continue_card_inbox") return;
      this.needsStep = outcome === "progress";
    }
  }
}
