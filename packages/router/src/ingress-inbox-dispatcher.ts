import { claimContext, type IngressClaimContext, type IngressCompletionPort, type CommittedBatch } from "./ingress-completion.js";
import { allowedForegroundSources, type IngressSourceFilter, type ControlEventSink } from "@holt/contracts";
import { hasCardDeliveryPlanKind, isCardDeliveryPlanOutcome } from "./card-delivery-plan.js";
import type { CardDeliveryPlanOutcome, CardPostedOutcome } from "./ports.js";
import { validateCardDeliveryPlan, type IngressCardHandoffPort } from "@holt/contracts";
import { types } from "node:util";
import type {
  IngressInboxPriority, IngressInboxRecord, IngressInboxRecoveryResult,
  IngressInboxStatus, IngressInboxStore,
} from "@holt/contracts";
import { isPlainRecord, readOwnDataProperty, type UnifiedIngressMessage } from "@holt/ingress-adapter";
import { RouterDispatchError, RouterError } from "./errors.js";
import { deriveIngressRoutingMeta, snapshotIngressMessage } from "./ingress-lane.js";

export type ProcessedResult<T> = T extends CardDeliveryPlanOutcome ? CardPostedOutcome : T;

function isBusinessHandoffError(cause: unknown): boolean {
  if (!cause || typeof cause !== "object" || types.isProxy(cause)) return false;
  const name = readOwnDataProperty(cause, "name");
  const code = readOwnDataProperty(cause, "code");
  return name.present && !name.accessor && name.value === "CardHandoffError" &&
    code.present && !code.accessor && typeof code.value === "string" &&
    ["TARGET_NOT_FOUND", "TARGET_UNMANAGED", "TARGET_TERMINAL", "TARGET_SESSION_MISMATCH",
      "DUPLICATE_DELIVERY"].includes(code.value);
}

export type IngressDispatcherState =
  | "idle" | "starting" | "running" | "stopping" | "stopped" | "faulted";

export interface IngressEnqueueReceipt {
  readonly accepted: true;
  readonly inboxSeq: number;
  readonly sourceEventId: string;
  readonly laneKey: string;
  readonly priority: IngressInboxPriority;
  readonly status: IngressInboxStatus;
  readonly deduplicated: boolean;
}

export interface IngressInboxDispatcherOptions<TResult = unknown> {
  readonly completion?: IngressCompletionPort<TResult>;
  readonly onCommitted?: (record: IngressInboxRecord, batch: CommittedBatch) => void | Promise<void>;
  readonly eventSink?: ControlEventSink;
  readonly cardHandoff?: IngressCardHandoffPort;
  readonly store: IngressInboxStore;
  readonly dispatch: (message: UnifiedIngressMessage, record: IngressInboxRecord, context: IngressClaimContext) => Promise<TResult>;
  readonly now?: () => number;
  readonly maxFastConcurrency?: number;
  readonly maxNormalConcurrency?: number;
  readonly maxAttempts?: number;
  /**
   * Minimum age (ms) of stale `processing` rows to recover on `start()`.
   * `0` (default) recovers all `processing` rows and requires exclusive single-dispatcher
   * ownership on boot; multi-dispatcher deployments must pass a positive lease window or
   * disable startup recovery via `recoverOnStart: false`.
   */
  readonly recoveryOlderThanMs?: number;
  readonly webOnly?: boolean;
  readonly foregroundSources?: IngressSourceFilter["foregroundSources"];
  readonly recoverOnStart?: boolean;
  readonly externalPollIntervalMs?: number;
  readonly onProcessed?: (record: IngressInboxRecord, result: ProcessedResult<TResult>) => void | Promise<void>;
  readonly onError?: (record: IngressInboxRecord, sanitizedError: string, cause?: unknown) => void | Promise<void>;
}

const POOL_CLAIM_BUDGET = 16;
const MICROTASK_YIELD_THRESHOLD = 32;
const ALLOWED_ROUTER_ERROR_CODES = new Set([
  "GUARD_DENIED", "GUARD_ERROR", "INVALID_MESSAGE", "UNSUPPORTED_CATEGORY",
  "DUPLICATE_HANDLER", "DUPLICATE_GUARD", "INVALID_CONFIG", "HANDLER_FAILED",
  "INBOX_ENQUEUE_FAILED", "INBOX_NOT_ACCEPTING",
]);

function badConfig(): never {
  throw new RouterDispatchError("INVALID_CONFIG", "Invalid ingress inbox dispatcher configuration");
}

