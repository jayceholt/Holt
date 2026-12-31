import type {
  AttachmentRef, ControlPlaneEvent, CreateSessionRequest, NodeDescriptor,
  SendMessageRequest, SendMessageResponse, WorkerEngine,
} from "@holt/contracts";
import type { Approval, Client, Log, Session, Task, Workspace } from "./model.js";

type Dict = Record<string, unknown>;
const object = (v: unknown): v is Dict => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === "string";
const nonempty = (v: unknown): v is string => str(v) && !!v.trim();
const time = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const segment = (v: unknown): v is string =>
  nonempty(v) && /^[a-zA-Z0-9._-]+$/.test(v) && !v.endsWith(".");
const oneOf = <T extends string>(v: unknown, ...values: T[]): v is T =>
  str(v) && values.some(value => value === v);
const engine = (v: unknown): v is WorkerEngine => oneOf(v, "pi", "codex", "agy");
const status = (v: unknown) =>
  oneOf(v, "queued", "running", "waiting_approval", "done", "failed", "cancelled");
const decision = (v: unknown) => oneOf(v, "approve", "edit_args", "reject");
const channel = (v: unknown) => oneOf(v, "web_client", "feishu", "telegram", "cli");

function requireShape(condition: unknown): asserts condition {
  if (!condition) throw new Error("服务返回的数据不符合接口约定，请检查服务版本。");
}

// Do not allow an untrusted ID to be normalized to a parent path by fetch.
function pathId(value: string): string {
  requireShape(nonempty(value) && value !== "." && value !== ".." && !/[\\/\0]/.test(value));
  return encodeURIComponent(value);
}

function validNodeState(v: Dict) {
  return segment(v.nodeId) && oneOf(v.status, "online", "offline", "degraded") &&
    Array.isArray(v.engines) && v.engines.every(engine);
}

function validNode(v: unknown): v is NodeDescriptor {
  return object(v) && validNodeState(v) && nonempty(v.label) &&
    oneOf(v.os, "windows", "macos", "linux") && Array.isArray(v.tags) &&
    v.tags.every(str) && time(v.lastHeartbeatAt);
}

function validAttachment(v: unknown): v is AttachmentRef {
  return object(v) && oneOf(v.kind, "url", "image", "file", "audio_transcript") &&
    nonempty(v.uri) && (v.mimeType === undefined || str(v.mimeType)) &&
    (v.name === undefined || str(v.name));
}

