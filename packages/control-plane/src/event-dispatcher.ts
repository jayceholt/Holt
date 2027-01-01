import type { HoltStateStore } from "@holt/state-store";
import type { AttentionLevel, ChatDraft, ControlEventInput, EventId } from "@holt/contracts";
import type { Principal } from "./ports.js";
import { visibleCandidates } from "./workspace.js";
import { fail } from "./errors.js";

export interface Visibility {
  principalId: string;
  cardId?: string;
}
export interface Publication extends Visibility {
  event: ControlEventInput;
  attention?: AttentionLevel;
}
export interface DispatcherOptions {
  allocateEpoch(): number | bigint;
  store?: Pick<HoltStateStore, "ingressInbox">;
  isClaimActive?(inboxSeq: number, claimNo: number): boolean;
  maxEvents?: number;
  maxBytes?: number;
  maxFrameBytes?: number;
  createVisibility?(actor: Principal, seq: number, id: string): boolean | undefined;
  canAccessCard?(actor: Principal, cardId: string): boolean;
}
interface Frame extends Visibility {
  inboxSeq?: number;
  choice?: Extract<ControlEventInput, { type: "route.disambiguate" }>["data"];
  id: bigint;
  bytes: number;
  wire: string;
}
interface Subscriber {
  pump(): void;
  disconnect(): void;
}
const limit = (1n << 64n) - 1n;

export function defaultAttention(event: ControlEventInput): AttentionLevel {
  const { type, data } = event;
  if (type === "route.receipt") return data.kind === "failed" ? "live" : "silent";
  if (type === "mailbox.report") {
    if (data.consumed) return "silent";
    return data.status === "blocked" || data.status === "failed" ? "strong" : "live";
  }
  return type === "approval.requested" || type === "route.disambiguate" ? "strong" : "live";
}

export class EventDispatcher {
  private closed = false;
  private epoch?: bigint;
  private counter = 0n;
  private bytes = 0;
  // Consecutive IDs allow O(1) lookup after any subscriber cursor.
  private readonly ring = new Map<bigint, Frame>();
  private readonly drafts = new Map<string, Visibility & { draft: ChatDraft }>();
  private readonly settledTurns = new Map<number, number>();
  private evictedSettledMaxInboxSeq = -1;
  private readonly isClaimActive: DispatcherOptions["isClaimActive"];
  private readonly subscribers = new Set<Subscriber>();
  private readonly maxEvents: number;
  private readonly maxBytes: number;
  private readonly maxFrameBytes: number;

  constructor(private readonly options: DispatcherOptions) {
    const { store } = options;
    this.isClaimActive = options.isClaimActive ?? (store && ((inboxSeq, claimNo) => {
      const row = store.ingressInbox.getBySeq(inboxSeq);
      return row?.status === "processing" && row.attempts === claimNo;
    }));
    this.maxEvents = options.maxEvents ?? 4096;
    this.maxBytes = options.maxBytes ?? 8 * 1024 * 1024;
    this.maxFrameBytes = options.maxFrameBytes ?? 256 * 1024;
    for (const n of [this.maxEvents, this.maxBytes, this.maxFrameBytes]) {
      if (!Number.isSafeInteger(n) || n < 1) throw new RangeError("Invalid stream limit");
    }
    this.epoch = BigInt(options.allocateEpoch());
  }

  private get current() {
    if (this.epoch === undefined) fail("UNAVAILABLE");
    return (this.epoch << 64n) + this.counter;
  }
  head(): EventId { return `${this.current}`; }
  get floor() { return this.current - BigInt(this.ring.size); }
  get connections() { return this.subscribers.size; }

  resume(value?: string) {
    if (value === undefined) fail("RESYNC_REQUIRED");
    if (!/^(0|[1-9][0-9]*)$/.test(value)) fail("INVALID_REQUEST");
    const id = BigInt(value);
    if (id < this.floor || id > this.current || id >> 64n !== this.epoch) fail("RESYNC_REQUIRED");
    return id;
  }

  subscribe(subscriber: Subscriber) {
    this.subscribers.add(subscriber);
    return () => this.subscribers.delete(subscriber);
  }

  canAccessCard(actor: Principal, cardId: string) {
    return this.options.canAccessCard?.(actor, cardId) ?? true;
  }

  private visible(actor: Principal, item: Visibility, access?: DispatcherOptions["canAccessCard"]) {
    return actor.principalId === item.principalId && (item.cardId === undefined ||
      (this.canAccessCard(actor, item.cardId) &&
       (!access || access(actor, item.cardId))));
  }

