import { icon } from "./art.js";

export interface Entry {
  method: string;
  path: string;
  request: unknown;
  result: unknown;
  at: number;
}

function esc(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

const actions = [
  ["chat", "一起聊，分开做", "简单问题直接问。耗时的工作交给后台，等结果时还能继续聊。", "newTask", "派发任务"],
  ["route", "中途改要求", "在运行中的任务上补充要求。即使同一会话里有几项工作，也只会影响你选中的那一项。", "tasks", "看任务"],
  ["shield", "确认关键操作", "先看执行设备、操作内容和影响范围，再决定批准或拒绝。可修改的参数会单独列出。", "approvals", "看审批"],
  ["pc", "指定执行设备", "先确认哪台机器在线、支持哪些工具。涉及本地文件时，选文件所在的设备。", "devices", "选设备"],
  ["folder", "找回成果", "从成果列表查看任务生成的文件，核对内容和来源。", "files", "看成果"],
] as const;

function features(live: boolean): string {
  const intro = live
    ? "当前使用同站点的调度服务。发送、取消和审批会提交给服务端。"
    : "本地演示不会操作真实设备。试着派发「巡检云服务器」，再补充「只检查磁盘空间」。";
  return `<p class="note section-gap">${intro}</p>
    <section class="box section-gap">${actions.map(([symbol, title, text, action, label]) =>
      `<div class="feature">
        <span class="tile gray">${icon(symbol)}</span>
        <div class="grow"><h3>${title}</h3><p>${text}</p></div>
        <button class="link" data-act="${action}">${label}${icon("right", "sm")}</button>
      </div>`).join("")}</section>
    <div class="section-head"><h2>谁在处理我的消息？</h2></div>
    <p>Router（调度员）找到会话，判断该直接回答还是派发任务。Worker（执行端）在选定的设备上处理任务，回报进度并交付成果。</p>`;
}

const timestamp = 1797652800000;
interface Endpoint {
  method: "GET" | "POST" | "SSE";
  path: string;
  title: string;
  note: string;
  input?: unknown;
  output: unknown;
}

const endpoints: readonly Endpoint[] = [
  {
    method: "POST", path: "/v1/sessions", title: "新建会话",
    note: "首次发消息前创建会话。可用 preferredNodeId（首选设备）和 preferredEngine（首选引擎）指定执行位置。",
    input: { channel: "web_client", senderId: "user-1", conversationKey: "web-1", title: "巡检服务器", preferredNodeId: "cloud" },
    output: { sessionId: "s-102", nodeId: "cloud", engine: "pi", createdAt: timestamp },
  },
  {
    method: "POST", path: "/v1/messages", title: "发消息或补充要求",
    note: "默认自动调度。查询参数 intent 可选 chat（只聊天）或 task（派任务）。给现有任务追加要求时，在 anchor（定位信息）里指定会话和任务，示例如下。受理成功后仍需等待任务更新。",
    input: {
      messageId: "m-2", channel: "web_client", senderId: "user-1", conversationKey: "web-1",
      text: "只检查磁盘空间", attachments: [], receivedAt: timestamp,
      anchor: { clientSessionId: "s-102", explicitTaskId: "t-102", explicitCommand: "steer" },
    },
    output: {
      accepted: true, sessionId: "s-102", turnId: "turn-2",
      routeDecision: { mode: "fast_table", action: "steer_worker", targetNodeId: "cloud", activeTaskId: "t-102", engine: "pi", reason: "按任务编号追加要求" },
    },
  },
  {
    method: "POST", path: "/v1/attachments", title: "添加附件",
    note: "使用 multipart/form-data（文件表单）发送 file 字段，随后把返回的引用放进消息的 attachments（附件列表）。本地演示只记录文件名。",
    output: { kind: "file", uri: "file://upload/01", name: "检查项.txt", mimeType: "text/plain" },
  },
  {
    method: "GET", path: "/v1/sessions?include=messages", title: "加载历史会话",
    note: "每个会话带消息列表。若 nextCursor（下一页游标）有值，继续使用 cursor 参数读取下一页。",
    output: { items: [{ sessionId: "s-102", title: "巡检服务器", channel: "web_client", messages: [
      { role: "holt", text: "已分配给云服务器。", timestamp, taskId: "t-102" },
    ] }], nextCursor: null },
  },
  {
    method: "GET", path: "/v1/tasks?include=timeline", title: "读取任务与进度",
    note: "任务快照带可选的 timeline（执行记录），分页方式与会话相同。根据 taskId（任务编号）更新各页面上的同一项工作。",
    output: { items: [{
      taskId: "t-102", sessionId: "s-102", nodeId: "cloud", engine: "pi", goal: "巡检云服务器",
      constraints: [], workspaceRef: "workspace:demo", memoryHints: [], createdAt: timestamp, updatedAt: timestamp,
      status: "running", summary: "检查磁盘空间", artifactRefs: [], timeline: [{ at: timestamp, text: "检查磁盘空间" }],
    }], nextCursor: null },
  },
  {
    method: "POST", path: "/v1/tasks/{taskId}/cancel", title: "请求取消",
    note: "请求停止后续步骤。已完成的操作不会自动撤回。以任务的最终状态为准。",
    input: { taskId: "t-102" }, output: { accepted: true },
  },
  {
    method: "GET", path: "/v1/approvals", title: "获取审批记录",
    note: "每项请求包含操作说明和风险等级。由服务端核验是否已处理、撤回或过期。",
    output: [{ type: "approval.requested", approvalId: "ap-7", taskId: "t-102", sessionId: "s-102", nodeId: "cloud",
      riskLevel: "L2_EXTERNAL_WRITE", actionSummary: "将巡检报告发送到项目群", timestamp, decision: null }],
  },
  {
    method: "POST", path: "/v1/approvals/{approvalId}/decision", title: "提交审批决定",
    note: "approve（批准）、reject（拒绝）或 edit_args（修改后批准）。仅在修改时提供 editedArgs（修改后的参数）。服务端需校验身份和允许修改的范围。",
    input: { approvalId: "ap-7", decision: "reject", reason: "暂时只保留本地报告", decidedBy: "user-1", decidedAt: timestamp },
    output: { accepted: true },
  },
  {
    method: "GET", path: "/v1/nodes", title: "查询执行设备",
    note: "返回设备状态、可用引擎和最后一次心跳时间。设备状态在连接期间还会通过事件更新。",
    output: [{ nodeId: "cloud", label: "云服务器", os: "linux", status: "online", engines: ["pi", "agy"], tags: ["远程主机"], lastHeartbeatAt: timestamp }],
  },
  {
    method: "GET", path: "/v1/artifacts", title: "预览成果",
    note: "将成果地址编码后作为 uri 查询参数传入。服务端核对任务归属，再返回文件名与文本。",
    input: { uri: "artifact://cloud/t-102/巡检报告.md" }, output: { name: "巡检报告.md", text: "磁盘已用 42%。" },
  },
  {
    method: "SSE", path: "/v1/events", title: "接收实时更新",
    note: "服务端通过事件流发送 session.delta（回复片段）、session.settled（完整回复）、task.updated（任务更新）、approval.requested（申请审批）、approval.resolved（审批结果）和 node.heartbeat（设备心跳）。每条事件应使用唯一的事件编号。",
    output: { type: "task.updated", taskId: "t-102", sessionId: "s-102", nodeId: "cloud", engine: "pi",
      status: "done", summary: "已生成巡检报告", artifactRefs: ["artifact://cloud/t-102/巡检报告.md"], timestamp },
  },
];

function payload(label: string, value: unknown): string {
  if (value == null) return "";
  const text = JSON.stringify(value, null, 2) ?? "";
  return `<div><h4>${label}</h4><pre>${esc(text)}</pre></div>`;
}

function row(method: string, path: string, title: string, content: string): string {
  const tone = method === "GET" ? "get" : method === "SSE" ? "sse" : "post";
  return `<details><summary>
    <span class="method ${tone}">${esc(method)}</span>
    <span class="refrow"><span class="mono">${esc(path)}</span><strong>${esc(title)}</strong></span>
    ${icon("right", "sm arrow")}
  </summary><div class="explain">${content}</div></details>`;
}

function api(): string {
  return `<p class="note section-gap">这是网页约定的接口。真实请求需要同站点部署调度服务。展开各行可以查看示例。</p>
    <div class="section-head"><h2>接口清单</h2><button class="link" data-act="docTab" data-id="log">操作记录${icon("right","sm")}</button></div>
    <div class="box">${endpoints.map(e => row(e.method, e.path, e.title, `<p>${esc(e.note)}</p>`
      + payload(e.method === "GET" ? "查询参数" : "提交示例", e.input)
      + payload(e.method === "SSE" ? "事件内容" : "返回示例", e.output))).join("")}</div>
    <p class="small section-gap">GET（读取）　POST（提交）　SSE（服务端持续推送）</p>`;
}

function log(entries: readonly Entry[], live: boolean): string {
  if (!entries.length) {
    return `<div class="zero"><span class="tile gray">${icon("code")}</span><h3>还没有操作记录</h3>
      <p>发一条消息，再回来查看请求与回复。</p>
      <button class="plain mini" data-act="newTask">派发任务</button></div>`;
  }
  const hint = live ? "服务模式只展示接口路径、状态码和事件时间。" : "以下为本地模拟数据。展开一条记录查看详情。";
  const items = [...entries].sort((a, b) => b.at - a.at).map(e => {
    const date = new Date(e.at).toLocaleTimeString("zh-CN", { hour12: false });
    const body = live ? "" : payload("请求", e.request);
    return row(e.method, live ? e.path.split("?")[0]! : e.path, date,
      body + payload(e.method === "SSE" ? "事件" : "返回", e.result));
  });
  return `<div class="row spread wrap section-gap"><p>${hint}</p>
    <button class="plain mini" data-act="clearLog">清空记录</button></div>
    <div class="box section-gap">${items.join("")}</div>`;
}

export function guide(tab: string, entries: readonly Entry[], live: boolean): string {
  const selected = tab === "log" || tab === "api" ? tab : "guide";
  const labels = { guide: "功能说明", api: "接口设计", log: "操作记录" };
  const tabs = Object.entries(labels).map(([id, label]) =>
    `<button data-act="docTab" data-id="${id}" aria-pressed="${id === selected}">${label}</button>`);
  const content = selected === "guide" ? features(live) : selected === "api" ? api() : log(entries, live);
  return `<div class="page reference">
    <button class="link back" data-act="back">${icon("back", "sm")}返回</button>
    <div class="pagehead"><h1>功能与接口</h1></div>
    <div class="tabs" role="group" aria-label="帮助内容">${tabs.join("")}</div>
    ${content}
  </div>`;
}
