import { types } from "node:util";
import { clean, failure, fields, integer, only, success } from "./card-validation.js";
import { validatedStrings, validateAttemptScopedArtifactRefs, validateRunFence } from "./task-coordinator.js";
import type { ValidationResult } from "./validators.js";
import type { WorkerReceipt } from "./ledger.js";
import type {
  ArtifactUri, NodeId, TaskId,
} from "./primitives.js";
import type { WorkerEngine } from "./node.js";
import type {
  AttemptStart, RunFence,
} from "./task-coordinator.js";
import type {
  ApprovalRunFence, JsonValue, ToolArgs,
} from "./approval.js";
import type { CardClaimToken } from "./card-inbox.js";
import type { AttemptId, StaticPrefixSpec } from "./task-card.js";

export type ToolControlMode =
  | "native_guarded"
  | "host_brokered"
  | "isolated_text"
  | "unavailable";

export type EngineSessionReuse = "in_process" | "persistent_process" | "resume_by_id" | "none";
export type WorkerRunStopReason =
  | "approval_park" | "session_lost" | "lease_expired" | "terminal"
  | "superseded" | "cancelled" | "protocol_fault";
export type WorkerRecoveryMode = "resume_approval" | "replace_attempt" | "fail_uncertain" | "finish_terminal";

export interface EngineCapabilities {
  readonly engine: WorkerEngine;
  readonly available: boolean;
  readonly version: string | null;
  readonly toolControl: ToolControlMode;
  readonly sessionReuse: EngineSessionReuse;
  readonly supportsCacheUsage: boolean;
  readonly supportsGracefulStop: boolean;
  readonly unavailableReason?: string;
}

export interface WorkerRunBinding {
  readonly fence: RunFence;
  readonly turnNo: number;
  readonly approvalRunFence: ApprovalRunFence;
}

export interface DriverLaunch {
  readonly start: AttemptStart;
  readonly worktreeDir: string;
  readonly branch: string;
  readonly model: string;
  readonly prefix: StaticPrefixSpec;
  readonly systemStatic: readonly string[];
}

export interface WorkerTokenUsage {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly costUsd?: number;
}

export interface DriverToolCall {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly args: ToolArgs;
}

export type DriverToolResult =
  | { readonly kind: "result"; readonly result: JsonValue }
  | { readonly kind: "denied"; readonly code: string }
  | { readonly kind: "parked"; readonly approvalId: string };

export interface DriverToolPort {
  invoke(call: DriverToolCall): Promise<DriverToolResult>;
}

export interface DriverStepInput {
  readonly turnNo: number;
  readonly guidance?: {
    readonly cardSeq: number;
    readonly text: string;
  };
  readonly resumedToolResult?: {
    readonly approvalId: string;
    readonly result: JsonValue;
  };
}

export type DriverStepPhase = "progress" | "done" | "blocked" | "failed";

export interface DriverStepResult {
  readonly phase: DriverStepPhase;
  readonly summary: string;
  readonly artifactRefs: readonly ArtifactUri[];
  readonly tokenUsage: WorkerTokenUsage;
  readonly guidanceApplied: boolean;
}

export interface EngineSession {
  step(input: DriverStepInput): Promise<DriverStepResult>;
  stop(): Promise<"stopped" | "unconfirmed">;
}

export interface WorkerDriverV2 {
  readonly engine: WorkerEngine;
  probe(): Promise<EngineCapabilities>;
  open(
    input: DriverLaunch,
    tools: DriverToolPort,
  ): Promise<EngineSession>;
}

export interface WorkerCheckpointPort {
  claim(
    binding: WorkerRunBinding,
    leaseMs: number,
  ): CardClaimToken | undefined;

  beginApply(
    binding: WorkerRunBinding,
    token: CardClaimToken,
  ): boolean;
}

function record(input: unknown, ...keys: string[]) {
  if (types.isModuleNamespaceObject(input)) return;
  const data = fields(input);
  if (data && only(data, ...keys)) return data;
}