  // Advance over hidden frames without exposing their payload to the writer.
  readAfter(cursor: bigint, actor: Principal, access?: DispatcherOptions["canAccessCard"],
    allowTurn?: (actor: Principal, seq: number) => boolean) {
    if (cursor < this.floor) fail("RESYNC_REQUIRED");
    const frame = this.ring.get(cursor + 1n);
    if (!frame) return;
    const hidden = { id: frame.id, wire: undefined };
    if (!this.visible(actor, frame, access)) return hidden;
    if (frame.inboxSeq !== undefined && allowTurn && !allowTurn(actor, frame.inboxSeq)) return hidden;
    const choice = frame.choice;
    if (choice) {
      const candidates = visibleCandidates(choice.candidates,
        id => this.options.createVisibility?.(actor, choice.inboxSeq, id),
        cardId => this.visible(actor, { principalId: frame.principalId, cardId }, access));
      if (!candidates.length) return hidden;
      if (candidates.length !== choice.candidates.length) {
        const start = frame.wire.indexOf("data: ") + 6;
        const payload = JSON.parse(frame.wire.slice(start));
        payload.data.candidates = candidates;
        return { id: frame.id, wire: frame.wire.slice(0, start) + JSON.stringify(payload) + "\n\n" };
      }
    }
    return { id: frame.id, wire: frame.wire };
  }

  snapshot(actor: Principal, access?: DispatcherOptions["canAccessCard"]) {
    const drafts = Array.from(this.drafts.values()).filter(d => this.visible(actor, d, access))
      .map(d => ({ ...d.draft }));
    return { cursor: this.head(), drafts };
  }

  private track(event: ControlEventInput, owner: Visibility) {
    if (event.type !== "chat.delta" && event.type !== "chat.settled") return true;
    const { turnId, claimNo, inboxSeq } = event.data;
    const key = JSON.stringify([owner.principalId, turnId]);
    const active = this.drafts.get(key);
    if ((active && active.draft.claimNo > claimNo) || (this.settledTurns.get(inboxSeq) ?? -1) >= claimNo) return false;
    if (event.type === "chat.settled") {
      this.drafts.delete(key);
      this.settledTurns.set(inboxSeq, claimNo);
      if (this.settledTurns.size > this.maxEvents) {
        let smallest = Infinity;
        for (const seq of this.settledTurns.keys()) smallest = Math.min(smallest, seq);
        this.settledTurns.delete(smallest);
        this.evictedSettledMaxInboxSeq = Math.max(this.evictedSettledMaxInboxSeq, smallest);
      }
      return true;
    }
    const { sessionId, index, delta } = event.data;
    const previous = active?.draft.claimNo === claimNo ? active : undefined;
    // Below the eviction watermark only a continuous, already active draft is safe.
    if (this.isClaimActive?.(inboxSeq, claimNo) === false ||
        (inboxSeq <= this.evictedSettledMaxInboxSeq && !previous)) return false;
    if (index !== (previous?.draft.nextIndex ?? 0) ||
        (previous && (previous.cardId !== owner.cardId || previous.draft.sessionId !== sessionId ||
          previous.draft.inboxSeq !== inboxSeq))) return false;
    this.drafts.set(key, { ...owner, draft: { turnId, claimNo, inboxSeq, sessionId,
      text: (previous?.draft.text ?? "") + delta, nextIndex: index + 1 } });
    return true;
  }

  publish({ event, principalId, cardId, attention }: Publication) {
    if (this.closed) fail("UNAVAILABLE");
    try {
      if (this.counter >= limit) throw new Error("Control stream exhausted");
      const owner = { principalId, cardId: "cardId" in event.data ? event.data.cardId : cardId };
      if (!this.track(event, owner)) return;
      const id = this.current + 1n;
      const json = JSON.stringify({ type: event.type, data: event.data, eventId: String(id),
        timestamp: Date.now(), attention: attention ?? defaultAttention(event) });
      const wire = `id: ${id}\nevent: ${event.type}\ndata: ${json}\n\n`;
      const bytes = Buffer.byteLength(wire);
      if (bytes > Math.min(this.maxFrameBytes, this.maxBytes)) throw new Error("Control frame too large");
      this.counter++;
      const choice = event.type === "route.disambiguate" ? structuredClone(event.data) : undefined;
      const inboxSeq = "inboxSeq" in event.data ? event.data.inboxSeq : undefined;
      this.ring.set(id, { ...owner, inboxSeq, choice, id, wire, bytes });
      this.bytes += bytes;
      while (this.bytes > this.maxBytes || this.ring.size > this.maxEvents) {
        const oldest = this.floor + 1n;
        this.bytes -= this.ring.get(oldest)!.bytes;
        this.ring.delete(oldest);
      }
      for (const subscriber of this.subscribers) subscriber.pump();
      return this.head();
    } catch (error) {
      this.invalidate();
      throw error;
    }
  }

  publishBatch(events: readonly Publication[]) {
    for (const event of events) this.publish(event);
  }

  invalidate() {
    if (this.closed) return;
    this.reset();
    this.epoch = BigInt(this.options.allocateEpoch());
  }

  close() {
    this.closed = true;
    this.reset();
  }

  private reset() {
    this.epoch = undefined;
    this.counter = 0n;
    this.bytes = 0;
    this.ring.clear();
    this.drafts.clear();
    for (const subscriber of this.subscribers) subscriber.disconnect();
    this.subscribers.clear();
  }
}
