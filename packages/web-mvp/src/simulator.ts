import type { WorkerEngine } from "@holt/contracts";
import { newId } from "./model.js";
import type {
  ApprovalItem, ChatMessage, ChatResponse, ConnectionState, MvpClient,
  MvpEvent, SteerMode, TaskCard, WorkspaceSnapshot,
} from "./model.js";

export interface SimulatorClient extends MvpClient {
  advanceTask(taskId: string): Promise<void>;
  reset(): Promise<void>;
}

function seed(at: number): WorkspaceSnapshot {
  function card(taskId: string, title: string, engine: WorkerEngine, status: TaskCard["status"],
                first: string, summary: string, evidence: TaskCard["evidence"] = []): TaskCard {
    const createdAt = at - 60_000;
    return {
      taskId, title, goal: title, engine, status, summary, evidence, archived: false,
      createdAt, updatedAt: at, timeline: [{ at: createdAt, text: first }, { at, text: summary }],
    };
  }

  return {
    messages: [
      { messageId: "m-1", role: "router", text: "你好，我是 Holt。服务器巡检正在进行，周报已整理好，等你验收。", createdAt: at - 1000 },
      { messageId: "m-2", role: "router", text: "导出接口已通过测试，推送分支并提交 PR 前需要你批准。", createdAt: at },
    ],
    tasks: [
      card("t-101", "为导出接口提交 PR 并推送远端", "codex", "waiting_approval",
        "导出接口测试通过", "等待批准推送分支并提交 PR"),
      card("t-102", "巡检云服务器磁盘与服务状态", "agy", "running",
        "根分区使用率 62%，磁盘空间充足", "正在检查关键服务的健康状态"),
      card("t-103", "整理本周开发周报与踩坑摘要", "pi", "waiting_review",
        "已汇总本周提交记录", "周报与踩坑摘要已整理，等待验收", [
          { kind: "file", label: "weekly-report.md", href: "./weekly-report.md" },
          { kind: "pr", label: "PR #12", href: "./pull/12" },
        ]),
    ],
    receipts: [{ type: "receipt.ready", eventId: "wr1." + "a".repeat(32) + ".1.1", attemptId: "a".repeat(32),
      sessionId: "demo", taskId: "t-103", phase: "done", outcome: "settled", timestamp: at,
      report: "周报已整理，等待确认。", artifactRefs: [],
      tokenUsage: { inputTokens: null, outputTokens: null, cacheReadTokens: null } }],
    approvals: [{
      approvalId: "ap-101", taskId: "t-101", riskLevel: "L2_EXTERNAL_WRITE",
      actionSummary: "推送 feat/export 分支到 origin 并向 main 提交 PR",
      impactDetails: "团队成员将看到代码变更，自动触发 CI，不会合并到主分支。",
      status: "pending", createdAt: at,
    }],
  };
}

function route(text: string): WorkerEngine {
  if (/代码|测试|重构|接口|code|pr|test/i.test(text)) return "codex";
  if (/巡检|网页|图|调研/.test(text)) return "agy";
  return "pi";
}

function risk(text: string) {
  if (/删除|生产|付款/.test(text)) return "L3_HIGH_SENSITIVE";
  if (/强推|推送|发布|发群/.test(text)) return "L2_EXTERNAL_WRITE";
}

function quickReply(text: string): string | undefined {
  if (risk(text) || /帮我|实现|修复|巡检|部署|重构|写|查|跑|删|推送/.test(text)) return;
  if (!/[?？]$|^(什么是|怎么|解释|区别|你好)/.test(text)) return;
  if (/^你好/.test(text)) return "你好，我是 Holt。有什么想了解的？";
  if (/审批/.test(text)) return "在审批面板查看操作和影响范围，批准后继续，拒绝时可以说明原因。";
  return "我是 Holt。你可以在任务卡查看进度、调整方向或验收结果。";
}

