import { hardware, icon } from "./art.js";
import type { Approval, Workspace } from "./model.js";

function esc(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

const dates = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
});
const date = (at: number) => Number.isFinite(new Date(at).getTime()) ? dates.format(at) : "";
const heading = (title: string, description: string) =>
  `<div class="row spread pagehead"><div><h1>${title}</h1><p>${description}</p></div></div>`;
const empty = (symbol: string, title: string, detail: string) =>
  `<div class="zero"><span class="tile gray">${icon(symbol)}</span><h3>${title}</h3><p>${detail}</p></div>`;

export function devices(db: Workspace): string {
  const availability = { online: "在线", degraded: "连接不稳", offline: "离线" };
  const system = { windows: "Windows", macos: "macOS", linux: "Linux" };
  const engine = { pi: "Pi", codex: "Codex", agy: "Antigravity" };
  const counts = new Map<string, number>();
  for (const t of db.tasks) {
    if (["queued", "running", "waiting_approval"].includes(t.status)) {
      counts.set(t.nodeId, (counts.get(t.nodeId) ?? 0) + 1);
    }
  }
  const online = db.nodes.filter(n => n.status === "online").length;
  const rows = db.nodes.map(n => {
    const tools = n.engines.map(e => engine[e]).join("、") || "尚无可用工具";
    const total = counts.get(n.nodeId) ?? 0;
    return `<button class="unit" data-act="device" data-id="${esc(n.nodeId)}">
      <span class="tile">${hardware(n.os)}</span>
      <span class="grow">
        <b class="clip">${esc(n.label)}</b>
        <small><span class="clip">${system[n.os]} · ${esc(tools)}</span></small>
      </span>
      ${total ? `<span class="muted small">${total} 项任务</span>` : ""}
      <span class="live ${esc(n.status)}"><i class="dot"></i>${availability[n.status]}</span>
      ${icon("right", "sm muted")}</button>`;
  });
  return `<div class="page">${heading("我的设备", `${online} 台在线，共 ${db.nodes.length} 台。选择设备查看任务或指定执行位置。`)}
    <div class="box">${rows.join("") || empty("pc", "暂无设备", "执行端接入调度服务后会显示在这里。")}</div></div>`;
}

function outcome(a: Approval, now: number): string {
  if (a.withdrawn) return "已撤回";
  if (a.decision) return { approve: "已批准", edit_args: "修改后批准", reject: "已拒绝" }[a.decision];
  if (a.expiresAt !== undefined && a.expiresAt <= now) return "已过期";
  return "";
}

export function approvals(db: Workspace, tab: string): string {
  const now = Date.now();
  const closed = tab === "closed";
  const items = db.approvals.map(a => ({ a, result: outcome(a, now), at: a.decidedAt ?? a.timestamp }));
  const pending = items.filter(i => !i.result).length;
  const tasks = new Map(db.tasks.map(t => [t.taskId, t]));
  const rows = items.filter(i => Boolean(i.result) === closed).sort((a, b) => b.at - a.at)
    .map(({ a, result, at }) => {
      const match = tasks.get(a.taskId);
      const t = match && match.sessionId === a.sessionId && match.nodeId === a.nodeId ? match : undefined;
      const context = [t?.title || t?.goal || a.taskId, a.repo, a.branch].filter(Boolean).join(" · ");
      const action = closed && t ? "task" : "approveView";
      const urgent = a.riskLevel === "L3_HIGH_SENSITIVE";
      const state = closed ? (a.decision === "reject" ? "failed" : a.decision ? "done" : "")
        : urgent ? "failed" : "waiting_approval";
      return `<button class="unit" data-act="${action}" data-id="${esc(action === "task" ? a.taskId : a.approvalId)}">
        <span class="tile ${closed ? "gray" : "gold"}">${icon("shield")}</span>
        <span class="grow"><b class="clip">${esc(a.actionSummary)}</b>
          <small><span class="clip">${date(at)} · ${esc(context)}</span></small></span>
        <span class="state ${state}">${result || (urgent ? "高风险审批" : "查看请求")} ${icon("right", "sm")}</span>
      </button>`;
    });
  const blank = closed ? empty("clock", "还没有审批记录", "处理过的请求会保留在这里。")
    : empty("done", "没有待审批的操作", "需要你确认时，相关任务会暂停并出现在这里。");
  return `<div class="page">${heading("审批中心", "核对执行设备、操作内容和影响范围。每次批准只对本次请求有效。")}
    <div class="row fields"><div class="tabs">
      <button data-act="filter" data-id="open" aria-pressed="${!closed}">待审批 · ${pending}</button>
      <button data-act="filter" data-id="closed" aria-pressed="${closed}">审批记录 · ${items.length - pending}</button>
    </div></div><div class="box">${rows.join("") || blank}</div></div>`;
}

export function fileRows(db: Workspace, query: string): string {
  const needle = query.trim().toLowerCase();
  const rows: string[] = [];
  const seen = new Set<string>();
  const devices = new Map(db.nodes.map(n => [n.nodeId, n.label]));
  for (const task of [...db.tasks].sort((a, b) => b.updatedAt - a.updatedAt)) {
    for (const uri of task.artifactRefs) {
      if (seen.has(uri) || !uri.startsWith(`artifact://${task.nodeId}/${task.taskId}/`)) continue;
      const name = uri.split("/").pop();
      if (!name) continue;
      seen.add(uri);
      const title = task.title || task.goal;
      if (![name, title, task.goal, task.taskId].some(s => s.toLowerCase().includes(needle))) continue;
      const byline = [date(task.updatedAt), devices.get(task.nodeId) || task.nodeId, title].join(" · ");
      rows.push(`<button class="unit" data-act="artifact" data-id="${esc(uri)}">
        <span class="tile purple">${icon("doc")}</span>
        <span class="grow"><b class="clip">${esc(name)}</b>
          <small><span class="clip">${esc(byline)}</span></small></span>
        <span class="row quiet small">预览 ${icon("right", "sm")}</span>
      </button>`);
    }
  }
  if (rows.length) return rows.join("");
  return needle ? empty("search", "没有匹配的成果", "试试其他文件名或任务关键词。")
    : empty("folder", "还没有任务成果", "任务生成的报告、文档等文件会集中出现在这里。");
}

export function files(db: Workspace, query: string): string {
  return `<div class="page">${heading("任务成果", "按任务最近更新时间排列，选择文件查看内容。")}
    <div class="row fields"><label class="field search">${icon("search", "sm")}
      <input id="query" type="search" value="${esc(query)}" placeholder="搜索文件名或任务" aria-label="搜索文件名或任务">
    </label></div>
    <div class="box" id="results" aria-live="polite">${fileRows(db, query)}</div></div>`;
}
