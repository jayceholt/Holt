import type { WorkerEngine } from "@holt/contracts";
import { canDecide, canReassign, canStop } from "./model.js";
import type { ConnectionState, SteerMode, TaskCard, WorkspaceSnapshot } from "./model.js";

export interface UiState {
  live: boolean;
  conn: ConnectionState;
  theme: "light" | "dark";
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

function button(action: string, label: string, id = "", style = "", disabled = false) {
  return `<button data-action="${esc(action)}" data-id="${esc(id)}" class="${esc(style)}"${disabled ? " disabled" : ""}>${esc(label)}</button>`;
}

export function renderTopBar(s: UiState): string {
  const connection = { online: "在线", connecting: "连接中", offline: "离线" };
  return `<header><b class="logo">H</b><strong>Holt</strong><span>工作台</span>
    <span class="push ${esc(s.conn)}">● ${s.live ? "实时" : "本地模拟"} · ${esc(connection[s.conn])}</span>
    ${button("theme", s.theme === "light" ? "☾ 深色" : "☀ 浅色")}</header>
    ${s.errorBanner ? `<aside role="alert">${esc(s.errorBanner)} ${button("dismiss", "关闭")}</aside>` : ""}
    ${s.toast ? `<aside role="status">${esc(s.toast)}</aside>` : ""}`;
}

export function renderChatPanel(s: UiState): string {
  return `<h2>Holt <small>对话</small></h2>
    <div class="scroll" role="log">${s.snapshot.messages.map(m => `
      <div class="message ${esc(m.role)}"><small>${m.role === "user" ? "你" : "Holt"}</small>
        <p>${esc(m.text)}</p>${m.spawnedTaskId ? button("task", "查看任务 →", m.spawnedTaskId, "link") : ""}
      </div>`).join("")}<p id="stream" ${s.streamingText ? "" : "hidden"}>${esc(s.streamingText)}</p></div>
    <footer><div class="row">
      ${button("prompt", "快速问答", "怎么审批任务？")}
      ${button("prompt", "代码任务", "帮我为导出接口补充测试")}
      ${button("prompt", "高风险任务", "模拟删除生产数据库中的过期记录")}
    </div>
    <div class="composer"><textarea data-field="chatDraft" aria-label="消息" placeholder="向 Holt 提问或交代任务…" rows="3">
${esc(s.chatDraft)}</textarea>
    <div class="row"><small>Shift + Enter 换行</small>
      ${button("send", s.sending ? "发送中…" : "发送 ↑", "", "primary push", s.sending)}
    </div></div></footer>`;
}

function taskCard(s: UiState, task: TaskCard) {
  const { taskId: id, status } = task;
  const open = s.expandedTimelines.has(id);
  const approval = s.snapshot.approvals.find(a => a.taskId === id && a.status === "pending");
  const running = !task.archived && status === "running";
  const stoppable = canStop(task);
  const busy = s.busy || s.syncing;
  const action = (key: string, text: string, style = "") => button(key, text, id, style, busy);
  const steer = running && s.steerTaskId === id;
  const reassign = canReassign(task) && s.reassignTaskId === id;
  return `<article data-task="${esc(id)}" class="${s.highlightTaskId === id ? "highlight" : ""}">
    <div class="row"><span class="pill ${esc(status)}">${esc(labels[status])}</span><code>${esc(task.engine)}</code>
      ${approval ? button("approval", "前往审批 →", approval.approvalId, "push link") : ""}
    </div>
    <h3>${esc(task.title)}</h3><p class="summary" title="${esc(task.summary)}">${esc(task.summary)}</p>
    <div class="row evidence">${task.evidence.map(item => {
      const url = safeHref(item.href);
      return url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(item.label)} ↗</a>`
        : `<span>${esc(item.label)}</span>`;
    }).join("")}</div>
    <div class="row controls">
      <button class="plain" data-action="timeline" data-id="${esc(id)}" aria-expanded="${open}">${open ? "▾" : "▸"} 时间线 · ${task.timeline.length}</button>
      ${task.archived ? "" : `
        ${running ? action("steer", "插话") : ""}
        ${stoppable ? action("stop", "停止", "danger") : ""}
        ${canReassign(task) ? action("reassign", "退回重派") : ""}
        ${!stoppable ? action("archive", "验收归档", "primary") : ""}
        ${running && !s.live ? action("advance", "推进下一步", "link") : ""}`}
    </div>
    ${steer ? `<div class="editor">
      <div class="row">${button("mode", "立即改向", "steer", s.steerMode === "steer" ? "selected" : "", busy)}
      ${button("mode", "排下一步", "followup", s.steerMode === "followup" ? "selected" : "", busy)}</div>
      <textarea data-field="steerDraft" data-id="${esc(id)}"${busy ? " disabled" : ""} aria-label="插话指令" placeholder="仅发送给此任务">
${esc(s.steerDraft)}</textarea>
      ${action("submitSteer", "发送指令", "primary")} ${action("steer", "取消")}</div>` : ""}
    ${reassign ? `<div class="editor">
      <select data-field="reassignEngine" data-id="${esc(id)}"${busy ? " disabled" : ""} aria-label="执行引擎">
        ${["", "codex", "agy", "pi"].map(e => `<option value="${e}"${e === s.reassignEngine ? " selected" : ""}>${e || "自动选择引擎"}</option>`).join("")}
      </select>
      <textarea data-field="reassignNote" data-id="${esc(id)}"${busy ? " disabled" : ""} aria-label="重派备注" placeholder="重派备注（可选）">
${esc(s.reassignNote)}</textarea>
      ${action("submitReassign", "确认重派", "primary")} ${action("reassign", "取消")}</div>` : ""}
    ${open ? `<ol>${task.timeline.map(entry => `<li><time>${new Date(entry.at).toLocaleTimeString("zh-CN")}</time> ${esc(entry.text)}</li>`).join("")}</ol>` : ""}
  </article>`;
}

export function renderTaskPanel(s: UiState): string {
  const tasks = s.snapshot.tasks;
  const active = tasks.filter(t => !t.archived).length;
  const archived = s.taskTab === "archived";
  const visible = sortTasksForTriage(tasks.filter(t => t.archived === archived));
  return `<h2>任务收件箱 <span class="push tabs">
    ${button("tab", "当前 " + active, "active", archived ? "" : "selected")}
    ${button("tab", "归档 " + (tasks.length - active), "archived", archived ? "selected" : "")}
    </span></h2><div class="scroll">${visible.map(t => taskCard(s, t)).join("") ||
      `<p class="empty">${archived ? "暂无归档任务" : "暂无任务，向 Holt 交代一项工作吧"}</p>`}</div>`;
}

export function renderApprovalPanel(s: UiState): string {
  const pending = s.snapshot.approvals.filter(a => a.status === "pending");
  const history = s.snapshot.approvals.filter(a => a.status !== "pending")
    .sort((a, b) => (b.decidedAt ?? 0) - (a.decidedAt ?? 0));
  return `<h2>审批台 <small class="pill ${pending.length ? "waiting_approval" : ""}">${pending.length} 待处理</small></h2>
    <div class="scroll">${pending.map(a => {
      const id = a.approvalId;
      const disabled = s.busy || s.syncing || !canDecide(s.snapshot, a);
      const high = a.riskLevel.startsWith("L3");
      return `<article data-approval="${esc(id)}" class="risk ${high ? "high" : ""} ${s.highlightApprovalId === id ? "highlight" : ""}">
        <div class="row"><span class="pill ${high ? "failed" : "waiting_approval"}">${esc(a.riskLevel.slice(0, 2))} · ${high ? "高风险" : "需确认"}</span>
        ${button("task", "查看任务 →", a.taskId, "push link")}</div>
        <h3>${esc(a.actionSummary)}</h3><p>${esc(a.impactDetails)}</p>
        <input data-field="reason"${disabled ? " disabled" : ""} data-id="${esc(id)}" aria-label="拒绝原因" placeholder="拒绝原因（可选）" value="${esc(s.approvalReasons.get(id) ?? "")}">
        <div class="row">${button("approve", "批准本次", id, "primary", disabled)}
        ${button("reject", "拒绝", id, "danger", disabled)}</div>
      </article>`;
    }).join("") || '<p class="empty">暂无待处理审批</p>'}
    <button class="plain" data-action="history" aria-expanded="${s.showResolvedApprovals}">${s.showResolvedApprovals ? "▾" : "▸"} 审批记录 · ${history.length}</button>
    ${s.showResolvedApprovals ? history.map(a => `<div class="record">
      ${button("task", a.status === "approved" ? "已批准 ↗" : "已拒绝 ↗", a.taskId, "link")}
      ${esc(a.actionSummary)}${a.reason ? `<p>${esc(a.reason)}</p>` : ""}</div>`).join("") : ""}
    </div>`;
}