export function isApprovalRunFenceUuid(value: unknown): value is ApprovalRunFence {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
}

export function validateWorkerRunBinding(input: unknown): ValidationResult<WorkerRunBinding> {
  const data = record(input, "fence", "turnNo", "approvalRunFence");
  if (!data || !integer(data.turnNo, 1) || !isApprovalRunFenceUuid(data.approvalRunFence)) {
    return failure("Invalid worker run binding");
  }
  const fence = validateRunFence(data.fence);
  if (!fence.ok) return fence;
  return success({ fence: fence.value, turnNo: data.turnNo, approvalRunFence: data.approvalRunFence });
}

function tokenCount(value: unknown): value is number | null {
  return value === null || (integer(value) && !Object.is(value, -0));
}

export function validateWorkerTokenUsage(input: unknown): ValidationResult<WorkerTokenUsage> {
  const data = record(input, "inputTokens", "outputTokens", "cacheReadTokens", "costUsd");
  if (!data) return failure("Invalid worker usage");
  const { inputTokens, outputTokens, cacheReadTokens, costUsd } = data;
  if (!tokenCount(inputTokens) || !tokenCount(outputTokens) || !tokenCount(cacheReadTokens)) {
    return failure("Invalid token counts");
  }
  if (costUsd !== undefined && (typeof costUsd !== "number" || !Number.isFinite(costUsd) || costUsd < 0 || Object.is(costUsd, -0))) {
    return failure("Invalid costUsd");
  }
  return success({ inputTokens, outputTokens, cacheReadTokens, ...(costUsd !== undefined ? { costUsd } : {}) });
}

export function toLegacyWorkerReceiptUsage(usage: WorkerTokenUsage): WorkerReceipt["usage"] | undefined {
  const checked = validateWorkerTokenUsage(usage);
  if (!checked.ok) return;
  const { inputTokens, outputTokens, cacheReadTokens, costUsd } = checked.value;
  if (inputTokens === null || outputTokens === null || cacheReadTokens === null) return;
  return Object.freeze({ inputTokens, outputTokens, cacheReadTokens, ...(costUsd !== undefined ? { costUsd } : {}) });
}

export function validateDriverStepIntake(
  input: unknown,
): ValidationResult<DriverStepResult> {
  const data = record(input, "phase", "summary", "artifactRefs", "tokenUsage", "guidanceApplied");
  if (!data) return failure("Invalid driver step");
  const { phase, summary, guidanceApplied } = data;
  if ((phase !== "progress" && phase !== "done" && phase !== "blocked" && phase !== "failed")
      || !clean(summary) || typeof guidanceApplied !== "boolean") return failure("Invalid driver step fields");
  const refs = validatedStrings(data.artifactRefs);
  if (!refs || refs.length > 256 || refs.some(ref => ref.length > 4096)) return failure("Invalid artifact list");
  const usage = validateWorkerTokenUsage(data.tokenUsage);
  if (!usage.ok) return usage;
  return success<DriverStepResult>({ phase, summary, guidanceApplied, artifactRefs: refs as readonly ArtifactUri[], tokenUsage: usage.value });
}

export function validateDriverStepResult(
  input: unknown, scope: { taskId: TaskId; nodeId: NodeId; attemptId: AttemptId },
): ValidationResult<DriverStepResult> {
  const step = validateDriverStepIntake(input);
  if (!step.ok) return step;
  const s = record(scope, "taskId", "nodeId", "attemptId", "runEpoch");
  if (!s || typeof s.taskId !== "string" || typeof s.nodeId !== "string" || typeof s.attemptId !== "string") {
    return failure("Invalid artifact scope");
  }
  const refs = validateAttemptScopedArtifactRefs(step.value.artifactRefs, s.taskId, s.nodeId, s.attemptId);
  return refs.ok ? step : refs;
}
