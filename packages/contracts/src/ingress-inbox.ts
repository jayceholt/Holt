import type { TimestampMs } from "./primitives.js";

export type IngressInboxPriority = "fast" | "normal";
export type IngressInboxStatus = "pending" | "processing" | "done" | "failed";
export type IngressInboxCategory = "prompt" | "command" | "scheduled_wake";

export type IngressInboxPayload = Readonly<Record<string, unknown>>;

export interface IngressInboxEnqueueInput {
  readonly sourceEventId: string;
  readonly laneKey: string;
  readonly priority: IngressInboxPriority;
  readonly category: IngressInboxCategory;
  readonly payload: IngressInboxPayload;
  readonly createdAt: TimestampMs;
}

export interface IngressInboxRecord {
  readonly inboxSeq: number;
  readonly sourceEventId: string;
  readonly laneKey: string;
  readonly priority: IngressInboxPriority;
  readonly category: IngressInboxCategory;
  readonly payload: IngressInboxPayload;
  readonly status: IngressInboxStatus;
  readonly attempts: number;
  readonly lastError?: string;
  readonly createdAt: TimestampMs;
  readonly updatedAt: TimestampMs;
}

export interface IngressInboxEnqueueResult {
  readonly record: IngressInboxRecord;
  readonly deduplicated: boolean;
}

export const foregroundSources = Object.freeze([
  Object.freeze({ category: "prompt", source: "web_prompt", channel: "web_client" } as const),
  Object.freeze({ category: "prompt", source: "feishu_prompt", channel: "feishu" } as const),
]);
export type ForegroundSourceRule = typeof foregroundSources[number];
export const webForegroundSources = Object.freeze(foregroundSources.slice(0, 1));

export interface IngressSourceFilter {
  readonly webOnly?: boolean;
  readonly foregroundSources?: readonly ForegroundSourceRule[];
  readonly allowedSources?: readonly ForegroundSourceRule[];
}

export function allowedForegroundSources(...filters: IngressSourceFilter[]) {
  return foregroundSources.filter(rule => filters.every(filter =>
    (!filter.webOnly || rule.source === "web_prompt") &&
    [filter.foregroundSources, filter.allowedSources].every(list => list === undefined ||
      list.some(r => r.category === rule.category && r.source === rule.source && r.channel === rule.channel))));
}

export interface IngressInboxClaimOptions extends IngressSourceFilter {
  readonly excludeLanes?: readonly string[];
  readonly priority?: IngressInboxPriority;
  readonly nowMs: TimestampMs;
}

export interface IngressInboxRecoveryOptions extends IngressSourceFilter {
  readonly olderThanMs?: number;
  readonly maxAttempts?: number;
}

export interface IngressInboxRecoveryResult {
  readonly requeued: number;
  readonly failed: number;
}

export interface IngressInboxListOptions {
  readonly statuses?: readonly IngressInboxStatus[];
  readonly limit?: number;
}

/**
 * Durable FIFO-per-lane ingress inbox storage contract.
 * `markDone` and `markFailed` require `expectedAttempts` as a fencing token so a stale
 * worker surviving crash recovery cannot complete another worker's newer claim.
 */
export interface IngressInboxStore {
  enqueue(input: IngressInboxEnqueueInput): IngressInboxEnqueueResult;
  getBySeq(inboxSeq: number): IngressInboxRecord | undefined;
  getBySourceEventId(sourceEventId: string): IngressInboxRecord | undefined;
  claimNext(options: IngressInboxClaimOptions): IngressInboxRecord | undefined;
  markDone(inboxSeq: number, expectedAttempts: number, nowMs: TimestampMs): boolean;
  markFailed(
    inboxSeq: number,
    expectedAttempts: number,
    lastError: string,
    nowMs: TimestampMs,
  ): boolean;
  recoverProcessing(
    nowMs: TimestampMs,
    options?: IngressInboxRecoveryOptions,
  ): IngressInboxRecoveryResult;
  listByLane(laneKey: string, options?: IngressInboxListOptions): readonly IngressInboxRecord[];
  listPending(limit?: number, options?: IngressSourceFilter): readonly IngressInboxRecord[];
}
