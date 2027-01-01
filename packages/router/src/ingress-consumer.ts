import { claimContext, type CommittedBatch, type IngressClaimContext } from "./ingress-completion.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { types } from "node:util";
import type {
  ControlEventSink, IngressCompletionPort, CardId, DisambiguationStore, IngressAcceptedResponse, IngressInboxRecord, IngressInboxRecoveryResult,
  IngressInboxStore, PreparedRoute, RoutingCommitPort, RoutingCommitResult, RoutingEventRecord,
  RoutingReceiptStore, RoutingScope, TimestampMs,
} from "@holt/contracts";
import type { UnifiedIngressMessage } from "@holt/ingress-adapter";
import { checkMethod, denseArray, invalid, snapshot } from "./card-safety.js";
import { RouterDispatchError } from "./errors.js";
import { IngressGuardRegistry } from "./guard-registry.js";
import { RouterHandlerRegistry } from "./handler-registry.js";
import { deriveIngressRoutingMeta, snapshotIngressMessage } from "./ingress-lane.js";
import type { AnyRouterCategoryHandler, IngressGuard, RouterCategoryHandler } from "./types.js";

export type CardRoutingScopeResolver = (message: UnifiedIngressMessage, inboxSeq?: number) => RoutingScope;
export type CardRoutingConsumerState = "idle" | "starting" | "running" | "stopping" | "stopped" | "faulted";
export interface CardRoutingConsumerRecovery {
  readonly recovered: IngressInboxRecoveryResult;
  readonly expiredEvents: readonly RoutingEventRecord[];
  readonly replayed: number;
}

type Handlers = { [K in UnifiedIngressMessage["category"]]: RouterCategoryHandler<K, PreparedRoute> };
type Committed = Extract<RoutingCommitResult, { kind: "committed" }>;
export interface CardRoutingConsumerOptions {
  wakeOnly?: boolean;
  handlers: Handlers | readonly AnyRouterCategoryHandler<PreparedRoute>[] | RouterHandlerRegistry<PreparedRoute>;
  ingressInbox: IngressInboxStore;
  routingCommit: RoutingCommitPort;
  /** Atomic foreground completion. Commands and wakes retain the routing committer. */
  completion?: IngressCompletionPort;
  eventSink?: ControlEventSink;
  pending: Pick<DisambiguationStore, "expireBatch">;
  receipts: Pick<RoutingReceiptStore, "listUndelivered" | "markDelivered">;
  resolveScope: CardRoutingScopeResolver;
  guards?: IngressGuardRegistry | readonly (readonly [string, IngressGuard])[];
  onReceipt?: (event: RoutingEventRecord) => void | Promise<void>;
  onWakeHint?: (cardIds: readonly CardId[]) => void | Promise<void>;
  onCommitted?: (record: IngressInboxRecord, result: Committed) => void | Promise<void>;
  onLostClaim?: (record: IngressInboxRecord) => void | Promise<void>;
  onError?: (record: IngressInboxRecord, code: string, cause?: unknown) => void | Promise<void>;
  now?: () => TimestampMs;
  maxFastConcurrency?: number;
  maxNormalConcurrency?: number;
  maxAttempts?: number;
  recoveryOlderThanMs?: number;
  expirySweepIntervalMs?: number;
  expiryBatchLimit?: number;
}

function closed() {
  return new RouterDispatchError("INBOX_NOT_ACCEPTING", "Card routing consumer is not accepting messages");
}

function optionalFn<T extends Function>(value: unknown, field: string): T | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "function" || types.isProxy(value)) invalid("INVALID_CONFIG", field);
  return value as T;
}

const GUARD_EVALUATE = IngressGuardRegistry.prototype.evaluate;
const HANDLER_GET = RouterHandlerRegistry.prototype.get;