function integer(value: number, min: number) {
  if (!Number.isSafeInteger(value) || value < min) badConfig();
  return value;
}

function callable<T>(value: T): T {
  if (typeof value !== "function" || types.isProxy(value)) badConfig();
  return value;
}

function validateStore<T extends object>(store: T, methods: string[] = ["enqueue", "getBySeq",
  "getBySourceEventId", "claimNext", "markDone", "markFailed", "recoverProcessing", "listByLane", "listPending"]) {
  if (!store || typeof store !== "object" || types.isProxy(store)) badConfig();
  for (const key of methods) {
    let owner: object | null = store;
    const seen = new Set<object>();
    while (owner && owner !== Object.prototype) {
      if (seen.has(owner) || types.isProxy(owner)) badConfig();
      seen.add(owner);
      const field = readOwnDataProperty(owner, key);
      if (field.present) {
        if (field.accessor) badConfig();
        callable(field.value);
        break;
      }
      owner = Object.getPrototypeOf(owner);
    }
    if (!owner || owner === Object.prototype) badConfig();
  }
  return store;
}

function closed(message = "Ingress inbox dispatcher is not accepting new messages") {
  return new RouterDispatchError("INBOX_NOT_ACCEPTING", message);
}

function isSafeRouterErrorInstance(value: unknown): value is RouterError {
  if (!value || typeof value !== "object" || types.isProxy(value)) return false;
  let proto: object | null = value;
  const seen = new Set<object>();
  while (proto !== null) {
    if (seen.has(proto) || types.isProxy(proto)) return false;
    seen.add(proto);
    if (proto === RouterError.prototype) return true;
    proto = Object.getPrototypeOf(proto);
  }
  return false;
}

function safeCode(error: unknown) {
  try {
    if (isSafeRouterErrorInstance(error)) {
      const code = readOwnDataProperty(error, "code");
      if (code.present && !code.accessor && typeof code.value === "string" &&
          ALLOWED_ROUTER_ERROR_CODES.has(code.value)) {
        return "ROUTER_ERROR:" + code.value;
      }
    }
  } catch {
    // Never leak or propagate errors from inspecting thrown values.
  }
  return "HANDLER_EXECUTION_FAILED";
}

function notifyObserver(callback: () => void | Promise<void>) {
  try {
    const result = callback();
    if (result) void Promise.resolve(result).catch(() => {});
  } catch {
    // Observer failures cannot retry a committed claim or block shutdown.
  }
}

function fireDetachedObserver(callback: () => void | Promise<void>) {
  queueMicrotask(() => notifyObserver(callback));
}

type PostSettlementEvent<TResult> =
  | { readonly kind: "processed"; readonly record: IngressInboxRecord; readonly result: ProcessedResult<TResult> }
  | { readonly kind: "error"; readonly record: IngressInboxRecord; readonly code: string; readonly cause: unknown };

export class IngressInboxDispatcher<TResult = unknown> {
  private readonly controllers = new Map<number, AbortController>();
  private readonly completion?: IngressCompletionPort<TResult>;
  private readonly onCommitted?: IngressInboxDispatcherOptions<TResult>["onCommitted"];
  private readonly eventSink?: ControlEventSink;
  private readonly cardHandoff: IngressCardHandoffPort | undefined;
  private readonly filter: IngressSourceFilter;
  private readonly store: IngressInboxStore;
  private readonly dispatch: IngressInboxDispatcherOptions<TResult>["dispatch"];
  private readonly onProcessed: IngressInboxDispatcherOptions<TResult>["onProcessed"];
  private readonly onError: IngressInboxDispatcherOptions<TResult>["onError"];
  private readonly now: () => number;
  private readonly maxFastConcurrency: number;
  private readonly maxNormalConcurrency: number;
  private readonly maxAttempts: number;
  private readonly recoveryOlderThanMs: number;
  private readonly recoverOnStart: boolean;
  private readonly externalPollIntervalMs: number;

  private state: IngressDispatcherState = "idle";
  private startPromise?: Promise<IngressInboxRecoveryResult>;
  private stopPromise?: Promise<void>;
  private readonly activeLanes = new Set<string>();
  private readonly inFlightPromises = new Set<Promise<void>>();
  private inFlightFast = 0;
  private inFlightNormal = 0;
  private pumpScheduled = false;
  private pumping = false;
  private microtaskStreak = 0;
  private yieldTimer?: ReturnType<typeof setImmediate>;
  private externalPollTimer?: ReturnType<typeof setTimeout>;
  private enqueueGen = 0;
  private readonly waiters = new Set<{ resolve(): void; reject(error: unknown): void }>();

