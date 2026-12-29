import { createHttpMvpClient } from "./api-client.js";
import { createSimulatorClient } from "./simulator.js";
import { createWorkspace } from "./workspace.js";
import { renderDrawer, renderFeedback, renderPage, renderRail, renderTopBar, type UiState, type View } from "./render.js";

const http = /^https?:$/.test(location.protocol);
const live = http && new URLSearchParams(location.search).get("mode") === "live";
const simulator = live ? null : createSimulatorClient();
const client = simulator ?? createHttpMvpClient();
const { state, reasons, expanded, receive, refresh, send, act, perform, failure } =
  createWorkspace(client, live, { render, stream, focusChat, notify });
state.theme = "system";
let view: View = "chat";

const app = document.getElementById("app")!;
const rail = document.getElementById("rail")!;
const bar = document.getElementById("bar")!;
const stage = app.querySelector<HTMLElement>(".stage")!;
const feedback = document.getElementById("feedback")!;
const main = document.getElementById("main")!;
const drawer = document.querySelector<HTMLDialogElement>("dialog.drawer")!;
const mobile = matchMedia("(max-width: 920px)");
type Field = HTMLTextAreaElement | HTMLInputElement | HTMLSelectElement;

function field(name: string) {
  return (drawer.open ? drawer : main).querySelector<Field>(`[data-field="${name}"]`);
}

// Keep unrelated SSE events from interrupting editors or moving the reader.
const previous = new Map<HTMLElement, string>();
function patch(root: HTMLElement, html: string) {
  if (previous.get(root) === html) return;
  previous.set(root, html);
  const scroll = root.querySelector(".sheet-content") ?? root;
  const offset = scroll.scrollTop;
  const active = document.activeElement;
  const control = active instanceof HTMLElement && root.contains(active) && active.matches("[data-field],[data-action]")
    ? active : null;
  const range = control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement
    ? [control.selectionStart, control.selectionEnd, control.scrollTop] as const : null;

  root.innerHTML = html;
  if (root === main) resizeComposer();
  (root.querySelector(".sheet-content") ?? root).scrollTop = offset;
  if (!control) return;
  const next = [...root.querySelectorAll<HTMLElement>("[data-field],[data-action]")].find(el =>
    el.dataset.action === control.dataset.action && el.dataset.field === control.dataset.field
    && el.dataset.id === control.dataset.id);
  next?.focus({ preventScroll: true });
  if (range && (next instanceof HTMLInputElement || next instanceof HTMLTextAreaElement)) {
    next.setSelectionRange(range[0], range[1]);
    next.scrollTop = range[2];
  }
}

function resizeComposer() {
  const input = main.querySelector<HTMLTextAreaElement>(".composer textarea");
  if (!input) return;
  input.style.height = "";
  if (input.scrollHeight > input.clientHeight) input.style.height = input.scrollHeight + "px";
}

// The feed below the sticky composer isn't part of the conversation's scroll target.
function chatOverflow() {
  const log = main.querySelector(".messages");
  const foot = main.querySelector(".chatfoot");
  return log && foot ? Math.max(0, log.getBoundingClientRect().bottom - foot.getBoundingClientRect().top) : 0;
}

function render() {
  document.documentElement.dataset.theme = state.theme;
  patch(rail, renderRail(state, view));
  patch(bar, renderTopBar(state, view, http));
  bar.querySelector(".bar-menu")!.setAttribute("aria-expanded", String(stage.inert));
  const sheet = renderDrawer(state);
  patch(feedback, sheet ? "" : renderFeedback(state));
  const follow = view === "chat" && chatOverflow() < 24;
  patch(main, renderPage(state, view));
  if (follow) main.scrollTop += chatOverflow();
  if (!sheet && drawer.open) drawer.close();
  patch(drawer, sheet);
  if (sheet && !drawer.open) drawer.showModal();
}

function stream(text: string) {
  const element = main.querySelector<HTMLElement>("#stream");
  if (!element) return;
  const follow = chatOverflow() < 24;
  element.hidden = !text;
  element.querySelector("p")!.textContent = text;
  previous.delete(main);
  if (follow) main.scrollTop += chatOverflow();
}

function focusChat() {
  main.scrollTop += chatOverflow();
  field("chatDraft")?.focus({ preventScroll: true });
}

let toastTimer: number;
function notify(text: string) {
  state.toast = text;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { state.toast = null; render(); }, 2400);
}

function draft(event: Event) {
  const el = event.target as Field;
  if (!el.dataset.field) return;
  previous.delete(drawer.contains(el) ? drawer : main);
  switch (el.dataset.field) {
    case "chatDraft": state.chatDraft = el.value; resizeComposer(); break;
    case "steerDraft": state.steerDraft = el.value; break;
    case "reassignNote": state.reassignNote = el.value; break;
    case "reassignEngine": state.reassignEngine = el.value as UiState["reassignEngine"]; break;
    case "reason": reasons.set(el.dataset.id!, el.value); break;
  }
}
app.addEventListener("input", draft);
app.addEventListener("change", draft);

