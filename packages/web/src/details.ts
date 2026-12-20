import type { NodeDescriptor } from "@holt/contracts";
import type { Approval, Task, Workspace } from "./model.js";
import { icon } from "./art.js";

export interface Panel {
  title: string;
  body: string;
  actions: string;
}

const engines = { pi: "Pi", codex: "Codex", agy: "Antigravity" };
const sources = { web_client: "网页", feishu: "飞书", telegram: "Telegram", cli: "命令行" };
const statuses = {
  queued: "排队中", running: "运行中", waiting_approval: "待审批",
  done: "已完成", failed: "失败", cancelled: "已取消",
};
const risks = {
  L0_READ: "L0 · 只读", L1_LOCAL_REVERSIBLE: "L1 · 本地可撤销",
  L2_EXTERNAL_WRITE: "L2 · 对外写入", L3_HIGH_SENSITIVE: "L3 · 高敏感操作",
};
const decisions = { approve: "已批准", reject: "已拒绝", edit_args: "修改后批准" };
const dateTime = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
});

function date(ms: number): string {
  return Number.isFinite(new Date(ms).valueOf()) ? dateTime.format(ms) : "时间未知";
}

function esc(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function button(action: string, id: string, label: string, cls = "plain", symbol?: string, disabled = false) {
  return `<button type="button" class="${cls}" data-act="${action}" data-id="${esc(id)}"${disabled ? " disabled" : ""}>${symbol ? icon(symbol, "sm") : ""}${esc(label)}</button>`;
}

function info(label: string, value: string) {
  return `<div class="info-line"><span>${esc(label)}</span><span class="flow">${esc(value)}</span></div>`;
}

function state(t: Task) {
  return `<span class="state ${esc(t.status)}"><i class="dot"></i>${esc(statuses[t.status])}</span>`;
}

function nodeLabel(db: Workspace, id: string) {
  return db.nodes.find(n => n.nodeId === id)?.label || id;
}

function output(t: Task) {
  if (!t.artifactRefs.length) return "";
  const files = t.artifactRefs.map(uri =>
    `<button type="button" data-act="artifact" data-id="${esc(uri)}" class="row unit artifact">
      ${icon("doc")}<span class="grow file-name">${esc(uri.split("/").pop() || uri)}</span>
      <span class="small muted">预览</span>${icon("right", "sm")}
    </button>`);
  return `<section class="block"><h3>任务成果</h3>${files.join("")}</section>`;
}

function resolution(a: Approval) {
  if (a.withdrawn) return "已撤回";
  if (a.decision) return decisions[a.decision];
  if (a.expiresAt !== undefined && a.expiresAt <= Date.now()) return "已过期";
  return "";
}

function related(t: Task, a: Approval) {
  return t.taskId === a.taskId && t.nodeId === a.nodeId && t.sessionId === a.sessionId;
}

function timeline(t: Task) {
  const events = [...(t.timeline ?? [])];
  if (t.summary && events.at(-1)?.text !== t.summary) events.push({ at: t.updatedAt, text: t.summary });
  if (!events.length) return "";
  return `<section class="block"><h3>执行记录</h3><ol class="track">${events.map(e =>
    `<li><span class="flow grow">${esc(e.text)}</span><time>${date(e.at)}</time></li>`).join("")}</ol></section>`;
}

export function taskDetail(t: Task, db: Workspace, live: boolean): Panel {
  const session = db.sessions.find(s => s.sessionId === t.sessionId);
  const open = ["queued", "running", "waiting_approval"].includes(t.status);
  const gates = db.approvals.filter(a => related(t, a));
  const pending = gates.filter(a => !resolution(a));
  const history = gates.filter(a => !!resolution(a));
  const title = t.title || t.goal;

  let approval = "";
  if (t.status === "waiting_approval") {
    approval = pending.length ? pending.map(a =>
      `<section class="approval"><div class="row">${icon("shield")}<b>需要你确认</b></div>
        <p class="flow">${esc(a.actionSummary)}</p>${button("approveView", a.approvalId, "查看审批", "primary mini")}
      </section>`).join("") : `<p class="note block">没有可处理的审批，请刷新查看最新进度。</p>`;
  }
  const historyRows = history.map(a => button("approveView", a.approvalId,
    resolution(a) + " · " + a.actionSummary, "link", "shield")).join("");
  const advance = !live && t.status === "running"
    ? `<div class="note block row wrap"><span class="grow">模拟执行端回报进度</span>${button("advance", t.taskId, "演示下一步", "plain mini", "play")}</div>`
    : "";

  return {
    title: "任务详情",
    body: `<div class="row spread wrap">${state(t)}<span class="mono muted">#${esc(t.taskId)}</span></div>
      <h2 class="item-title">${esc(title)}</h2>
      ${title === t.goal ? "" : `<p class="quiet flow">${esc(t.goal)}</p>`}
      <div class="block">
        ${info("执行设备", nodeLabel(db, t.nodeId) + " · " + engines[t.engine])}
        ${session ? info("会话来源", sources[session.channel]) : ""}
        ${info("接收时间", date(t.createdAt))}
        ${t.constraints.length ? info("执行限制", t.constraints.join("\n")) : ""}
      </div>
      ${approval}
      ${timeline(t)}
      ${historyRows ? `<div class="block stack">${historyRows}</div>` : ""}
      ${output(t)}
      ${advance}`,
    actions: [
      open ? button("cancelCheck", t.taskId, "取消任务", "ghost neg") + '<span class="spacer"></span>' : "",
      session ? button("session", t.sessionId, "回到会话", "plain", "chat") : button("close", "", "关闭"),
      t.status === "running" ? button("steer", t.taskId, "补充要求", "primary", "edit") : "",
      t.status === "failed" || t.status === "cancelled" ? button("retry", t.taskId, "重新派发", "primary", "restore") : "",
    ].join(""),
  };
}

export function approvalDetail(a: Approval, db: Workspace, live: boolean): Panel {
  const t = db.tasks.find(t => related(t, a));
  const outcome = resolution(a);
  const stale = !outcome && t?.status !== "waiting_approval";
  const canDecide = !outcome && !stale;
  const branch = a.branch?.trim() ? a.branch : "";
  const notice = outcome ? "此请求" + outcome + "，无法再次处理。"
    : stale ? "任务状态已变化，请刷新后核对。"
    : live ? "仅批准本次操作。提交前请核对目标与影响范围。"
    : "批准只对本次请求有效。拒绝会保留本地成果。演示不会操作真实设备。";
  const branchField = canDecide && branch
    ? `<label class="form block">目标分支（可修改）
         <input class="field" id="branch" maxlength="71" value="${esc(branch)}" autocomplete="off" spellcheck="false" aria-describedby="branch-error">
       </label>`
    : branch ? info("目标分支", branch) : "";
  const actions = a.withdrawn || a.decision
    ? button("close", "", "关闭")
    : button("reject", a.approvalId, "拒绝", "plain neg", "", !canDecide)
      + button("confirm", a.approvalId, "批准本次", "primary", "check", !canDecide);
  return {
    title: "审批详情",
    body: `<div class="row spread wrap"><span class="state ${a.riskLevel === "L3_HIGH_SENSITIVE" ? "failed" : "waiting_approval"}">${icon("shield")}${esc(risks[a.riskLevel])}</span>
        <span class="muted small">${date(a.timestamp)} 发起</span></div>
      <h2 class="item-title">${esc(a.actionSummary)}</h2>
      ${a.details ? `<p class="quiet flow">${esc(a.details)}</p>` : ""}
      <div class="block">
        ${info("所属任务", t?.title || t?.goal || a.taskId)}
        ${info("执行设备", nodeLabel(db, a.nodeId) + (t ? " · " + engines[t.engine] : ""))}
        ${a.repo ? info("目标仓库", a.repo) : ""}
        ${a.expiresAt !== undefined ? info("到期时间", date(a.expiresAt)) : ""}
        ${a.decidedAt !== undefined ? info("处理时间", date(a.decidedAt)) : ""}
        ${branchField}
      </div>
      <div class="form-error" role="alert" id="branch-error"></div>
      <div class="note block">${esc(notice)}</div>
      ${t ? output(t) : ""}`,
    actions: (t ? button("task", t.taskId, "查看任务", "ghost") + '<span class="spacer"></span>' : "") + actions,
  };
}

export function deviceDetail(n: NodeDescriptor, db: Workspace): Panel {
  const tasks = db.tasks.filter(t => t.nodeId === n.nodeId && ["queued", "running", "waiting_approval"].includes(t.status));
  const assignable = n.status === "online" && n.engines.length > 0;
  const status = { online: "在线", degraded: "连接不稳", offline: "离线" }[n.status];
  const os = { macos: "macOS", windows: "Windows", linux: "Linux" }[n.os];
  const rows = tasks.map(t => `<button type="button" data-act="task" data-id="${esc(t.taskId)}" class="unit">
    <span class="grow"><b class="clip">${esc(t.title || t.goal)}</b><small>${esc(engines[t.engine])} · ${date(t.updatedAt)}</small></span>${state(t)}
    </button>`).join("");
  return {
    title: "设备详情",
    body: `<div class="row">
        <span class="tile">${icon(n.os === "linux" ? "server" : "pc", "lg")}</span>
        <div class="grow"><h2>${esc(n.label)}</h2><p class="small muted">${esc([os, ...n.tags].join(" · "))}</p></div>
        <span class="live ${esc(n.status)}"><i class="dot"></i>${esc(status)}</span>
      </div>
      <div class="block">
        ${info("执行引擎", n.engines.map(e => engines[e]).join("、") || "暂无可用引擎")}
        ${info("设备编号", n.nodeId)}
        ${info("最近心跳", date(n.lastHeartbeatAt))}
      </div>
      <section class="block">
        <h3>未结束的任务 · ${tasks.length}</h3>
        ${rows ? `<div class="box">${rows}</div>` : '<p class="quiet">这台设备上没有未结束的任务。</p>'}
      </section>
      ${assignable ? "" : '<p class="note block">当前无法派活，设备在线并且有可用引擎时可重新选择。</p>'}`,
    actions: assignable ? button("assign", n.nodeId, "在此设备派活", "primary", "plus") : button("close", "", "关闭"),
  };
}