export function createSimulatorClient(options: {
  now?: () => number;
  initial?: WorkspaceSnapshot;
} = {}): SimulatorClient {
  const now = options.now ?? Date.now;
  let state = options.initial ? structuredClone(options.initial) : seed(now());
  const responses = new Map<string, ChatResponse>();
  const listeners = new Set<(event: MvpEvent) => void>();

  function emit(event: MvpEvent) {
    for (const listener of listeners) listener(structuredClone(event));
  }

  function requireTask(id: string, ...allowed: TaskCard["status"][]) {
    const task = state.tasks.find(t => t.taskId === id);
    if (!task) throw new Error("任务不存在: " + id);
    if (task.archived) throw new Error("任务已归档: " + id);
    if (!allowed.includes(task.status)) {
      throw new Error("任务 " + id + " 当前状态为 " + task.status + "，需要 " + allowed.join(" / "));
    }
    return task;
  }

  function update(task: TaskCard, summary: string, timestamp: number) {
    task.summary = summary;
    task.updatedAt = timestamp;
    task.timeline.push({ at: timestamp, text: summary });
    emit({ type: "task.updated", task, timestamp });
  }

  function notice(text: string, timestamp: number, turnId = newId(), spawnedTaskId?: string) {
    const message: ChatMessage = {
      messageId: newId(), role: "router", text: text.replace(/\s+/g, " "), createdAt: timestamp,
    };
    if (spawnedTaskId) message.spawnedTaskId = spawnedTaskId;
    state.messages.push(message);
    emit({ type: "chat.settled", turnId, message, timestamp });
  }

  function resolve(item: ApprovalItem, status: "approved" | "rejected", timestamp: number, reason?: string) {
    item.status = status;
    item.decidedAt = timestamp;
    if (reason !== undefined) item.reason = reason;
    emit({ type: "approval.resolved", approval: item, timestamp });
  }

  function clearPending(taskId: string, reason: string, at: number) {
    for (const item of state.approvals) {
      if (item.taskId === taskId && item.status === "pending") resolve(item, "rejected", at, reason);
    }
  }

  function finish(task: TaskCard, at: number, approved = false) {
    task.status = "waiting_review";
    const label = task.taskId + "-result.md";
    task.evidence.push({ kind: "file", label, href: "./" + label });
    update(task, approved ? "审批通过，已执行并提交结果，等待验收" : "已提交结果，等待验收", at);
    notice("「" + task.title + "」已完成，请验收。", at);
  }

  return {
    async getWorkspace() {
      return structuredClone(state);
    },

    async sendChat({ messageId, text }) {
      const previous = responses.get(messageId);
      if (previous) return structuredClone(previous);
      if (!messageId.trim() || state.messages.some(m => m.messageId === messageId)) {
        throw new Error("消息标识符无效或已存在");
      }
      text = text.trim();
      if (!text) throw new Error("消息不能为空");
      const timestamp = now();
      const turnId = newId();
      state.messages.push({ messageId, role: "user", text, createdAt: timestamp });
      const reply = quickReply(text);
      if (reply) {
        const response: ChatResponse = { accepted: true, turnId, action: "quick_reply", replyText: reply };
        responses.set(messageId, response);
        emit({ type: "chat.delta", turnId, delta: reply, timestamp });
        notice(reply, timestamp, turnId);
        return structuredClone(response);
      }

      const taskId = "t-" + newId();
      const engine = route(text);
      const task: TaskCard = {
        taskId, title: text.slice(0, 48), goal: text, engine, status: "running",
        summary: "", timeline: [], evidence: [], archived: false, createdAt: timestamp, updatedAt: timestamp,
      };
      const replyText = "已交给 " + engine + " 处理，可在任务卡查看进度。";
      const response: ChatResponse = { accepted: true, turnId, action: "spawn_task", taskId, replyText };
      responses.set(messageId, response);
      state.tasks.push(task);
      update(task, "已接收任务，正在分析需求", timestamp);
      notice(replyText, timestamp, turnId, taskId);
      return structuredClone(response);
    },

    async steerTask(taskId, { text, mode }: { text: string; mode: SteerMode }) {
      const task = requireTask(taskId, "running");
      if (!text.trim()) throw new Error("指令不能为空");
      update(task, (mode === "steer" ? "[立刻改向] " : "[排下一步] ") + text.trim(), now());
    },

    async stopTask(taskId) {
      const task = requireTask(taskId, "queued", "running", "waiting_approval");
      const at = now();
      task.status = "cancelled";
      clearPending(taskId, "任务已停止", at);
      update(task, "任务已停止", at);
    },

    async reassignTask(taskId, { engine, note }) {
      const task = requireTask(taskId, "queued", "running", "waiting_approval", "failed", "cancelled");
      const at = now();
      const from = task.engine;
      task.engine = engine ?? (from === "codex" ? "agy" : "codex");
      task.status = "running";
      clearPending(taskId, "任务已改派", at);
      update(task, "从 " + from + " 改派给 " + task.engine + (note ? "：" + note : ""), at);
      notice("「" + task.title + "」已改派给 " + task.engine + "。", at);
    },

    async archiveTask(taskId) {
      const task = requireTask(taskId, "waiting_review", "done", "failed", "cancelled");
      if (task.status === "waiting_review") task.status = "done";
      task.archived = true;
      update(task, "已归档", now());
    },

    async ackReceipt(id) {
      state.receipts = state.receipts?.filter(r => r.eventId !== id);
    },
    async decideApproval(approvalId, { decision, reason }) {
      const item = state.approvals.find(a => a.approvalId === approvalId);
      if (!item) throw new Error("审批不存在: " + approvalId);
      if (item.status !== "pending") throw new Error("审批已处理: " + approvalId);
      const task = requireTask(item.taskId, "waiting_approval");
      const at = now();
      if (decision === "approve") {
        resolve(item, "approved", at, reason);
        finish(task, at, true);
      } else {
        task.status = "running";
        resolve(item, "rejected", at, reason);
        update(task, "审批被拒，正在调整方案" + (reason ? "：" + reason : ""), at);
      }
    },

    async advanceTask(taskId) {
      const task = requireTask(taskId, "running");
      const at = now();
      const riskLevel = risk(task.goal);
      if (!riskLevel) {
        return finish(task, at);
      }
      task.status = "waiting_approval";
      const approval: ApprovalItem = {
        approvalId: "ap-" + newId(), taskId, riskLevel, actionSummary: task.goal,
        impactDetails: riskLevel === "L3_HIGH_SENSITIVE"
          ? "可能造成数据丢失、生产服务中断或资金支出，请确认操作范围。"
          : "将写入外部系统，变更可能对其他人可见。",
        status: "pending", createdAt: at,
      };
      state.approvals.push(approval);
      emit({ type: "approval.requested", approval, timestamp: at });
      update(task, "等待批准后继续执行", at);
    },

    subscribe(onEvent, onConn: (state: ConnectionState) => void) {
      listeners.add(onEvent);
      onConn("online");
      return () => { listeners.delete(onEvent); };
    },

    async reset() {
      state = seed(now());
      responses.clear();
    },
  };
}
