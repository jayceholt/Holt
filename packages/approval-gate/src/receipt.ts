import type { ApprovalTimeoutPolicy, ChannelKind, OutboundReply } from "@holt/contracts";
import { cleanText, dataValue, isHighRiskLevel, isPlainObject, isValidTimeoutPolicy } from "./policy.js";
import type { ApprovalCardReceiptOptions } from "./ports.js";

const policyCopy: Record<ApprovalTimeoutPolicy, string> = {
  keep_waiting: "将在 24 小时后提醒一次，随后继续等待你的批准。",
  auto_cancel: "将在 24 小时后自动取消任务，不执行本次操作。",
  downgrade: "将在 24 小时后仅生成安全预览，不执行外部写入。",
};

const validChannels = new Set<ChannelKind>(["web_client", "feishu", "telegram", "cli"]);

const pad = (n: number) => String(n).padStart(2, "0");

function zoneLabel(offset: number): string {
  if (offset === 480) return "UTC+8";
  if (offset === 0) return "UTC";
  const minutes = Math.abs(offset);
  return `UTC${offset < 0 ? "-" : "+"}${Math.floor(minutes / 60)}:${pad(minutes % 60)}`;
}

function remaining(ms: number): string {
  if (!ms) return "已到期";
  const minutes = Math.ceil(ms / 60_000);
  const hours = Math.floor(minutes / 60);
  return [hours && `${hours} 小时`, minutes % 60 && `${minutes % 60} 分钟`].filter(Boolean).join(" ");
}

function optionalField(object: object, key: string): unknown {
  return Object.hasOwn(object, key) ? dataValue(object, key) : undefined;
}

export function formatApprovalCardReceipt(options: ApprovalCardReceiptOptions): OutboundReply {
  let approval: object;
  let channel: ChannelKind;
  let conversationKey: string;
  let replyId: string;
  let threadId: unknown;
  let nowMs: unknown;
  let offset: unknown;
  let timeZoneLabel: unknown;
  let sessionId: unknown;
  let taskId: unknown;
  let proposedAction: unknown;
  let impactSummary: unknown;
  let expiresAt: unknown;
  let riskLevel: unknown;
  let timeoutPolicy: unknown;
  try {
    if (!isPlainObject(options)) throw new TypeError("Invalid approval card");
    const rawApproval = dataValue(options, "approval");
    if (!isPlainObject(rawApproval)) throw new TypeError("Invalid approval card");
    approval = rawApproval;
    channel = dataValue(options, "channel") as ChannelKind;
    conversationKey = dataValue(options, "conversationKey") as string;
    replyId = dataValue(options, "replyId") as string;
    threadId = optionalField(options, "threadId");
    nowMs = dataValue(options, "nowMs");
    offset = optionalField(options, "timeZoneOffsetMinutes") ?? 480;
    timeZoneLabel = optionalField(options, "timeZoneLabel");
    sessionId = dataValue(approval, "sessionId");
    taskId = dataValue(approval, "taskId");
    proposedAction = dataValue(approval, "proposedAction");
    impactSummary = dataValue(approval, "impactSummary");
    expiresAt = dataValue(approval, "expiresAt");
    riskLevel = dataValue(approval, "riskLevel");
    timeoutPolicy = dataValue(approval, "timeoutPolicy");
  } catch {
    throw new TypeError("Invalid approval card");
  }
  if (!validChannels.has(channel) ||
      ![replyId, conversationKey, sessionId, taskId, proposedAction, impactSummary].every(cleanText) ||
      (threadId !== undefined && !cleanText(threadId)) ||
      (timeZoneLabel !== undefined && !cleanText(timeZoneLabel)) ||
      typeof expiresAt !== "number" || typeof nowMs !== "number" ||
      ![expiresAt, nowMs].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 8.64e15) ||
      typeof offset !== "number" || !Number.isInteger(offset) || Math.abs(offset) > 14 * 60 ||
      typeof riskLevel !== "string" || !isHighRiskLevel(riskLevel as never) ||
      !isValidTimeoutPolicy(timeoutPolicy)) {
    throw new TypeError("Invalid approval card");
  }
  const date = new Date(expiresAt + offset * 60_000);
  if (!Number.isFinite(date.getTime())) throw new TypeError("Invalid approval deadline");
  const day = `${String(date.getUTCFullYear()).padStart(4, "0")}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
  const deadline = `${day} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} (${(timeZoneLabel as string | undefined) ?? zoneLabel(offset)})`;
  const summary = [
    riskLevel === "L2_EXTERNAL_WRITE" ? "需要批准 · L2 外部写入" : "需要批准 · L3 高敏操作",
    `任务：${taskId as string}`, `操作：${proposedAction as string}`, `影响：${impactSummary as string}`,
    `截止时间：${deadline}（剩余：${remaining(Math.max(0, expiresAt - nowMs))}）`,
    policyCopy[timeoutPolicy], "[批准执行]  [修改参数]  [拒绝]",
  ].join("\n");
  return Object.freeze<OutboundReply>({
    replyId, sessionId: sessionId as string, channel, conversationKey,
    ...(threadId !== undefined ? { threadId: threadId as string } : {}),
    mode: "approval_card", notifyLevel: "push_now", summary, artifactRefs: [], createdAt: nowMs,
  });
}
