import { types } from "node:util";
import { clean, failure, fields, integer, only, success } from "./card-validation.js";
import { validatedStrings, validateAttemptScopedArtifactRefs, validateRunFence } from "./task-coordinator.js";
import type { ValidationResult } from "./validators.js";
import type { ArtifactUri, SessionId, TaskId, TimestampMs } from "./primitives.js";
import type { AttemptId } from "./task-card.js";
import type { WorkerEngine } from "./node.js";
import type { RunFence } from "./task-coordinator.js";
import type { CardClaimToken } from "./card-inbox.js";
import { validateWorkerTokenUsage, type DriverStepPhase, type WorkerTokenUsage } from "./engine.js";

export interface WorkerReceiptEnvelope {
  readonly version: 1;
  readonly kind: "worker.receipt";
  readonly receiptId: string;
  readonly fence: RunFence;
  readonly turnNo: number;
  readonly engine: WorkerEngine;
  readonly phase: DriverStepPhase;
  readonly summary: string;
  readonly artifactRefs: readonly ArtifactUri[];
  readonly tokenUsage: WorkerTokenUsage;
  readonly appliedClaim: CardClaimToken | null;
  readonly finishedAt: TimestampMs;
}

export type ReceiptOutcome =
  | "received"
  | "progress"
  | "continue_card_inbox"
  | "settled"
  | "stale"
  | "invalid";

export interface ReceiptSummaryInput {
  readonly receiptId: string;
  readonly taskId: TaskId;
  readonly attemptId: AttemptId;
  readonly engine: WorkerEngine;
  readonly phase: WorkerReceiptEnvelope["phase"];
  readonly outcome: "progress" | "continue_card_inbox" | "settled";
  readonly goal: string;
  readonly acceptanceCriteria: readonly string[];
  readonly summary: string;
  readonly artifactRefs: readonly ArtifactUri[];
  readonly tokenUsage: WorkerTokenUsage;
}

export interface ForegroundLlmPort {
  summarizeReceipt(
    input: ReceiptSummaryInput,
    options: { readonly signal: AbortSignal },
  ): Promise<{ readonly text: string }>;
}

export interface ReceiptReadyEvent {
  readonly type: "receipt.ready";
  readonly engine?: WorkerEngine;
  readonly eventId: string;
  readonly taskId: TaskId;
  readonly attemptId: AttemptId;
  readonly sessionId: SessionId;
  readonly phase: WorkerReceiptEnvelope["phase"];
  readonly outcome: Exclude<ReceiptOutcome, "received">;
  readonly report: string;
  readonly artifactRefs: readonly ArtifactUri[];
  readonly tokenUsage: WorkerTokenUsage;
  readonly timestamp: TimestampMs;
}

export interface AckReceiptRequest {
  readonly eventId: string;
}

export function workerReceiptId(fence: RunFence, turnNo: number): string {
  const checked = validateRunFence(fence);
  if (!checked.ok || !integer(turnNo, 1)) throw new RangeError("Invalid receipt fence or turn");
  return `wr1.${checked.value.attemptId}.${checked.value.runEpoch}.${turnNo}`;
}

export function parseWorkerReceiptId(eventId: unknown): {
  readonly attemptId: AttemptId; readonly runEpoch: number; readonly turnNo: number;
} | undefined {
  if (typeof eventId !== "string") return;
  const match = /^wr1\.([0-9a-f]{32})\.([1-9][0-9]{0,15})\.([1-9][0-9]{0,15})$/.exec(eventId);
  if (!match?.[1]) return;
  const runEpoch = Number(match[2]);
  const turnNo = Number(match[3]);
  if (!integer(runEpoch, 1) || !integer(turnNo, 1)) return;
  return Object.freeze({ attemptId: match[1], runEpoch, turnNo });
}

function validateClaim(input: unknown, fence: RunFence): ValidationResult<CardClaimToken> {
  const data = types.isModuleNamespaceObject(input) ? undefined : fields(input);
  if (!data || !only(data, "cardSeq", "cardId", "attemptId", "claimEpoch")
      || !integer(data.cardSeq, 1) || !integer(data.claimEpoch, 1)
      || data.cardId !== fence.taskId || data.attemptId !== fence.attemptId) {
    return failure("Invalid receipt claim");
  }
  return success({ cardSeq: data.cardSeq, claimEpoch: data.claimEpoch, cardId: fence.taskId, attemptId: fence.attemptId });
}

export function validateReceiptIntake(input: unknown): ValidationResult<WorkerReceiptEnvelope> {
  const data = types.isModuleNamespaceObject(input) ? undefined : fields(input);
  if (!data || !only(data, "version", "kind", "receiptId", "fence", "turnNo", "engine", "phase",
      "summary", "artifactRefs", "tokenUsage", "appliedClaim", "finishedAt")) return failure("Invalid receipt envelope");
  const { version, kind, receiptId, turnNo, engine, phase, summary, finishedAt } = data;
  const checked = validateRunFence(data.fence);
  if (!checked.ok) return checked;
  const fence = checked.value;
  if (version !== 1 || kind !== "worker.receipt" || !integer(turnNo, 1)
      || receiptId !== workerReceiptId(fence, turnNo)) return failure("Invalid receipt identity");
  if ((engine !== "pi" && engine !== "codex" && engine !== "agy")
      || (phase !== "progress" && phase !== "done" && phase !== "blocked" && phase !== "failed")
      || !clean(summary) || !integer(finishedAt) || Object.is(finishedAt, -0)) return failure("Invalid receipt fields");
  const refs = validatedStrings(data.artifactRefs);
  if (!refs || refs.length > 256 || refs.some(ref => ref.length > 4096) || summary.length > 65536)
    return failure("Invalid receipt size or references");
  const usage = validateWorkerTokenUsage(data.tokenUsage);
  if (!usage.ok) return usage;
  let appliedClaim: CardClaimToken | null = null;
  if (data.appliedClaim !== null) {
    const claim = validateClaim(data.appliedClaim, fence);
    if (!claim.ok) return claim;
    appliedClaim = claim.value;
  }
  return success<WorkerReceiptEnvelope>({
    version, kind, receiptId, fence, turnNo, engine, phase, summary, finishedAt,
    artifactRefs: refs as readonly ArtifactUri[], tokenUsage: usage.value, appliedClaim,
  });
}

export function validateAckReceiptRequest(input: unknown): ValidationResult<AckReceiptRequest> {
  const data = types.isModuleNamespaceObject(input) ? undefined : fields(input);
  if (!data || !only(data, "eventId") || typeof data.eventId !== "string" || !parseWorkerReceiptId(data.eventId)) {
    return failure("Invalid receipt acknowledgement");
  }
  return success({ eventId: data.eventId });
}

export function validateWorkerReceiptEnvelope(input: unknown): ValidationResult<WorkerReceiptEnvelope> {
  const checked = validateReceiptIntake(input);
  if (!checked.ok) return checked;
  const { fence, artifactRefs } = checked.value;
  if (new Set(artifactRefs).size !== artifactRefs.length) return failure("Duplicate artifact URI");
  const refs = validateAttemptScopedArtifactRefs(artifactRefs, fence.taskId, fence.nodeId, fence.attemptId);
  return refs.ok ? checked : refs;
}
