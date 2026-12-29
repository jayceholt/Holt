import {
  canDecide, canReassign, canStop, newId, type ChatMessage, type MvpClient, type MvpEvent, type TaskCard,
} from "./model.js";
import type { UiState } from "./render.js";

interface View {
  render(): void;
  stream(text: string): void;
  focusChat(): void;
  notify(text: string): void;
}

function upsert<T>(items: T[], value: T, key: keyof T) {
  const index = items.findIndex(item => item[key] === value[key]);
  if (index < 0) items.push(value);
  else items[index] = value;
}

export function createWorkspace(client: MvpClient, live: boolean, view: View) {
  const reasons = new Map<string, string>();
  const expanded = new Set<string>();
  const state: UiState = {
    live, conn: "connecting", theme: "light",
    snapshot: { messages: [], tasks: [], approvals: [] }, streamingText: "", sending: false, busy: false, syncing: false,
    taskTab: "active", expandedTimelines: expanded, steerTaskId: null, steerMode: "steer", steerDraft: "",
    reassignTaskId: null, reassignEngine: "", reassignNote: "", highlightTaskId: null, highlightApprovalId: null,
    approvalReasons: reasons, showResolvedApprovals: false, chatDraft: "", errorBanner: null, toast: null,
  };

  function failure(error: unknown) {
    state.errorBanner = error instanceof Error ? error.message : String(error);
    view.render();
  }

  function resetEditors(id: string) {
    if (state.steerTaskId === id) {
      state.steerTaskId = null;
      state.steerMode = "steer";
      state.steerDraft = "";
    }
    if (state.reassignTaskId === id) {
      state.reassignTaskId = null;
      state.reassignEngine = "";
      state.reassignNote = "";
    }
  }

  const task = (id: string) => state.snapshot.tasks.find(t => t.taskId === id);
  const approval = (id: string) => state.snapshot.approvals.find(a => a.approvalId === id);

  function mergeTask(old: TaskCard | undefined, next: TaskCard) {
    if (!old) return next;
    if (old.updatedAt > next.updatedAt || (old.archived && !next.archived)) return old;
    if (live && old.updatedAt === next.updatedAt && old.status === "cancelled" && canStop(next)) return old;
    if (old.status !== next.status || old.engine !== next.engine) resetEditors(next.taskId);
    return next;
  }

  function reconcileDrafts() {
    for (const id of reasons.keys()) {
      const item = approval(id);
      if (!item || !canDecide(state.snapshot, item)) reasons.delete(id);
    }
    for (const id of [state.steerTaskId, state.reassignTaskId]) {
      if (!id) continue;
      const current = task(id);
      if (!current || !canReassign(current) || (state.steerTaskId === id && current.status !== "running")) {
        resetEditors(id);
      }
    }
  }

  const streams = new Map<string, string>();
  const acknowledged = new Set<string>();
  const settled = new Set<string>();
  let pending: MvpEvent[] | null = null;

  function receive(event: MvpEvent) {
    if (pending) {
      pending.push(event);
      return;
    }
    const { tasks, messages, approvals } = state.snapshot;
    switch (event.type) {
      case "receipt.ready":
        if (acknowledged.has(event.eventId)) return;
        upsert(state.snapshot.receipts ??= [], event, "eventId");
        break;
      case "chat.delta":
        if (settled.has(event.turnId)) return;
        streams.set(event.turnId, (streams.get(event.turnId) ?? "") + event.delta);
        state.streamingText = [...streams.values()].join("\n");
        view.stream(state.streamingText);
        return;
      case "chat.settled":
        if (settled.has(event.turnId)) return;
        settled.add(event.turnId);
        streams.delete(event.turnId);
        state.streamingText = [...streams.values()].join("\n");
        upsert(messages, event.message, "messageId");
        break;
      case "task.updated": {
        const next = event.task;
        upsert(tasks, mergeTask(task(next.taskId), next), "taskId");
        break;
      }
      case "approval.requested":
      case "approval.resolved": {
        const old = approval(event.approval.approvalId);
        if (old && old.status !== "pending" && event.type === "approval.requested") return;
        upsert(approvals, event.approval, "approvalId");
        break;
      }
    }
    reconcileDrafts();
    view.render();
  }

  // A GET can start before a POST and finish afterwards. Keep local echoes until confirmed.
  const local = new Map<string, ChatMessage>();
  let retry: ChatMessage | undefined;
  let refreshAgain = false;
  async function refresh() {
    if (pending) {
      refreshAgain = true;
      return;
    }
    do {
      refreshAgain = false;
      pending = [];
      state.syncing = true;
      view.render();
      try {
        const snapshot = await client.getWorkspace();
        for (const message of snapshot.messages) local.delete(message.messageId);
        snapshot.messages.push(...local.values());
        // The GET may predate a completed mutation, even when it arrives later.
        const tasks = new Map(state.snapshot.tasks.map(t => [t.taskId, t]));
        snapshot.tasks = snapshot.tasks.map(t => mergeTask(tasks.get(t.taskId), t));
        const approvals = new Map(state.snapshot.approvals.map(a => [a.approvalId, a]));
        snapshot.approvals = snapshot.approvals.map(item => {
          const old = approvals.get(item.approvalId);
          return old && old.status !== "pending" && item.status === "pending" ? old : item;
        });
        if (snapshot.receipts) snapshot.receipts = snapshot.receipts.filter(r => !acknowledged.has(r.eventId));
        state.snapshot = snapshot;
        streams.clear();
        state.streamingText = "";
        reconcileDrafts();
      } catch (error) {
        failure(error);
      } finally {
        const events = pending;
        pending = null;
        events.forEach(receive);
        state.syncing = false;
        view.render();
      }
    } while (refreshAgain);
  }

  async function send() {
    const text = state.chatDraft.trim();
    if (!text || state.sending) return;
    state.sending = true;
    state.errorBanner = null;
    let message: ChatMessage | undefined;
    try {
      message = retry?.text === text ? retry : { messageId: newId(), role: "user", text, createdAt: Date.now() };
      const { messageId } = message;
      const isRetry = message === retry;
      if (!state.snapshot.messages.some(m => m.messageId === messageId)) {
        if (live) local.set(messageId, message);
        state.snapshot.messages.push(message);
      }
      state.chatDraft = "";
      view.render();
      view.focusChat();
      const response = await client.sendChat({ messageId, text });
      retry = undefined;
      if (response.taskId) state.taskTab = "active";
      if (live && (isRetry || state.conn !== "online")) await refresh();
    } catch (error) {
      if (message && (!live || local.delete(message.messageId))) {
        retry = message;
        state.snapshot.messages = state.snapshot.messages.filter(m => m !== message);
        if (!state.chatDraft) state.chatDraft = text;
      }
      failure(error);
    } finally {
      state.sending = false;
      view.render();
    }
  }

  async function perform(work: () => Promise<void>, message: string) {
    if (state.busy || state.syncing) return;
    state.busy = true;
    state.errorBanner = null;
    view.render();
    try {
      await work();
      view.notify(message);
      if (live && state.conn !== "online") await refresh();
    } catch (error) {
      failure(error);
    } finally {
      state.busy = false;
      view.render();
    }
  }

  async function act(action: string, id: string) {
    if (state.busy || state.syncing) return;
    if (action === "ackReceipt" && state.snapshot.receipts?.some(r => r.eventId === id)) {
      return perform(async () => {
        await client.ackReceipt(id);
        acknowledged.add(id);
        state.snapshot.receipts = state.snapshot.receipts?.filter(r => r.eventId !== id);
      }, "已确认收到汇报");
    }
    if (action === "approve" || action === "reject") {
      const item = approval(id);
      if (!item || !canDecide(state.snapshot, item)) return;
      const reason = action === "reject" ? reasons.get(id)?.trim() || undefined : undefined;
      return perform(async () => {
        await client.decideApproval(id, { decision: action, reason });
        reasons.delete(id);
        // A successful POST can precede its SSE acknowledgement.
        const current = approval(id);
        if (current?.status === "pending") {
          current.status = action === "approve" ? "approved" : "rejected";
          current.reason = reason;
        }
      }, action === "approve" ? "已批准本次操作" : "已拒绝");
    }
    const current = task(id);
    if (!current || current.archived) return;
    switch (action) {
      case "submitSteer": {
        if (state.steerTaskId !== id || current.status !== "running") return;
        const text = state.steerDraft.trim();
        if (!text) return failure("指令不能为空");
        return perform(async () => {
          await client.steerTask(id, { text, mode: state.steerMode });
          resetEditors(id);
        }, "指令已发送");
      }
      case "submitReassign":
        if (state.reassignTaskId !== id || !canReassign(current)) return;
        return perform(async () => {
          await client.reassignTask(id, { engine: state.reassignEngine || undefined, note: state.reassignNote.trim() || undefined });
          resetEditors(id);
        }, "已重派");
      case "stop":
        if (!canStop(current)) return;
        return perform(async () => {
          await client.stopTask(id);
          resetEditors(id);
          const latest = task(id);
          if (latest && canStop(latest)) latest.status = "cancelled";
          reconcileDrafts();
        }, "已停止");
      case "archive":
        if (canStop(current)) return;
        return perform(async () => {
          await client.archiveTask(id);
          resetEditors(id);
          const latest = task(id);
          if (latest && !canStop(latest)) latest.archived = true;
        }, "已归档");
    }
  }

  return { state, reasons, expanded, receive, refresh, send, act, perform, failure };
}