function artifactUri(value: unknown, task?: Dict): boolean {
  if (!str(value) || !value.startsWith("artifact://")) return false;
  const [nodeId, taskId, ...path] = value.slice("artifact://".length).split("/");
  return segment(nodeId) && segment(taskId) && path.length > 0 &&
    path.every(p => nonempty(p) && !p.endsWith(".") && !/[\x00-\x1f<>:"\\|?*#]|%[0-9a-f]{2}/i.test(p)) &&
    (!task || (nodeId === task.nodeId && taskId === task.taskId));
}

function validSession(v: unknown): v is Session {
  return object(v) && nonempty(v.sessionId) && str(v.title) && channel(v.channel) &&
    (v.conversationKey === undefined || nonempty(v.conversationKey)) &&
    (v.nodeId === undefined || segment(v.nodeId)) && (v.engine === undefined || engine(v.engine)) &&
    Array.isArray(v.messages) && v.messages.every(m =>
      object(m) && oneOf(m.role, "user", "holt") && str(m.text) && time(m.timestamp) &&
      (m.taskId === undefined || segment(m.taskId)) &&
      (m.turnId === undefined || nonempty(m.turnId)) &&
      (m.messageId === undefined || nonempty(m.messageId)) &&
      (m.attachments === undefined || (Array.isArray(m.attachments) && m.attachments.every(validAttachment))));
}

function validTask(v: unknown): v is Task {
  if (!object(v) || !segment(v.taskId) || !nonempty(v.sessionId) || !segment(v.nodeId) ||
      !engine(v.engine) || !status(v.status) || !nonempty(v.goal) || !nonempty(v.workspaceRef) ||
      !time(v.createdAt) || !time(v.updatedAt) || v.updatedAt < v.createdAt ||
      !Array.isArray(v.constraints) || !v.constraints.every(str) ||
      !Array.isArray(v.memoryHints) || !v.memoryHints.every(str) ||
      !Array.isArray(v.artifactRefs) || !v.artifactRefs.every(uri => artifactUri(uri, v))) return false;
  const demo = v.demo;
  return (v.title === undefined || str(v.title)) && (v.summary === undefined || str(v.summary)) &&
    (v.kind === undefined || oneOf(v.kind, "code", "report", "inspect", "archive", "generic")) &&
    (v.timeline === undefined || (Array.isArray(v.timeline) &&
      v.timeline.every(x => object(x) && time(x.at) && str(x.text)))) &&
    (demo === undefined || (object(demo) &&
      (demo.push === undefined || typeof demo.push === "boolean") &&
      (demo.fail === undefined || typeof demo.fail === "boolean") &&
      (demo.notes === undefined || (Array.isArray(demo.notes) && demo.notes.every(str)))));
}

function validApproval(v: unknown): v is Approval {
  return object(v) && v.type === "approval.requested" && validEvent(v) &&
    (v.decision == null || decision(v.decision)) && (v.decidedAt === undefined || time(v.decidedAt)) &&
    (v.repo === undefined || str(v.repo)) && (v.branch === undefined || str(v.branch)) &&
    (v.withdrawn === undefined || typeof v.withdrawn === "boolean");
}

/** Shared with the offline client. A partially written snapshot must not replace a working one. */
export function isWorkspace(v: unknown): v is Workspace {
  return object(v) && Array.isArray(v.sessions) && v.sessions.every(validSession) &&
    Array.isArray(v.tasks) && v.tasks.every(validTask) &&
    Array.isArray(v.nodes) && v.nodes.every(validNode) &&
    Array.isArray(v.approvals) && v.approvals.every(validApproval) &&
    (v.artifacts === undefined || (object(v.artifacts) && Object.values(v.artifacts).every(str)));
}

function validReply(v: unknown, sessionId: string) {
  return object(v) && v.sessionId === sessionId && nonempty(v.replyId) &&
    channel(v.channel) && nonempty(v.conversationKey) && str(v.summary) &&
    (v.threadId === undefined || str(v.threadId)) && time(v.createdAt) &&
    oneOf(v.mode, "instant_reply", "task_report", "daily_digest", "approval_card") &&
    oneOf(v.notifyLevel, "push_now", "batch_digest", "silent") &&
    Array.isArray(v.artifactRefs) && v.artifactRefs.every(uri => artifactUri(uri));
}

function validEvent(v: unknown): v is ControlPlaneEvent {
  if (!object(v) || !time(v.timestamp)) return false;
  if (v.type === "node.heartbeat") return validNodeState(v);
  if (!nonempty(v.sessionId)) return false;
  if (v.type === "session.delta") return nonempty(v.turnId) && str(v.delta);
  if (v.type === "session.settled") return nonempty(v.turnId) && validReply(v.reply, v.sessionId);
  if (!segment(v.taskId)) return false;
  if (v.type === "task.updated") {
    return segment(v.nodeId) && engine(v.engine) && status(v.status) && str(v.summary) &&
      Array.isArray(v.artifactRefs) && v.artifactRefs.every(uri => artifactUri(uri, v));
  }
  if (!nonempty(v.approvalId)) return false;
  if (v.type === "approval.resolved") {
    return decision(v.decision) && nonempty(v.decidedBy) && (v.reason === undefined || str(v.reason));
  }
  return v.type === "approval.requested" && segment(v.nodeId) && nonempty(v.actionSummary) &&
    oneOf(v.riskLevel, "L0_READ", "L1_LOCAL_REVERSIBLE", "L2_EXTERNAL_WRITE", "L3_HIGH_SENSITIVE") &&
    (v.details === undefined || str(v.details)) && (v.expiresAt === undefined || time(v.expiresAt));
}

function validAck(v: unknown, sessionId: string): v is SendMessageResponse {
  if (!object(v) || v.accepted !== true || v.sessionId !== sessionId || !nonempty(v.turnId)) return false;
  const route = v.routeDecision;
  return object(route) && oneOf(route.mode, "fast_table", "llm_slow") &&
    oneOf(route.action, "new_session", "resume_session", "quick_chat", "steer_worker") &&
    segment(route.targetNodeId) && engine(route.engine) && str(route.reason) &&
    (route.activeTaskId === undefined || segment(route.activeTaskId)) &&
    (route.sessionId === undefined || route.sessionId === sessionId) &&
    (route.matchedRouteKey === undefined || str(route.matchedRouteKey)) &&
    (v.reply === undefined || validReply(v.reply, sessionId));
}

const errors:Record<number,string> = {
  401:"请先在此站点登录 Holt，再刷新页面。",403:"没有执行该操作的权限。",
  404:"这个接口或资源不存在。请检查是否已启动调度服务。",
  409:"记录已变化，请刷新后核对最新状态。",410:"该请求已过期。",422:"输入未通过服务端校验，请修改后重试。",
  429:"操作过于频繁，请稍后再试。",
};

export function createHttpClient(log: Log, request: (path: string, init: RequestInit) => Promise<Response> = fetch): Client {
  async function api(path: string, body?: unknown): Promise<unknown> {
    const method = body === undefined ? "GET" : "POST";
    const form = body instanceof FormData;
    const timer = AbortSignal.timeout(form ? 60000 : 15000);
    try {
      const res = await request("/v1/" + path, {
        method, signal: timer, mode:"same-origin", credentials:"same-origin", cache:"no-store", redirect:"error",
        headers: form || method === "GET" ? {} : {"Content-Type":"application/json"},
        body: form ? body : JSON.stringify(body),
      });
      log(method,"/v1/"+path,null,{status:res.status});
      if (!res.ok) throw new Error(errors[res.status] || "服务暂时不可用（"+res.status+"）。");
      if(res.status===204) return undefined;
      return await res.json();
    } catch (error) {
      if(timer.aborted) throw new Error("请求超时，请先刷新确认结果。");
      if(error instanceof SyntaxError) throw new Error("服务返回的内容无法解析。");
      if(error instanceof TypeError) throw new Error("无法连接调度服务，请检查网络或稍后重试。");
      throw error;
    }
  }

  async function list(path:string):Promise<unknown[]> {
    const results:unknown[] = [];
    const seen = new Set<string>();
    let next = path;
    while(true) {
      const page = await api(next);
      requireShape(object(page) && Array.isArray(page.items));
      results.push(...page.items);
      if(page.nextCursor==null) return results;
      requireShape(nonempty(page.nextCursor) && !seen.has(page.nextCursor) && seen.size<100);
      seen.add(page.nextCursor);
      next = path+"&cursor="+encodeURIComponent(page.nextCursor);
    }
  }
  const accepted = (result:unknown) => requireShape(result===undefined || (object(result) && result.accepted===true));
  // Preserve a successful creation across a failed first send. Retries keep the message ID.
  const created = new Map<string,string>();
  return {
    async read(){
      const [sessions,tasks,nodes,approvals] = await Promise.all([
        list("sessions?include=messages"), list("tasks?include=timeline"), api("nodes"), api("approvals")
      ]);
      const snapshot = {sessions,tasks,nodes,approvals};
      requireShape(isWorkspace(snapshot));
      return snapshot;
    },
    async send(input){
      let id = input.sessionId || created.get(input.messageId);
      if(!id){
        if(input.taskId) throw new Error("追加指令必须指定会话。");
        const req:CreateSessionRequest = {channel:"web_client",senderId:input.senderId,
          conversationKey:input.conversationKey,preferredEngine:input.preferredEngine,
          preferredNodeId:input.preferredNodeId,title:input.text.trim().slice(0,48)||"附件"};
        const result = await api("sessions",req);
        requireShape(object(result)&&nonempty(result.sessionId));
        id=result.sessionId;
        created.set(input.messageId,id);
      }
      const payload:SendMessageRequest = {
        messageId:input.messageId,channel:"web_client",senderId:input.senderId,
        conversationKey:input.conversationKey,text:input.text,attachments:input.attachments,
        anchor:{clientSessionId:id,explicitEngine:input.preferredEngine,
          ...(input.taskId?{explicitCommand:"steer",explicitTaskId:input.taskId}:{})},
        receivedAt:input.receivedAt,
      };
      const params = new URLSearchParams();
      if(input.intent!=="auto"&&!input.taskId) params.set("intent",input.intent);
      if(input.preferredNodeId&&!input.taskId) params.set("preferredNodeId",input.preferredNodeId);
      const ack=await api("messages"+(params.size?"?"+params:""),payload);
      requireShape(validAck(ack,id));
      created.delete(input.messageId);
      return ack;
    },
    async cancel(taskId){accepted(await api("tasks/"+pathId(taskId)+"/cancel",{taskId}))},
    async decide(input){accepted(await api("approvals/"+pathId(input.approvalId)+"/decision",input))},
    async artifact(uri){
      requireShape(artifactUri(uri));
      const file = await api("artifacts?uri="+encodeURIComponent(uri));
      requireShape(object(file)&&nonempty(file.name)&&str(file.text));
      return {name:file.name,text:file.text};
    },
    async upload(file){
      const form = new FormData();
      form.append("file",file);
      const ref = await api("attachments",form);
      requireShape(validAttachment(ref));
      return ref;
    },
    subscribe(emit,connection){
      connection("connecting");
      const stream = new EventSource("/v1/events");
      stream.onopen=()=>connection("online");
      stream.onerror=()=>connection("offline");
      const seen=new Set<string>();
      const receive=(event:MessageEvent<string>)=>{
        let item:unknown;
        try{item=JSON.parse(event.data)}catch{return}
        if(!validEvent(item))return;
        if(event.lastEventId){
          if(seen.has(event.lastEventId))return;
          if(seen.size>=512)seen.delete(seen.values().next().value!);
          seen.add(event.lastEventId);
        }
        log("SSE",item.type,null,{timestamp:item.timestamp});
        emit(item);
      };
      for(const key of ["message","session.delta","session.settled","task.updated","approval.requested","approval.resolved","node.heartbeat"])
        stream.addEventListener(key,receive as EventListener);
      return ()=>stream.close();
    }
  };
}
