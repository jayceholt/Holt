import type { CardId } from "./task-card.js";
import type {
  ArtifactUri,
  ChannelKind,
  SessionId,
  TaskId,
  TimestampMs,
} from "./primitives.js";
import type { WorkerEngine } from "./node.js";

export interface ExplicitBroadcastAnchor {
  readonly taskIds: readonly [TaskId, TaskId, ...TaskId[]];
}

/** Channel-carried hints used to anchor an inbound message to a session or task. */
export interface RouteAnchor {
  cardId?: CardId;
  explicitCardId?: CardId;
  clientSessionId?: SessionId;
  feishuThreadId?: string;
  replyToMessageId?: string;
  explicitCommand?: "new" | "steer" | "status" | "cancel";
  explicitTaskId?: TaskId;
  explicitBroadcast?: ExplicitBroadcastAnchor;
  explicitEngine?: WorkerEngine;
}

/** Reference to a user-provided attachment accompanying an inbound message. */
export interface AttachmentRef {
  kind: "url" | "image" | "file" | "audio_transcript";
  uri: string;
  mimeType?: string;
  name?: string;
}

/** Normalized inbound user message from any supported channel adapter. */
export interface InboundEnvelope {
  messageId: string;
  channel: ChannelKind;
  senderId: string;
  conversationKey: string;
  text: string;
  attachments: AttachmentRef[];
  anchor: RouteAnchor;
  receivedAt: TimestampMs;
}

/** Delivery urgency classification for outbound channel replies. */
export type NotifyLevel = "push_now" | "batch_digest" | "silent";

/** Normalized outbound reply delivered to a channel adapter. */
export interface OutboundReply {
  replyId: string;
  channel: ChannelKind;
  conversationKey: string;
  sessionId?: SessionId;
  threadId?: string;
  mode: "instant_reply" | "task_report" | "daily_digest" | "approval_card";
  summary: string;
  artifactRefs: ArtifactUri[];
  notifyLevel: NotifyLevel;
  createdAt: TimestampMs;
}