function menu(open: boolean) {
  app.classList.toggle("open", open);
  stage.inert = open;
  const toggle = bar.querySelector<HTMLElement>(".bar-menu")!;
  toggle.setAttribute("aria-expanded", String(open));
  if (open) rail.querySelector<HTMLElement>("[aria-current]")?.focus();
  else if (mobile.matches) toggle.focus();
}
mobile.addEventListener("change", () => menu(false));
app.addEventListener("keydown", event => {
  if (event.key === "Escape" && stage.inert) menu(false);
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.target === field("chatDraft")) {
    event.preventDefault();
    void send();
  }
});

function navigate(next: View) {
  if (stage.inert) menu(false);
  view = next;
  if (next === "tasks") state.taskTab = "active";
  if (next === "approvals") state.showResolvedApprovals = false;
  main.scrollTop = 0;
  render();
  main.focus({ preventScroll: true });
  main.firstElementChild?.classList.add("enter");
}

function select(kind: "task" | "approval" | null, id = "") {
  state.highlightTaskId = kind === "task" ? id : null;
  state.highlightApprovalId = kind === "approval" ? id : null;
  expanded.clear();
  render();
  const content = drawer.querySelector(".sheet-content");
  if (content) content.scrollTop = 0;
  drawer.querySelector<HTMLElement>('[data-action="close"]')?.focus({ preventScroll: true });
}
drawer.addEventListener("cancel", event => {
  event.preventDefault();
  select(null);
});
drawer.addEventListener("click", event => {
  if (event.target === drawer && event.clientX < drawer.getBoundingClientRect().left) select(null);
});

function clearEditors() {
  state.steerTaskId = state.reassignTaskId = null;
  state.steerMode = "steer";
  state.steerDraft = state.reassignNote = state.reassignEngine = "";
}

function edit(action: "steer" | "reassign", id: string) {
  if (state.busy || state.syncing) return;
  const steer = action === "steer";
  if ((steer ? state.steerTaskId : state.reassignTaskId) !== id) {
    clearEditors();
    if (steer) state.steerTaskId = id;
    else state.reassignTaskId = id;
  }
  if (state.highlightTaskId !== id) select("task", id);
  else render();
  drawer.querySelector(".editor")?.scrollIntoView({ block: "nearest" });
  field(steer ? "steerDraft" : "reassignEngine")?.focus();
}

function resetDemo() {
  if (!simulator || state.sending) return;
  void perform(async () => {
    await simulator.reset();
    clearEditors();
    reasons.clear();
    expanded.clear();
    state.chatDraft = "";
    state.taskTab = "active";
    state.showResolvedApprovals = false;
    await refresh();
    navigate("chat");
  }, "演示已重置");
}

app.addEventListener("click", event => {
  const button = (event.target as Element).closest("button");
  if (!button || button.disabled || !app.contains(button)) return;
  const { action, id = "" } = button.dataset;
  switch (action) {
    case "menu": menu(!stage.inert); return;
    case "view":
      if (id === "chat" || id === "tasks" || id === "approvals") navigate(id);
      return;
    case "theme":
      state.theme = state.theme === "system" ? "light" : state.theme === "light" ? "dark" : "system";
      notify({ system: "跟随系统", light: "浅色模式", dark: "深色模式" }[state.theme]);
      break;
    case "switch": {
      if (!http) return;
      const url = new URL(location.href);
      if (live) url.searchParams.delete("mode");
      else url.searchParams.set("mode", "live");
      location.assign(url);
      return;
    }
    case "reset": resetDemo(); return;
    case "dismiss": state.errorBanner = null; break;
    case "prompt":
      state.chatDraft = id;
      render();
      focusChat();
      return;
    case "send": void send(); return;
    case "task": case "approval": select(action, id); return;
    case "close": select(null); return;
    case "tab": state.taskTab = id === "active" ? "active" : "archived"; main.scrollTop = 0; break;
    case "approvals": state.showResolvedApprovals = id === "resolved"; main.scrollTop = 0; break;
    case "timeline":
      if (!expanded.delete(id)) expanded.add(id);
      break;
    case "steer": case "reassign": edit(action, id); return;
    case "cancel": clearEditors(); break;
    case "mode":
      state.steerMode = id === "followup" ? "followup" : "steer";
      render();
      field("steerDraft")?.focus();
      return;
    case "ackReceipt": case "submitSteer": case "submitReassign": case "stop": case "archive": case "approve": case "reject":
      void act(action, id);
      return;
    case "advance":
      if (simulator) void perform(() => simulator.advanceTask(id), "已推进一步");
      return;
    default: return;
  }
  render();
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
