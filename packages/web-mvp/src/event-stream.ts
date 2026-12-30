import type { ChatDraft, ControlEventMap, ControlPlaneEventV1, EventId, WorkspaceSnapshotV1 } from "@holt/contracts";
import type { ControlPlaneV1Client } from "./api-client.js";
import { eventId, InvalidFrame, payload } from "./event-decoder.js";
export { decodeEvents, InvalidFrame } from "./event-decoder.js";

function newer<T extends { revision: number }>(map: Map<string, T>, key: string, data: T) {
  if ((map.get(key)?.revision ?? 0) >= data.revision) return false;
  map.set(key, data);
  return true;
}

export class EventState {
  readonly cards = new Map<string, ControlEventMap["card.updated"]>();
  readonly attempts = new Map<string, ControlEventMap["attempt.updated"]>();
  readonly cardInbox = new Map<string, ControlEventMap["card.inbox.updated"]>();
  readonly approvals = new Map<string, ControlEventMap["approval.requested"]>();
  readonly resolutions = new Map<string, ControlEventMap["approval.resolved"]>();
  readonly reports = new Map<string, ControlEventMap["mailbox.report"]>();
  readonly choices = new Map<string, ControlEventMap["route.disambiguate"]>();
  readonly receipts = new Map<string, ControlEventMap["route.receipt"]>();
  readonly drafts = new Map<string, ChatDraft>();
  readonly settled = new Map<string, ControlEventMap["chat.settled"]>();
  private readonly notified = new Set<string>();

  constructor(private readonly notify?: (event: ControlPlaneEventV1) => void) {}

  restore(snapshot: WorkspaceSnapshotV1) {
    for (const map of [this.cards, this.attempts, this.cardInbox, this.approvals, this.resolutions,
      this.reports, this.choices, this.receipts, this.drafts, this.settled]) map.clear();
    for (const d of snapshot.cards) newer(this.cards, d.cardId, d);
    for (const d of snapshot.attempts) newer(this.attempts, d.attemptId, d);
    for (const d of snapshot.cardInbox) newer(this.cardInbox, d.messageId, d);
    for (const d of snapshot.approvals) newer(this.approvals, d.approvalId, d);
    for (const d of snapshot.reports) this.reports.set(d.mailboxId, d);
    for (const d of snapshot.drafts) {
      if ((this.drafts.get(d.turnId)?.claimNo ?? -1) < d.claimNo) this.drafts.set(d.turnId, d);
    }
    for (const { result, inboxSeq, turnId, claimNo, revision } of snapshot.turns) {
      if (!result) continue;
      const ref = { inboxSeq, turnId, claimNo };
      if (result.kind === "choose") this.choices.set(result.choiceId, { ...ref, revision, ...result });
      if (result.kind === "quick") this.settled.set(turnId, { ...ref, ok: true, sessionId: result.sessionId, reply: result.reply });
      if (result.kind === "failed") this.settled.set(turnId, { ...ref, ok: false, code: result.code });
      this.receipts.set(turnId, { ...ref, revision, ...result });
    }
  }

