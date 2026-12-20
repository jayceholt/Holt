import { createHttpMvpClient } from "./api-client.js";
import { createSimulatorClient } from "./simulator.js";
import type { MvpEvent } from "./model.js";
import { renderApprovalPanel, renderChatPanel, renderTaskPanel, renderTopBar, type UiState } from "./render.js";

const live = /^https?:$/.test(location.protocol) && new URLSearchParams(location.search).get("mode") === "live";
const simulator = live ? null : createSimulatorClient();
const client = simulator ?? createHttpMvpClient();
const reasons = new Map<string, string>();
const expanded = new Set<string>();
const state: UiState = {
  live, conn: "connecting", theme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
  snapshot: { messages: [], tasks: [], approvals: [] }, streamingText: "", sending: false, busy: false,
  taskTab: "active", expandedTimelines: expanded, steerTaskId: null, steerMode: "steer", steerDraft: "",
  reassignTaskId: null, reassignEngine: "", reassignNote: "", highlightTaskId: null, highlightApprovalId: null,
  approvalReasons: reasons, showResolvedApprovals: false, chatDraft: "", errorBanner: null, toast: null,
};

const app = document.getElementById("app")!;
app.innerHTML = `<div id="top"></div><main><section id="chat"></section>
  <section id="tasks"></section><section id="approvals"></section></main>`;
type Field = HTMLTextAreaElement | HTMLInputElement | HTMLSelectElement;

function field(name: string) {
  return app.querySelector<Field>(`[data-field="${name}"]`);
}

function render() {
  document.documentElement.dataset.theme = state.theme;
  document.getElementById("top")!.innerHTML = renderTopBar(state);
  panel("chat", renderChatPanel(state));
  panel("tasks", renderTaskPanel(state));
  panel("approvals", renderApprovalPanel(state));
}

const previous = new Map<string, string>();
function panel(id: string, html: string) {
  if (previous.get(id) === html) return;
  previous.set(id, html);
  const root = document.getElementById(id)!;
  const scroll = root.querySelector(".scroll");
  const bottom = !scroll || scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 24;
  const offset = scroll?.scrollTop ?? 0;
  const active = document.activeElement;
  const input = active instanceof HTMLElement && active.matches("[data-field]") && root.contains(active)
    ? active as Field : null;
  const range = input && !(input instanceof HTMLSelectElement)
    ? [input.selectionStart, input.selectionEnd, input.scrollTop] as const : null;
  root.innerHTML = html;
  const next = root.querySelector(".scroll")!;
  next.scrollTop = id === "chat" && bottom ? next.scrollHeight : offset;
  if (!input) return;
  const replacement = [...root.querySelectorAll<Field>("[data-field]")].find(el =>
    el.dataset.field === input.dataset.field && el.dataset.id === input.dataset.id);
  replacement?.focus({ preventScroll: true });
  if (replacement && !(replacement instanceof HTMLSelectElement) && range) {
    replacement.setSelectionRange(range[0], range[1]);
    replacement.scrollTop = range[2];
  }
}

function upsert<T>(items: T[], value: T, key: keyof T) {
  const index = items.findIndex(item => item[key] === value[key]);
  if (index < 0) items.push(value);
  else items[index] = value;
}

const streams = new Map<string, string>();
function receive(event: MvpEvent) {
  const { tasks, messages, approvals } = state.snapshot;
  switch (event.type) {
    case "chat.delta": {
      streams.set(event.turnId, (streams.get(event.turnId) ?? "") + event.delta);
      state.streamingText = [...streams.values()].join("\n");
      const stream = document.getElementById("stream")!;
      const log = stream.parentElement!;
      const bottom = log.scrollHeight - log.clientHeight - log.scrollTop < 24;
      stream.hidden = false;
      stream.textContent = state.streamingText;
      previous.delete("chat");
      if (bottom) log.scrollTop = log.scrollHeight;
      return;
    }
    case "chat.settled":
      streams.delete(event.turnId);
      state.streamingText = [...streams.values()].join("\n");
      upsert(messages, event.message, "messageId");
      break;
    case "task.updated":
      upsert(tasks, event.task, "taskId");
      break;
    case "approval.resolved":
    case "approval.requested":
      upsert(approvals, event.approval, "approvalId");
      if (event.type === "approval.resolved") reasons.delete(event.approval.approvalId);
      break;
  }
  render();
}

let toastTimer: number;
function notify(text: string) {
  state.toast = text;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { state.toast = null; render(); }, 2400);
}

function failure(error: unknown) {
  state.errorBanner = error instanceof Error ? error.message : String(error);
  render();
}

async function send() {
  const text = state.chatDraft.trim();
  if (!text || state.sending) return;
  const messageId = crypto.randomUUID();
  state.snapshot.messages.push({ messageId, text, role: "user", createdAt: Date.now() });
  state.sending = true;
  state.chatDraft = "";
  state.errorBanner = null;
  render();
  const log = app.querySelector("#chat .scroll")!;
  log.scrollTop = log.scrollHeight;
  field("chatDraft")?.focus();
  try {
    const response = await client.sendChat({ messageId, text });
    if (response.taskId) state.taskTab = "active";
    if (live && state.conn !== "online") await refresh();
  } catch (error) {
    state.snapshot.messages = state.snapshot.messages.filter(m => m.messageId !== messageId);
    if (!state.chatDraft) state.chatDraft = text;
    failure(error);
  } finally {
    state.sending = false;
    render();
  }
}

