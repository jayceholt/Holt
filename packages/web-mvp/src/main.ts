import { createHttpMvpClient } from "./api-client.js";
import { createSimulatorClient } from "./simulator.js";
import { createWorkspace } from "./workspace.js";
import { renderApprovalPanel, renderChatPanel, renderTaskPanel, renderTopBar, type UiState } from "./render.js";

const live = /^https?:$/.test(location.protocol) && new URLSearchParams(location.search).get("mode") === "live";
const simulator = live ? null : createSimulatorClient();
const client = simulator ?? createHttpMvpClient();
const { state, reasons, expanded, receive, refresh, send, act, perform, failure } =
  createWorkspace(client, live, { render, stream, focusChat, notify });
state.theme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";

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

function stream(text: string) {
  const element = document.getElementById("stream")!;
  const log = element.parentElement!;
  const bottom = log.scrollHeight - log.clientHeight - log.scrollTop < 24;
  element.hidden = !text;
  element.textContent = text;
  previous.delete("chat");
  if (bottom) log.scrollTop = log.scrollHeight;
}

function focusChat() {
  const log = app.querySelector("#chat .scroll")!;
  log.scrollTop = log.scrollHeight;
  field("chatDraft")?.focus();
}

let toastTimer: number;
function notify(text: string) {
  state.toast = text;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { state.toast = null; render(); }, 2400);
}

function draft(event: Event) {
  const el = event.target as Field;
  previous.delete(el.closest("section")!.id);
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
  if (!button || button.disabled || !app.contains(button)) return;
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
    case "reassign":
      state.reassignTaskId = state.reassignTaskId === id ? null : id;
      state.reassignEngine = "";
      state.reassignNote = "";
      focus = "reassignEngine";
      break;
    case "submitSteer": case "submitReassign": case "stop": case "archive": case "approve": case "reject":
      void act(action, id);
      return;
    case "advance":
      if (simulator) void perform(() => simulator.advanceTask(id), "已推进一步");
      return;
  }
  render();
  if (focus) field(focus)?.focus();
});

render();
try {
  client.subscribe(receive, conn => {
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
