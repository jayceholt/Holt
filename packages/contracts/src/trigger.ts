import type { TimestampMs } from "./primitives.js";

/** Configuration for a scheduled or one-shot script-gated wake trigger. */
export interface TriggerSpec {
  triggerId: string;
  cron?: string;
  runAt?: TimestampMs;
  scriptGateCommand: string;
  enabled: boolean;
}

/** Output from running a trigger's zero-LLM script gate command. */
export interface ScriptGateResult {
  triggerId: string;
  shouldWake: boolean;
  summary?: string;
  checkedAt: TimestampMs;
}

/** Wake event emitted to the foreground router when a script gate fires. */
export interface ScheduledWake {
  wakeId: string;
  triggerId: string;
  eventSummary: string;
  suggestedGoal: string;
  createdAt: TimestampMs;
}
