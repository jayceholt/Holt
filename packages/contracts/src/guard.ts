import type { ArtifactUri, NodeId, RiskLevel, TaskId, TimestampMs } from "./primitives.js";

/** Lifecycle phase at which a tool guard hook executes. */
export type ToolHookPhase = "before_tool_call" | "after_tool_call";

/** Action returned by a tool hook or default risk policy evaluation. */
export type HookVerdictAction =
  | "allow"
  | "deny_silent"
  | "require_human_approval"
  | "allow_with_modified_args";

/** Input payload passed to tool guard hooks around tool invocation. */
export interface ToolHookInput {
  phase: ToolHookPhase;
  caller: "foreground_router" | `worker:${TaskId}`;
  toolName: string;
  args: Record<string, unknown>;
  riskLevel: RiskLevel;
}

/** Verdict returned by a tool guard hook. */
export type ToolHookVerdict = {
  reason?: string;
  overrideContent?: string;
  terminate?: boolean;
} & (
  | {
      action: Exclude<HookVerdictAction, "allow_with_modified_args">;
      modifiedArgs?: never;
    }
  | {
      action: "allow_with_modified_args";
      modifiedArgs: Readonly<Record<string, unknown>>;
    }
);

/** Reference to an oversized tool output spilled to an artifact file. */
export interface OversizeSpillRef {
  toolCallId: string;
  rawChars: number;
  thresholdChars: number;
  artifactUri: ArtifactUri;
  summarySnippet: string;
}

/** Human decision options for a gated approval request. */
export type ApprovalDecision = "approve" | "edit_args" | "reject";

/** Request emitted when a high-risk action requires human approval. */
export interface ApprovalGateRequest {
  approvalId: string;
  taskId: TaskId;
  nodeId: NodeId;
  riskLevel: "L2_EXTERNAL_WRITE" | "L3_HIGH_SENSITIVE";
  proposedAction: string;
  impactSummary: string;
  requestedAt: TimestampMs;
}

/** Human resolution recorded for an approval gate request. */
export interface ApprovalGateDecision {
  approvalId: string;
  decision: ApprovalDecision;
  editedArgs?: Record<string, unknown>;
  decidedBy: string;
  decidedAt: TimestampMs;
}

/**
 * Evaluates the default hook verdict action for a given tool risk level.
 *
 * L0/L1 operations are allowed automatically; L2/L3 operations require human approval.
 */
export function evaluateDefaultRiskPolicy(riskLevel: RiskLevel): HookVerdictAction {
  switch (riskLevel) {
    case "L0_READ":
    case "L1_LOCAL_REVERSIBLE":
      return "allow";
    case "L2_EXTERNAL_WRITE":
    case "L3_HIGH_SENSITIVE":
      return "require_human_approval";
    default:
      throw new Error(`Unsupported riskLevel: ${String(riskLevel)}`);
  }
}
