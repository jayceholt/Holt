import type { ForegroundLlmPortV1, LifecycleCommand, PreparedRoutePlan, ReceiptReadyEvent } from "@holt/contracts";
import { MailboxRelay, ReportPump, type IntakePorts } from "@holt/mailbox-relay";
import { BufferedRouterOrchestrator, createForegroundHandler } from "@holt/router";
import { CoordinatorLock, SqliteIngressInboxStore, SqliteWorkerReceiptStore, HoltStateStore, SqliteCardRoutingTxBridge, SqliteCoordinatorCardInboxTx } from "@holt/state-store";
import { EventBridge, ingressVisibility } from "./event-bridge.js";
import { EventDispatcher, type DispatcherOptions } from "./event-dispatcher.js";
import { fail } from "./errors.js";
import { createLegacyReceiptSummarizer } from "./foreground-fetch.js";
import type { CommandContext, ControlPlaneDomainPorts, ControlPlaneOptions } from "./ports.js";
import { createTriggerRuntime, type RuntimeTriggerOptions } from "./trigger-runtime.js";
import { createControlPlaneServer } from "./server.js";
import { cardView, inboxView, domainVisible, createVisibility, report, scopeFor } from "./workspace.js";

export function repairExhaustedForegroundTurns(store: HoltStateStore, now = Date.now()) {
  const rows = store.db.prepare(`SELECT inbox_seq,attempts FROM ingress_inbox i WHERE status='failed'
    AND category='prompt' AND json_extract(payload_json,'$.envelope.channel')='web_client' AND json_extract(payload_json,'$.source')='web_prompt'
    AND NOT EXISTS (SELECT 1 FROM control_turn_results r WHERE r.inbox_seq=i.inbox_seq)`).all();
  for (const row of rows) store.controlResults.recordResult({
    inboxSeq: Number(row.inbox_seq), claimNo: Number(row.attempts), now,
    result: { kind: "failed", code: "RECOVERY_EXHAUSTED", retryable: false },
  });
  return rows.length;
}

export function createControlPlaneDomainPorts(store: HoltStateStore,
  supports?: (nodeId: string, engine: string) => boolean): ControlPlaneDomainPorts {
  function apply(ctx: CommandContext, command: LifecycleCommand) {
    if (ctx.store !== store || !store.db.isTransaction) fail("UNAVAILABLE");
    const bridge = new SqliteCardRoutingTxBridge({ db: store.db, now: () => ctx.now, deferStopConfirmation: true });
    if (bridge.apply(command, ctx.now).ok === false) fail("VERSION_CONFLICT");
    return cardView({ store, auth: () => undefined }, ctx.id);
  }
  return {
    archive: (ctx, body) => apply(ctx, { op: "archive", cardId: ctx.id, expectedRevision: body.expectedRevision }),
    newAttempt(ctx, body) {
      if (body.engine && !supports?.(store.tasks.get(ctx.id)!.nodeId, body.engine)) fail("UNAVAILABLE");
      if (body.goal !== undefined) store.db.prepare("UPDATE task_ledger SET goal=? WHERE task_id=?").run(body.goal, ctx.id);
      return apply(ctx, { op: "new_attempt", cardId: ctx.id, expectedRevision: body.expectedRevision,
        reason: "User requested restart", engine: body.engine });
    },
    reassign(ctx, body) {
      if (!supports?.(body.nodeId, body.engine)) fail("UNAVAILABLE");
      return apply(ctx, { op: "reassign", cardId: ctx.id, expectedRevision: body.expectedRevision,
        nodeId: body.nodeId, engine: body.engine });
    },
    stop(ctx, body) {
      const attempt = store.coordinator.getCurrentAttempt(ctx.id);
      if (!attempt?.nodeId || attempt.attemptId !== body.expectedAttemptId || !attempt.runEpoch) fail("UNAVAILABLE");
      return apply(ctx, { op: "stop", cardId: ctx.id, expectedRevision: body.expectedRevision,
        expectedAttemptId: attempt.attemptId });
    },
    stopRequested: id => !!store.db.prepare(`SELECT 1 FROM mailbox_events WHERE direction='outbound'
      AND json_extract(payload_json,'$.kind')='attempt.stop' AND json_extract(payload_json,'$.reason')='user'
      AND event_id=(SELECT json_array('attempt.stop',s.attempt_id,s.run_epoch) FROM task_attempt_schedules s
        JOIN task_card_schedules c ON c.current_attempt_id=s.attempt_id WHERE s.attempt_id=?
        AND json_extract(payload_json,'$.fence.attemptId')=s.attempt_id
        AND json_extract(payload_json,'$.fence.runEpoch')=s.run_epoch)`).get(id),
  };
}