  constructor(options: IngressInboxDispatcherOptions<TResult>) {
    if (types.isProxy(options) || !isPlainRecord(options)) badConfig();
    function option<K extends keyof IngressInboxDispatcherOptions<TResult>>(key: K) {
      const field = readOwnDataProperty(options, key);
      if (field.present && field.accessor) badConfig();
      return (field.present ? field.value : undefined) as IngressInboxDispatcherOptions<TResult>[K];
    }
    const completion = option("completion");
    if (completion !== undefined) this.completion = validateStore(completion, ["commitProcessed", "commitFailed"]);
    const observer = option("onCommitted");
    if (observer !== undefined) this.onCommitted = callable(observer);
    const sink = option("eventSink");
    if (sink !== undefined) this.eventSink = validateStore(sink, ["publish"]);
    const handoff = option("cardHandoff");
    if (handoff !== undefined) this.cardHandoff = validateStore(handoff, ["commit"]);
    const sources = option("foregroundSources");
    const webOnly = option("webOnly") === true;
    this.filter = sources === undefined ? (webOnly ? { webOnly } : {}) :
      { foregroundSources: Object.freeze(allowedForegroundSources({ foregroundSources: sources, webOnly })) };
    this.store = validateStore(option("store"));
    this.dispatch = callable(option("dispatch"));
    const now = option("now");
    this.now = now === undefined ? Date.now : callable(now);
    const processed = option("onProcessed");
    const error = option("onError");
    if (processed !== undefined) this.onProcessed = callable(processed);
    if (error !== undefined) this.onError = callable(error);
    const numeric = (value: number | undefined, fallback: number, min = 1) =>
      integer(value === undefined ? fallback : value, min);
    this.maxFastConcurrency = numeric(option("maxFastConcurrency"), 4);
    this.maxNormalConcurrency = numeric(option("maxNormalConcurrency"), 2);
    this.maxAttempts = numeric(option("maxAttempts"), 3);
    this.recoveryOlderThanMs = numeric(option("recoveryOlderThanMs"), 0, 0);
    const recoverOnStart = option("recoverOnStart");
    if (recoverOnStart !== undefined && typeof recoverOnStart !== "boolean") badConfig();
    this.recoverOnStart = recoverOnStart ?? true;
    this.externalPollIntervalMs = numeric(option("externalPollIntervalMs"), 50);
  }

  private readClock() {
    return integer(this.now(), 0);
  }

  private clearTimers() {
    if (this.yieldTimer !== undefined) {
      clearImmediate(this.yieldTimer);
      this.yieldTimer = undefined;
    }
    if (this.externalPollTimer !== undefined) {
      clearTimeout(this.externalPollTimer);
      this.externalPollTimer = undefined;
    }
  }

  getState(): IngressDispatcherState {
    return this.state;
  }

  start(): Promise<IngressInboxRecoveryResult> {
    if (this.state === "running" || this.state === "starting") return this.startPromise!;
    if (this.state !== "idle") return Promise.reject(closed());
    this.state = "starting";
    let resolve!: (result: IngressInboxRecoveryResult) => void;
    let reject!: (cause: unknown) => void;
    this.startPromise = new Promise<IngressInboxRecoveryResult>((ok, fail) => {
      resolve = ok;
      reject = fail;
    }).then(result => {
      if (this.stopPromise) {
        if (this.state !== "faulted") this.state = "stopped";
      } else {
        this.state = "running";
        this.schedulePump();
      }
      return result;
    });
    try {
      const recovered = this.recoverOnStart
        ? this.store.recoverProcessing(this.readClock(), { ...this.filter,
            olderThanMs: this.recoveryOlderThanMs, maxAttempts: this.maxAttempts,
          })
        : { requeued: 0, failed: 0 };
      resolve(recovered);
    } catch (cause) {
      this.fault(cause);
      reject(cause);
    }
    return this.startPromise;
  }

  private checkAdmission() {
    if (!["idle", "starting", "running"].includes(this.state)) throw closed();
  }

