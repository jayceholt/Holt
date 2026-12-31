import type { TriggerRecord, TriggerRunStatus } from "./trigger.js";
import type { IngressInboxStatus } from "./ingress-inbox.js";
import type { ReceiptReadyEvent } from "./worker-receipt.js";
import type { ApprovalTimeoutPolicy } from "./approval.js";
import type { AttemptId, CardId } from "./task-card.js";
import type { QueuePriority } from "./task-coordinator.js";
import type { RoutingOutcome } from "./card-routing.js";
import type {
  ArtifactUri,
  ChannelKind,
  NodeId,
  RiskLevel,
  SessionId,
  TaskId,
  TimestampMs,
} from "./primitives.js";
import type { AttachmentRef, InboundEnvelope, OutboundReply } from "./channel.js";
import type { ApprovalDecision, ApprovalGateRequest } from "./guard.js";
import type { TaskStatus, WorkerReceipt } from "./ledger.js";
import type { NodeStatus, WorkerEngine } from "./node.js";
import type { RouteDecision } from "./routing.js";

/** Streaming text delta emitted during an active foreground router turn.
 * @deprecated Legacy control-plane protocol.
 */
export interface SessionDeltaEvent {
  type: "session.delta";
  sessionId: SessionId;
  turnId: string;
  delta: string;
  timestamp: TimestampMs;
}

/** Finalized reply event emitted when a foreground router turn settles.
 * @deprecated Legacy control-plane protocol.
 */
export interface SessionSettledEvent {
  type: "session.settled";
  sessionId: SessionId;
  turnId: string;
  reply: OutboundReply;
  timestamp: TimestampMs;
}

/** State transition or artifact update emitted by a background worker task.
 * @deprecated Legacy control-plane protocol.
 */
export interface TaskUpdatedEvent {
  attemptId?: AttemptId;
  revision?: number;
  queuePosition?: number | null;
  queuePriority?: QueuePriority;
  type: "task.updated";
  taskId: TaskId;
  sessionId: SessionId;
  nodeId: NodeId;
  engine: WorkerEngine;
  status: TaskStatus;
  summary: string;
  artifactRefs: ArtifactUri[];
  timestamp: TimestampMs;
}

/** Event requesting human confirmation before executing a risk-classified action.
 * @deprecated Legacy control-plane protocol.
 */
export interface ApprovalRequestedEvent {
  attemptId?: AttemptId;
  type: "approval.requested";
  approvalId: string;
  taskId: TaskId;
  sessionId: SessionId;
  nodeId: NodeId;
  riskLevel: RiskLevel;
  actionSummary: string;
  timeoutPolicy?: ApprovalTimeoutPolicy;
  toolName?: string;
  details?: string;
  expiresAt?: TimestampMs;
  timestamp: TimestampMs;
}

interface ApprovalResolvedEventBase {
  attemptId?: AttemptId;
  type: "approval.resolved";
  approvalId: string;
  taskId: TaskId;
  sessionId: SessionId;
  decidedBy: string;
  reason?: string;
  timestamp: TimestampMs;
}

/** Human-resolved approval event (optional `source` preserves legacy callers).
 * @deprecated Legacy control-plane protocol.
 */
export interface HumanApprovalResolvedEvent extends ApprovalResolvedEventBase {
  source?: "human";
  decision: ApprovalDecision;
}

/** System timeout approval resolution event.
 * @deprecated Legacy control-plane protocol.
 */
export interface TimeoutApprovalResolvedEvent extends ApprovalResolvedEventBase {
  source: "timeout";
  decision: "auto_cancel" | "downgrade";
}

/** Task lifecycle invalidation approval resolution event.
 * @deprecated Legacy control-plane protocol.
 */
export interface TaskApprovalResolvedEvent extends ApprovalResolvedEventBase {
  source: "task";
  decision: "invalidated";
}

/** Event emitted once an approval request has been resolved.
 * @deprecated Legacy control-plane protocol.
 */
export type ApprovalResolvedEvent =
  | HumanApprovalResolvedEvent
  | TimeoutApprovalResolvedEvent
  | TaskApprovalResolvedEvent;

/** @deprecated Legacy control-plane protocol. */
export interface ApprovalOverdueEvent {
  type: "approval.overdue";
  approvalId: string;
  taskId: TaskId;
  attemptId?: AttemptId;
  sessionId: SessionId;
  timeoutPolicy: "keep_waiting";
  expiresAt: TimestampMs;
  timestamp: TimestampMs;
}

/** Periodic health/capability event emitted by a worker node.
 * @deprecated Legacy control-plane protocol.
 */
export interface NodeHeartbeatEvent {
  type: "node.heartbeat";
  nodeId: NodeId;
  status: NodeStatus;
  engines: WorkerEngine[];
  timestamp: TimestampMs;
}

/** Discriminated union of all control-plane events streamed to clients and adapters.
 * @deprecated Legacy control-plane protocol.
 */