export type ReceiptPorts = Pick<IntakePorts, "authorize" | "artifacts" | "alarm"> & {
  redact(text: string): string;
  resolveLegacySessionOwner?(sessionId: string, envelope: ReturnType<SqliteWorkerReceiptStore["readReceipt"]>["envelope"]):
    { principalId: string } | null;
};

export function createReceiptAdapters(store: HoltStateStore, llm: ForegroundLlmPortV1, ports: ReceiptPorts,
  dispatcher: EventDispatcher) {
  const common = { ...ports, store: store.workerReceipts, now: Date.now };
  const relay = new MailboxRelay({ ...common, attempts: store.coordinator.attempts,
    cardInbox: new SqliteCoordinatorCardInboxTx(store.db) });
  function deliver(event: ReceiptReadyEvent) {
    if (event.phase === "progress" || event.outcome !== "settled") return;
    const eventId = "report-" + event.eventId;
    if (store.mailbox.get(eventId)) return;
    const { envelope } = store.workerReceipts.readReceipt(event.eventId);
    const owner = scopeFor(event.sessionId) ?? (!event.sessionId.startsWith("[") ?
      ports.resolveLegacySessionOwner?.(event.sessionId, envelope) : null);
    if (!owner?.principalId.trim()) {
      ports.alarm(new Error("UNROUTABLE_RECEIPT_SESSION"));
      return; // Keep the unacknowledged receipt available for replay after configuration changes.
    }
    const data = report(store.mailbox.enqueue({ eventId, direction: "outbound", taskId: event.taskId,
      nodeId: envelope.fence.nodeId, createdAt: event.timestamp,
      payload: { kind: "report", ownerPrincipalId: owner.principalId, attemptId: event.attemptId, summary: event.report,
        status: event.phase, artifactRefs: event.artifactRefs, receiptId: event.eventId } }));
    if (data) dispatcher.publishBatch([{ event: { type: "mailbox.report", data },
      principalId: owner.principalId, cardId: event.taskId }]);
  }
  return { relay, reports: new ReportPump({ ...common, store: new SqliteWorkerReceiptStore(store.db, { settledOnly: true }),
    llm: createLegacyReceiptSummarizer(llm, id => store.workerReceipts.readReceipt(id).envelope), deliver }) };
}

export interface RuntimeOptions extends Omit<ControlPlaneOptions, "store" | "dispatcher" | "scheduleDrain"> {
  store?: HoltStateStore;
  dbFile?: string;
  triggers?: RuntimeTriggerOptions;
  llm: ForegroundLlmPortV1;
  spaceId?: string;
  maxAttempts?: number;
  receipts?: ReceiptPorts;
  limits?: Pick<DispatcherOptions, "maxEvents" | "maxBytes" | "maxFrameBytes">;
}

export interface ControlPlaneRuntime {
  url: string;
  store: HoltStateStore;
  server: ReturnType<typeof createControlPlaneServer>;
  dispatcher: EventDispatcher;
  orchestrator: BufferedRouterOrchestrator<PreparedRoutePlan>;
  bridge: EventBridge;
  adapters: ReturnType<typeof createReceiptAdapters> | undefined;
  readonly scheduler?: import("@holt/trigger-scheduler").TriggerScheduler;
  submitReceipt(input: unknown): ReturnType<MailboxRelay["submit"]>;
  close(): Promise<void>;
}