export class CardRoutingConsumer {
  private readonly wakeOnly: boolean;
  private readonly evaluateGuards: (message: UnifiedIngressMessage) => Promise<void>;
  private readonly controllers = new Set<AbortController>();
  private readonly categoryHandlers = new Map<UnifiedIngressMessage["category"], (message: UnifiedIngressMessage, context: IngressClaimContext) => Promise<PreparedRoute>>();
  private readonly inboxEnqueue: IngressInboxStore["enqueue"];
  private readonly inboxClaimNext: IngressInboxStore["claimNext"];
  private readonly inboxGetBySeq: IngressInboxStore["getBySeq"];
  private readonly inboxMarkFailed: IngressInboxStore["markFailed"];
  private readonly inboxRecover: IngressInboxStore["recoverProcessing"];
  private readonly inboxListPending: IngressInboxStore["listPending"];
  private readonly completion?: IngressCompletionPort;
  private readonly publish?: ControlEventSink["publish"];
  private readonly commitRoute: RoutingCommitPort["commit"];
  private readonly expireBatch: DisambiguationStore["expireBatch"];
  private readonly listUndelivered: RoutingReceiptStore["listUndelivered"];
  private readonly markDelivered: RoutingReceiptStore["markDelivered"];
  private readonly resolveScope: CardRoutingScopeResolver;
  private readonly onReceipt?: (event: RoutingEventRecord) => void | Promise<void>;
  private readonly onWakeHint?: CardRoutingConsumerOptions["onWakeHint"];
  private readonly onCommitted?: (record: IngressInboxRecord, result: Committed) => void | Promise<void>;
  private readonly onLostClaim?: (record: IngressInboxRecord) => void | Promise<void>;
  private readonly onError?: (record: IngressInboxRecord, code: string, cause?: unknown) => void | Promise<void>;
  private readonly now: () => number;
  private readonly maxAttempts: number;
  private readonly recoveryOlderThanMs: number;
  private readonly expirySweepIntervalMs: number;
  private readonly expiryBatchLimit: number;
  private readonly limits: { fast: number; normal: number };
  private readonly lanes = new Set<string>();
  private readonly counts = { fast: 0, normal: 0 };
  private readonly work = new Map<symbol, Promise<void>>();
  private readonly taskContext = new AsyncLocalStorage<symbol>();
  private state: CardRoutingConsumerState = "idle";
  private startup?: Promise<CardRoutingConsumerRecovery>;
  private startupActive = false;
  private sweep?: Promise<void>;
  private stopPromise?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private scheduled = false;
  private fault?: unknown;

  constructor(input: CardRoutingConsumerOptions) {
    const opts = snapshot(input, "options", true);
    this.wakeOnly = opts.wakeOnly === true;
    this.now = optionalFn<() => TimestampMs>(opts.now, "now") ?? Date.now;
    const resolveScope = optionalFn<CardRoutingScopeResolver>(opts.resolveScope, "resolveScope");
    if (!resolveScope) invalid("INVALID_CONFIG", "resolveScope");
    this.resolveScope = resolveScope;
    this.onReceipt = optionalFn(opts.onReceipt, "onReceipt");
    this.onWakeHint = optionalFn(opts.onWakeHint, "onWakeHint");
    this.onCommitted = optionalFn(opts.onCommitted, "onCommitted");
    this.onLostClaim = optionalFn(opts.onLostClaim, "onLostClaim");
    this.onError = optionalFn(opts.onError, "onError");

    this.inboxEnqueue = checkMethod(opts.ingressInbox, "enqueue");
    this.inboxClaimNext = checkMethod(opts.ingressInbox, "claimNext");
    this.inboxGetBySeq = checkMethod(opts.ingressInbox, "getBySeq");
    this.inboxMarkFailed = checkMethod(opts.ingressInbox, "markFailed");
    this.inboxRecover = checkMethod(opts.ingressInbox, "recoverProcessing");
    this.inboxListPending = checkMethod(opts.ingressInbox, "listPending");
    if (opts.completion !== undefined) this.completion = {
      commitProcessed: checkMethod(opts.completion, "commitProcessed"),
      commitFailed: checkMethod(opts.completion, "commitFailed"),
    };
    if (opts.eventSink !== undefined) this.publish = checkMethod(opts.eventSink, "publish");
    this.commitRoute = checkMethod(opts.routingCommit, "commit");
    this.expireBatch = checkMethod(opts.pending, "expireBatch");
    this.listUndelivered = checkMethod(opts.receipts, "listUndelivered");
    this.markDelivered = checkMethod(opts.receipts, "markDelivered");

    this.limits = { fast: opts.maxFastConcurrency ?? 4, normal: opts.maxNormalConcurrency ?? 2 };
    this.maxAttempts = opts.maxAttempts ?? 3;
    this.recoveryOlderThanMs = opts.recoveryOlderThanMs ?? 0;
    this.expirySweepIntervalMs = opts.expirySweepIntervalMs ?? 30000;
    this.expiryBatchLimit = opts.expiryBatchLimit ?? 100;
    for (const n of [this.limits.fast, this.limits.normal, this.maxAttempts,
      this.expiryBatchLimit, this.expirySweepIntervalMs]) {
      if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) invalid("INVALID_CONFIG", "consumer limit");
    }
    if (typeof this.recoveryOlderThanMs !== "number" || !Number.isSafeInteger(this.recoveryOlderThanMs) ||
        this.recoveryOlderThanMs < 0) {
      invalid("INVALID_CONFIG", "recovery age");
    }