export type ControlPlaneEvent =
  | ReceiptReadyEvent
  | RoutingResultEvent
  | RoutingExpiredEvent
  | SessionDeltaEvent
  | SessionSettledEvent
  | TaskUpdatedEvent
  | ApprovalRequestedEvent
  | ApprovalResolvedEvent
  | ApprovalOverdueEvent
  | NodeHeartbeatEvent;

/** Control-plane request to create a new logical session.
 * @deprecated Legacy control-plane protocol.
 */
export interface CreateSessionRequest {
  channel: ChannelKind;
  senderId: string;
  conversationKey: string;
  preferredNodeId?: NodeId;
  preferredEngine?: WorkerEngine;
  title?: string;
}

/** Control-plane response returned after creating a session.
 * @deprecated Legacy control-plane protocol.
 */
export interface CreateSessionResponse {
  sessionId: SessionId;
  nodeId: NodeId;
  engine: WorkerEngine;
  createdAt: TimestampMs;
}

/** Control-plane request to route and process an inbound message.
 * @deprecated Legacy control-plane protocol.
 */
export type SendMessageRequest = InboundEnvelope;

/** Control-plane response returned after accepting and routing a message.
 * @deprecated Legacy control-plane protocol.
 */
export interface SendMessageResponse {
  accepted: boolean;
  sessionId: SessionId;
  turnId: string;
  routeDecision: RouteDecision;
  reply?: OutboundReply;
}

/** Control-plane request to approve, edit args for, or reject a pending approval gate.
 * @deprecated Legacy control-plane protocol.
 */
export interface SubmitApprovalRequest {
  approvalId: string;
  decision: ApprovalDecision;
  editedArgs?: Record<string, unknown>;
  decidedBy: string;
  reason?: string;
  decidedAt: TimestampMs;
}

/** @deprecated Legacy control-plane protocol. */
export interface IngressAcceptedResponse {
  readonly accepted: true;
  readonly inboxSeq: number;
  readonly sourceEventId: string;
  readonly deduplicated: boolean;
}

/** @deprecated Legacy control-plane protocol. */
export interface RoutingResultEvent {
  readonly type: "routing.result";
  readonly eventSeq: number;
  readonly inboxSeq: number;
  readonly outcome: RoutingOutcome;
  readonly timestamp: TimestampMs;
}

/** @deprecated Legacy control-plane protocol. */
export interface RoutingExpiredEvent {
  readonly type: "routing.expired";
  readonly eventSeq: number;
  readonly promptSeq: number;
  readonly timestamp: TimestampMs;
}

/** Public message identity, independent of the per-card sequence. */
export type CardMessageId = string & { readonly __brand: "CardMessageId" };

export type EventId = `${bigint}`;

export interface TurnRef {
  readonly inboxSeq: number;
  readonly turnId: string;
  readonly claimNo: number;
}

export interface Versioned {
  readonly revision: number;
}

export interface ChatRequest {
  readonly conversationKey: string;
  readonly clientSessionId?: SessionId;
  readonly text: string;
  readonly attachments?: readonly AttachmentRef[];
}

export type CardMessageRequest = Pick<ChatRequest, "text" | "attachments">;

export interface IngressAccepted {
  readonly accepted: true;
  readonly inboxSeq: number;
  readonly sourceEventId: string;
  readonly turnId: string;
  readonly status: IngressInboxStatus;
  readonly deduplicated: boolean;
  readonly acceptedAt: TimestampMs;
}

export interface CardPrecondition {
  readonly expectedRevision: number;
  readonly expectedAttemptId: AttemptId | null;
}

export interface NewAttemptRequest extends CardPrecondition {
  readonly goal?: string;
  readonly engine?: WorkerEngine;
}

export interface StopCardRequest extends CardPrecondition {
  readonly expectedAttemptId: AttemptId;
}

export interface ReassignCardRequest extends CardPrecondition {
  readonly nodeId: NodeId;
  readonly engine: WorkerEngine;
}

export type ArchiveCardRequest = CardPrecondition;

export interface WithdrawRequest {
  readonly expectedRevision: number;
}

export interface RerouteRequest extends WithdrawRequest {
  readonly targetCardId: CardId;
}

export interface PickRequest {
  readonly cardId: CardId;
  readonly expectedRevision: 1;
}

export type DecideApprovalRequest = {
  readonly expectedRevision: number;
  readonly reason?: string;
} & (
  | {
      readonly decision: "approve" | "reject";
      readonly editedArgs?: never;
    }
  | {
      readonly decision: "edit_args";
      readonly editedArgs: Readonly<Record<string, unknown>>;
    }
);

export interface PostedResult {
  readonly kind: "posted";
  readonly sessionId: SessionId;
  readonly cardId: CardId;
  readonly messageId: CardMessageId;
  readonly createdCard: boolean;
}

export interface CardCandidate {
  readonly cardId: CardId;
  readonly title: string;
}

export interface ChoiceResult {
  readonly kind: "choose";
  readonly choiceId: string;
  readonly candidates: readonly CardCandidate[];
  readonly expiresAt: TimestampMs;
}

export type TurnResult =
  | {
      readonly kind: "quick";
      readonly sessionId: SessionId;
      readonly reply: OutboundReply;
    }
  | PostedResult
  | ChoiceResult
  | {
      readonly kind: "failed";
      readonly code: string;
      readonly retryable: boolean;
    };

