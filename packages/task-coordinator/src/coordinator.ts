import { randomBytes } from "node:crypto";
import {
  DEFAULT_COORDINATOR_POLICY, validateCoordinatorCommand, type ApprovalGateDecision, type AttemptId,
  type CoordinatorCommand, type CoordinatorPolicy, type CoordinatorResult, type FencedAttemptReceipt,
  type RunFence, type TaskCoordinatorPort, type TaskId,
} from "@holt/contracts";
import type { ResolveApprovalResult, ApprovalEditGuardPort, RequestApprovalInput, CardInboxTx, CoordinatorClock, CoordinatorCommandStorePort } from "./ports.js";

export function newAttemptId(): AttemptId {
  return randomBytes(16).toString("hex");
}

export class TaskCoordinator implements TaskCoordinatorPort {
  private readonly now: CoordinatorClock;
  private readonly generateAttemptId: () => AttemptId;
  private readonly queueAgingMs: number;

  constructor(private readonly options: {
    editGuard?: ApprovalEditGuardPort;
    store: CoordinatorCommandStorePort;
    cardInbox: CardInboxTx;
    now?: CoordinatorClock;
    generateAttemptId?: () => AttemptId;
    policy?: Partial<CoordinatorPolicy>;
  }) {
    this.now = options.now ?? Date.now;
    this.generateAttemptId = options.generateAttemptId ?? newAttemptId;
    this.queueAgingMs = options.policy?.queueAgingMs ?? DEFAULT_COORDINATOR_POLICY.queueAgingMs;
  }

  async submit(input: CoordinatorCommand): Promise<CoordinatorResult> {
    const checked = validateCoordinatorCommand(input);
    if (!checked.ok) {
      throw Object.assign(new Error(checked.errors.join(", ")), { code: "invalid_command", isBusinessRejection: true });
    }
    const command = checked.value;
    const { store, cardInbox } = this.options;
    const nowMs = this.now();
    const queueAgingMs = this.queueAgingMs;
    switch (command.kind) {
      case "dispatch":
        return store.dispatchCard(command, { attemptId: this.generateAttemptId(), nowMs, queueAgingMs });
      case "steer":
        return store.steerCard(command, { nowMs, cardInbox });
      case "supersede_and_restart":
        return store.supersedeAndRestartCard(command, {
          newAttemptId: this.generateAttemptId(), nowMs, queueAgingMs, cardInbox,
        });
      case "cancel":
        return store.cancelCard(command, { nowMs, agingMs: queueAgingMs, cardInbox });
    }
  }

  async resolveApproval(decision: ApprovalGateDecision): Promise<ResolveApprovalResult> {
    return this.options.store.attempts.resolveApproval(decision, { now: this.now, editGuard: this.options.editGuard,
      queueAgingMs: this.queueAgingMs, cardInbox: this.options.cardInbox });
  }

  requestApproval(input: Omit<RequestApprovalInput, "now">) {
    return this.options.store.attempts.requestApproval({ ...input, now: this.now,
      approvalHotMs: input.approvalHotMs ?? this.options.policy?.approvalHotMs });
  }

  applyAttemptReceipt(receipt: FencedAttemptReceipt) {
    return this.options.store.attempts.applyAttemptReceipt(receipt, this.now, this.options.cardInbox);
  }

  beginExecutingApproval(approvalId: string, fence: RunFence) {
    return this.options.store.attempts.beginExecutingApproval(approvalId, fence, this.now);
  }

  closeApproval(approvalId: string, attemptId: AttemptId) {
    return this.options.store.attempts.closeApproval(approvalId, attemptId);
  }

  getApprovalBinding(approvalId: string) {
    return this.options.store.attempts.getApprovalBinding(approvalId);
  }

  getCard(taskId: TaskId) {
    return this.options.store.getCard(taskId);
  }

  listAttempts(taskId: TaskId) {
    return this.options.store.listAttempts(taskId);
  }

  listAttemptArtifacts(taskId: TaskId) {
    return this.options.store.attempts.listAttemptArtifacts(taskId);
  }

  applyCompletionReceipt(receipt: FencedAttemptReceipt) {
    return this.options.store.attempts.applyCompletionReceipt(receipt, this.now, this.options.cardInbox);
  }
}
