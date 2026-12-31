import type {
  AttachmentRef, CardCommand, CardId, ChannelKind, InboundEnvelope, RouteAnchor, ScheduledWake,
  SessionId, TaskId, TimestampMs, WorkerEngine,
} from "@holt/contracts";

export type IngressSource = "web_prompt" | "feishu_prompt" | "command" | "scheduled_wake";
export type IngressCategory = "prompt" | "command" | "scheduled_wake";

export interface RawIngressPacket<TSource extends IngressSource = IngressSource, TPayload = unknown> {
  readonly source: TSource;
  readonly payload: TPayload;
  readonly receivedAt?: TimestampMs;
  readonly correlationId?: string;
}

export interface WebPromptPayload extends Pick<RouteAnchor, "clientSessionId" | "explicitEngine"> {
  cardId?: CardId;
  explicitCardId?: CardId;
  messageId: string;
  text: string;
  senderId?: string;
  conversationKey?: string;
  attachments?: AttachmentRef[];
  receivedAt?: TimestampMs;
}

export interface FeishuPromptPayload {
  messageId: string;
  openId: string;
  chatId: string;
  text: string;
  threadId?: string;
  replyToMessageId?: string;
  mentions?: Array<{ key: string; name?: string }>;
  attachments?: AttachmentRef[];
  receivedAt?: TimestampMs;
}

export type TaskControlAction =
  | { readonly op: "steer"; readonly taskId: TaskId; readonly text: string; readonly mode: "steer" | "followup" }
  | { readonly op: "stop"; readonly taskId: TaskId }
  | { readonly op: "reassign"; readonly taskId: TaskId; readonly engine?: WorkerEngine; readonly note?: string }
  | { readonly op: "archive"; readonly taskId: TaskId }
  | { readonly op: "new_session"; readonly engine?: WorkerEngine }
  | { readonly op: "status"; readonly taskId?: TaskId };

export type CommandOp = TaskControlAction["op"];

export interface CommandPayload {
  commandId?: string;
  op: CommandOp;
  channel: ChannelKind;
  senderId: string;
  conversationKey: string;
  sessionId?: SessionId;
  taskId?: TaskId;
  text?: string;
  mode?: "steer" | "followup";
  engine?: WorkerEngine;
  note?: string;
  receivedAt?: TimestampMs;
}

export type ScheduledWakePayload = ScheduledWake & {
  channel?: ChannelKind;
  senderId?: string;
  conversationKey?: string;
};

interface MessageMetadata {
  readonly correlationId: string;
  readonly receivedAt: TimestampMs;
}

export interface UnifiedPromptMessage extends MessageMetadata {
  readonly category: "prompt";
  readonly source: "web_prompt" | "feishu_prompt";
  readonly envelope: InboundEnvelope;
}

export interface UnifiedCommandMessage extends MessageMetadata {
  readonly category: "command";
  readonly source: "command";
  readonly channel: ChannelKind;
  readonly senderId: string;
  readonly conversationKey: string;
  readonly sessionId?: SessionId;
  readonly command: TaskControlAction | CardCommand;
}

export interface UnifiedWakeMessage extends MessageMetadata {
  readonly category: "scheduled_wake";
  readonly source: "scheduled_wake";
  readonly wake: ScheduledWake;
  readonly envelope: InboundEnvelope;
}

export type UnifiedIngressMessage = UnifiedPromptMessage | UnifiedCommandMessage | UnifiedWakeMessage;

export interface IngressMessageBySource {
  readonly web_prompt: UnifiedPromptMessage;
  readonly feishu_prompt: UnifiedPromptMessage;
  readonly command: UnifiedCommandMessage;
  readonly scheduled_wake: UnifiedWakeMessage;
}

export interface InboundMessageAdapter<TSource extends IngressSource = IngressSource> {
  readonly source: TSource;
  readonly supports: (packet: unknown) => packet is RawIngressPacket<TSource>;
  readonly adapt: (packet: RawIngressPacket<TSource>) => IngressMessageBySource[TSource];
}

export type AnyInboundMessageAdapter = {
  [K in IngressSource]: InboundMessageAdapter<K>;
}[IngressSource];

export interface DownstreamIngressPort<TResult = void> {
  deliver(message: UnifiedIngressMessage): Promise<TResult>;
}

export interface IngressForwardResult<TResult = void> {
  readonly message: UnifiedIngressMessage;
  readonly downstreamResult: TResult;
}

export interface MessageIngressPort<TResult = void> {
  ingest(packet: unknown): Promise<IngressForwardResult<TResult>>;
}

export interface CardCommandPacketPayload {
  channel: ChannelKind;
  senderId: string;
  conversationKey: string;
  sessionId?: SessionId;
  command: CardCommand;
  receivedAt?: TimestampMs;
  commandId?: string;
}
