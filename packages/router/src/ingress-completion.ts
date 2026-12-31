import type { IngressClaimContext, IngressInboxRecord } from "@holt/contracts";
export type {
  CommittedBatch, IngressClaimContext, IngressCompletionOutcome, IngressCompletionPort, PreparedRoutePlan,
} from "@holt/contracts";

export function claimContext(record: IngressInboxRecord, signal: AbortSignal): IngressClaimContext {
  const { inboxSeq, attempts: claimNo, laneKey, sourceEventId } = record;
  return Object.freeze({ inboxSeq, claimNo, laneKey, sourceEventId, signal });
}