  enqueue(message: UnifiedIngressMessage): IngressEnqueueReceipt {
    this.checkAdmission();
    const snapshot = snapshotIngressMessage(message);
    const meta = deriveIngressRoutingMeta(snapshot);
    const createdAt = this.readClock();
    this.checkAdmission();
    let res;
    try {
      res = this.store.enqueue({
        ...meta, category: snapshot.category,
        payload: snapshot as unknown as Record<string, unknown>, createdAt,
      });
    } catch (cause) {
      throw new RouterDispatchError("INBOX_ENQUEUE_FAILED", "Failed to persist message into ingress inbox", {
        category: snapshot.category, correlationId: snapshot.correlationId, cause,
      });
    }
    this.enqueueGen++;
    this.schedulePump();
    const { inboxSeq, sourceEventId, laneKey, priority, status } = res.record;
    return Object.freeze({
      accepted: true, inboxSeq, sourceEventId, laneKey, priority, status, deduplicated: res.deduplicated,
    });
  }

  private schedulePump() {
    if (this.state !== "running" || this.pumpScheduled || this.yieldTimer !== undefined) return;
    if (this.microtaskStreak >= MICROTASK_YIELD_THRESHOLD) {
      this.scheduleYieldedPump();
      return;
    }
    this.pumpScheduled = true;
    queueMicrotask(() => this.pump());
  }

  private scheduleYieldedPump() {
    if (this.state !== "running" || this.yieldTimer !== undefined) return;
    this.pumpScheduled = false;
    this.yieldTimer = setImmediate(() => {
      this.yieldTimer = undefined;
      this.microtaskStreak = 0;
      this.pump();
    });
  }

  private scheduleExternalPoll() {
    if (this.state !== "running") return;
    if (this.externalPollTimer !== undefined) {
      if (this.waiters.size > 0) this.externalPollTimer.ref?.();
      return;
    }
    this.externalPollTimer = setTimeout(() => {
      this.externalPollTimer = undefined;
      this.schedulePump();
    }, this.externalPollIntervalMs);
    if (this.waiters.size === 0) this.externalPollTimer.unref?.();
  }

  private pump() {
    this.pumpScheduled = false;
    if (this.state !== "running" || this.pumping) return;
    this.pumping = true;
    let totalClaimed = 0;
    let hitPoolBudget = false;
    let sawEmptyClaim = false;
    try {
      for (const priority of ["fast", "normal"] as const) {
        let poolClaimed = 0;
        while (this.state === "running" && poolClaimed < POOL_CLAIM_BUDGET && (priority === "fast"
          ? this.inFlightFast < this.maxFastConcurrency
          : this.inFlightNormal < this.maxNormalConcurrency)) {
          const nowMs = this.readClock();
          if (this.state !== "running") break;
          const record = this.store.claimNext({ ...this.filter, priority, excludeLanes: [...this.activeLanes], nowMs });
          if (!record) {
            sawEmptyClaim = true;
            break;
          }
          if (this.externalPollTimer !== undefined) {
            clearTimeout(this.externalPollTimer);
            this.externalPollTimer = undefined;
          }
          poolClaimed++;
          totalClaimed++;
          this.microtaskStreak++;
          // Capture immutable primitives immediately so callbacks cannot corrupt cleanup or fencing.
          const claimedLane = record.laneKey;
          const claimedSeq = record.inboxSeq;
          const claimedAttempts = record.attempts;
          const claimedCategory = record.category;
          const claimedSourceId = record.sourceEventId;
          const claimedPriority = record.priority;
          const frozenRecord: IngressInboxRecord = Object.freeze({ ...record });

          const controller = new AbortController();
          this.controllers.set(claimedSeq, controller);
          this.activeLanes.add(claimedLane);
          if (priority === "fast") this.inFlightFast++;
          else this.inFlightNormal++;

          let observerEvent: PostSettlementEvent<TResult> | undefined;
          const work = Promise.resolve()
            .then(async () => {
              observerEvent = await this.runClaimed(
                frozenRecord, claimedSeq, claimedAttempts, claimedCategory,
                claimedSourceId, claimedLane, claimedPriority,
              );
            })
            .catch(cause => this.fault(cause))
            .finally(() => {
              this.controllers.delete(claimedSeq);
              if (!observerEvent) controller.abort();
              this.activeLanes.delete(claimedLane);
              if (priority === "fast") this.inFlightFast--;
              else this.inFlightNormal--;
              this.inFlightPromises.delete(work);
              if (observerEvent) {
                const ev = observerEvent;
                if (ev.kind === "processed" && this.onProcessed) {
                  fireDetachedObserver(() => this.onProcessed!(ev.record, ev.result));
                } else if (ev.kind === "error" && this.onError) {
                  fireDetachedObserver(() => this.onError!(ev.record, ev.code, ev.cause));
                }
              }
              this.schedulePump();
              this.checkDrainWaiters();
            });
          this.inFlightPromises.add(work);
        }
        if (poolClaimed === POOL_CLAIM_BUDGET) hitPoolBudget = true;
      }

      if (this.state === "running") {
        const hasOpenSlot = this.inFlightFast < this.maxFastConcurrency ||
          this.inFlightNormal < this.maxNormalConcurrency;
        if ((hitPoolBudget || this.microtaskStreak >= MICROTASK_YIELD_THRESHOLD) && hasOpenSlot) {
          this.scheduleYieldedPump();
        } else if (sawEmptyClaim && hasOpenSlot && this.store.listPending(1, this.filter).length > 0) {
          // Another process/worker (or another active lane) blocks pending work while capacity exists; poll until unblocked.
          this.scheduleExternalPoll();
        } else if (totalClaimed === 0 && this.inFlightFast === 0 && this.inFlightNormal === 0) {
          this.microtaskStreak = 0;
        }
      }
    } catch (cause) {
      this.fault(cause);
    } finally {
      this.pumping = false;
      this.checkDrainWaiters();
    }
  }

