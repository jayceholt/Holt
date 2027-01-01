import { execFile } from "node:child_process";
import type { ScriptGateResult, TriggerClaim } from "@holt/contracts";

export interface ScriptGatePort {
  check(claim: TriggerClaim, signal: AbortSignal): Promise<ScriptGateResult>;
}
export type GateProgram = Readonly<{ file: string; args: readonly string[]; cwd: string }>;
export type ScriptGateErrorCode = "gate_unavailable" | "gate_timeout" | "gate_failed" | "gate_invalid_output";
export class ScriptGateError extends Error {
  constructor(readonly code: ScriptGateErrorCode, readonly retryable: boolean) {
    super(code);
    this.name = "ScriptGateError";
  }
}

export function validSummary(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && !/[\p{Cc}\p{Cs}]/u.test(value);
}

function parseOutput(stdout: string, triggerId: string, checkedAt: number): ScriptGateResult {
  const invalid = new ScriptGateError("gate_invalid_output", false);
  let data;
  try { data = JSON.parse(stdout); } catch { throw invalid; }
  if (!data || typeof data !== "object" || Object.getPrototypeOf(data) !== Object.prototype ||
      Object.keys(data).some(key => key !== "shouldWake" && key !== "summary") ||
      !Object.hasOwn(data, "shouldWake") || typeof data.shouldWake !== "boolean") throw invalid;
  const result: ScriptGateResult = { triggerId, checkedAt, shouldWake: data.shouldWake };
  if (Object.hasOwn(data, "summary")) {
    if (!validSummary(data.summary)) throw invalid;
    result.summary = data.summary;
  }
  return result;
}

export function createRegistryScriptGate(registry: ReadonlyMap<string, GateProgram>,
  { timeoutMs = 5_000, maxBuffer = 65_536, now = Date.now } = {}): ScriptGatePort {
  if (![timeoutMs, maxBuffer].every(n => Number.isSafeInteger(n) && n > 0) || maxBuffer > 65_536 || timeoutMs > 0x7fffffff)
    throw new RangeError("Invalid script gate limits");
  return {
    async check({ trigger, wakeId, scheduledAt }, signal) {
      signal.throwIfAborted();
      const program = registry.get(trigger.scriptGateCommand);
      if (!program) throw new ScriptGateError("gate_unavailable", false);
      const env = { PATH: "/usr/bin:/bin", HOLT_TRIGGER_ID: trigger.triggerId,
        HOLT_WAKE_ID: wakeId, HOLT_SCHEDULED_AT: String(scheduledAt) };
      let timedOut = false, aborted = false;
      let cleanup: (() => void) | undefined;
      let stdout;
      try {
        stdout = await new Promise<string>((resolve, reject) => {
          const child = execFile(program.file, [...program.args], {
            cwd: program.cwd, env, shell: false, maxBuffer, encoding: "utf8", killSignal: "SIGKILL",
          }, (error, output) => error ? reject(error) : resolve(output));
          const timer = setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
          }, timeoutMs);
          const abort = () => {
            aborted = true;
            child.kill("SIGKILL");
          };
          cleanup = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", abort);
          };
          child.once("exit", cleanup);
          signal.addEventListener("abort", abort, { once: true });
          if (signal.aborted) abort();
        });
      } catch {
        if (aborted) signal.throwIfAborted();
        throw new ScriptGateError(timedOut ? "gate_timeout" : "gate_failed", true);
      } finally { cleanup?.(); }
      signal.throwIfAborted();
      if (timedOut) throw new ScriptGateError("gate_timeout", true);
      return parseOutput(stdout, trigger.triggerId, now());
    },
  };
}
