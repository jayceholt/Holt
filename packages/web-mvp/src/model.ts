import type { RiskLevel, WorkerEngine } from "@holt/contracts";

export type MvpTaskStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "waiting_review"
  | "done"
  | "failed"
  | "cancelled";

export type SteerMode = "steer" | "followup";

export interface EvidenceLink {
  label: string;
  href?: string;
  kind: "pr" | "file" | "link";
}

export interface TimelineEntry {
  at: number;
  text: string;
}

export interface ChatMessage {
  messageId: string;
  role: "user" | "router";
  text: string;
  createdAt: number;
  spawnedTaskId?: string;
}

export interface TaskCard {
  taskId: string;
  title: string;
  goal: string;
  engine: WorkerEngine;
  status: MvpTaskStatus;
  summary: string;
  evidence: EvidenceLink[];
  timeline: TimelineEntry[];
  archived: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface ApprovalItem {
  approvalId: string;
  taskId: string;
  riskLevel: RiskLevel;
  actionSummary: string;
  impactDetails: string;
  status: "pending" | "approved" | "rejected";
  reason?: string;
  createdAt: number;
  decidedAt?: number;
}

export interface WorkspaceSnapshot {
  messages: ChatMessage[];
  tasks: TaskCard[];
  approvals: ApprovalItem[];
}

export interface ChatResponse {
  accepted: true;
  turnId: string;
  action: "quick_reply" | "spawn_task";
  replyText?: string;
  taskId?: string;
}

export type MvpEvent =
  | { type: "chat.delta"; turnId: string; delta: string; timestamp: number }
  | { type: "chat.settled"; turnId: string; message: ChatMessage; timestamp: number }
  | { type: "task.updated"; task: TaskCard; timestamp: number }
  | { type: "approval.requested"; approval: ApprovalItem; timestamp: number }
  | { type: "approval.resolved"; approval: ApprovalItem; timestamp: number };

export type ConnectionState = "connecting" | "online" | "offline";

export interface MvpClient {
  getWorkspace(): Promise<WorkspaceSnapshot>;
  sendChat(input: { messageId: string; text: string }): Promise<ChatResponse>;
  steerTask(taskId: string, input: { text: string; mode: SteerMode }): Promise<void>;
  stopTask(taskId: string): Promise<void>;
  reassignTask(taskId: string, input: { engine?: WorkerEngine; note?: string }): Promise<void>;
  archiveTask(taskId: string): Promise<void>;
  decideApproval(approvalId: string, input: { decision: "approve" | "reject"; reason?: string }): Promise<void>;
  subscribe(onEvent: (ev: MvpEvent) => void, onConn: (state: ConnectionState) => void): () => void;
}
