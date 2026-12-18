import { createHash } from "node:crypto";
import type { SessionId, TaskId, TimestampMs } from "./primitives.js";

/** A single message turn included in assembled model context history. */
export interface ContextMessage {
  role: "user" | "assistant" | "toolResult";
  content: string;
  timestamp?: TimestampMs;
}

/** Dynamic per-turn user payload kept separate from cacheable static system prompts. */
export interface DynamicUserEnvelope {
  recalledMemory: string[];
  activeTaskSummaries: string[];
  spilledFileRefs: string[];
  userInput: string;
}

/** Prompt context assembled for either the foreground router or a background worker. */
export interface AssembledContext {
  scope: "foreground_router" | `worker:${TaskId}`;
  systemStatic: readonly string[];
  history: readonly ContextMessage[];
  latestUserDynamic: DynamicUserEnvelope;
  staticPrefixHash: string;
}

/** Input request passed to a {@link ContextAssembler}. */
export interface ContextBuildRequest {
  scope: AssembledContext["scope"];
  sessionId: SessionId;
  latestInput: string;
  recallKeywords: string[];
  activeTaskSummaries?: string[];
  spilledFileRefs?: string[];
}

/** Builds structured, prefix-cache-friendly prompt context for a router or worker turn. */
export interface ContextAssembler {
  assemble(req: ContextBuildRequest): Promise<AssembledContext>;
}

/**
 * Computes a collision-resistant SHA-256 hex digest over static system prompt sections
 * using injective netstring length-prefixed framing so section boundaries cannot collide.
 */
export function computeStaticPrefixHash(
  systemStatic: readonly string[],
): string {
  const hash = createHash("sha256");
  hash.update(`v1:${systemStatic.length}:`);
  for (const section of systemStatic) {
    const buf = Buffer.from(section, "utf8");
    hash.update(`${buf.length}:`);
    hash.update(buf);
    hash.update(",");
  }
  return hash.digest("hex");
}