async function perform(work: () => Promise<void>, message: string) {
  if (state.busy) return;
  state.busy = true;
  state.errorBanner = null;
  render();
  try {
    await work();
    notify(message);
    if (live && state.conn !== "online") await refresh();
  } catch (error) {
    failure(error);
  } finally {
    state.busy = false;
    render();
  }
}

function draft(event: Event) {
  const el = event.target as Field;
  switch (el.dataset.field) {
    case "chatDraft": state.chatDraft = el.value; break;
    case "steerDraft": state.steerDraft = el.value; break;
    case "reassignNote": state.reassignNote = el.value; break;
    case "reassignEngine": state.reassignEngine = el.value as UiState["reassignEngine"]; break;
    case "reason": reasons.set(el.dataset.id!, el.value); break;
  }
}
app.addEventListener("input", draft);
app.addEventListener("change", draft);
app.addEventListener("keydown", event => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.target === field("chatDraft")) {
    event.preventDefault();
    void send();
  }
});

let highlightTimer: number;
function jump(kind: "task" | "approval", id: string) {
  if (kind === "task") {
    state.taskTab = state.snapshot.tasks.find(t => t.taskId === id)?.archived ? "archived" : "active";
  }
  state.highlightTaskId = kind === "task" ? id : null;
  state.highlightApprovalId = kind === "approval" ? id : null;
  render();
  const card = [...app.querySelectorAll("article")].find(el => el.dataset[kind] === id);
  card?.scrollIntoView({ block: "center", behavior: "smooth" });
  clearTimeout(highlightTimer);
  highlightTimer = window.setTimeout(() => {
    state.highlightApprovalId = state.highlightTaskId = null;
    render();
  }, 2000);
}

app.addEventListener("click", event => {
  const button = (event.target as Element).closest("button");
  if (!button || button.disabled) return;
  const { action, id = "" } = button.dataset;
  let focus = "";
  switch (action) {
    case "theme": state.theme = state.theme === "light" ? "dark" : "light"; break;
    case "dismiss": state.errorBanner = null; break;
    case "prompt": state.chatDraft = id; focus = "chatDraft"; break;
    case "send": void send(); return;
    case "task": case "approval": jump(action, id); return;
    case "tab": state.taskTab = id === "active" ? "active" : "archived"; break;
    case "history": state.showResolvedApprovals = !state.showResolvedApprovals; break;
    case "timeline":
      if (!expanded.delete(id)) expanded.add(id);
      break;
    case "steer":
      state.steerTaskId = state.steerTaskId === id ? null : id;
      state.steerMode = "steer";
      state.steerDraft = "";
      focus = "steerDraft";
      break;
    case "mode": state.steerMode = id === "followup" ? "followup" : "steer"; focus = "steerDraft"; break;
    case "submitSteer":
      void perform(async () => {
        await client.steerTask(id, { text: state.steerDraft.trim(), mode: state.steerMode });
        state.steerTaskId = null;
        state.steerDraft = "";
      }, "指令已发送");
      return;
    case "reassign":
      state.reassignTaskId = state.reassignTaskId === id ? null : id;
      state.reassignEngine = "";
      state.reassignNote = "";
      focus = "reassignEngine";
      break;
    case "submitReassign":
      void perform(async () => {
        await client.reassignTask(id, { engine: state.reassignEngine || undefined, note: state.reassignNote.trim() || undefined });
        state.reassignTaskId = null;
      }, "已重派");
      return;
    case "stop": void perform(() => client.stopTask(id), "已停止"); return;
    case "archive": void perform(() => client.archiveTask(id), "已归档"); return;
    case "advance": if (simulator) void perform(() => simulator.advanceTask(id), "已推进一步"); return;
    case "approve": case "reject":
      void perform(() => client.decideApproval(id, {
        decision: action, reason: action === "reject" ? reasons.get(id)?.trim() || undefined : undefined,
      }), action === "approve" ? "已批准本次操作" : "已拒绝");
      return;
  }
  render();
  if (focus) field(focus)?.focus();
});

// Replay events received while loading the initial or reconnect snapshot.
let pending: MvpEvent[] | null = null;
async function refresh() {
  if (pending) return;
  const events: MvpEvent[] = [];
  pending = events;
  try {
    state.snapshot = await client.getWorkspace();
    streams.clear();
    state.streamingText = "";
  } catch (error) {
    failure(error);
  } finally {
    pending = null;
    events.forEach(receive);
    render();
  }
}

render();
try {
  client.subscribe(event => pending ? pending.push(event) : receive(event), conn => {
    const reconnect = state.conn === "offline" && conn === "online";
    state.conn = conn;
    render();
    if (reconnect) void refresh();
  });
} catch (error) {
  state.conn = "offline";
  failure(error);
}
void refresh();
