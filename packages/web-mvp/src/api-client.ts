import type {
  ControlPlaneError, ApprovalResolutionV1, ArchiveCardRequest, CardId, CardInboxView, CardMessageId,
  CardMessageRequest, CardView, ChatRequest, ControlPlaneEventV1, DecideApprovalRequest,
  EventId, IngressAccepted, MailboxAck, NewAttemptRequest, PickRequest, PostedResult,
  ReassignCardRequest, RerouteRequest, RerouteResult, StopCardRequest, WithdrawRequest,
  WorkspaceSnapshotV1,
} from "@holt/contracts";

import type {
  ApprovalItem, ChatMessage, ChatResponse, MvpClient, MvpEvent, TaskCard, WorkspaceSnapshot,
} from "./model.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function optionalString(value: unknown) {
  return value === undefined || isString(value);
}

function isId(value: unknown): value is string {
  return isString(value) && !!value.trim() && !/[\x00-\x1f\x7f\uD800-\uDFFF]/u.test(value);
}

function isPathId(value: unknown): value is string {
  return isId(value) && !/^(?:\.|\.\.)$/.test(value.trim()) && !/[/\\]|%[0-9a-f]{2}/i.test(value);
}

function unique(ids: string[]) {
  return new Set(ids).size === ids.length;
}

function oneOf(value: unknown, ...choices: string[]) {
  return isString(value) && choices.includes(value);
}

function isMessage(v: unknown): v is ChatMessage {
  return isRecord(v) && isId(v.messageId) && oneOf(v.role, "user", "router")
    && isString(v.text) && Number.isFinite(v.createdAt) && (v.spawnedTaskId === undefined || isPathId(v.spawnedTaskId));
}

function isTask(v: unknown): v is TaskCard {
  return isRecord(v) && isPathId(v.taskId) && isString(v.title) && isString(v.goal)
    && oneOf(v.engine, "pi", "codex", "agy")
    && oneOf(v.status, "queued", "running", "waiting_approval", "waiting_review", "done", "failed", "cancelled")
    && isString(v.summary) && typeof v.archived === "boolean"
    && Number.isFinite(v.createdAt) && Number.isFinite(v.updatedAt)
    && Array.isArray(v.evidence) && v.evidence.every(item =>
      isRecord(item) && isString(item.label) && optionalString(item.href) && oneOf(item.kind, "pr", "file", "link"))
    && Array.isArray(v.timeline) && v.timeline.every(item =>
      isRecord(item) && Number.isFinite(item.at) && isString(item.text));
}

function isApproval(v: unknown): v is ApprovalItem {
  return isRecord(v) && isPathId(v.approvalId) && isPathId(v.taskId)
    && oneOf(v.riskLevel, "L0_READ", "L1_LOCAL_REVERSIBLE", "L2_EXTERNAL_WRITE", "L3_HIGH_SENSITIVE")
    && isString(v.actionSummary) && isString(v.impactDetails)
    && oneOf(v.status, "pending", "approved", "rejected") && optionalString(v.reason)
    && Number.isFinite(v.createdAt) && (v.decidedAt === undefined || Number.isFinite(v.decidedAt));
}

