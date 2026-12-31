import type { AttentionLevel, ControlEventInput, ControlEventSink, IngressInboxRecord, InboundEnvelope } from "@holt/contracts";
import type { HoltStateStore } from "@holt/state-store";
import type { EventDispatcher, Publication, Visibility } from "./event-dispatcher.js";
import { scopeFor } from "./workspace.js";

export function ingressVisibility(store: HoltStateStore, event: ControlEventInput): Visibility | undefined {
  const data = event.data;
  const cardId = "cardId" in data ? data.cardId : undefined;
  const ingress = "inboxSeq" in data ? store.ingressInbox.getBySeq(data.inboxSeq) : undefined;
  if (event.type === "chat.delta" &&
      (ingress?.status !== "processing" || ingress.attempts !== event.data.claimNo)) return;
  const envelope = ingress?.payload.envelope as InboundEnvelope | undefined;
  const principalId = envelope?.senderId ?? (cardId && scopeFor(store.tasks.get(cardId)?.sessionId ?? "")?.principalId);
  if (!principalId) throw new Error("Missing event owner");
  return { principalId, cardId };
}

export class EventBridge implements ControlEventSink {
  constructor(private readonly dispatcher: EventDispatcher,
    private readonly owner: (event: ControlEventInput) => Visibility | undefined,
    private readonly attention?: (event: ControlEventInput) => AttentionLevel | undefined) {}

  publish(event: ControlEventInput) { this.committed(() => [event]); }

  // Projection and publication are both fallible after commit. The dispatcher
  // rolls its epoch on write errors, so only projection needs recovery here.
  committed(project: () => ControlEventInput[], ingress?: IngressInboxRecord) {
    let batch: Publication[];
    try {
      batch = [];
      for (const event of project()) {
        const sender = (ingress?.payload.envelope as InboundEnvelope | undefined)?.senderId;
        const owner = sender && "cardId" in event.data
          ? { principalId: sender, cardId: event.data.cardId } : this.owner(event);
        if (owner) batch.push({ event, ...owner, attention: this.attention?.(event) });
      }
    } catch {
      try { this.dispatcher.invalidate(); } catch { /* clock unavailable, stream stays closed */ }
      return;
    }
    try { this.dispatcher.publishBatch(batch); } catch { /* committed result is authoritative */ }
  }
}
