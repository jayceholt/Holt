import { icon, logo, navIcon, type IconName } from "./art.js";
import type { RiskLevel, WorkerEngine } from "@holt/contracts";
import { canDecide, canReassign, canStop } from "./model.js";
import type { ApprovalItem, ConnectionState, SteerMode, TaskCard, WorkspaceSnapshot } from "./model.js";

export interface UiState {
  live: boolean;
  conn: ConnectionState;
  theme: "system" | "light" | "dark";
  snapshot: WorkspaceSnapshot;
  streamingText: string;
  sending: boolean;
  busy: boolean;
  syncing: boolean;
  taskTab: "active" | "archived";
  expandedTimelines: ReadonlySet<string>;
  steerTaskId: string | null;
  steerMode: SteerMode;
  steerDraft: string;
  reassignTaskId: string | null;
  reassignEngine: WorkerEngine | "";
  reassignNote: string;
  highlightTaskId: string | null;
  highlightApprovalId: string | null;
  approvalReasons: ReadonlyMap<string, string>;
  showResolvedApprovals: boolean;
  chatDraft: string;
  errorBanner: string | null;
  toast: string | null;
}

export function esc(value: unknown): string {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

export function safeHref(href: string | undefined): string | undefined {
  return href && /^https?:\/\/[^\s/\\]/i.test(href) && URL.canParse(href) ? href : undefined;
}

const priority = {
  waiting_approval: 0, waiting_review: 1, running: 2, queued: 3, failed: 4, done: 5, cancelled: 6,
};
const labels = {
  waiting_approval: "待审批", waiting_review: "待验收", running: "执行中", queued: "排队中",
  failed: "失败", done: "已完成", cancelled: "已停止",
};

export function sortTasksForTriage(tasks: readonly TaskCard[]): TaskCard[] {
  return [...tasks].sort((a, b) => priority[a.status] - priority[b.status]
    || b.updatedAt - a.updatedAt || (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0));
}

const titles = { chat: "Holt 对话", tasks: "任务收件箱", approvals: "审批台" };
export type View = keyof typeof titles;
const engines: Record<WorkerEngine, string> = { codex: "Codex", agy: "Antigravity", pi: "Pi" };
const symbols: Record<TaskCard["status"], IconName> = {
  waiting_approval: "shield", waiting_review: "done", running: "load", queued: "clock",
  failed: "warn", done: "check", cancelled: "stop",
};
const risks: Record<RiskLevel, string> = {
  L0_READ: "L0 · 只读", L1_LOCAL_REVERSIBLE: "L1 · 本地可撤销",
  L2_EXTERNAL_WRITE: "L2 · 对外写入", L3_HIGH_SENSITIVE: "L3 · 高敏感操作",
};

function relative(at: number) {
  const minutes = Math.floor((Date.now() - at) / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return minutes + " 分钟前";
  if (minutes < 1440) return Math.floor(minutes / 60) + " 小时前";
  return Math.floor(minutes / 1440) + " 天前";
}

function time(at: number) {
  return `<time title="${esc(new Date(at).toLocaleString("zh-CN"))}">${relative(at)}</time>`;
}

function iconButton(action: string, name: IconName, label: string, disabled = false) {
  return `<button class="icobtn" data-action="${action}" title="${esc(label)}" aria-label="${esc(label)}"${disabled ? " disabled" : ""}>${icon(name)}</button>`;
}

function button(action: string, id: string, label: string, style: string, symbol?: IconName, disabled = false) {
  return `<button class="${style}" data-action="${action}" data-id="${esc(id)}"${disabled ? " disabled" : ""}>${symbol ? icon(symbol, "sm") : ""}${esc(label)}</button>`;
}

function tabs(action: string, choices: Record<string, string>, selected: string, disabled = false) {
  return `<div class="tabs">${Object.entries(choices).map(([key, label]) =>
    `<button data-action="${action}" data-id="${key}" aria-pressed="${key === selected}"${disabled ? " disabled" : ""}>${esc(label)}</button>`
  ).join("")}</div>`;
}

function empty(symbol: IconName, text: string, hint = "") {
  return `<div class="zero"><span class="tile">${icon(symbol, "lg")}</span><h3>${esc(text)}</h3>${hint ? `<p>${esc(hint)}</p>` : ""}</div>`;
}

function pendingCount(s: UiState) {
  return s.snapshot.approvals.filter(a => a.status === "pending").length;
}

export function renderRail(s: UiState, view: View) {
  const links = [["chat", "chat"], ["tasks", "tasks"], ["approvals", "shield"]] as const;
  const active = s.snapshot.tasks.filter(t => !t.archived).length;
  const pending = pendingCount(s);
  return `<div class="brand"><button class="wordmark" data-action="view" data-id="chat">${logo}Holt</button>
      ${iconButton("menu", "close", "收起侧栏")}</div>
    <nav class="navset" aria-label="主导航">${links.map(([key, glyph]) =>
      `<button class="nav" data-action="view" data-id="${key}"${view === key ? ' aria-current="page"' : ""}>
        ${navIcon(glyph)}<span class="grow">${titles[key]}</span>
        ${key === "approvals" && pending ? `<span class="count">${pending}</span>` :
          key === "tasks" ? `<span class="number">${active}</span>` : ""}
      </button>`
    ).join("")}</nav>
    <footer class="rail-foot row">${icon("route")} Holt Router</footer>`;
}

export function renderTopBar(s: UiState, view: View, http: boolean) {
  const connection = { online: "在线", connecting: "连接中", offline: "断开" };
  const theme = { system: "跟随系统", light: "浅色", dark: "深色" };
  const glyph = { system: "uni", light: "sun", dark: "moon" } as const;
  const env = `<i class="dot ${s.live ? esc(s.conn) : "demo"}"></i>${s.live ? connection[s.conn] : "本地模拟"}`;
  const switchLabel = s.live ? "切换到本地模拟" : "切换到在线服务";
  return `<div class="row grow">
      <button class="icobtn bar-menu" data-action="menu" aria-label="打开侧栏" aria-controls="rail" aria-expanded="false">${icon("menu")}</button>
      <span class="page-title clip">${titles[view]}</span>
    </div>
    <div class="row bar-tools">
      ${http ? `<button class="env" data-action="switch" title="${switchLabel}">${env}${icon("swap", "sm")}</button>` :
        `<span class="env">${env}</span>`}
      <span class="sep"></span>
      ${iconButton("theme", glyph[s.theme], "切换外观（当前为" + theme[s.theme] + "）")}
      ${s.live ? "" : iconButton("reset", "restore", "重置演示", s.busy || s.syncing || s.sending)}
    </div>`;
}

export function renderFeedback(s: UiState) {
  return (s.errorBanner ? `<div role="alert">${esc(s.errorBanner)}${iconButton("dismiss", "close", "关闭提示")}</div>` : "")
    + (s.toast ? `<div class="toast" role="status">${esc(s.toast)}</div>` : "");
}

function taskIcon(status: TaskCard["status"]) {
  return icon(symbols[status], status === "running" ? "spin" : "");
}

function taskPill(task: TaskCard | undefined, id: string) {
  return `<button class="pill" data-action="task" data-id="${esc(id)}">
    ${task ? `<span class="${esc(task.status)}">${taskIcon(task.status)}</span>` : icon("tasks", "sm")}
    <span class="clip">${esc(task?.title || "查看任务")}</span>${icon("right", "sm")}
  </button>`;
}

function conversation(s: UiState) {
  const tasks = new Map(s.snapshot.tasks.map(t => [t.taskId, t]));
  const messages = s.snapshot.messages.map((m, i, all) => {
    const pill = m.spawnedTaskId ? taskPill(tasks.get(m.spawnedTaskId), m.spawnedTaskId) : "";
    const body = `<p class="flow">${esc(m.text)}</p>${pill}`;
    if (m.role === "user") return `<div class="bubble">${body}</div>`;
    // Adjacent Router updates share one byline.
    const start = all[i - 1]?.role === "router" ? "" : `<div class="answer">${logo}<div class="grow"><b>Holt</b>`;
    return start + body + (all[i + 1]?.role === "router" ? "" : "</div></div>");
  });
  return `<div class="messages" role="log" aria-label="与 Holt 的对话">${messages.join("")}
    <div class="answer" id="stream"${s.streamingText ? "" : " hidden"}>${logo}<p class="flow">${esc(s.streamingText)}</p></div>
  </div>`;
}

function composer(s: UiState) {
  return `<div class="chatfoot">
    <div class="composer">
      <textarea data-field="chatDraft" aria-label="发送给 Holt" placeholder="给 Holt 发消息，或交代一项任务…" rows="2">
${esc(s.chatDraft)}</textarea>
      <div class="row compose-foot">
        ${icon("wand")}自动调度<span class="grow"></span><kbd>Shift + Enter 换行</kbd>
        <button class="send" data-action="send" aria-label="发送" title="发送（Enter）"${s.sending ? " disabled" : ""}>
          ${s.sending ? icon("load", "spin") : icon("up", "lg")}
        </button>
      </div>
    </div>
    <div class="row shortcuts">
      ${button("prompt", "怎么审批任务？", "快速问答", "shortcut", "chat")}
      ${button("prompt", "帮我为导出接口补充测试", "普通任务", "shortcut", "code")}
      ${button("prompt", "模拟删除生产数据库中的过期记录", "高风险任务", "shortcut", "shield")}
    </div>
  </div>`;
}

function approvalFor(s: UiState, task: TaskCard) {
  if (task.archived || task.status !== "waiting_approval") return;
  return s.snapshot.approvals.find(a => a.taskId === task.taskId && a.status === "pending");
}

function approvalLink(item: ApprovalItem) {
  return `<button class="review-link" data-action="approval" data-id="${esc(item.approvalId)}">去审批${icon("arrow", "sm")}</button>`;
}

function job(s: UiState, task: TaskCard, preview = false) {
  const { taskId, title, status, engine, updatedAt } = task;
  const summary = task.summary || task.goal;
  const approval = approvalFor(s, task);
  const busy = s.busy || s.syncing;
  let action = "";
  if (approval) action = approvalLink(approval);
  else if (!preview && !task.archived) {
    if (status === "running") action = button("steer", taskId, "插话", "ghost mini", "chat", busy);
    else if (!canStop(task)) action = button("archive", taskId, "验收归档", "plain mini", undefined, busy);
  }
  return `<article class="job" data-task="${esc(taskId)}">
    <button class="job-content" data-action="task" data-id="${esc(taskId)}">
      <span class="job-icon ${esc(status)}" title="${labels[status]}" role="img" aria-label="${labels[status]}">${taskIcon(status)}</span>
      <span class="job-text"><b class="clip" title="${esc(title)}">${esc(title)}</b>
        ${preview ? "" : `<small class="clip" title="${esc(summary)}">${esc(summary)}</small>`}
      </span>
      <span class="chip">${engines[engine]}</span>
      ${preview ? "" : time(updatedAt)}
      ${action ? "" : `<span class="result ${esc(status)}">${task.archived ? "已归档" : labels[status]}</span>`}
    </button>
    ${action}
  </article>`;
}

export function renderChatPanel(s: UiState) {
  const active = s.snapshot.tasks.filter(t => !t.archived);
  const running = active.filter(t => t.status === "running").length;
  const preview = sortTasksForTriage(active.filter(t =>
    t.status === "waiting_approval" || t.status === "waiting_review" || t.status === "running")).slice(0, 3);
  return `<div class="page chat">
    <div class="row spread greeting"><h1>今天想做什么？</h1>
      <div class="availability">
        <button data-action="view" data-id="approvals"><i class="dot"></i>${pendingCount(s)} 待审批</button>·<button data-action="view" data-id="tasks">${running} 进行中${icon("right", "sm")}</button>
      </div>
    </div>
    ${conversation(s)}
    ${composer(s)}
    ${preview.length ? `<section class="feed">
      <div class="row spread section-head"><h2>活跃动态</h2>
        <button class="link" data-action="view" data-id="tasks">全部任务${icon("right", "sm")}</button></div>
      <div class="jobs">${preview.map(t => job(s, t, true)).join("")}</div>
    </section>` : ""}
  </div>`;
}

function reports(s: UiState, task: TaskCard) {
  return (s.snapshot.receipts ?? []).filter(r => r.taskId === task.taskId).map(r => {
    const usage = r.tokenUsage;
    const outcome = { settled: "已结案", progress: "进度", continue_card_inbox: "继续处理",
      invalid: "已隔离", stale: "已失效" }[r.outcome];
    return `<section class="box receipt">
      <strong>#${esc(task.taskId)} · ${engines[r.engine ?? task.engine]} · ${outcome} / ${esc(r.phase)}</strong>
      <div class="mono">Attempt ${esc(r.attemptId)}</div><p class="flow">${esc(r.report)}</p>
      ${r.artifactRefs.map((ref, i) => `<a class="link" download href="/v1/receipts/${encodeURIComponent(r.eventId)}/artifacts/${i}">已验证产物 · ${esc(ref)}</a>`).join("")}
      <div class="mono">Tokens · 输入 ${usage.inputTokens ?? "未知"} · 输出 ${usage.outputTokens ?? "未知"} · 缓存 ${usage.cacheReadTokens ?? "未知"}</div>
      <button class="primary mini" data-action="ackReceipt" data-id="${esc(r.eventId)}"${s.busy || s.syncing ? " disabled" : ""}>确认收到汇报</button>
    </section>`;
  }).join("");
}

export function renderTaskPanel(s: UiState) {
  const tasks = s.snapshot.tasks;
  const active = tasks.filter(t => !t.archived).length;
  const archived = s.taskTab === "archived";
  const visible = sortTasksForTriage(tasks.filter(t => t.archived === archived));
  return `<div class="page tasks">
    <div class="pagehead row spread"><h1>${titles.tasks}</h1>
      ${tabs("tab", { active: "活跃队列 · " + active, archived: "已归档 · " + (tasks.length - active) }, s.taskTab)}
    </div>
    <div class="jobs">${visible.map(t => job(s, t) + reports(s, t)).join("") || (archived ? empty("archive", "暂无归档任务") :
      empty("tasks", "暂无活跃任务", "在对话中交代一项任务，就能在这里跟踪进度。"))}</div>
  </div>`;
}

function approvalInfo(s: UiState, item: ApprovalItem, detail: boolean) {
  const high = item.riskLevel === "L3_HIGH_SENSITIVE";
  const task = s.snapshot.tasks.find(t => t.taskId === item.taskId);
  const tag = detail ? "div" : "button";
  const open = detail ? "" : ` data-action="approval" data-id="${esc(item.approvalId)}"`;
  return `<${tag} class="approval-info"${open}>
      <span class="tile ${high ? "rose" : "gold"}">${icon("shield", "lg")}</span>
      <span class="grow">
        <span class="row wrap">
          <span class="state ${high ? "failed" : "waiting_approval"}">${risks[item.riskLevel]}</span>
          ${item.status === "pending" ? "" : `<b class="${item.status === "approved" ? "done" : "failed"}">${item.status === "approved" ? "已批准" : "已拒绝"}</b>`}
          ${time(item.decidedAt ?? item.createdAt)}
        </span>
        <strong class="flow">${esc(item.actionSummary)}</strong>
        <span class="impact flow">${esc(item.impactDetails)}</span>
      </span>
      ${detail ? "" : icon("right", "sm")}
    </${tag}>
    <button class="parent-link link" data-action="task" data-id="${esc(item.taskId)}" title="查看关联任务">
      ${icon("tasks", "sm")}<span class="clip">${esc(task?.title || "#" + item.taskId)}</span>${icon("right", "sm")}
    </button>`;
}

function decision(s: UiState, item: ApprovalItem) {
  if (item.status !== "pending") {
    return item.reason ? `<p class="note flow">拒绝原因　${esc(item.reason)}</p>` : "";
  }
  const id = item.approvalId;
  const busy = s.busy || s.syncing || !canDecide(s.snapshot, item);
  return `<div class="decision row">
    <input class="field grow" data-field="reason" data-id="${esc(id)}" aria-label="拒绝原因" placeholder="拒绝原因（可选）" value="${esc(s.approvalReasons.get(id) ?? "")}"${busy ? " disabled" : ""}>
    ${button("reject", id, "拒绝", "plain neg", "close", busy)}
    ${button("approve", id, "批准本次", "primary", "check", busy)}
  </div>`;
}

export function renderApprovalPanel(s: UiState) {
  const pending = s.snapshot.approvals.filter(a => a.status === "pending");
  const history = s.snapshot.approvals.filter(a => a.status !== "pending")
    .sort((a, b) => (b.decidedAt ?? 0) - (a.decidedAt ?? 0));
  const resolved = s.showResolvedApprovals;
  const visible = resolved ? history : pending;
  return `<div class="page approvals">
    <div class="pagehead row spread"><h1>${titles.approvals}</h1>
      ${tabs("approvals", { pending: "待审批 · " + pending.length, resolved: "已处理 · " + history.length },
        resolved ? "resolved" : "pending")}
    </div>
    <div class="stack">${visible.map(item =>
      `<article class="box approval" data-approval="${esc(item.approvalId)}">
        ${approvalInfo(s, item, false)}${decision(s, item)}
      </article>`
    ).join("") || empty("shield", resolved ? "暂无审批记录" : "暂无待处理审批")}</div>
  </div>`;
}

export function renderPage(s: UiState, view: View) {
  switch (view) {
    case "chat": return renderChatPanel(s);
    case "tasks": return renderTaskPanel(s);
    case "approvals": return renderApprovalPanel(s);
  }
}

function evidence(task: TaskCard) {
  if (!task.evidence.length) return "";
  return `<section class="block"><h3>任务成果</h3><div class="row wrap">${task.evidence.map(item => {
    const url = safeHref(item.href);
    const file = icon(item.kind === "pr" ? "branch" : "doc", "sm") + `<span>${esc(item.label)}</span>`;
    return url ? `<a class="artifact" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${file}${icon("external", "sm")}</a>`
      : `<span class="artifact">${file}</span>`;
  }).join("")}</div></section>`;
}

function timeline(s: UiState, task: TaskCard) {
  const open = s.expandedTimelines.has(task.taskId);
  return `<section class="block timeline">
    <button data-action="timeline" data-id="${esc(task.taskId)}" aria-expanded="${open}">
      ${icon("right", "sm")}时间线 · ${task.timeline.length}
    </button>
    ${open ? `<ol class="track">${task.timeline.map(entry =>
      `<li><span class="flow grow">${esc(entry.text)}</span><time>${esc(new Date(entry.at).toLocaleTimeString("zh-CN"))}</time></li>`
    ).join("")}</ol>` : ""}
  </section>`;
}

function editor(s: UiState, task: TaskCard) {
  const id = task.taskId;
  const busy = s.busy || s.syncing;
  const field = `data-id="${esc(id)}"${busy ? " disabled" : ""}`;
  if (task.status === "running" && s.steerTaskId === id) {
    return `<section class="editor stack">
      <div class="row spread wrap"><h3>插话</h3>
        ${tabs("mode", { steer: "立刻改向", followup: "排下一步" }, s.steerMode, busy)}
      </div>
      <textarea class="field" rows="3" data-field="steerDraft" ${field} aria-label="插话指令" placeholder="仅发送给此任务…">
${esc(s.steerDraft)}</textarea>
      <div class="btnrow">${button("cancel", id, "取消", "ghost")}
        ${button("submitSteer", id, "发送指令", "primary", "arrow", busy)}</div>
    </section>`;
  }
  if (canReassign(task) && s.reassignTaskId === id) {
    return `<section class="editor stack">
      <h3>退回重派</h3>
      <select class="field" data-field="reassignEngine" ${field} aria-label="执行引擎">
        ${Object.entries({ "": "自动切换", ...engines }).map(([key, label]) =>
          `<option value="${key}"${key === s.reassignEngine ? " selected" : ""}>${label}</option>`
        ).join("")}
      </select>
      <textarea class="field" rows="2" data-field="reassignNote" ${field} aria-label="重派备注" placeholder="重派备注（可选）">
${esc(s.reassignNote)}</textarea>
      <div class="btnrow">${button("cancel", id, "取消", "ghost")}
        ${button("submitReassign", id, "确认重派", "primary", "route", busy)}</div>
    </section>`;
  }
  return "";
}

function taskDrawer(s: UiState, task: TaskCard) {
  const { taskId: id, status, archived } = task;
  const running = !archived && status === "running";
  const approval = approvalFor(s, task);
  const busy = s.busy || s.syncing;
  const form = archived ? "" : editor(s, task);
  return `<div class="sheet-content">
    <div class="row wrap">
      <span class="state ${esc(status)}">${taskIcon(status)}${labels[status]}</span>
      ${archived ? '<span class="chip">已归档</span>' : ""}
      <span class="chip">${engines[task.engine]}</span>${time(task.updatedAt)}
    </div>
    <h3 class="item-title">${esc(task.title)}</h3>
    <div class="mono">#${esc(id)}</div>
    <section class="block"><h3>任务目标</h3><p class="flow">${esc(task.goal)}</p></section>
    <section class="block"><h3>进展摘要</h3><p class="flow">${esc(task.summary || "暂无进展")}</p></section>
    ${reports(s, task)}
    ${evidence(task)}
    ${timeline(s, task)}
    ${running && !s.live ? button("advance", id, "推进下一步", "ghost mini advance", "play", busy) : ""}
    ${form}
  </div>
  ${archived || form ? "" : `<div class="sheet-bottom">
    ${canStop(task) ? button("stop", id, "停止", "ghost neg", "stop", busy) : ""}
    <span class="grow"></span>
    ${canReassign(task) ? button("reassign", id, "退回重派", "plain", "route", busy) : ""}
    ${running ? button("steer", id, "插话", "primary", "chat", busy) : ""}
    ${approval ? approvalLink(approval) : ""}
    ${!canStop(task) ? button("archive", id, "验收并归档", "primary", "archive", busy) : ""}
  </div>`}`;
}

export function renderDrawer(s: UiState) {
  const { highlightTaskId, highlightApprovalId } = s;
  if (!highlightTaskId && !highlightApprovalId) return "";
  const top = `<div class="sheet-top"><h2 id="drawer-title">${highlightTaskId ? "任务详情" : "审批详情"}</h2>
    ${iconButton("close", "close", "关闭详情")}</div>${renderFeedback(s)}`;
  if (highlightTaskId) {
    const task = s.snapshot.tasks.find(t => t.taskId === highlightTaskId);
    return top + (task ? taskDrawer(s, task) : empty("tasks", "暂无任务详情"));
  }
  const item = s.snapshot.approvals.find(a => a.approvalId === highlightApprovalId);
  if (!item) return top + empty("shield", "暂无审批详情");
  return top + `<div class="sheet-content">
    ${approvalInfo(s, item, true)}
    <div class="mono">#${esc(item.approvalId)}</div>
    ${item.status === "pending" ? "" : decision(s, item)}
  </div>${item.status === "pending" ? `<div class="sheet-bottom">${decision(s, item)}</div>` : ""}`;
}
