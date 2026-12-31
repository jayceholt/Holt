import { ApprovalRecovery, approvalSignal } from "./recovery.js";
import { randomUUID } from "node:crypto";
import type {
  ApprovalExecutionStore, ApprovalRecord, ApprovalStore, ResolveApprovalInput, AttemptId, PendingApproval, SafeToolProposal, SecretGuardResult,
  SubmitApprovalResult, TaskId, ToolArgs, WorkerPreToolInput, WorkerPreToolPort, WorkerPreToolVerdict,
} from "@holt/contracts";
import {
  APPROVAL_HOT_GRACE_MS, APPROVAL_SWEEP_LIMIT, canonicalJson, cleanText, computeProposalHash,
  dataValue, evaluateApprovalPolicy, isHighRiskLevel, isPlainObject, isValidRiskLevel,
  mergeRiskLevel, resolveTimeoutPolicy, snapshotToolArgs,
} from "./policy.js";
import type {
  ApprovalGateManagerOptions, AuthenticatedApprovalSubmission, ResolveDueSummary, ToolProposalContext,
} from "./ports.js";

const deny = (reason: string) => ({ action: "deny_silent", reason } as const);
const invalid = (reason: string) => ({ kind: "invalid", reason } as const);
const unavailable = () => ({ kind: "unavailable", reason: "Approval unavailable" } as const);

function isToken36(value: unknown): value is string {
  return cleanText(value) && value.length === 36 && !/^[\t-\r ]|[\t-\r ]$/.test(value);
}

function field<T extends object, K extends keyof T & string>(object: T, key: K): T[K] {
  return dataValue(object, key) as T[K];
}

function safeReasonCode(result: SecretGuardResult): string {
  // A token-shaped string can itself be a credential. Only emit known codes.
  const fallback = "Blocked by SecretGuard";
  if (!isPlainObject(result) || !Object.hasOwn(result, "reasonCode")) return fallback;
  const code = dataValue(result, "reasonCode");
  switch (code) {
    case "secret_detected":
    case "secret_redacted":
    case "redacted":
    case "rewritten_by_secret_guard":
      return code;
    default:
      return fallback;
  }
}

function toPendingApproval(record: ApprovalRecord): PendingApproval {
  const { approvalId, taskId, nodeId, sessionId, attemptId, toolCallId, toolName, riskLevel,
    requestedAt, expiresAt, timeoutPolicy, proposalHash, proposal } = record;
  return { approvalId, taskId, nodeId, sessionId, attemptId, toolCallId, toolName, riskLevel,
    requestedAt, expiresAt, timeoutPolicy, proposalHash,
    proposedAction: proposal.proposedAction, impactSummary: proposal.impactSummary };
}

export class ApprovalGateManager implements WorkerPreToolPort {
  private readonly delivered = new Set<string>();

  // This bounded cache suppresses immediate HTTP retries. Durable replay uses the coordinator's stable event ID.
  private rememberNotification(id: string) {
    this.delivered.add(id);
    if (this.delivered.size > 4096) this.delivered.delete(this.delivered.values().next().value!);
  }

  async recoverLocked(store: ApprovalStore, executionStore: ApprovalExecutionStore,
    verifyCoordinatorOwnership: () => boolean) {
    const { coordinator } = this.options;
    if (store !== this.options.store) throw new Error("Approval store mismatch");
    this.delivered.clear();
    const errors: unknown[] = [];
    const recovery = new ApprovalRecovery({ manager: this, approvalStore: store, executionStore,
      verifyCoordinatorOwnership, clock: this.clock, coordinator: {
        onApprovalWaiting: async signal => coordinator?.onApprovalWaiting(signal),
        onApprovalResolved: async (resolution, options) => {
          if (!coordinator) throw new Error("Approval coordinator required");
          const result = await coordinator.onApprovalResolved(resolution, options);
          this.rememberNotification(resolution.approvalId);
          return result;
        },
      }, onRecoveryError(stage, error) { console.error("Approval recovery failed", stage); errors.push(error); } });
    const report = await recovery.recoverOnStartup("all");
    if (!report.ownershipVerified || errors.length) throw new AggregateError(errors, "Approval recovery failed");
  }