const receiptId = /^wr1\.([a-f0-9]{32})\.([1-9]\d{0,15})\.([1-9]\d{0,15})$/;
function isReceipt(v: unknown): v is Extract<MvpEvent, { type: "receipt.ready" }> {
  if (!isRecord(v) || v.type !== "receipt.ready" || !isPathId(v.eventId) || !isPathId(v.taskId)
      || !isId(v.sessionId) || !isId(v.attemptId) || !isString(v.report) || !v.report.trim()
      || (v.engine !== undefined && !oneOf(v.engine, "codex", "agy", "pi"))
      || !Number.isSafeInteger(v.timestamp) || Number(v.timestamp) < 0 || !isRecord(v.tokenUsage) || !Array.isArray(v.artifactRefs)) return false;
  const match = receiptId.exec(v.eventId);
  const usage = v.tokenUsage;
  const scope = "/" + v.taskId + "/attempts/" + v.attemptId + "/";
  const portable = (part: string) => !!part && !/[\x00-\x1f<>:"\\|?*#]|%[0-9a-f]{2}|[. ]$/i.test(part)
    && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(part);
  return !!match && match[1] === v.attemptId && match.slice(2).every(n => Number.isSafeInteger(Number(n)))
    && oneOf(v.phase, "progress", "done", "blocked", "failed")
    && oneOf(v.outcome, "settled", "progress", "continue_card_inbox", "invalid", "stale")
    && (!oneOf(v.outcome, "invalid", "stale") || !v.artifactRefs.length)
    && v.artifactRefs.every(ref => isString(ref) && /^artifact:\/\/[\w.-]+\//.test(ref)
      && ref.slice(ref.indexOf("/", 11)).startsWith(scope)
      && ref.slice(11).split("/").every(portable))
    && (usage.costUsd === undefined || (typeof usage.costUsd === "number" && Number.isFinite(usage.costUsd) && usage.costUsd >= 0))
    && [usage.inputTokens, usage.outputTokens, usage.cacheReadTokens].every(n =>
      n === null || (typeof n === "number" && Number.isSafeInteger(n) && n >= 0));
}

function isWorkspaceSnapshot(v: unknown): v is WorkspaceSnapshot {
  return isRecord(v) && (v.receipts === undefined || (Array.isArray(v.receipts) && v.receipts.every(isReceipt)
    && unique(v.receipts.map(r => r.eventId)))) && Array.isArray(v.messages) && v.messages.every(isMessage)
    && Array.isArray(v.tasks) && v.tasks.every(isTask)
    && Array.isArray(v.approvals) && v.approvals.every(isApproval)
    && unique(v.messages.map(m => m.messageId)) && unique(v.tasks.map(t => t.taskId))
    && unique(v.approvals.map(a => a.approvalId));
}

function isChatResponse(v: unknown): v is ChatResponse {
  return isRecord(v) && v.accepted === true && isId(v.turnId) && optionalString(v.replyText)
    && ((v.action === "quick_reply" && v.taskId === undefined)
      || (v.action === "spawn_task" && isPathId(v.taskId)));
}

function isMvpEvent(v: unknown): v is MvpEvent {
  if (!isRecord(v) || !Number.isFinite(v.timestamp)) return false;
  switch (v.type) {
    case "receipt.ready": return isReceipt(v);
    case "chat.delta":
      return isId(v.turnId) && isString(v.delta);
    case "chat.settled":
      return isId(v.turnId) && isMessage(v.message);
    case "task.updated":
      return isTask(v.task);
    case "approval.requested":
      return isApproval(v.approval) && v.approval.status === "pending";
    case "approval.resolved":
      return isApproval(v.approval) && v.approval.status !== "pending";
    default:
      return false;
  }
}

function encodeId(id: string): string {
  if (!isPathId(id)) {
    throw new Error("无效的路径标识符");
  }
  return encodeURIComponent(id);
}

export function createHttpMvpClient(options: {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  EventSourceImpl?: typeof EventSource;
} = {}): MvpClient {
  const base = (options.baseUrl ?? "").replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  async function request(method: "GET" | "POST", path: string, input?: object): Promise<unknown> {
    const signal = globalThis.AbortSignal?.timeout?.(15000);
    try {
      const response = await fetchImpl(base + path, {
        method, mode: "same-origin", credentials: "same-origin", signal,
        ...(input === undefined ? {} : {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(input),
        }),
      });
      if (!response.ok) throw new Error(`请求失败（HTTP ${response.status}）：${path}`);
      if (method === "GET" || path === "/v1/chat") return await response.json();
    } catch (error) {
      if (signal?.aborted || (error instanceof Error && error.name === "TimeoutError")) {
        throw new Error(`请求超时：${path}`, { cause: error });
      }
      if (error instanceof SyntaxError) throw new Error(`响应不是有效的 JSON：${path}`, { cause: error });
      throw error;
    }
  }

  return {
    async ackReceipt(id) {
      if (!receiptId.test(id)) throw new Error("无效的回执编号");
      await request("POST", "/v1/receipts/" + encodeId(id) + "/ack");
    },
    async getWorkspace() {
      const result = await request("GET", "/v1/workspace");
      if (!isWorkspaceSnapshot(result)) throw new Error("工作区响应格式无效");
      return result;
    },
    async sendChat(input) {
      const result = await request("POST", "/v1/chat", input);
      if (!isChatResponse(result)) throw new Error("聊天响应格式无效");
      return result;
    },
    async steerTask(taskId, input) {
      await request("POST", `/v1/tasks/${encodeId(taskId)}/steer`, input);
    },
    async stopTask(taskId) {
      await request("POST", `/v1/tasks/${encodeId(taskId)}/stop`);
    },
    async reassignTask(taskId, input) {
      await request("POST", `/v1/tasks/${encodeId(taskId)}/reassign`, input);
    },
    async archiveTask(taskId) {
      await request("POST", `/v1/tasks/${encodeId(taskId)}/archive`);
    },
    async decideApproval(approvalId, input) {
      await request("POST", `/v1/approvals/${encodeId(approvalId)}/decision`, input);
    },
    subscribe(onEvent, onConn) {
      const url = base + "/v1/events";
      // EventSource has no fetch-style mode option.
      if (globalThis.location && new URL(url, location.href).origin !== location.origin) {
        throw new Error("事件流地址必须与当前页面同源");
      }
      onConn("connecting");
      const Source = options.EventSourceImpl ?? globalThis.EventSource;
      const source = new Source(url);
      const seen = new Set<string>();
      const types = ["message", "receipt.ready", "chat.delta", "chat.settled", "task.updated", "approval.requested", "approval.resolved"];
      const online = () => onConn("online");
      const offline = () => onConn("offline");

      function receive(event: Event) {
        const { data, lastEventId } = event as MessageEvent<string>;
        // EventSource inherits the last ID when a subsequent event omits its id field.
        const key = lastEventId && JSON.stringify([lastEventId, data]);
        if (key && seen.has(key)) return;
        let value: unknown;
        try {
          value = JSON.parse(data);
        } catch {
          return;
        }
        if (!isMvpEvent(value) || (event.type !== "message" && event.type !== value.type)) return;
        if (key) {
          seen.add(key);
          if (seen.size > 512) seen.delete(seen.values().next().value!);
        }
        onEvent(value);
      }

      source.addEventListener("open", online);
      source.addEventListener("error", offline);
      for (const type of types) source.addEventListener(type, receive);
      return () => {
        source.removeEventListener("open", online);
        source.removeEventListener("error", offline);
        for (const type of types) source.removeEventListener(type, receive);
        source.close();
      };
    },
  };
}

/** Reuse the same key when retrying a logical POST. */
type Post<Body, Result, Id extends string> =
  (id: Id, body: Body, idempotencyKey?: string) => Promise<Result>;

/** V1 transport boundary for the upcoming migration. */
export interface ControlPlaneV1Client {
  workspace(): Promise<WorkspaceSnapshotV1>;
  events(lastEventId?: EventId): AsyncIterable<ControlPlaneEventV1>;
  chat(body: ChatRequest, idempotencyKey?: string): Promise<IngressAccepted>;
  cardMessage: Post<CardMessageRequest, IngressAccepted, CardId>;
  withdraw: Post<WithdrawRequest, CardInboxView, CardMessageId>;
  reroute: Post<RerouteRequest, RerouteResult, CardMessageId>;
  pick: Post<PickRequest, PostedResult, string>;
  newAttempt: Post<NewAttemptRequest, CardView, CardId>;
  stop: Post<StopCardRequest, CardView, CardId>;
  reassign: Post<ReassignCardRequest, CardView, CardId>;
  archive: Post<ArchiveCardRequest, CardView, CardId>;
  decide: Post<DecideApprovalRequest, ApprovalResolutionV1, string>;
  ack: Post<Record<string, never>, MailboxAck, string>;
}

export class ControlPlaneHttpError extends Error {
  constructor(readonly status: number, readonly envelope: ControlPlaneError) {
    super(envelope.error.message);
    this.name = "ControlPlaneHttpError";
  }
}

export class ControlPlaneV1HttpClient implements ControlPlaneV1Client {
  constructor(private readonly baseUrl: string, private readonly bearer: string) {}

  private async request(path: string, headers: Record<string, string>, body?: string): Promise<Response> {
    const response = await fetch(this.baseUrl.replace(/\/$/, "") + "/v1/" + path, {
      method: body === undefined ? "GET" : "POST", redirect: "error", credentials: "omit",
      headers: { Authorization: "Bearer " + this.bearer,
        ...(body !== undefined && typeof location === "undefined" ? { Origin: new URL(this.baseUrl).origin } : {}), ...headers }, body,
    });
    if (!response.ok) {
      const value: unknown = await response.json();
      if (!isRecord(value) || !isString(value.requestId) || !isRecord(value.error) ||
          !isString(value.error.code) || !isString(value.error.message) || typeof value.error.retryable !== "boolean") {
        throw new Error("Invalid control plane error response");
      }
      throw new ControlPlaneHttpError(response.status, value as unknown as ControlPlaneError);
    }
    return response;
  }

  private async post<T>(path: string, body: unknown, key: string = crypto.randomUUID(), status = 200): Promise<T> {
    const serialized = JSON.stringify(body);
    const send = async (): Promise<T> => {
      const response = await this.request(path, { "Content-Type": "application/json", "Idempotency-Key": key }, serialized);
      if (response.status !== status) throw new Error("Unexpected command status");
      return response.json();
    };
    // A lost response can follow a successful commit. Retry the same bytes and identity once.
    try { return await send(); }
    catch (error) {
      if (!(error instanceof TypeError)) throw error;
      return send();
    }
  }

  async workspace(): Promise<WorkspaceSnapshotV1> {
    return (await this.request("workspace", {})).json();
  }

  async *events(lastEventId?: EventId): AsyncIterable<ControlPlaneEventV1> {
    const response = await this.request("events", {
      Accept: "text/event-stream", ...(lastEventId ? { "Last-Event-ID": lastEventId } : {}),
    });
    if (!response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
      throw new Error("Invalid event stream");
    }
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let pending = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        pending += value;
        const frames = pending.split(/\r?\n\r?\n/);
        pending = frames.pop()!;
        for (const frame of frames) {
          const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:"))
            .map(line => line.slice(5).trimStart()).join("\n");
          if (data) yield JSON.parse(data) as ControlPlaneEventV1;
        }
      }
    } finally {
      await reader.cancel();
    }
  }

  chat(body: ChatRequest, key?: string) { return this.post<IngressAccepted>("chat", body, key, 202); }
  cardMessage: ControlPlaneV1Client["cardMessage"] = (id, body, key) =>
    this.post("cards/" + encodeId(id) + "/messages", body, key, 202);
  withdraw: ControlPlaneV1Client["withdraw"] = (id, body, key) => this.post("messages/" + encodeId(id) + "/withdraw", body, key);
  reroute: ControlPlaneV1Client["reroute"] = (id, body, key) => this.post("messages/" + encodeId(id) + "/reroute", body, key);
  pick: ControlPlaneV1Client["pick"] = (id, body, key) => this.post("disambiguations/" + encodeId(id) + "/pick", body, key);
  newAttempt: ControlPlaneV1Client["newAttempt"] = (id, body, key) => this.post("cards/" + encodeId(id) + "/new_attempt", body, key);
  stop: ControlPlaneV1Client["stop"] = (id, body, key) => this.post("cards/" + encodeId(id) + "/stop", body, key);
  reassign: ControlPlaneV1Client["reassign"] = (id, body, key) => this.post("cards/" + encodeId(id) + "/reassign", body, key);
  archive: ControlPlaneV1Client["archive"] = (id, body, key) => this.post("cards/" + encodeId(id) + "/archive", body, key);
  decide: ControlPlaneV1Client["decide"] = (id, body, key) => this.post("approvals/" + encodeId(id) + "/decide", body, key);
  ack: ControlPlaneV1Client["ack"] = (id, body, key) => this.post("mailbox/" + encodeId(id) + "/ack", body, key);
}
