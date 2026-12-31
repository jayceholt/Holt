import assert from "node:assert/strict";
import test from "node:test";
import type { UnifiedPromptMessage } from "@holt/ingress-adapter";
import type {
  ActiveTaskStatus,
  PromptChainResult,
  PromptRouteOutcome,
  RouterCategoryHandler,
  RouterIntentDecision,
  SessionBinding,
  WorkerSteerReceipt,
} from "./index.js";
import * as ports from "./ports.js";

type Equal<A, B> = [A, B] extends [B, A] ? true : false;
type Assert<T extends true> = T;
type ActiveStatuses = Assert<Equal<ActiveTaskStatus, "queued" | "running" | "waiting_approval">>;
type NoTerminal = Assert<Equal<Extract<ActiveTaskStatus, "done" | "failed" | "cancelled">, never>>;

type Dispatch = Extract<RouterIntentDecision, { kind: "dispatch_task" }>;
type RequiredKeys<T> = {
  [K in keyof T]-?: {} extends Pick<T, K> ? never : K;
}[keyof T];
type DispatchFields = Assert<Equal<
  RequiredKeys<Dispatch>,
  "kind" | "taskKind" | "goal" | "constraints" | "acceptanceCriteria" | "expectedHorizon"
>>;

// These functions are checked by TypeScript and never invoked.
function checkBoundaries(
  binding: Extract<SessionBinding, { bindingType: "sticky_dm" }>,
  receipt: WorkerSteerReceipt,
) {
  const { stickyUntil, ...base } = binding;
  // @ts-expect-error Sticky DMs require an expiry.
  base satisfies SessionBinding;
  // @ts-expect-error Permanent sessions cannot expire.
  ({ ...base, bindingType: "permanent_session", stickyUntil } satisfies SessionBinding);
  // @ts-expect-error Permanent threads cannot expire.
  ({ ...base, bindingType: "permanent_thread", stickyUntil } satisfies SessionBinding);

  const { steerId, taskId, nodeId } = receipt;
  // @ts-expect-error Declines require a reason.
  ({ steerId, taskId, nodeId, accepted: false } satisfies WorkerSteerReceipt);
  const acceptedWithReason = { steerId, taskId, nodeId, accepted: true as const, reason: "busy" };
  // @ts-expect-error Accepted receipts cannot carry a reason even via preconstructed objects.
  const invalidAccepted: WorkerSteerReceipt = acceptedWithReason;
  void invalidAccepted;
}

function checkRoute(route: PromptRouteOutcome) {
  switch (route.kind) {
    case "explicit_broadcast": return route.cardIds;
    case "steer_worker": return route.decision.activeTaskId;
    case "explicit_task_unavailable": return route.taskId;
    case "needs_llm":
      switch (route.mode) {
        case "new_session": return route.reason satisfies "explicit_new";
        case "unmatched": return route.reason satisfies "no_match" | "expired_sticky_dm" | "binding_mismatch";
        case "resume_session": return route.matchedRouteKey;
        default: return route satisfies never;
      }
    default: return route satisfies never;
  }
}

function checkIntent(intent: RouterIntentDecision) {
  switch (intent.kind) {
    case "quick_chat": return intent.reply;
    case "steer_task": {
      const withInterrupt = { ...intent, interruptCurrentTool: true as const };
      // @ts-expect-error Intent cannot interrupt a running tool even via preconstructed objects.
      const invalidSteer: RouterIntentDecision = withInterrupt;
      void invalidSteer;
      return intent.guidance;
    }
    case "dispatch_task": return intent.expectedHorizon;
    default: return intent satisfies never;
  }
}

function checkChain(result: PromptChainResult) {
  const handler: RouterCategoryHandler<"prompt", PromptChainResult> = {
    category: "prompt",
    handle: async (_message: UnifiedPromptMessage) => result,
  };
  switch (result.kind) {
    case "card_delivery_plan": return result.plan;
    case "card_posted": return result.deliveries;
    case "quick_chat": return result.reply;
    case "dispatch_task": return result.goal;
    case "steered_worker": return result.receipt.accepted satisfies true;
    case "steer_rejected": return result.workerReason;
    case "explicit_task_unavailable": return result.taskId;
    default: return result satisfies never;
  }
}

test("router ports export only types", () => {
  assert.deepEqual(Object.keys(ports), []);
});