  async replayReady(id: string, store: ApprovalStore) {
    const { coordinator } = this.options;
    if (!coordinator || store !== this.options.store || this.delivered.has(id)) return;
    const record = store.get(id);
    if (record?.phase === "ready") await this.notify(async () => {
      await coordinator.onApprovalResolved(approvalSignal(record), { preserveOwner: true });
      this.rememberNotification(id);
    });
  }
  private readonly clock;
  private readonly generateApprovalId;

  constructor(private readonly options: ApprovalGateManagerOptions) {
    this.clock = options.clock ?? Date.now;
    this.generateApprovalId = options.generateApprovalId ?? randomUUID;
  }

  private validArgs(name: string, args: ToolArgs): boolean {
    const builder = this.options.proposalBuilder;
    return builder.validateArgs === undefined || builder.validateArgs(name, args) === true;
  }

  private async clean(name: string, args: ToolArgs): Promise<boolean> {
    const result = await this.options.secretGuard.inspect(name, args);
    return isPlainObject(result) && dataValue(result, "kind") === "clean";
  }

  private async proposal(context: ToolProposalContext): Promise<SafeToolProposal> {
    const { toolName, args, rewritten } = context;
    const raw = this.options.proposalBuilder.buildProposal(Object.freeze(context));
    if (!isPlainObject(raw) || field(raw, "rewritten") !== rewritten ||
        canonicalJson(snapshotToolArgs(field(raw, "args"))) !== canonicalJson(args)) {
      throw new Error("Invalid proposal arguments");
    }
    const metadata = {
      proposedAction: field(raw, "proposedAction"), impactSummary: field(raw, "impactSummary"),
      effectScope: field(raw, "effectScope"), toolRevision: field(raw, "toolRevision"),
      policyRevision: field(raw, "policyRevision"),
    };
    if (!Object.values(metadata).every(cleanText) || !await this.clean(toolName, Object.freeze(metadata))) {
      throw new Error("Invalid proposal metadata");
    }
    return Object.freeze({ args, rewritten, ...metadata });
  }

  async beforeToolCall(input: WorkerPreToolInput): Promise<WorkerPreToolVerdict> {
    let failure = "Invalid pre-tool hook input";
    try {
      if (!isPlainObject(input)) return deny(failure);
      const taskId = field(input, "taskId");
      const attemptId = field(input, "attemptId");
      const toolCallId = field(input, "toolCallId");
      const toolName = field(input, "toolName");
      const runFence = field(input, "runFence");
      let riskLevel = field(input, "riskLevel");
      if (field(input, "phase") !== "before_tool_call" ||
          ![taskId, attemptId, toolCallId, toolName].every(cleanText) ||
          field(input, "caller") !== "worker:" + taskId || !isToken36(runFence) ||
          !isValidRiskLevel(riskLevel)) return deny(failure);

      failure = "Invalid tool arguments";
      let args = snapshotToolArgs(field(input, "args"));
      let rewritten = false;
      let reason = "rewritten_by_secret_guard";
      const { riskClassifier, secretGuard, proposalBuilder, policyResolver, store, coordinator } = this.options;
      // A replacement gets the same checks as the original, with no second rewrite.
      for (;;) {
        failure = "Tool arguments failed schema validation";
        if (!this.validArgs(toolName, args)) return deny(failure);
        failure = "Tool risk classification failed";
        riskLevel = mergeRiskLevel(riskLevel, riskClassifier.classify(toolName, args));
        failure = "SecretGuard inspection failed";
        const result = await secretGuard.inspect(toolName, args);
        const action = evaluateApprovalPolicy(riskLevel, result);
        if (action === "deny_silent") return deny(safeReasonCode(result));
        if (dataValue(result, "kind") === "clean") {
          if (action === "require_human_approval") break;
          return rewritten ? { action: "allow_with_modified_args", modifiedArgs: args, reason }
            : { action: "allow", args };
        }
        if (rewritten) return deny(failure);
        reason = safeReasonCode(result);
        args = snapshotToolArgs(dataValue(result, "args"));
        rewritten = true;
      }
      failure = "Invalid approval proposal";
      if (!isHighRiskLevel(riskLevel)) return deny(failure);
      if (!await this.clean(toolName, Object.freeze({ taskId, attemptId, toolCallId, toolName }))) {
        return deny("Blocked by SecretGuard");
      }
      const proposal = await this.proposal({ toolName, args, rewritten, riskLevel });
      const configured = policyResolver?.resolvePolicy(toolName, riskLevel);
      const timeoutPolicy = resolveTimeoutPolicy(riskLevel, configured,
        proposalBuilder.supportsSafeDowngrade?.(toolName) === true);
      const call = { taskId, attemptId, toolCallId, toolName, riskLevel, proposal };
      const proposalHash = computeProposalHash(call);
      failure = "Approval persistence failed";
      const created = store.createRequest({ ...call, proposalHash, timeoutPolicy, runFence,
        approvalId: this.generateApprovalId(), nowMs: this.clock(),
        ...(Object.hasOwn(input, "binding") && { binding: field(input, "binding"), now: this.clock }) });
      if (!isPlainObject(created)) return deny(failure);
      const createdKind = dataValue(created, "kind");
      if (createdKind === "conflict") return deny("Approval request conflict");
      if (createdKind === "unavailable") return deny("Approval unavailable");
      if (createdKind !== "created" && createdKind !== "existing") return deny(failure);
      const record = field(created as { readonly record: ApprovalRecord }, "record");
      if (record.phase === "done" || record.phase === "void" || record.phase === "uncertain") {
        return deny("APPROVAL_ALREADY_CONSUMED");
      }
      if (createdKind === "created" && coordinator) {
        await this.notify(() => coordinator.onApprovalWaiting({
          approvalId: record.approvalId, taskId: record.taskId, attemptId: record.attemptId,
          toolCallId: record.toolCallId, runFence, retainUntil: record.requestedAt + APPROVAL_HOT_GRACE_MS,
        }));
      }
      return { action: "require_human_approval", request: toPendingApproval(record) };
    } catch {
      return deny(failure);
    }
  }

