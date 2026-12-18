import type { NodeId, RiskLevel, SessionId, TaskId, TimestampMs } from "./primitives.js";
import type { WorkerEngine } from "./node.js";
import type { RouteMode } from "./routing.js";

/** Telemetry trace recorded for evaluating cost, caching, guardrails, and outcomes. */
export interface EvalTrace {
  traceId: string;
  sessionId: SessionId;
  taskId?: TaskId;
  nodeId: NodeId;
  engine: WorkerEngine;
  routeMode: RouteMode;
  cacheHitRatio: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number;
  hookBlocks: number;
  humanSteers: number;
  outcome: "success" | "retry" | "human_fixed" | "badcase";
  recordedAt: TimestampMs;
}

/** Lightweight metadata entry exposed in the skill catalog before full playbook load. */
export interface SkillCatalogEntry {
  name: string;
  description: string;
  tier: "portable" | "personal";
  riskLevel: RiskLevel;
  skillFilePath: string;
}

/** Full skill playbook loaded on demand when a matching skill is activated. */
export interface SkillPlaybook {
  name: string;
  bodyMarkdown: string;
  referencePaths: string[];
  allowedTools: string[];
}

/** Proposed skill edit generated from execution traces; requires human merge approval. */
export interface SkillProposal {
  proposalId: string;
  sourceTraceIds: string[];
  targetSkillPath: string;
  diffSummary: string;
  regressionEvalPassed: boolean;
  requiresHumanMerge: true;
  createdAt: TimestampMs;
}
