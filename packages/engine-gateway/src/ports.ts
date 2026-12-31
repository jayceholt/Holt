import type {
  JsonValue, AttemptStart, AttemptWakeReason, CardClaimToken, DriverToolPort, RunFence, StaticPrefixSpec, TimestampMs,
  WorkerEngine, WorkerReceiptEnvelope, WorkerRunBinding,
} from "@holt/contracts";

export interface PrefixLoaderPort {
  load(spec: StaticPrefixSpec): Promise<readonly string[]>;
}

export interface ActiveWorkerRunSnapshot {
  readonly binding: WorkerRunBinding;
  readonly parkedApprovalId?: string;
  readonly parkedClaim?: CardClaimToken;
  readonly engine: WorkerEngine;
  readonly model: string;
  readonly prefix: StaticPrefixSpec;
}

export interface ApprovalRunSnapshot extends Pick<ActiveWorkerRunSnapshot, "engine" | "prefix"> {
  readonly binding: WorkerRunBinding;
  readonly approvalId: string;
  readonly path: "hot" | "cold";
}

export interface WorkerRunLookupPort {
  getApprovalRun?(fence: RunFence, now: () => number): ApprovalRunSnapshot | undefined;
  getWaitingApprovalId?(fence: RunFence): string | undefined;
  isWaitingApproval?(fence: RunFence): boolean;
  getActiveRun(fence: RunFence): ActiveWorkerRunSnapshot | undefined;
}

export type FencedClaimResult =
  | { readonly kind: "claimed"; readonly token: CardClaimToken; readonly guidance: string }
  | { readonly kind: "empty" }
  | { readonly kind: "blocked_head"; readonly retryAt?: TimestampMs }
  | { readonly kind: "stale_fence" };

export interface FencedCheckpointPort {
  claimWithGuidance(binding: WorkerRunBinding, engine: WorkerEngine, leaseMs: number): FencedClaimResult;
  beginApply(binding: WorkerRunBinding, engine: WorkerEngine, token: CardClaimToken): boolean;
}

export interface ReceiptSubmitResult {
  readonly outcome: "received" | "progress" | "continue_card_inbox" | "settled" | "stale" | "invalid";
  readonly nextTurnNo?: number;
}

export interface WorkerReceiptSinkPort {
  submit(envelope: WorkerReceiptEnvelope): Promise<ReceiptSubmitResult>;
}

export interface EngineSessionHandle {
  wake(reason: AttemptWakeReason): Promise<"accepted" | "session_lost">;
  stop(): Promise<"stopped" | "unconfirmed">;
}

export interface EngineSessionCreateInput {
  readonly start: AttemptStart;
  readonly worktreeDir: string;
  readonly branch: string;
}

export interface CheckpointOptions {
  readonly prefixLoader: PrefixLoaderPort;
  readonly runLookup: WorkerRunLookupPort;
  readonly checkpoint: FencedCheckpointPort;
  readonly receiptSink: WorkerReceiptSinkPort;
  readonly executeApproval?: (run: ApprovalRunSnapshot, signal: AbortSignal) =>
    Promise<{ readonly approvalId: string; readonly result: JsonValue } | undefined>;
  readonly onFaultNotificationError?: (error: unknown, fence: RunFence) => void;
  readonly resolveResumedApproval?: (active: ActiveWorkerRunSnapshot, signal: AbortSignal) =>
    Promise<{ readonly approvalId: string; readonly result: JsonValue } | undefined>;
  readonly createToolPort?: (active: ActiveWorkerRunSnapshot) => {
    invoke(call: Parameters<DriverToolPort["invoke"]>[0], isOpen?: () => boolean): ReturnType<DriverToolPort["invoke"]>;
    markApprovalConsumed?(id: string): void;
  };
  readonly leaseMs?: number;
  readonly now?: () => number;
  readonly onSessionFault?: (fence: RunFence, reason: "protocol_fault" | "session_lost", error: unknown) => void | Promise<void>;
}