  private async runClaimed(
    record: IngressInboxRecord,
    inboxSeq: number,
    attempts: number,
    category: IngressInboxRecord["category"],
    sourceEventId: string,
    laneKey: string,
    priority: IngressInboxPriority,
  ): Promise<PostSettlementEvent<TResult> | undefined> {
    let replayed: UnifiedIngressMessage;
    try {
      replayed = snapshotIngressMessage(record.payload);
      const meta = deriveIngressRoutingMeta(replayed);
      if (this.filter.foregroundSources) {
        if (replayed.category !== "prompt" || !this.filter.foregroundSources.some(rule =>
          rule.source === replayed.source && rule.channel === replayed.envelope.channel)) {
          throw new Error("Unexpected foreground source");
        }
        if (replayed.source === "feishu_prompt") {
          const auth = (replayed as typeof replayed & { auth?: unknown }).auth;
          const sender = replayed.envelope.senderId;
          if (!isPlainRecord(auth) || typeof sender !== "string" || !sender.trim() || auth.principalId !== sender ||
              typeof auth.actorId !== "string" || !auth.actorId.trim() || !Array.isArray(auth.scopes) ||
              !auth.scopes.every(scope => typeof scope === "string" && scope.trim())) {
            throw new Error("Invalid Feishu principal");
          }
        }
      }
      if (replayed.category !== category || meta.sourceEventId !== sourceEventId ||
          meta.laneKey !== laneKey || meta.priority !== priority) {
        throw new Error("Routing metadata mismatch");
      }
    } catch (cause) {
      const redactedRecord: IngressInboxRecord = Object.freeze({
        ...record,
        payload: Object.freeze(Object.create(null)),
      });
      return this.settleFailed(redactedRecord, inboxSeq, attempts, "QUARANTINED_CORRUPT_PAYLOAD", cause);
    }

    const callbackRecord: IngressInboxRecord = Object.freeze({
      ...record,
      payload: replayed as unknown as IngressInboxRecord["payload"],
    });

    let result: TResult;
    try {
      result = await this.dispatch(replayed, callbackRecord, claimContext(record, this.controllers.get(inboxSeq)!.signal));
    } catch (cause) {
      return this.settleFailed(callbackRecord, inboxSeq, attempts, safeCode(cause), cause);
    }

    if (this.controllers.get(inboxSeq)!.signal.aborted) return undefined;
    if (types.isProxy(result)) {
      return this.settleFailed(
        callbackRecord, inboxSeq, attempts, "HANDLER_EXECUTION_FAILED",
        new TypeError("Proxy dispatch result is not allowed"),
      );
    }

    if (this.completion) {
      const outcome = result && typeof result === "object" && Object.getOwnPropertyDescriptor(result, "kind")?.value === "failed"
        ? this.completion.commitFailed(callbackRecord, result)
        : this.completion.commitProcessed(callbackRecord, result);
      if (outcome.status === "stale_claim") return undefined;
      this.publish(callbackRecord, outcome.batch);
      return { kind: "processed", record: callbackRecord, result: result as ProcessedResult<TResult> };
    }

    if (hasCardDeliveryPlanKind(result)) {
      const failed = (cause: unknown) =>
        this.settleFailed(callbackRecord, inboxSeq, attempts, "HANDLER_EXECUTION_FAILED", cause);
      if (!isCardDeliveryPlanOutcome(result)) return failed(new Error("Invalid card delivery plan"));
      const validated = validateCardDeliveryPlan(result.plan);
      if (!validated.ok) return failed(new Error(validated.errors.join(", ")));
      if (!this.cardHandoff) return failed(new Error("Missing cardHandoff port"));

      // Clock and post-commit errors propagate to the pump's fault handler.
      const nowMs = this.readClock();
      let outcome;
      try {
        outcome = this.cardHandoff.commit({ inboxSeq, sourceEventId, expectedAttempts: attempts },
          validated.value, nowMs);
      } catch (cause) {
        if (isBusinessHandoffError(cause)) return failed(cause);
        this.fault(cause);
        return undefined;
      }
      if (outcome.kind === "stale_claim") return undefined;
      const posted: CardPostedOutcome = Object.freeze({
        kind: "card_posted", ingressSeq: inboxSeq,
        deliveries: Object.freeze(outcome.deliveries.map(({ cardId, cardSeq }) => Object.freeze({ cardId, cardSeq }))),
      });
      // TypeScript cannot distribute the conditional over TResult from a runtime guard.
      return { kind: "processed", record: callbackRecord, result: posted as ProcessedResult<TResult> };
    }

    let settled: boolean;
    try {
      settled = this.store.markDone(inboxSeq, attempts, this.readClock());
    } catch (cause) {
      // Transition to faulted synchronously before releasing control so no queued pump can claim.
      this.fault(cause);
      return undefined;
    }
    return settled ? { kind: "processed", record: callbackRecord, result: result as ProcessedResult<TResult> } : undefined;
  }

