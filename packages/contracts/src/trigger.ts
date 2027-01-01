import type { WakePolicy, WakePolicyPort } from "./card-routing.js";
import type { IngressInboxEnqueueInput } from "./ingress-inbox.js";
import type { TimestampMs } from "./primitives.js";

/** Configuration for a scheduled or one-shot script-gated wake trigger. */
export interface TriggerSpec {
  triggerId: string;
  cron?: string;
  runAt?: TimestampMs;
  scriptGateCommand: string;
  enabled: boolean;
}

/** Output from running a trigger's zero-LLM script gate command. */
export interface ScriptGateResult {
  triggerId: string;
  shouldWake: boolean;
  summary?: string;
  checkedAt: TimestampMs;
}

/** Wake event emitted to the foreground router when a script gate fires. */
export interface ScheduledWake {
  wakeId: string;
  triggerId: string;
  eventSummary: string;
  suggestedGoal: string;
  createdAt: TimestampMs;
}

export type TriggerSchedule =
  | { cron: string; runAt?: never }
  | { runAt: TimestampMs; cron?: never };

export type TriggerMisfirePolicy = "skip" | "fire_once" | "catch_up";

export type TriggerPolicyInput =
  | { mode: "report" }
  | { mode: "inspection"; suppressActiveDuplicate: boolean };

export type TriggerWrite = TriggerSchedule & {
  scriptGateCommand: string;
  enabled: boolean;
  suggestedGoal: string;
  policy: TriggerPolicyInput;
  misfire: TriggerMisfirePolicy;
  catchUpLimit?: number;
};

export type TriggerRecord = Readonly<TriggerSpec & TriggerSchedule & {
  policy: WakePolicy;
  suggestedGoal: string;
  misfire: TriggerMisfirePolicy;
  catchUpLimit: number;
  revision: number;
  nextFireAt: TimestampMs | null;
  createdAt: TimestampMs;
  updatedAt: TimestampMs;
}>;

export type TriggerRunStatus = "ready" | "running" | "suppressed" | "enqueued" | "failed" | "cancelled";

export interface TriggerRunRecord {
  readonly wakeId: string;
  readonly triggerId: string;
  readonly scheduledAt: TimestampMs;
  readonly triggerRevision: number;
  readonly status: TriggerRunStatus;
  readonly attempts: number;
  readonly retryAt: TimestampMs;
  readonly leaseUntil: TimestampMs | null;
  readonly inboxSeq: number | null;
  readonly errorCode: string | null;
  readonly createdAt: TimestampMs;
  readonly updatedAt: TimestampMs;
}

export interface TriggerClaim {
  readonly trigger: TriggerRecord;
  readonly wakeId: string;
  readonly scheduledAt: TimestampMs;
  readonly attempts: number;
  readonly leaseUntil: TimestampMs;
}

export type TriggerSettlement =
  | { kind: "suppressed" }
  | { kind: "enqueue"; input: IngressInboxEnqueueInput }
  | { kind: "failed"; code: string; retryable: boolean };

export interface TriggerStorePort extends WakePolicyPort {
  get(id: string): TriggerRecord | undefined;
  list(spaceId: string, principalId: string, after: string | undefined, limit: number): readonly TriggerRecord[];
  createInTx(record: TriggerRecord): void;
  replaceInTx(record: TriggerRecord, expectedRevision: number): boolean;
  listDue(spaceId: string, now: number, limit: number): readonly TriggerRecord[];
  materialize(
    expected: TriggerRecord, scheduledTimes: readonly number[], nextFireAt: number | null, now: number,
  ): boolean;
  claimNext(spaceId: string, now: number, leaseMs: number): TriggerClaim | undefined;
  recoverExpired(spaceId: string, now: number, limit: number): number;
  settle(claim: TriggerClaim, result: TriggerSettlement, now: number): boolean;
  listRuns(triggerId: string, before: TimestampMs | undefined, limit: number): readonly TriggerRunRecord[];
  getRunByWakeId(wakeId: string): TriggerRunRecord | undefined;
}