  private async notify(callback: () => Promise<unknown>): Promise<void> {
    try {
      await callback();
    } catch (error) {
      try {
        await this.options.onCoordinatorError?.(error);
      } catch {
        // Reporting failures cannot undo a committed transition.
      }
    }
  }

  private async revalidate(record: ApprovalRecord, edited?: ToolArgs): Promise<string | undefined> {
    const { toolName, riskLevel, proposal } = record;
    const args = edited ?? proposal.args;
    const stale = "Approval proposal is no longer valid";
    let failure = stale;
    try {
      if (computeProposalHash(record) !== record.proposalHash || !this.validArgs(toolName, args)) return stale;
      const blocked = "Edited arguments rejected by SecretGuard";
      if (edited) {
        failure = blocked;
        if (!await this.clean(toolName, args)) return blocked;
        failure = "Edited arguments escalate risk level";
      }
      const classified = this.options.riskClassifier.classify(toolName, args);
      if (mergeRiskLevel(riskLevel, classified) !== riskLevel) return failure;
      if (!edited && !await this.clean(toolName, args)) return stale;
      if (edited) failure = "Edited arguments alter approval scope or policy revision";
      const current = await this.proposal({ toolName, args, riskLevel, rewritten: edited ? false : proposal.rewritten });
      if (current.effectScope !== proposal.effectScope || current.toolRevision !== proposal.toolRevision ||
          current.policyRevision !== proposal.policyRevision) return failure;
      if (!edited && computeProposalHash({
        taskId: record.taskId, attemptId: record.attemptId, toolCallId: record.toolCallId,
        toolName, riskLevel, proposal: current,
      }) !== record.proposalHash) return failure;
    } catch {
      return failure;
    }
  }

  private async prepare(submission: AuthenticatedApprovalSubmission) {
    let failure = "Invalid approval submission";
    try {
      if (!isPlainObject(submission)) return invalid(failure);
      const actorId = field(submission, "authenticatedActorId");
      const request = field(submission, "request");
      if (!cleanText(actorId) || !isPlainObject(request)) return invalid(failure);
      const approvalId = field(request, "approvalId");
      const decision = field(request, "decision");
      if (!isToken36(approvalId) ||
          (decision !== "approve" && decision !== "reject" && decision !== "edit_args")) return invalid(failure);

      const { store, authorizer } = this.options;
      let record;
      try {
        record = store.get(approvalId);
        if (!record || (authorizer && await authorizer.canDecide(actorId, record) !== true)) return unavailable();
      } catch {
        return unavailable();
      }
      let editedArgs: ToolArgs | undefined;
      if (decision === "edit_args") {
        failure = "Valid editedArgs object is required";
        editedArgs = snapshotToolArgs(field(request, "editedArgs"));
      } else {
        failure = decision === "reject" ? "Reject must not include editedArgs" : "Approve must not include editedArgs";
        if (Object.hasOwn(request, "editedArgs") && field(request, "editedArgs") !== undefined) return invalid(failure);
      }
      if (record.phase === "pending" && decision !== "reject") {
        const error = await this.revalidate(record, editedArgs);
        if (error) return invalid(error);
      }
      failure = "Approval resolution failed";
      const input: ResolveApprovalInput = { approvalId, source: "human", decision, actorId, now: this.clock,
        ...(editedArgs && { editedArgs }) };
      return { kind: "prepared" as const, record, input };
    } catch {
      return invalid(failure);
    }
  }