export async function createControlPlaneRuntime(options: RuntimeOptions): Promise<ControlPlaneRuntime> {
  const store = options.store ?? HoltStateStore.open(options.dbFile ?? fail("UNAVAILABLE"));
  const lock = new CoordinatorLock(String(store.db.prepare("PRAGMA database_list").get()!.file));
  let server: ReturnType<typeof createControlPlaneServer> | undefined;
  let orchestrator: BufferedRouterOrchestrator<PreparedRoutePlan> | undefined;
  let wake: ReturnType<typeof createTriggerRuntime> | undefined;
  let pump: ReturnType<ReportPump["start"]> | undefined;
  let closing: Promise<void> | undefined;
  const pending = new Set<Promise<unknown>>();
  let stopping = false;
  async function shutdown() {
    stopping = true;
    const writes = Promise.allSettled([server?.close(), ...pending]);
    try {
      const tasks: PromiseSettledResult<unknown>[] = [];
      if (wake) {
        tasks.push(...await Promise.allSettled([wake.scheduler.stop()]));
        tasks.push(...await Promise.allSettled([wake.wakeConsumer.stop()]));
      }
      tasks.push(...await Promise.allSettled([orchestrator?.stop(), pump?.stop()]), ...await writes);
      const failures = tasks.filter(t => t.status === "rejected");
      if (failures.length) throw new AggregateError(failures.map(t => t.reason), "Shutdown failed");
    }
    finally { lock.release(); if (!options.store) store.close(); }
  }
  const close = () => closing ??= shutdown();
  try {
    if (!await lock.acquire()) fail("UNAVAILABLE");
    const config = { ...options, store, requireApprovalGate: true };
    const dispatcher = new EventDispatcher({ ...options.limits, store, allocateEpoch: () => store.streamClock.allocateEpoch(),
      createVisibility: (actor, seq, id) => createVisibility(config, actor, seq, id),
      canAccessCard: (actor, id) => domainVisible(config, actor, id) });
    const now = Date.now();
    const inbox = new SqliteIngressInboxStore(store.db, { webOnly: true });
    inbox.recoverProcessing(now, { maxAttempts: options.maxAttempts });
    repairExhaustedForegroundTurns(store, now);
    while (store.cardRouting.expireBatch(now).length === 100) { /* drain batches */ }
    try { await options.approvalGate?.recoverLocked(store.approvals, store.approvalExecution, lock.owns); }
    catch (error) {
      console.error("Approval startup recovery failed");
      throw error;
    }
    const bridge = new EventBridge(dispatcher, event => ingressVisibility(store, event));
    const handler = createForegroundHandler({ store, llm: options.llm, spaceId: options.spaceId, eventSink: bridge,
      canCreateCard: options.domain?.canCreateCard?.bind(options.domain),
      canAccessCard: (actor, id) => domainVisible(config, actor, id)
        && !options.domain?.isArchived?.(id) });
    const router = orchestrator = new BufferedRouterOrchestrator<PreparedRoutePlan>({
      store: inbox, webOnly: true, completion: store.ingressCompletion, recoverOnStart: false,
      maxAttempts: options.maxAttempts, handlers: [handler],
      onCommitted(record, batch) {
        bridge.committed(() => {
          const { result, events } = batch;
          if (result.kind !== "posted") return [...events];
          const row = store.cardInbox.getVersioned(Number(result.messageId))!;
          return [...events, { type: "card.updated", data: cardView(config, result.cardId) },
            { type: "card.inbox.updated", data: inboxView(row) }];
        }, record);
      },
    });
    const adapters = options.receipts && createReceiptAdapters(store, options.llm, options.receipts, dispatcher);
    await adapters?.relay.recoverReceived();
    if (options.triggers) wake = createTriggerRuntime(store, options.triggers);
    server = createControlPlaneServer({ ...config, dispatcher,
      ...(wake && { triggerAccess: wake.triggerAccess, now: wake.now }),
      scheduleDrain: () => stopping ? undefined : router.drain() });
    await server.start();
    await router.start();
    if (wake) {
      await wake.wakeConsumer.start();
      await wake.scheduler.start();
    }
    pump = adapters?.reports.start();
    return { url: server.url, store, server, dispatcher, orchestrator: router, bridge, adapters, close,
      ...(wake && { scheduler: wake.scheduler }),
      async submitReceipt(input: unknown) {
        if (stopping || !adapters) fail("UNAVAILABLE");
        const task = Promise.resolve().then(() => adapters.relay.submit(input));
        pending.add(task);
        try { return await task; } finally { pending.delete(task); }
      } };
  } catch (error) { await close(); throw error; }
}

export type ControlPlaneRuntimeOptions = RuntimeOptions;
