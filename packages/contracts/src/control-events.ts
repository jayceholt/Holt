import type { SessionId, TimestampMs } from "./primitives.js";
import type { OutboundReply } from "./channel.js";
import type {
  ApprovalResolution, ApprovalView, AttemptView, CardInboxView, CardView,
  ChoiceResult, EventId, MailboxReportView, RouteReceipt, TurnRef, Versioned,
} from "./control-plane.js";

export type {
  CardCandidate, ChoiceResult, PostedResult, RouteReceipt, TurnResult,
} from "./control-plane.js";

export interface ControlEventMap {
  "chat.delta": TurnRef & {
    readonly sessionId: SessionId;
    readonly index: number;
    readonly delta: string;
  };

  "chat.settled": TurnRef & (
    | {
        readonly ok: true;
        readonly sessionId: SessionId;
        readonly reply: OutboundReply;
      }
    | {
        readonly ok: false;
        readonly code: string;
      }
  );

  "route.receipt": RouteReceipt;
  "route.disambiguate": TurnRef & Versioned & ChoiceResult;
  "card.updated": CardView;
  "card.inbox.updated": CardInboxView;
  "attempt.updated": AttemptView;
  "approval.requested": ApprovalView;
  "approval.resolved": ApprovalResolution;
  "mailbox.report": MailboxReportView;
}

export type ControlEventType = keyof ControlEventMap;
export type AttentionLevel = "strong" | "live" | "silent";

export type ControlEventInput = {
  [K in ControlEventType]: {
    readonly type: K;
    readonly data: ControlEventMap[K];
  }
}[ControlEventType];

export type ControlPlaneEventV1 = ControlEventInput & {
  readonly eventId: EventId;
  readonly timestamp: TimestampMs;
  readonly attention: AttentionLevel;
};

export interface ControlEventSink {
  publish(event: ControlEventInput): void;
}
