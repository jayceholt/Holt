import type {
  CardDeliveryPlan, CardId, TaskCard, TaskCardDigest,
  AssembledContext,
  InboundEnvelope,
  NodeId,
  RouteDecision,
  RouteEntry,
  SessionId,
  SteerMsg,
  TaskId,
  TaskRecord,
  TimestampMs,
  WorkerEngine,
} from "@holt/contracts";

export type RouterClock = () => TimestampMs;
export type ActiveTaskStatus = "queued" | "running" | "waiting_approval";
export type ActiveTask = Readonly<TaskRecord> & { readonly status: ActiveTaskStatus };

export type RouteDiagnosticEvent = {
  readonly at: TimestampMs;
  readonly routeKey: RouteEntry["routeKey"] | null;
  readonly taskId: TaskId | null;
} & (
  | {
      readonly type: "stale_route_repaired";
      readonly sessionId: SessionId;
      readonly cause: "not_found" | "terminal";
    }
  | {
      readonly type: "route_ledger_mismatch";
      readonly fields: readonly ("taskId" | "sessionId" | "nodeId" | "engine" | "binding")[];
    }
  | {
      readonly type: "sticky_dm_ambiguous_multi_task";
      readonly sessionId: SessionId;
      readonly activeTaskCount: number;
    }
);

export type RouteDiagnosticHandler = (event: RouteDiagnosticEvent) => void | Promise<void>;

export type NeedsLlmOutcome = {
  readonly kind: "needs_llm";
  readonly activeTasks: readonly ActiveTask[];
  readonly activeCards?: readonly TaskCardDigest[];
  readonly explicitTaskId?: TaskId;
} & (
  | {
      readonly mode: "new_session";
      readonly reason: "explicit_new";
    }
  | {
      readonly mode: "unmatched";
      readonly authorizedSessionId?: SessionId;
      readonly reason: "no_match" | "expired_sticky_dm" | "binding_mismatch";
    }
  | {
      readonly mode: "resume_session";
      readonly sessionId: SessionId;
      readonly matchedRouteKey: RouteEntry["routeKey"];
      readonly reason:
        | "session_match"
        | "task_not_running"
        | "stale_route_repaired"
        | "sticky_dm_ambiguous_multi_task";
    }
);

export type ExplicitTaskUnavailable = {
  readonly kind: "explicit_task_unavailable";
  readonly taskId: TaskId;
  readonly reason: "not_found" | "terminal" | "binding_mismatch" | "unmanaged";
};

export type SteerWorkerOutcome = {
  readonly kind: "steer_worker";
  readonly decision: Readonly<
    RouteDecision & {
      readonly mode: "fast_table";
      readonly action: "steer_worker";
      readonly sessionId: SessionId;
      readonly activeTaskId: TaskId;
      readonly matchedRouteKey?: RouteEntry["routeKey"];
    }
  >;
};

export type PromptRouteOutcome = ExplicitBroadcastOutcome | SteerWorkerOutcome | NeedsLlmOutcome | ExplicitTaskUnavailable;

export interface PromptRouteResolver {
  resolvePrompt(envelope: InboundEnvelope): PromptRouteOutcome;
}

export type WorkerSteerReceipt = Readonly<Pick<SteerMsg, "steerId" | "taskId" | "nodeId">> & (
  | { readonly accepted: true; readonly reason?: never }
  | { readonly accepted: false; readonly reason: string }
);

export interface WorkerSteerPort {
  steer(message: Readonly<SteerMsg>): Promise<WorkerSteerReceipt>;
}

export type TaskExpectedHorizon = "short" | "long";

// TODO(router-llm-disambiguation): Provisional LLM intent contract; revisit session/task disambiguation & user confirmation semantics once live LLM evaluations are wired.
export type RouterIntentDecision =
  | {
      readonly kind: "quick_chat";
      readonly reply: string;
    }
  | {
      readonly kind: "steer_task";
      readonly taskId: TaskId;
      readonly guidance: string;
      readonly reason?: string;
      readonly interruptCurrentTool?: never;
    }
  | {
      readonly kind: "dispatch_task";
      readonly taskKind: string;
      readonly goal: TaskRecord["goal"];
      readonly constraints: readonly string[];
      readonly acceptanceCriteria: readonly string[];
      readonly expectedHorizon: TaskExpectedHorizon;
      readonly preferredEngine?: WorkerEngine;
      readonly reason?: string;
    };

export interface RouterIntentLlmInput {
  readonly activeCards?: readonly TaskCardDigest[];
  readonly envelope: Readonly<InboundEnvelope>;
  readonly route: NeedsLlmOutcome;
  readonly context: AssembledContext;
}

export interface RouterIntentLlmPort {
  decide(input: RouterIntentLlmInput): Promise<RouterIntentDecision>;
}

export type PromptChainResult =
  | CardDeliveryPlanOutcome
  | CardPostedOutcome
  | {
      readonly kind: "quick_chat";
      readonly sessionId: SessionId;
      readonly reply: string;
      readonly contextPrefixHash: string;
    }
  | {
      readonly kind: "dispatch_task";
      readonly sessionId: SessionId;
      readonly taskKind: string;
      readonly goal: TaskRecord["goal"];
      readonly constraints: readonly string[];
      readonly acceptanceCriteria: readonly string[];
      readonly expectedHorizon: TaskExpectedHorizon;
      readonly preferredEngine?: WorkerEngine;
      readonly reason?: string;
      readonly contextPrefixHash: string;
    }
  | {
      readonly kind: "steered_worker";
      readonly routeMode: "fast_table" | "llm_slow";
      readonly sessionId: SessionId;
      readonly taskId: TaskId;
      readonly nodeId: NodeId;
      readonly engine: WorkerEngine;
      readonly receipt: Extract<WorkerSteerReceipt, { readonly accepted: true }>;
      readonly contextPrefixHash?: string;
    }
  | {
      readonly kind: "steer_rejected";
      readonly routeMode: "fast_table" | "llm_slow";
      readonly sessionId: SessionId;
      readonly reason: "worker_declined" | "target_unavailable";
      readonly taskId?: TaskId;
      readonly nodeId?: NodeId;
      readonly engine?: WorkerEngine;
      readonly workerReason?: string;
      readonly contextPrefixHash?: string;
    }
  | ExplicitTaskUnavailable;

export type SessionBinding = Readonly<
  Pick<RouteEntry, "routeKey" | "channel" | "sessionId" | "nodeId" | "engine">
> & (
  | {
      readonly bindingType: "permanent_session" | "permanent_thread";
      readonly stickyUntil?: never;
    }
  | {
      readonly bindingType: "sticky_dm";
      readonly stickyUntil: TimestampMs;
    }
);

export interface CardDeliveryPlanOutcome {
  readonly kind: "card_delivery_plan";
  readonly plan: CardDeliveryPlan;
  readonly routeMode?: "fast_table" | "llm_slow";
  readonly sessionId?: SessionId;
  readonly contextPrefixHash?: string;
}

export interface CardPostedOutcome {
  readonly kind: "card_posted";
  readonly ingressSeq: number;
  readonly deliveries: readonly { readonly cardId: CardId; readonly cardSeq: number }[];
}

export interface RouterCardCatalogPort {
  listActiveBySession(sessionId: SessionId): readonly TaskCardDigest[];
  get(cardId: CardId): TaskCard | undefined;
}

export type ExplicitBroadcastOutcome = {
  readonly kind: "explicit_broadcast";
  readonly sessionId: SessionId;
  readonly cardIds: readonly [CardId, CardId, ...CardId[]];
};
export type { IngressCompletionPort } from "./ingress-completion.js";
