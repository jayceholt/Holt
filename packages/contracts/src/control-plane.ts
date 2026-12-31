import type { ReceiptReadyEvent } from "./worker-receipt.js";
import type { ApprovalTimeoutPolicy } from "./approval.js";
import type { AttemptId } from "./task-card.js";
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
import type { InboundEnvelope, OutboundReply } from "./channel.js";
import type { ApprovalDecision } from "./guard.js";
import type { TaskStatus } from "./ledger.js";
import type { NodeStatus, WorkerEngine } from "./node.js";
import type { RouteDecision } from "./routing.js";

/** Streaming text delta emitted during an active foreground router turn. */
export interface SessionDeltaEvent {
  type: "session.delta";
  sessionId: SessionId;
  turnId: string;
  delta: string;
  timestamp: TimestampMs;
}

/** Finalized reply event emitted when a foreground router turn settles. */
export interface SessionSettledEvent {
  type: "session.settled";
  sessionId: SessionId;
  turnId: string;
  reply: OutboundReply;
  timestamp: TimestampMs;
}

/** State transition or artifact update emitted by a background worker task. */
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

/** Event requesting human confirmation before executing a risk-classified action. */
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

/** Human-resolved approval event (optional `source` preserves legacy callers). */
export interface HumanApprovalResolvedEvent extends ApprovalResolvedEventBase {
  source?: "human";
  decision: ApprovalDecision;
}

/** System timeout approval resolution event. */
export interface TimeoutApprovalResolvedEvent extends ApprovalResolvedEventBase {
  source: "timeout";
  decision: "auto_cancel" | "downgrade";
}

/** Task lifecycle invalidation approval resolution event. */
export interface TaskApprovalResolvedEvent extends ApprovalResolvedEventBase {
  source: "task";
  decision: "invalidated";
}

/** Event emitted once an approval request has been resolved. */
export type ApprovalResolvedEvent =
  | HumanApprovalResolvedEvent
  | TimeoutApprovalResolvedEvent
  | TaskApprovalResolvedEvent;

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

/** Periodic health/capability event emitted by a worker node. */
export interface NodeHeartbeatEvent {
  type: "node.heartbeat";
  nodeId: NodeId;
  status: NodeStatus;
  engines: WorkerEngine[];
  timestamp: TimestampMs;
}

/** Discriminated union of all control-plane events streamed to clients and adapters. */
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

/** Control-plane request to create a new logical session. */
export interface CreateSessionRequest {
  channel: ChannelKind;
  senderId: string;
  conversationKey: string;
  preferredNodeId?: NodeId;
  preferredEngine?: WorkerEngine;
  title?: string;
}

/** Control-plane response returned after creating a session. */
export interface CreateSessionResponse {
  sessionId: SessionId;
  nodeId: NodeId;
  engine: WorkerEngine;
  createdAt: TimestampMs;
}

/** Control-plane request to route and process an inbound message. */
export type SendMessageRequest = InboundEnvelope;

/** Control-plane response returned after accepting and routing a message. */
export interface SendMessageResponse {
  accepted: boolean;
  sessionId: SessionId;
  turnId: string;
  routeDecision: RouteDecision;
  reply?: OutboundReply;
}

/** Control-plane request to approve, edit args for, or reject a pending approval gate. */
export interface SubmitApprovalRequest {
  approvalId: string;
  decision: ApprovalDecision;
  editedArgs?: Record<string, unknown>;
  decidedBy: string;
  reason?: string;
  decidedAt: TimestampMs;
}

export interface IngressAcceptedResponse {
  readonly accepted: true;
  readonly inboxSeq: number;
  readonly sourceEventId: string;
  readonly deduplicated: boolean;
}

export interface RoutingResultEvent {
  readonly type: "routing.result";
  readonly eventSeq: number;
  readonly inboxSeq: number;
  readonly outcome: RoutingOutcome;
  readonly timestamp: TimestampMs;
}

export interface RoutingExpiredEvent {
  readonly type: "routing.expired";
  readonly eventSeq: number;
  readonly promptSeq: number;
  readonly timestamp: TimestampMs;
}
