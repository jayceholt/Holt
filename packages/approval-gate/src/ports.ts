import type {
  ApprovalClock, ApprovalCoordinatorPort, ApprovalRecord, ApprovalStore, ApprovalTimeoutPolicy,
  ChannelKind, PendingApproval, RiskClassifierPort, RiskLevel, SafeToolProposal, SecretGuardPort,
  SubmitApprovalRequest, TimestampMs, ToolArgs,
} from "@holt/contracts";

export interface ToolProposalContext {
  readonly toolName: string;
  readonly args: ToolArgs;
  readonly rewritten: boolean;
  readonly riskLevel: RiskLevel;
}

export interface ToolProposalBuilderPort {
  buildProposal(context: ToolProposalContext): SafeToolProposal;
  validateArgs?(toolName: string, args: ToolArgs): boolean;
  supportsSafeDowngrade?(toolName: string): boolean;
}

export interface ApprovalPolicyResolverPort {
  resolvePolicy(toolName: string, riskLevel: PendingApproval["riskLevel"]): ApprovalTimeoutPolicy | undefined;
}

export interface ApprovalAuthorizerPort {
  canDecide(actorId: string, record: ApprovalRecord): boolean | Promise<boolean>;
}

export interface AuthenticatedApprovalSubmission {
  readonly request: SubmitApprovalRequest;
  readonly authenticatedActorId: string;
}

export interface ResolveDueSummary {
  readonly processed: number;
  readonly resolved: number;
  readonly markedOverdue: number;
  readonly nextAt: TimestampMs | undefined;
}

export interface ApprovalGateManagerOptions {
  readonly store: ApprovalStore;
  readonly riskClassifier: RiskClassifierPort;
  readonly secretGuard: SecretGuardPort;
  readonly proposalBuilder: ToolProposalBuilderPort;
  readonly coordinator?: ApprovalCoordinatorPort;
  readonly policyResolver?: ApprovalPolicyResolverPort;
  readonly authorizer?: ApprovalAuthorizerPort;
  readonly clock?: ApprovalClock;
  readonly generateApprovalId?: () => string;
  readonly onCoordinatorError?: (error: unknown) => void;
}

export interface ApprovalCardReceiptOptions {
  readonly approval: PendingApproval;
  readonly channel: ChannelKind;
  readonly conversationKey: string;
  readonly replyId: string;
  readonly threadId?: string;
  readonly nowMs: TimestampMs;
  readonly timeZoneOffsetMinutes?: number;
  readonly timeZoneLabel?: string;
}
