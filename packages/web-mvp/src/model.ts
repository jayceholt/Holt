import type { RiskLevel, WorkerEngine, ReceiptReadyEvent } from "@holt/contracts";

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
  receipts?: ReceiptReadyEvent[];
  messages: ChatMessage[];
  tasks: TaskCard[];
  approvals: ApprovalItem[];
}

export type ChatResponse = {
  accepted: true;
  turnId: string;
  replyText?: string;
} & ({ action: "quick_reply"; taskId?: never } | { action: "spawn_task"; taskId: string });

export type MvpEvent =
  | ReceiptReadyEvent
  | { type: "chat.delta"; turnId: string; delta: string; timestamp: number }
  | { type: "chat.settled"; turnId: string; message: ChatMessage; timestamp: number }
  | { type: "task.updated"; task: TaskCard; timestamp: number }
  | { type: "approval.requested"; approval: ApprovalItem; timestamp: number }
  | { type: "approval.resolved"; approval: ApprovalItem; timestamp: number };

export type ConnectionState = "connecting" | "online" | "offline";

export interface MvpClient {
  ackReceipt(eventId: string): Promise<void>;
  getWorkspace(): Promise<WorkspaceSnapshot>;
  sendChat(input: { messageId: string; text: string }): Promise<ChatResponse>;
  steerTask(taskId: string, input: { text: string; mode: SteerMode }): Promise<void>;
  stopTask(taskId: string): Promise<void>;
  reassignTask(taskId: string, input: { engine?: WorkerEngine; note?: string }): Promise<void>;
  archiveTask(taskId: string): Promise<void>;
  decideApproval(approvalId: string, input: { decision: "approve" | "reject"; reason?: string }): Promise<void>;
  subscribe(onEvent: (ev: MvpEvent) => void, onConn: (state: ConnectionState) => void): () => void;
}

export function canStop(task: TaskCard) {
  return !task.archived && ["queued", "running", "waiting_approval"].includes(task.status);
}

export function canReassign(task: TaskCard) {
  return canStop(task) || (!task.archived && (task.status === "cancelled" || task.status === "failed"));
}

export function canDecide(snapshot: WorkspaceSnapshot, item: ApprovalItem) {
  return item.status === "pending" && snapshot.tasks.some(task =>
    task.taskId === item.taskId && !task.archived && task.status === "waiting_approval");
}

// Non-secure HTTP previews expose getRandomValues but may lack randomUUID.
export function newId(): string {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 15) | 64;
  bytes[8] = (bytes[8]! & 63) | 128;
  return Array.from(bytes, (byte, i) =>
    ([4, 6, 8, 10].includes(i) ? "-" : "") + byte.toString(16).padStart(2, "0")).join("");
}