  apply(event: ControlPlaneEventV1) {
    const { type, data: d } = event;
    if (!payload(type, { ...d })) throw new InvalidFrame();
    let notification: string | undefined;
    switch (type) {
      case "chat.delta": {
        const { turnId, inboxSeq, claimNo, sessionId, index } = d;
        const active = this.drafts.get(turnId);
        if ((active && active.claimNo > claimNo) || (this.settled.get(turnId)?.claimNo ?? -1) >= claimNo) return;
        const prior = active?.claimNo === claimNo ? active : undefined;
        if (index < (prior?.nextIndex ?? 0)) return;
        if (index !== (prior?.nextIndex ?? 0) || (prior && prior.sessionId !== sessionId)) throw new InvalidFrame();
        this.settled.delete(turnId);
        this.drafts.set(turnId, { turnId, inboxSeq, claimNo, sessionId, nextIndex: index + 1,
          text: (prior?.text ?? "") + d.delta });
        break;
      }
      case "chat.settled":
        if ((this.drafts.get(d.turnId)?.claimNo ?? -1) > d.claimNo ||
            (this.settled.get(d.turnId)?.claimNo ?? -1) >= d.claimNo) return;
        this.drafts.delete(d.turnId);
        this.settled.set(d.turnId, d);
        break;
      case "route.receipt":
        if (!newer(this.receipts, d.turnId, d)) return;
        for (const [id, choice] of this.choices) {
          if (choice.turnId === d.turnId && choice.revision < d.revision) this.choices.delete(id);
        }
        break;
      case "route.disambiguate":
        if ((this.receipts.get(d.turnId)?.revision ?? 0) > d.revision || !newer(this.choices, d.choiceId, d)) return;
        notification = "choice:" + d.choiceId;
        break;
      case "card.updated": newer(this.cards, d.cardId, d); break;
      case "card.inbox.updated": newer(this.cardInbox, d.messageId, d); break;
      case "attempt.updated": newer(this.attempts, d.attemptId, d); break;
      case "approval.requested":
        if (this.resolutions.has(d.approvalId) || !newer(this.approvals, d.approvalId, d)) return;
        notification = "approval:" + d.approvalId;
        break;
      case "approval.resolved":
        if ((this.approvals.get(d.approvalId)?.revision ?? 0) >= d.revision ||
            !newer(this.resolutions, d.approvalId, d)) return;
        this.approvals.delete(d.approvalId);
        break;
      case "mailbox.report":
        if (this.reports.get(d.mailboxId)?.consumed && !d.consumed) return;
        this.reports.set(d.mailboxId, d);
        if (!d.consumed) notification = "mailbox:" + d.mailboxId;
        break;
    }
    if (notification && event.attention === "strong" && !this.notified.has(notification)) {
      this.notified.add(notification);
      this.notify?.(event);
    }
  }
}

export interface EventStreamOptions {
  state?: EventState;
  onSnapshot?(snapshot: WorkspaceSnapshotV1): void | Promise<void>;
  onEvent?(event: ControlPlaneEventV1): void | Promise<void>;
  minRetryMs?: number;
  maxRetryMs?: number;
}

export class EventStream {
  readonly state: EventState;
  private readonly controller = new AbortController();
  private cursor?: EventId;
  private timer?: ReturnType<typeof setTimeout>;
  private wake?: () => void;
  private running?: Promise<void>;

  constructor(private readonly client: Pick<ControlPlaneV1Client, "workspace" | "events">,
    private readonly options: EventStreamOptions = {}) {
    this.state = options.state ?? new EventState();
  }

  get lastEventId() { return this.cursor; }
  start() { return this.running ??= this.run(); }
  close() {
    this.controller.abort();
    clearTimeout(this.timer);
    this.wake?.();
  }

  private async run() {
    const { signal } = this.controller;
    const { minRetryMs = 250, maxRetryMs = 10000, onSnapshot, onEvent } = this.options;
    let delay = minRetryMs;
    let refresh = true;
    let resyncing = false;
    while (!signal.aborted) {
      try {
        if (refresh) {
          const snapshot = await this.client.workspace(signal);
          if (signal.aborted) return;
          if (!eventId(snapshot.cursor)) throw new Error("Invalid snapshot cursor");
          this.state.restore(snapshot);
          await onSnapshot?.(snapshot);
          if (signal.aborted) return;
          this.cursor = snapshot.cursor;
          refresh = false;
        }
        for await (const event of this.client.events(this.cursor, signal)) {
          if (signal.aborted) return;
          const id = BigInt(event.eventId);
          const previous = BigInt(this.cursor!);
          if (id <= previous) continue;
          if (id >> 64n !== previous >> 64n) throw new InvalidFrame();
          this.state.apply(event);
          await onEvent?.(event);
          this.cursor = event.eventId;
          resyncing = false;
          delay = minRetryMs;
        }
      } catch (error) {
        if (signal.aborted) return;
        if (!refresh && (error instanceof InvalidFrame ||
            (error instanceof Error && "status" in error && error.status === 409))) {
          refresh = true;
          if (!resyncing) {
            resyncing = true;
            delay = minRetryMs;
            continue;
          }
        }
      }
      if (signal.aborted) return;
      await new Promise<void>(resolve => {
        this.wake = resolve;
        this.timer = setTimeout(resolve, Math.min(maxRetryMs, delay * (1 + Math.random())));
      });
      this.wake = undefined;
      delay = Math.min(maxRetryMs, delay * 2);
    }
  }
}
