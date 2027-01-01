import type { IngressInboxEnqueueInput, PreparedRoute, TriggerRecord } from "@holt/contracts";
import { ScheduledWakeAdapter } from "@holt/ingress-adapter";
import { CardRoutingConsumer, ScheduledWakeCategoryHandler, deriveIngressRoutingMeta, snapshotIngressMessage,
  type CardRoutingScopeResolver, type RouterCategoryHandler } from "@holt/router";
import { SqliteCardRoutingTxBridge, SqliteIngressInboxStore, SqliteRoutingCommitter,
  type HoltStateStore } from "@holt/state-store";
import { TriggerScheduler, createRegistryScriptGate, systemSchedulerClock,
  type EncodeWake, type GateProgram, type ScriptGatePort, type TriggerSchedulerOptions } from "@holt/trigger-scheduler";
import type { Principal, TriggerAccess } from "./ports.js";

export interface RuntimeTriggerOptions extends Pick<TriggerSchedulerOptions, "clock" | "tickIntervalMs" |
  "misfireGraceMs" | "leaseMs" | "gateTimeoutMs" | "maxConcurrency" | "dueBatchLimit"> {
  access: TriggerAccess;
  gates?: ReadonlyMap<string, GateProgram>;
  gate?: ScriptGatePort;
  authorizeWake?: (trigger: TriggerRecord) => boolean;
}

function guardTriggerRevision(handler: ScheduledWakeCategoryHandler, store: HoltStateStore,
  { access, authorizeWake }: RuntimeTriggerOptions): RouterCategoryHandler<"scheduled_wake", PreparedRoute> {
  return {
    category: "scheduled_wake",
    async handle(message) {
      const route = await handler.handle(message);
      const { wake } = message;
      return (tx, claim, now) => {
        const run = store.triggers.getRunByWakeId(wake.wakeId);
        const trigger = store.triggers.get(wake.triggerId);
        if (!trigger?.enabled)
          return { kind: "rejected", code: "trigger_disabled", message: "Trigger disabled or missing." };
        const { principalId } = trigger.policy.scope;
        const ownerPrincipal: Principal = { actorId: principalId, principalId, scopes: [] };
        if (run?.status !== "enqueued" || run.triggerId !== wake.triggerId || run.inboxSeq !== claim.inboxSeq ||
            trigger.revision !== run.triggerRevision || trigger.policy.scope.spaceId !== access.spaceId ||
            !access.hasGate(trigger.scriptGateCommand) ||
            !access.authorize(ownerPrincipal, "write", trigger.scriptGateCommand) ||
            (trigger.policy.mode === "inspection" && !access.canCreateInspectionCard?.(ownerPrincipal)) ||
            (authorizeWake !== undefined && authorizeWake(trigger) !== true))
          return { kind: "rejected", code: "unauthorized", message: "Stale or unauthorized wake." };
        return route(tx, claim, now);
      };
    },
  };
}

export function createTriggerRuntime(store: HoltStateStore, options: RuntimeTriggerOptions) {
  const { access, clock = systemSchedulerClock, gates, gate, ...limits } = options;
  const adapter = new ScheduledWakeAdapter();
  const encodeWake: EncodeWake = wake => {
    const message = snapshotIngressMessage(adapter.adapt({ source: "scheduled_wake", payload: wake }));
    return { ...deriveIngressRoutingMeta(message), category: message.category, createdAt: wake.createdAt,
      payload: message as unknown as IngressInboxEnqueueInput["payload"] };
  };
  const now = () => clock.now();
  const { db, cardRouting, triggers } = store;
  const ingressInbox = new SqliteIngressInboxStore(db, { scheduledWakeSpaceId: access.spaceId });
  const bridge = new SqliteCardRoutingTxBridge({ db, now });
  const routingCommit = new SqliteRoutingCommitter({ db, ingressInbox, cardRouting,
    cards: bridge, cardInbox: bridge, catalog: bridge });
  const handler = new ScheduledWakeCategoryHandler({ policyPort: triggers, inspectionCards: bridge });
  const resolveTrustedTriggerScope: CardRoutingScopeResolver = (message, inboxSeq) => {
    if (message.category !== "scheduled_wake") throw new Error("Expected scheduled wake");
    const { wake } = message;
    const run = triggers.getRunByWakeId(wake.wakeId);
    if (run?.status !== "enqueued" || run.triggerId !== wake.triggerId || run.inboxSeq !== inboxSeq)
      throw new Error("Unlinked wake");
    const trigger = triggers.get(run.triggerId);
    if (trigger?.policy.scope.spaceId !== access.spaceId) throw new Error("Missing trigger scope");
    return trigger.policy.scope;
  };
  const wakeConsumer = new CardRoutingConsumer({ wakeOnly: true, ingressInbox, routingCommit, now,
    pending: cardRouting, receipts: cardRouting, resolveScope: resolveTrustedTriggerScope,
    handlers: [guardTriggerRevision(handler, store, options)] });
  const scheduler = new TriggerScheduler({ ...limits, spaceId: access.spaceId, store: triggers, clock, encodeWake,
    gate: gate ?? createRegistryScriptGate(gates ?? new Map(), { now, timeoutMs: options.gateTimeoutMs }),
    onEnqueued: () => wakeConsumer.notifyPending() });
  return { wakeConsumer, scheduler, triggerAccess: access, now };
}