export type RouteReceipt = TurnRef & Versioned & (
  | { readonly kind: "quick"; readonly sessionId: SessionId }
  | PostedResult
  | { readonly kind: "choose"; readonly choiceId: string }
  | Extract<TurnResult, { kind: "failed" }>
);

export interface CardView extends Versioned {
  readonly cardId: CardId;
  readonly sessionId: SessionId;
  readonly title: string;
  readonly state: "open" | "archived";
  readonly currentAttemptId: AttemptId | null;
}

export interface CardInboxView extends Versioned {
  readonly messageId: CardMessageId;
  readonly cardId: CardId;
  readonly inboxSeq: number;
  readonly state:
    | "pending" | "claimed" | "applied"
    | "withdrawn" | "rerouted" | "failed";
  readonly replacedBy?: CardMessageId;
}

export interface AttemptView extends Versioned {
  readonly attemptId: AttemptId;
  readonly cardId: CardId;
  readonly taskId: TaskId | null;
  readonly nodeId: NodeId;
  readonly engine: WorkerEngine;
  readonly status: TaskStatus;
  readonly stopRequested: boolean;
  readonly superseded: boolean;
  readonly summary?: string;
  readonly artifactRefs: readonly ArtifactUri[];
}

export type ApprovalView = Readonly<ApprovalGateRequest> & Versioned & {
  readonly cardId: CardId;
  readonly attemptId: AttemptId;
  readonly expiresAt?: TimestampMs;
};

export interface MailboxReportView {
  readonly mailboxId: string;
  readonly cardId: CardId;
  readonly attemptId: AttemptId;
  readonly taskId: TaskId;
  readonly status: WorkerReceipt["status"];
  readonly summary: string;
  readonly artifactRefs: readonly ArtifactUri[];
  readonly consumed: boolean;
  readonly createdAt: TimestampMs;
}

export interface TurnView extends TurnRef, Versioned {
  readonly text: string;
  readonly status: IngressInboxStatus;
  readonly result: TurnResult | null;
}

export interface ChatDraft extends TurnRef {
  readonly sessionId: SessionId;
  readonly text: string;
  readonly nextIndex: number;
}

export interface WorkspaceSnapshotV1 {
  readonly cursor: EventId;
  readonly generatedAt: TimestampMs;
  readonly cards: readonly CardView[];
  readonly cardInbox: readonly CardInboxView[];
  readonly attempts: readonly AttemptView[];
  readonly turns: readonly TurnView[];
  readonly drafts: readonly ChatDraft[];
  readonly approvals: readonly ApprovalView[];
  readonly reports: readonly MailboxReportView[];
}

export type WorkspaceSnapshot = WorkspaceSnapshotV1;

export interface RerouteResult {
  readonly previous: CardInboxView;
  readonly replacement: CardInboxView;
}

export interface MailboxAck {
  readonly mailboxId: string;
  readonly consumed: true;
}

export type ApprovalResolution = {
  readonly approvalId: string;
  readonly cardId: CardId;
  readonly attemptId: AttemptId;
  readonly revision: number;
  readonly resolvedAt: TimestampMs;
} & (
  | {
      readonly outcome: "decided";
      readonly decision: ApprovalDecision;
      readonly decidedBy: string;
      readonly reason?: string;
    }
  | {
      readonly outcome: "expired" | "superseded";
    }
);

export interface ControlPlaneError {
  readonly error: {
    readonly code:
      | "INVALID_REQUEST" | "UNAUTHORIZED" | "FORBIDDEN" | "NOT_FOUND"
      | "VERSION_CONFLICT" | "IDEMPOTENCY_CONFLICT" | "MESSAGE_NOT_PENDING"
      | "ATTEMPT_CHANGED" | "CARD_ARCHIVED" | "CHOICE_EXPIRED"
      | "RESYNC_REQUIRED" | "PAYLOAD_TOO_LARGE" | "RATE_LIMITED"
      | "UNAVAILABLE" | "INTERNAL_ERROR";
    readonly message: string;
    readonly retryable: boolean;
    readonly currentRevision?: number;
  };
  readonly requestId: string;
}

export type ErrorCode = ControlPlaneError["error"]["code"];
export type ErrorResponse = ControlPlaneError;

/** Successful command response bodies. */
export interface TriggerRunView {
  readonly wakeId: string;
  readonly scheduledAt: number;
  readonly triggerRevision: number;
  readonly status: TriggerRunStatus;
  readonly attempts: number;
  readonly inboxSeq: number | null;
  readonly ingressStatus: IngressInboxStatus | null;
  readonly errorCode: string | null;
  readonly outcome:
    | { kind: "wake_report"; summary: string }
    | { kind: "delivered"; cardId: string }
    | { kind: "rejected"; code: string }
    | null;
}

export type CommandResult =
  | TriggerRecord
  | IngressAccepted
  | CardInboxView
  | RerouteResult
  | PostedResult
  | CardView
  | ApprovalResolution
  | MailboxAck;