  private async resolved(result: SubmitApprovalResult) {
    const { coordinator } = this.options;
    if (coordinator && (result.kind === "applied" || result.kind === "expired")) {
      await this.notify(async () => {
        await coordinator.onApprovalResolved(result.resolution);
        this.rememberNotification(result.resolution.approvalId);
      });
    }
  }

  async submitApproval(submission: AuthenticatedApprovalSubmission): Promise<SubmitApprovalResult> {
    const prepared = await this.prepare(submission);
    if (prepared.kind !== "prepared") return prepared;
    try {
      const result = this.options.store.resolve(prepared.input);
      await this.resolved(result);
      return result;
    } catch { return invalid("Approval resolution failed"); }
  }

  async prepareDecision(submission: AuthenticatedApprovalSubmission, store: ApprovalStore & {
    resolveInTx(input: ResolveApprovalInput, expected: ApprovalRecord): SubmitApprovalResult;
  }) {
    if (!this.options.authorizer || this.options.store !== store) return unavailable();
    const prepared = await this.prepare(submission);
    if (prepared.kind !== "prepared") return prepared;
    const { record, input } = prepared;
    if (input.decision === "reject" && record.phase === "pending") {
      try {
        if (computeProposalHash(record) !== record.proposalHash) return invalid("Invalid proposal hash");
      } catch { return invalid("Invalid proposal hash"); }
    }
    let result: SubmitApprovalResult | undefined;
    return { kind: "prepared" as const,
      commit: () => result = store.resolveInTx(input, record),
      afterCommit: async () => { if (result) await this.resolved(result); },
    };
  }

  async resolveDue(limit = APPROVAL_SWEEP_LIMIT, options?: { deferReadyReplay?: boolean }): Promise<ResolveDueSummary> {
    const { store, coordinator } = this.options;
    let due;
    try {
      const now = this.clock();
      const nextAt = store.nextDueExpiresAt();
      if (nextAt === undefined || nextAt > now) return { processed: 0, resolved: 0, markedOverdue: 0, nextAt };
      due = store.listDuePending(now, limit);
    } catch {
      throw new Error("Approval sweep failed");
    }
    let resolved = 0;
    let markedOverdue = 0;
    for (const { approvalId, timeoutPolicy } of due) {
      if (timeoutPolicy === "keep_waiting") {
        let marked;
        try {
          marked = store.markOverdue(approvalId, this.clock);
        } catch {
          throw new Error("Approval sweep failed");
        }
        if (marked.kind === "marked") markedOverdue++;
      } else {
        let result;
        try {
          result = store.resolve({ approvalId, source: "timeout", decision: timeoutPolicy,
            actorId: "system:timeout", now: this.clock });
        } catch {
          throw new Error("Approval sweep failed");
        }
        if (result.kind === "applied") {
          resolved++;
          if (coordinator && (!options?.deferReadyReplay || timeoutPolicy === "auto_cancel")) {
            await this.notify(() => coordinator.onApprovalResolved(result.resolution));
          }
        }
      }
    }
    let nextAt: number | undefined;
    try {
      nextAt = store.nextDueExpiresAt();
    } catch {
      throw new Error("Approval sweep failed");
    }
    return { processed: due.length, resolved, markedOverdue, nextAt };
  }

  invalidateForAttempt(taskId: TaskId, attemptId: AttemptId): number {
    try {
      return this.options.store.invalidateAttemptApprovals(taskId, attemptId, this.clock);
    } catch {
      throw new Error("Approval invalidation failed");
    }
  }
}