    let guardRegistry: IngressGuardRegistry;
    if (opts.guards === undefined) {
      guardRegistry = new IngressGuardRegistry();
    } else if (opts.guards instanceof IngressGuardRegistry && !types.isProxy(opts.guards)) {
      guardRegistry = opts.guards;
    } else if (Array.isArray(opts.guards)) {
      guardRegistry = new IngressGuardRegistry();
      for (const rawEntry of denseArray(opts.guards, "guards")) {
        const entry = denseArray(rawEntry as readonly unknown[], "guard entry");
        if (entry.length !== 2 || typeof entry[0] !== "string") invalid("INVALID_CONFIG", "guard entry");
        guardRegistry.register(entry[0], entry[1] as IngressGuard);
      }
    } else {
      invalid("INVALID_CONFIG", "guards");
    }
    this.evaluateGuards = message => Reflect.apply(GUARD_EVALUATE, guardRegistry, [message]);

    let handlerRegistry: RouterHandlerRegistry<PreparedRoute>;
    if (opts.handlers instanceof RouterHandlerRegistry && !types.isProxy(opts.handlers)) {
      handlerRegistry = opts.handlers;
    } else if (Array.isArray(opts.handlers)) {
      handlerRegistry = new RouterHandlerRegistry();
      for (const handler of denseArray(opts.handlers, "handlers")) {
        handlerRegistry.register(handler);
      }
    } else if (opts.handlers && typeof opts.handlers === "object") {
      handlerRegistry = new RouterHandlerRegistry();
      const map = snapshot(opts.handlers as Record<string, unknown>, "handlers", true);
      for (const key of Reflect.ownKeys(map)) {
        if (typeof key !== "string") invalid("INVALID_CONFIG", "handlers");
        handlerRegistry.register(map[key] as AnyRouterCategoryHandler<PreparedRoute>);
      }
    } else {
      invalid("INVALID_CONFIG", "handlers");
    }
    for (const category of ["prompt", "command", "scheduled_wake"] as const) {
      if (this.wakeOnly && category !== "scheduled_wake") continue;
      const handler = Reflect.apply(HANDLER_GET, handlerRegistry, [category]) as AnyRouterCategoryHandler<PreparedRoute> | undefined;
      if (!handler) invalid("INVALID_CONFIG", category);
      this.categoryHandlers.set(category, checkMethod(handler, "handle"));
    }
  }

  notifyPending(): void { this.schedule(); }

  getState() { return this.state; }

  private maybeFinishStop() {
    if (this.state === "stopping" && !this.startupActive && !this.sweep && this.work.size === 0) {
      this.state = "stopped";
    }
  }

  start() {
    if (this.state === "running" || this.state === "starting") return this.startup!;
    if (this.state !== "idle") return Promise.reject(closed());
    this.state = "starting";
    this.startupActive = true;
    const token = Symbol("startup");
    // Publish startup promise before any callback runs so stop() always observes it.
    this.startup = Promise.resolve()
      .then(() => this.taskContext.run(token, () => this.recover()))
      .catch(error => { this.fail(error); throw error; })
      .finally(() => {
        this.startupActive = false;
        this.maybeFinishStop();
      });
    return this.startup;
  }

  private async recover(): Promise<CardRoutingConsumerRecovery> {
    const now = this.now();
    const recovered = this.inboxRecover(now, {
      olderThanMs: this.recoveryOlderThanMs, maxAttempts: this.maxAttempts,
    });
    const expiredEvents = this.wakeOnly ? [] : this.expireBatch(now, this.expiryBatchLimit);
    const events = this.wakeOnly ? [] : this.listUndelivered(Number.MAX_SAFE_INTEGER);
    let replayed = 0;
    for (const event of events) {
      if (this.state !== "starting") break;
      if (await this.deliver(event, now)) replayed++;
    }
    if (this.state === "starting") {
      this.state = "running";
      this.timer = setInterval(() => {
        this.schedule();
        if (!this.wakeOnly && !this.sweep && this.state === "running") {
          const token = Symbol("sweep");
          this.sweep = Promise.resolve().then(() => this.taskContext.run(token, () => this.expire()))
            .catch(error => this.fail(error))
            .finally(() => {
              this.sweep = undefined;
              this.maybeFinishStop();
            });
        }
      }, this.expirySweepIntervalMs);
      this.timer.unref();
      if (this.wakeOnly) this.pump();
      else this.schedule();
    }
    if (this.wakeOnly && this.state !== "running") throw this.fault ?? closed();
    return { recovered, expiredEvents, replayed };
  }

  private async expire() {
    const now = this.now();
    for (const event of this.expireBatch(now, this.expiryBatchLimit)) {
      await this.deliver(event, now);
    }
  }

  private async deliver(event: RoutingEventRecord, now: number) {
    if (!this.onReceipt) return false;
    try {
      await this.onReceipt(event);
      return this.markDelivered(event.eventSeq, now);
    } catch {
      // The durable event remains available for the next startup.
      return false;
    }
  }

  async enqueue(input: UnifiedIngressMessage): Promise<IngressAcceptedResponse> {
    const check = () => {
      if (!["idle", "starting", "running"].includes(this.state)) throw closed();
    };
    check();
    const message = snapshotIngressMessage(input);
    await this.evaluateGuards(message);
    const meta = deriveIngressRoutingMeta(message);
    check();
    const { record, deduplicated } = this.inboxEnqueue({
      ...meta, category: message.category, createdAt: this.now(),
      payload: message as unknown as IngressInboxRecord["payload"],
    });
    this.schedule();
    return Object.freeze({ accepted: true, inboxSeq: record.inboxSeq, sourceEventId: record.sourceEventId, deduplicated });
  }

  private fail(error: unknown) {
    this.fault = error;
    this.state = "faulted";
    for (const controller of this.controllers) controller.abort();
    clearInterval(this.timer);
  }

  private schedule() {
    if (this.scheduled || this.state !== "running") return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      try { this.pump(); } catch (error) { this.fail(error); }
    });
  }

  private pump() {
    for (const priority of ["fast", "normal"] as const) {
      while (this.state === "running" && this.counts[priority] < this.limits[priority]) {
        const record = this.inboxClaimNext({ priority, excludeLanes: [...this.lanes], nowMs: this.now() });
        if (!record) break;
        const lane = record.laneKey;
        this.lanes.add(lane);
        this.counts[priority]++;
        const controller = new AbortController();
        this.controllers.add(controller);
        const token = Symbol("work");
        const task = Promise.resolve()
          .then(() => this.taskContext.run(token, () => this.process(Object.freeze(record), controller)))
          .catch(error => this.fail(error))
          .finally(() => {
            this.controllers.delete(controller);
            this.work.delete(token);
            this.lanes.delete(lane);
            this.counts[priority]--;
            this.maybeFinishStop();
            this.schedule();
          });
        this.work.set(token, task);
      }
    }
  }

  private async process(record: IngressInboxRecord, controller: AbortController) {
    let result: RoutingCommitResult;
    let scope: RoutingScope;
    let prepared: PreparedRoute;
    const completion = record.category === "prompt" ? this.completion : undefined;
    try {
      const message = snapshotIngressMessage(record.payload);
      const meta = deriveIngressRoutingMeta(message);
      if (message.category !== record.category || meta.sourceEventId !== record.sourceEventId ||
          meta.priority !== record.priority || meta.laneKey !== record.laneKey) invalid("INVALID_MESSAGE", "claim");
      scope = this.wakeOnly ? this.resolveScope(message, record.inboxSeq) : this.resolveScope(message);
      prepared = await this.categoryHandlers.get(message.category)!(message, claimContext(record, controller.signal));
    } catch (cause) {
      if (controller.signal.aborted) return;
      const code = "ROUTING_FAILED";
      if (completion) {
        const outcome = completion.commitFailed(record, cause);
        if (outcome.status === "stale_claim") return controller.abort();
        this.publishBatch(outcome.batch);
      } else if (!this.inboxMarkFailed(record.inboxSeq, record.attempts, code, this.now())) {
        return controller.abort();
      }
      await this.notifyError(record, code, cause);
      return;
    }

    if (controller.signal.aborted) return;
    // Never convert a failed commit into a second settlement.
    if (completion) {
      const outcome = completion.commitProcessed(record, { kind: "posted", scope, route: prepared });
      if (outcome.status === "stale_claim") return controller.abort();
      this.publishBatch(outcome.batch);
      if (!outcome.batch.routing) return;
      result = outcome.batch.routing;
    } else {
      try {
        result = this.commitRoute(record, scope, prepared, this.now());
      } catch (error) {
        // A legacy committer can throw after committing a durable receipt.
        const current = this.inboxGetBySeq(record.inboxSeq);
        if (controller.signal.aborted || current?.status !== "processing" || current.attempts !== record.attempts) return;
        const code = "ROUTING_FAILED";
        if (!this.inboxMarkFailed(record.inboxSeq, record.attempts, code, this.now())) return controller.abort();
        await this.notifyError(record, code, error);
        return;
      }
    }
    if (result.kind === "lost_claim") {
      controller.abort();
      try { await this.onLostClaim?.(record); } catch (cause) { await this.notifyError(record, "OBSERVER_FAILED", cause); }
      return;
    }
    if (this.onWakeHint && result.event.eventKind === "result") {
      const payload = result.event.payload;
      const cardIds = payload.kind === "delivered" ? [payload.delivery.cardId]
        : payload.kind === "command_result" && (payload.op === "merge_cards" || payload.op === "reroute_msg")
          ? [payload.cardId] : undefined;
      if (cardIds) {
        void Promise.resolve().then(() => this.onWakeHint!(cardIds))
          .catch(cause => this.notifyError(record, "OBSERVER_FAILED", cause));
      }
    }
    try {
      await this.onCommitted?.(record, result);
    } catch (cause) {
      await this.notifyError(record, "OBSERVER_FAILED", cause);
    }
    await this.deliver(result.event, this.now());
  }

  private publishBatch(batch: CommittedBatch) {
    for (const event of batch.events) {
      try { void Promise.resolve(this.publish?.(event)).catch(() => {}); } catch { /* observer only */ }
    }
  }

  private async notifyError(record: IngressInboxRecord, code: string, cause: unknown) {
    try { await this.onError?.(record, code, cause); } catch { /* observer only */ }
  }

  async drain() {
    await this.startup;
    while (this.state === "running") {
      this.pump();
      if (this.work.size) await Promise.all(this.work.values());
      else if (this.sweep) await this.sweep;
      else if (this.inboxListPending(1).length) await new Promise(resolve => setTimeout(resolve, 20));
      else return;
    }
    if (this.state === "faulted") throw this.fault;
    throw closed();
  }

  async stop() {
    if (this.state !== "faulted" && this.state !== "stopped") this.state = "stopping";
    for (const controller of this.controllers) controller.abort();
    clearInterval(this.timer);
    // Re-entrant stop from inside an active callback signals shutdown without risking sibling deadlock;
    // the last completing task transitions state to "stopped" via maybeFinishStop().
    if (this.taskContext.getStore() !== undefined) {
      this.maybeFinishStop();
      return;
    }
    this.stopPromise ??= Promise.resolve().then(async () => {
      while (this.startupActive || this.sweep || this.work.size > 0) {
        const pending: Promise<unknown>[] = [];
        if (this.startup && this.startupActive) pending.push(this.startup);
        if (this.sweep) pending.push(this.sweep);
        for (const promise of this.work.values()) pending.push(promise);
        if (!pending.length) break;
        await Promise.allSettled(pending);
      }
      if (this.state !== "faulted") this.state = "stopped";
    });
    await this.stopPromise;
  }
}
