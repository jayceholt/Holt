import { isValidArtifactUri, type ControlPlaneEventV1, type EventId } from "@holt/contracts";

type Row = Record<string, unknown>;
const row = (x: unknown): x is Row => typeof x === "object" && x !== null && !Array.isArray(x);
const text = (x: unknown): x is string => typeof x === "string";
const id = (x: unknown) => text(x) && x.trim() !== "";
const uint = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
const positive = (x: unknown) => uint(x) && x > 0;
const one = (x: unknown, ...values: string[]) => text(x) && values.includes(x);
const artifacts = (x: unknown) => Array.isArray(x) && x.every(a => text(a) && isValidArtifactUri(a));
export const eventId = (x: unknown): x is EventId => text(x) && /^(0|[1-9][0-9]*)$/.test(x);

function reply(r: unknown) {
  return row(r) && id(r.replyId) && one(r.channel, "web_client", "cli", "telegram", "feishu") &&
    id(r.conversationKey) && (r.sessionId === undefined || id(r.sessionId)) &&
    (r.threadId === undefined || id(r.threadId)) && text(r.summary) && artifacts(r.artifactRefs) &&
    one(r.mode, "instant_reply", "task_report", "daily_digest", "approval_card") &&
    one(r.notifyLevel, "push_now", "batch_digest", "silent") && uint(r.createdAt);
}

export function payload(type: unknown, d: Row) {
  const turn = positive(d.inboxSeq) && d.turnId === `ing:${d.inboxSeq}` && positive(d.claimNo);
  const version = positive(d.revision);
  const card = id(d.cardId);
  const attempt = card && id(d.attemptId);
  switch (type) {
    case "chat.delta": return turn && id(d.sessionId) && uint(d.index) && text(d.delta);
    case "chat.settled": return turn && (d.ok === true ? id(d.sessionId) && reply(d.reply) : d.ok === false && id(d.code));
    case "route.receipt":
      if (!turn || !version) return false;
      switch (d.kind) {
        case "quick": return id(d.sessionId);
        case "choose": return id(d.choiceId);
        case "failed": return id(d.code) && typeof d.retryable === "boolean";
        case "posted": return card && id(d.sessionId) && id(d.messageId) && typeof d.createdCard === "boolean";
        default: return false;
      }
    case "route.disambiguate":
      return turn && version && d.kind === "choose" && id(d.choiceId) && uint(d.expiresAt) &&
        Array.isArray(d.candidates) && d.candidates.length > 0 &&
        d.candidates.every(c => row(c) && id(c.cardId) && id(c.title)) &&
        new Set(d.candidates.map(c => c.cardId)).size === d.candidates.length;
    case "card.updated":
      return card && version && id(d.sessionId) && text(d.title) && one(d.state, "open", "archived") &&
        (d.currentAttemptId === null || id(d.currentAttemptId));
    case "card.inbox.updated":
      return card && version && id(d.messageId) && positive(d.inboxSeq) &&
        one(d.state, "pending", "claimed", "applied", "withdrawn", "rerouted", "failed") &&
        (d.replacedBy === undefined || id(d.replacedBy));
    case "attempt.updated":
      return attempt && version && (d.taskId === null || id(d.taskId)) && id(d.nodeId) &&
        one(d.engine, "pi", "agy", "codex") && one(d.status, "queued", "running", "waiting_approval", "done", "failed", "cancelled") &&
        typeof d.stopRequested === "boolean" && typeof d.superseded === "boolean" &&
        (d.summary === undefined || text(d.summary)) && artifacts(d.artifactRefs);
    case "approval.requested":
      return attempt && version && id(d.approvalId) && id(d.taskId) && id(d.nodeId) &&
        one(d.riskLevel, "L2_EXTERNAL_WRITE", "L3_HIGH_SENSITIVE") && text(d.proposedAction) &&
        text(d.impactSummary) && uint(d.requestedAt) && (d.expiresAt === undefined || uint(d.expiresAt));
    case "approval.resolved":
      return attempt && version && id(d.approvalId) && uint(d.resolvedAt) &&
        (one(d.outcome, "expired", "superseded") || (d.outcome === "decided" &&
          one(d.decision, "approve", "reject", "edit_args") && id(d.decidedBy) &&
          (d.reason === undefined || text(d.reason))));
    case "mailbox.report":
      return attempt && id(d.mailboxId) && id(d.taskId) && one(d.status, "done", "blocked", "failed", "need_approval") &&
        text(d.summary) && artifacts(d.artifactRefs) && typeof d.consumed === "boolean" && uint(d.createdAt);
    default: return false;
  }
}

export class InvalidFrame extends Error {}

function parse(frame: string) {
  let cursor, type;
  const data: string[] = [];
  for (const line of frame.split(/\r?\n/)) {
    if (!line || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    if (colon < 0) throw new InvalidFrame();
    const value = line.slice(colon + 1).replace(/^ /, "");
    switch (line.slice(0, colon)) {
      case "id":
        if (cursor !== undefined) throw new InvalidFrame();
        cursor = value;
        break;
      case "event":
        if (type !== undefined) throw new InvalidFrame();
        type = value;
        break;
      case "data": data.push(value); break;
    }
  }
  if (!data.length && cursor === undefined && type === undefined) return;
  let event: unknown;
  try { event = JSON.parse(data.join("\n")); } catch { throw new InvalidFrame(); }
  if (!eventId(cursor) || !row(event) || event.eventId !== cursor || event.type !== type ||
      !uint(event.timestamp) || !one(event.attention, "strong", "live", "silent") ||
      !row(event.data) || !payload(type, event.data)) throw new InvalidFrame();
  return event as unknown as ControlPlaneEventV1;
}

export async function* decodeEvents(body: ReadableStream<Uint8Array>, signal?: AbortSignal) {
  const reader = body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", cancel);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  try {
    while (!signal?.aborted) {
      const { done, value } = await reader.read();
      if (done) return;
      pending += decoder.decode(value, { stream: true });
      const frames = pending.split(/\r?\n\r?\n/);
      pending = frames.pop()!;
      if (pending.length > 1024 * 1024) throw new InvalidFrame();
      for (const frame of frames) {
        if (signal?.aborted) return;
        const event = parse(frame);
        if (event) yield event;
      }
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
