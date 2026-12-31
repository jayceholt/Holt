import { randomUUID } from "node:crypto";
import {
  isValidSegmentId, makeScopeKey, validateCardDraft, validateWakePolicy, type CardId,
  type CardRouteProjection, type PreparedRoute, type RoutingScope, type WakePolicyPort,
} from "@holt/contracts";
import type { UnifiedWakeMessage } from "@holt/ingress-adapter";
import { checkMethod, clean, denseArray, invalid, snapshot, snapshotCard } from "./card-safety.js";
import { snapshotIngressMessage } from "./ingress-lane.js";
import type { RouterCategoryHandler } from "./types.js";

export interface InspectionCardLookupPort {
  listActiveByTrigger(scope: RoutingScope, triggerId: string): readonly CardRouteProjection[];
}

export interface ScheduledWakeCategoryHandlerOptions {
  policyPort: WakePolicyPort;
  allocateCardId?: () => CardId;
  inspectionCards?: InspectionCardLookupPort;
}

function truncate(text: string, length: number) {
  return Array.from(text.trim()).slice(0, length).join("").trim();
}

export class ScheduledWakeCategoryHandler implements RouterCategoryHandler<"scheduled_wake", PreparedRoute> {
  readonly category = "scheduled_wake" as const;
  private readonly getEnabledPolicy: WakePolicyPort["getEnabledPolicy"];
  private readonly listActiveByTrigger?: InspectionCardLookupPort["listActiveByTrigger"];
  private readonly allocateCardId: () => CardId;

  constructor(options: ScheduledWakeCategoryHandlerOptions) {
    const opts = snapshot(options, "options", true);
    this.getEnabledPolicy = checkMethod(opts.policyPort, "getEnabledPolicy");
    if (opts.inspectionCards !== undefined) {
      this.listActiveByTrigger = checkMethod(opts.inspectionCards, "listActiveByTrigger");
    }
    if (opts.allocateCardId !== undefined && typeof opts.allocateCardId !== "function") {
      invalid("INVALID_CONFIG", "allocateCardId");
    }
    this.allocateCardId = opts.allocateCardId ?? (() => "insp-" + randomUUID());
  }

  async handle(message: UnifiedWakeMessage): Promise<PreparedRoute> {
    const saved = snapshotIngressMessage(message);
    if (saved.category !== this.category) invalid("INVALID_MESSAGE", "category");
    const { wake } = saved;
    if (!wake || ![wake.wakeId, wake.triggerId, wake.eventSummary].every(clean)) {
      invalid("INVALID_MESSAGE", "wake");
    }
    const { triggerId, eventSummary } = wake;
    return (tx, claim, nowMs) => {
      if (claim.category !== this.category || !Number.isSafeInteger(nowMs) || nowMs < 0) {
        invalid("INVALID_MESSAGE", "wake claim");
      }
      const raw = this.getEnabledPolicy(triggerId);
      if (raw === undefined) return Object.freeze({ kind: "rejected", code: "trigger_disabled",
        message: "Scheduled wake trigger is disabled or unknown." });
      const checked = validateWakePolicy(raw);
      if (!checked.ok) invalid("INVALID_MESSAGE", "wake policy");
      const policy = checked.value;
      if (makeScopeKey(policy.scope) !== makeScopeKey(tx.scope)) {
        return Object.freeze({ kind: "rejected", code: "unauthorized", message: "Wake scope mismatch." });
      }
      if (policy.mode === "report") {
        return Object.freeze({ kind: "wake_report", triggerId, summary: eventSummary.trim() });
      }
      const draft = validateCardDraft({
        title: truncate(triggerId, 16) || "Inspection",
        brief: truncate(eventSummary, 32) || "Scheduled inspection",
      });
      if (!draft.ok) invalid("INVALID_MESSAGE", "inspection draft");
      if (policy.suppressActiveDuplicate) {
        if (!this.listActiveByTrigger) invalid("INVALID_CONFIG", "inspectionCards");
        const activeByTrigger = denseArray(this.listActiveByTrigger(tx.scope, triggerId), "inspections")
          .map(snapshotCard);
        const duplicate = activeByTrigger.some(c =>
          c.kind === "inspection" && c.state !== "archived" && c.mergedInto === undefined);
        if (duplicate) {
          return Object.freeze({ kind: "wake_report", triggerId,
            summary: "duplicate_suppressed: active inspection already running" });
        }
      }
      const cardId = this.allocateCardId();
      if (typeof cardId !== "string" || !isValidSegmentId(cardId) ||
          tx.catalog.getVisible(tx.scope, cardId) !== undefined) {
        invalid("INVALID_CONFIG", "allocated card ID");
      }
      const created = snapshot(tx.cards.create(cardId, draft.value, "inspection", claim.inboxSeq), "created");
      if (created.cardId !== cardId || !Number.isSafeInteger(created.revision) || created.revision < 0 ||
          !clean(created.cardNo)) invalid("INVALID_MESSAGE", "created");
      const delivery = snapshot(tx.cardInbox.append({ cardId, revision: created.revision }, {
        kind: "inspection", originSeq: claim.inboxSeq, sourceEventId: claim.sourceEventId, wake,
      }), "delivery");
      if (delivery.cardId !== cardId || delivery.originSeq !== claim.inboxSeq ||
          !Number.isSafeInteger(delivery.messageRevision) || delivery.messageRevision < 1) {
        invalid("INVALID_MESSAGE", "delivery");
      }
      return Object.freeze({ kind: "delivered", delivery: Object.freeze({ ...delivery }),
        cardNo: created.cardNo, via: "inspection" });
    };
  }
}
