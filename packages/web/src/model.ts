import type {
  ApprovalRequestedEvent, AttachmentRef, ChannelKind, ControlPlaneEvent,
  NodeDescriptor, SendMessageResponse, SubmitApprovalRequest, TaskRecord, WorkerEngine,
} from "@holt/contracts";

export type Kind = "code" | "inspect" | "report" | "archive" | "generic";
export type Intent = "auto" | "chat" | "task";
export interface Message {
  role: "user" | "holt";
  text: string;
  timestamp: number;
  messageId?: string;
  turnId?: string;
  taskId?: string;
  attachments?: AttachmentRef[];
}
export interface Session {
  sessionId: string;
  title: string;
  channel: ChannelKind;
  messages: Message[];
  conversationKey?: string;
  nodeId?: string;
  engine?: WorkerEngine;
}
export interface Task extends TaskRecord {
  title?: string;
  kind?: Kind;
  timeline?: { at: number; text: string }[];
  /** Local sandbox only. */
  demo?: { push?: boolean; fail?: boolean; notes?: string[] };
}
export interface Approval extends ApprovalRequestedEvent {
  repo?: string;
  branch?: string;
  decision?: SubmitApprovalRequest["decision"] | null;
  decidedAt?: number;
  withdrawn?: boolean;
}
export interface Workspace {
  sessions: Session[];
  tasks: Task[];
  approvals: Approval[];
  nodes: NodeDescriptor[];
  /** Text keyed by artifact URI in the offline sandbox only. */
  artifacts?: Record<string, string>;
}

export interface SendInput {
  sessionId?: string;
  messageId: string;
  conversationKey: string;
  senderId: string;
  receivedAt: number;
  text: string;
  attachments: AttachmentRef[];
  intent: Intent;
  preferredNodeId?: string;
  preferredEngine?: WorkerEngine;
  /** When present this is a steering message to exactly this task. */
  taskId?: string;
}
export type Connection = "connecting" | "online" | "offline";
export type Log = (method: string, path: string, request: unknown, result: unknown) => void;
export interface Client {
  read(): Promise<Workspace>;
  send(input: SendInput): Promise<SendMessageResponse>;
  decide(input: SubmitApprovalRequest): Promise<void>;
  cancel(taskId: string): Promise<void>;
  artifact(uri: string): Promise<{name: string; text: string}>;
  upload(file: File): Promise<AttachmentRef>;
  subscribe(onEvent: (event: ControlPlaneEvent) => void, onStatus: (status: Connection) => void): () => void;
  /** Advance a single simulated task, never available on the live client. */
  advance?(taskId: string): Promise<void>;
}
