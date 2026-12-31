import type { ControlEventInput, TurnResult } from "./control-events.js";
import type { IngressInboxRecord } from "./ingress-inbox.js";
import type { PreparedRoute, RoutingCommitResult } from "./routing-store.js";
import type { RoutingScope } from "./card-routing.js";

export interface IngressClaimContext {
  readonly inboxSeq: number;
  readonly claimNo: number;
  readonly laneKey: string;
  readonly sourceEventId: string;
  readonly signal: AbortSignal;
}

export type PreparedRoutePlan = Exclude<TurnResult, { kind: "posted" }> | {
  readonly kind: "posted";
  readonly scope: RoutingScope;
  readonly route: PreparedRoute;
};

export interface CommittedBatch {
  readonly routing?: Extract<RoutingCommitResult, { kind: "committed" }>;
  readonly events: readonly ControlEventInput[];
  readonly result: TurnResult;
}

export type IngressCompletionOutcome =
  | { readonly status: "committed"; readonly batch: CommittedBatch }
  | { readonly status: "stale_claim" };

export interface IngressCompletionPort<TPlan = PreparedRoutePlan> {
  commitProcessed(record: IngressInboxRecord, plan: TPlan): IngressCompletionOutcome;
  commitFailed(record: IngressInboxRecord, error: unknown): IngressCompletionOutcome;
}

export function formatTurnId(inboxSeq: number): string {
  return `ing:${inboxSeq}`;
}
