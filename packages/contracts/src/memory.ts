import type { NodeId, SessionId, TaskId, TimestampMs } from "./primitives.js";
import type { WorkerEngine } from "./node.js";

/** Single episodic memory match returned during recall. */
export interface MemoryEpisode {
  source: string;
  timestamp?: TimestampMs;
  score?: number;
  snippet: string;
}

/** Query parameters for retrieving relevant user and task memory. */
export interface MemoryRecallQuery {
  keywords: string[];
  sessionId?: SessionId;
  limit?: number;
  includeInactive?: boolean;
}

/** Tiered memory recall response spanning L0 profile, L1 notes, and L2 episodes. */
export interface MemoryRecallResult {
  staticL0Profile: string;
  distilledL1Notes: string[];
  episodes: MemoryEpisode[];
}

/** Sanitized memory record queued for ingestion into a memory provider. */
export interface MemoryIngestRecord {
  recordId: string;
  sourceNodeId: NodeId;
  engine: WorkerEngine;
  kind: "episode" | "receipt" | "note";
  content: string;
  sanitized: true;
  createdAt: TimestampMs;
}

/** Batch of memory records submitted together for ingestion. */
export interface MemoryIngestBatch {
  batchId: string;
  records: MemoryIngestRecord[];
}

/** Proposed durable memory note requiring explicit human approval before promotion. */
export interface MemoryNoteProposal {
  proposalId: string;
  title: string;
  markdownContent: string;
  sourceTaskIds: TaskId[];
  requiresHumanApproval: true;
}

/** Pluggable memory storage and retrieval provider contract. */
export interface MemoryProvider {
  readonly name: string;
  recall(query: MemoryRecallQuery): Promise<MemoryRecallResult>;
  ingest(batch: MemoryIngestBatch): Promise<{ accepted: number }>;
  proposeNote?(proposal: MemoryNoteProposal): Promise<{ registered: boolean }>;
}
