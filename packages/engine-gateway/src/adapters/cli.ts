import type { DriverLaunch, DriverStepInput, DriverStepResult, EngineCapabilities } from "@holt/contracts";
import { resolveExecutable, runtimeConfig, type CliEngine, type CliExecutable, type CliRuntimeConfig,
  type ExecutableProbePort } from "./executable.js";
import { ProtocolFault, record } from "./ndjson.js";
import { launchProcess, posixTree, windowsTree, type ProcessTreePort } from "./process.js";

export interface CliOptions {
  readonly writeTimeoutMs?: number;
  readonly turnTimeoutMs?: number;
  readonly exitTimeoutMs?: number;
  readonly config?: CliRuntimeConfig;
  readonly probePort?: ExecutableProbePort;
  readonly tree?: ProcessTreePort;
  /** Trusted deployment verifies binary identity, disabled tools/config/hooks and
   * external isolation. Called before probes and again for the concrete launch. */
  readonly verifyTextIsolation?: (engine: CliEngine, exe: CliExecutable, launch?: DriverLaunch) => boolean;
}

export abstract class CliAdapter {
  abstract readonly engine: CliEngine;
  constructor(private readonly options: CliOptions = {}) {}
  protected deadlines() {
    const { writeTimeoutMs = 10000, turnTimeoutMs = 300000, exitTimeoutMs = 5000 } = this.options;
    for (const ms of [writeTimeoutMs, turnTimeoutMs, exitTimeoutMs])
      if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2147483647) throw new ProtocolFault();
    return { writeTimeoutMs, turnTimeoutMs, exitTimeoutMs };
  }
  private async resolve(input?: DriverLaunch) {
    const { tree } = this.options;
    if (!tree || tree.confirmedGone === posixTree.confirmedGone || tree.confirmedGone === windowsTree.confirmedGone ||
        typeof tree.terminate !== "function" || typeof tree.confirmedGone !== "function") throw new Error("Tree proof unavailable");
    this.deadlines();
    const config = this.options.config ?? runtimeConfig();
    return resolveExecutable(this.engine, config, this.options.probePort,
      exe => this.options.verifyTextIsolation?.(this.engine, exe, input) === true, tree);
  }
  async probe(): Promise<EngineCapabilities> {
    const found = await this.resolve().catch(() => undefined);
    return {
      engine: this.engine, available: !!found, version: found?.version ?? null,
      toolControl: found ? "isolated_text" : "unavailable",
      sessionReuse: !found ? "none" : this.engine === "codex" ? "resume_by_id" : "persistent_process",
      supportsCacheUsage: !!found, supportsGracefulStop: false,
      ...(!found && { unavailableReason: "Verified isolated executable and trusted process tree control required" }),
    };
  }
  protected async launcher(input: DriverLaunch) {
    if (!input.model.trim() || input.model.startsWith("-") || input.model.includes("\0")) throw new ProtocolFault();
    const { exe, verifyEntry } = await this.resolve(input);
    const config = this.options.config ?? runtimeConfig();
    return (args: readonly string[]) => {
      if (this.options.verifyTextIsolation?.(this.engine, exe, input) !== true) throw new Error("Isolation unavailable");
      verifyEntry();
      return launchProcess(exe, args, input.worktreeDir, config.bufferDir, this.options.tree);
    };
  }
}

export function prompt(launch: DriverLaunch, step: DriverStepInput, first: boolean) {
  const { goal, constraints, workspaceRef, memoryHints } = launch.start.dispatch;
  return JSON.stringify({
    ...(first && { systemStatic: launch.systemStatic, spec: launch.start.spec,
      goal, constraints, workspaceRef, memoryHints, branch: launch.branch, baseOid: launch.start.baseOid }), ...step,
  });
}

export function identity(value: unknown) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,255}$/.test(value)) throw new ProtocolFault();
  return value;
}

function count(value: unknown) {
  if (value == null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || Object.is(value, -0))
    throw new ProtocolFault();
  return value;
}

export function output(text: unknown, usage: unknown, step: DriverStepInput): DriverStepResult {
  if (typeof text !== "string" || !text.trim() || text.includes("\0")) throw new ProtocolFault();
  const data = record(usage ?? {});
  return {
    phase: "done", summary: text.trim(), artifactRefs: [], guidanceApplied: !!step.guidance,
    tokenUsage: {
      inputTokens: count(data.input_tokens), outputTokens: count(data.output_tokens),
      cacheReadTokens: count(data.cached_input_tokens ?? data.cache_read_input_tokens ?? data.cache_read_tokens),
    },
  };
}