  private publish(record: IngressInboxRecord, batch: CommittedBatch) {
    // Preserve commit observer order without yielding between COMMIT and publication.
    if (this.onCommitted) notifyObserver(() => this.onCommitted!(record, batch));
    if (this.eventSink) {
      for (const event of batch.events) notifyObserver(() => this.eventSink!.publish(event));
    }
  }

  private settleFailed(
    record: IngressInboxRecord,
    inboxSeq: number,
    attempts: number,
    code: string,
    cause: unknown,
  ): PostSettlementEvent<TResult> | undefined {
    if (this.controllers.get(inboxSeq)!.signal.aborted) return undefined;
    if (this.completion) {
      const outcome = this.completion.commitFailed(record, cause);
      if (outcome.status === "stale_claim") return undefined;
      this.publish(record, outcome.batch);
      return { kind: "error", record, code, cause };
    }
    let settled: boolean;
    try {
      settled = this.store.markFailed(inboxSeq, attempts, code, this.readClock());
    } catch (storageError) {
      this.fault(storageError);
      return undefined;
    }
    return settled ? { kind: "error", record, code, cause } : undefined;
  }

  private fault(cause: unknown) {
    this.state = "faulted";
    for (const controller of this.controllers.values()) controller.abort();
    this.clearTimers();
    this.rejectWaiters(cause);
  }

  private rejectWaiters(cause: unknown) {
    for (const waiter of this.waiters) waiter.reject(cause);
    this.waiters.clear();
  }

  drain(): Promise<void> {
    if (this.state !== "running") return Promise.reject(closed());
    return new Promise((resolve, reject) => {
      this.waiters.add({ resolve, reject });
      if (this.externalPollTimer !== undefined) this.externalPollTimer.ref?.();
      this.checkDrainWaiters();
    });
  }

  private checkDrainWaiters() {
    if (!this.waiters.size || this.state !== "running" || this.inFlightFast ||
        this.inFlightNormal || this.pumping || this.pumpScheduled || this.yieldTimer !== undefined) return;
    const generation = this.enqueueGen;
    try {
      if (this.store.listPending(1, this.filter).length || generation !== this.enqueueGen) {
        this.scheduleExternalPoll();
        return;
      }
    } catch (cause) {
      this.fault(cause);
      return;
    }
    for (const waiter of this.waiters) waiter.resolve();
    this.waiters.clear();
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    if (this.state === "idle") {
      this.state = "stopped";
      this.clearTimers();
      return this.stopPromise = Promise.resolve();
    }
    if (this.state !== "faulted") this.state = "stopping";
    for (const controller of this.controllers.values()) controller.abort();
    this.clearTimers();
    this.rejectWaiters(closed("Ingress inbox dispatcher stopped"));
    this.stopPromise = Promise.resolve().then(async () => {
      await Promise.allSettled([...this.inFlightPromises]);
      if (this.state !== "faulted") this.state = "stopped";
    });
    return this.stopPromise;
  }
}
