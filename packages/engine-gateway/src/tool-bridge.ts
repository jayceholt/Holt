import { toolCallFingerprint } from "@holt/contracts";
export { toolCallFingerprint };
import { types } from "node:util";
import type {
  DriverToolCall, DriverToolPort, DriverToolResult, JsonValue, RiskClassifierPort, ToolArgs,
  WorkerPreToolPort, WorkerRunBinding,
} from "@holt/contracts";

export interface WorkerToolExecutorPort {
  execute(input: { readonly toolCallId: string; readonly toolName: string; readonly args: ToolArgs }): Promise<JsonValue>;
}

export interface WorkerToolBridgeOptions {
  readonly binding: WorkerRunBinding;
  readonly gate: WorkerPreToolPort;
  readonly classifier: RiskClassifierPort;
  readonly executor: WorkerToolExecutorPort;
  readonly verifyToolCallIdentity: (input: {
    readonly binding: WorkerRunBinding; readonly toolCallId: string;
    readonly toolName: string; readonly argsFingerprint: string;
  }) => "claimed" | "duplicate" | "conflict" | "stale" | "consumed" | "unknown";
  readonly assertRunActive: (binding: WorkerRunBinding) => boolean | Promise<boolean>;
  readonly onApprovalParked?: (approvalId: string, toolCallId: string) => void | Promise<void>;
}

function plain(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || types.isProxy(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// Inspect descriptors before copying so no driver-supplied getter or proxy trap runs.
function snapshot(value: unknown, depth = 0, seen = new WeakSet<object>()): JsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "string" ||
      (typeof value === "number" && Number.isFinite(value))) return value;
  if (depth > 64 || typeof value !== "object" || types.isProxy(value)) throw new TypeError();
  if (seen.has(value)) throw new TypeError();
  seen.add(value);
  const array = Array.isArray(value);
  if (array ? Object.getPrototypeOf(value) !== Array.prototype : !plain(value)) throw new TypeError();
  const keys = Reflect.ownKeys(value);
  if (array && keys.length !== value.length + 1) throw new TypeError();
  const entries = keys.filter(k => !array || k !== "length").map((key, index) => {
    const d = Object.getOwnPropertyDescriptor(value, key)!;
    if (typeof key !== "string" || (array && key !== String(index)) || !d.enumerable || !("value" in d) ||
        ["__proto__", "constructor", "prototype", "toJSON"].includes(key)) throw new TypeError();
    return [key, snapshot(d.value, depth + 1, seen)] as const;
  });
  return Object.freeze(array ? entries.map(([, item]) => item) : Object.fromEntries(entries));
}

function validName(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && !value.includes("\0");
}

export class WorkerToolBridge implements DriverToolPort {
  private readonly calls = new Map<string, { argsFingerprint: string; result: Promise<DriverToolResult> }>();
  private readonly binding: WorkerRunBinding;

  private readonly consumed = new Set<string>();

  markApprovalConsumed(id: string) { this.consumed.add(id); }

  constructor(private readonly options: WorkerToolBridgeOptions) {
    if (typeof options.verifyToolCallIdentity !== "function" || typeof options.assertRunActive !== "function") {
      throw new TypeError("Tool identity and run fence checks are required");
    }
    this.binding = { ...options.binding, fence: { ...options.binding.fence } };
  }

  async invoke(input: DriverToolCall, isOpen?: () => boolean): Promise<DriverToolResult> {
    let call: DriverToolCall;
    try {
      if (!plain(input)) throw new TypeError();
      const { toolCallId, toolName, args } = Object.getOwnPropertyDescriptors(input);
      if (!validName(toolCallId?.value) || !validName(toolName?.value) || !plain(args?.value)) throw new TypeError();
      call = { toolCallId: toolCallId.value, toolName: toolName.value, args: snapshot(args.value) as ToolArgs };
    } catch {
      return { kind: "denied", code: "INVALID_TOOL_CALL" };
    }
    const argsFingerprint = toolCallFingerprint(call.toolName, call.args);
    const { toolCallId, toolName } = call;
    let status;
    try {
      status = this.options.verifyToolCallIdentity({ binding: this.binding, toolCallId, toolName, argsFingerprint });
    } catch { return { kind: "denied", code: "TOOL_RESULT_UNKNOWN" }; }
    if (status === "stale") return { kind: "denied", code: "RUN_FENCE_REVOKED" };
    if (status === "consumed") return { kind: "denied", code: "APPROVAL_ALREADY_CONSUMED" };
    const prior = this.calls.get(toolCallId);
    if (status === "conflict" || (prior && prior.argsFingerprint !== argsFingerprint)) {
      return { kind: "denied", code: "TOOL_CALL_ID_CONFLICT" };
    }
    if (prior) {
      const cached = await prior.result;
      return cached.kind === "parked" && this.consumed.has(cached.approvalId)
        ? { kind: "denied", code: "APPROVAL_ALREADY_CONSUMED" } : cached;
    }
    // v7 records identity only. A different process cannot prove the result of this call.
    if (status !== "claimed") return { kind: "denied", code: "TOOL_RESULT_UNKNOWN" };
    const result = Promise.resolve().then(() => this.dispatch(call, isOpen));
    this.calls.set(toolCallId, { argsFingerprint, result });
    return result;
  }

  private async dispatch({ toolCallId, toolName, args }: DriverToolCall, isOpen?: () => boolean): Promise<DriverToolResult> {
    const { gate, classifier, executor, onApprovalParked } = this.options;
    const { fence: { taskId, attemptId }, approvalRunFence: runFence } = this.binding;
    const verdict = await gate.beforeToolCall({
      phase: "before_tool_call", binding: this.binding, caller: `worker:${taskId}`, taskId, attemptId, runFence,
      toolCallId, toolName, args, riskLevel: classifier.classify(toolName, args),
    });
    switch (verdict.action) {
      case "allow":
      case "allow_with_modified_args": {
        const effective = verdict.action === "allow" ? verdict.args : verdict.modifiedArgs;
        if (!plain(effective)) return { kind: "denied", code: "INVALID_TOOL_ARGS" };
        const dispatchArgs = snapshot(effective) as ToolArgs;
        let active = false;
        try { active = await this.options.assertRunActive(this.binding); } catch { /* Fail closed. */ }
        if (active !== true) return { kind: "denied", code: "RUN_FENCE_REVOKED" };
        if (isOpen && !isOpen()) return { kind: "denied", code: "TOOLS_DISABLED" };
        const result = await executor.execute({ toolCallId, toolName, args: dispatchArgs });
        return { kind: "result", result };
      }
      case "deny_silent": return { kind: "denied", code: verdict.reason };
      case "require_human_approval": {
        const { request } = verdict;
        if (!request || !validName(request.approvalId) || request.approvalId.trim() !== request.approvalId ||
            request.taskId !== taskId || request.attemptId !== attemptId ||
            request.toolCallId !== toolCallId || request.toolName !== toolName) {
          return { kind: "denied", code: "APPROVAL_VERDICT_MISMATCH" };
        }
        const { approvalId } = request;
        await onApprovalParked?.(approvalId, toolCallId);
        return { kind: "parked", approvalId };
      }
      default: return { kind: "denied", code: "INVALID_VERDICT" };
    }
  }
}
