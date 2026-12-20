import type { NodeId, TaskId, TimestampMs } from "./primitives.js";

export type MailboxDirection = "inbound" | "outbound";

export interface MailboxEvent {
  eventId: string;
  direction: MailboxDirection;
  taskId: TaskId;
  nodeId: NodeId;
  payload: Record<string, unknown>;
  consumed: boolean;
  createdAt: TimestampMs;
}

export interface MailboxEnqueueInput {
  eventId: string;
  direction: MailboxDirection;
  taskId: TaskId;
  nodeId: NodeId;
  payload: Record<string, unknown>;
  createdAt: TimestampMs;
}

/** At-least-once delivery. Listed events remain pending until acknowledged. */
export interface MailboxStore {
  enqueue(input: MailboxEnqueueInput): MailboxEvent;
  get(eventId: string): MailboxEvent | undefined;
  listPending(direction?: MailboxDirection, limit?: number): MailboxEvent[];
  ack(eventId: string): boolean;
}
