import assert from "node:assert/strict";
import test from "node:test";
import type { ApprovalItem, TaskCard } from "./model.js";
import {
  esc, renderApprovalPanel, renderChatPanel, renderDrawer, renderFeedback, renderPage, renderRail,
  renderTaskPanel, renderTopBar, safeHref, sortTasksForTriage, type UiState,
} from "./render.js";

function task(taskId: string, status: TaskCard["status"] = "running", updatedAt = 0): TaskCard {
  return {
    taskId, status, updatedAt, archived: false, createdAt: 0, engine: "codex",
    title: "Test", summary: "In progress", goal: "Test", evidence: [],
    timeline: [{ at: 0, text: `started-${taskId}` }],
  };
}

function state(...tasks: TaskCard[]): UiState {
  return {
    live: true, conn: "online", theme: "light", snapshot: { tasks, approvals: [], messages: [] },
    streamingText: "", sending: false, busy: false, syncing: false, taskTab: "active", expandedTimelines: new Set(),
    steerTaskId: null, steerMode: "steer", steerDraft: "", reassignTaskId: null, reassignEngine: "",
    reassignNote: "", highlightTaskId: null, highlightApprovalId: null, approvalReasons: new Map(),
    showResolvedApprovals: false, chatDraft: "", errorBanner: null, toast: null,
  };
}

test("triage orders all statuses before comparing updatedAt descending and taskId ascending", () => {
  const tasks = [
    task("done", "done", 7), task("z", "running", 3), task("queued", "queued", 5),
    task("review", "waiting_review", 2), task("failed", "failed", 6), task("a", "running", 3),
    task("cancelled", "cancelled", 8), task("approval", "waiting_approval", 1), task("new", "running", 4),
  ];
  assert.deepEqual(sortTasksForTriage(tasks).map(t => t.taskId),
    ["approval", "review", "new", "a", "z", "queued", "failed", "done", "cancelled"]);
});

test("esc encodes HTML delimiters and both quotes", () => {
  assert.equal(esc(`<&>"'`), "&lt;&amp;&gt;&quot;&#39;");
});

test("safeHref accepts HTTP(S) and rejects executable or malformed URLs", () => {
  for (const url of ["http://example.com", "https://example.com/file?q=1"]) {
    assert.equal(safeHref(url), url);
  }
  for (const url of ["javascript:alert(1)", "data:text/html,hello", "https://", undefined]) {
    assert.equal(safeHref(url), undefined);
  }
});

function taskDetail(s: UiState, id = "one") {
  return renderDrawer({ ...s, highlightTaskId: id });
}

function approvalViews(s: UiState, id = "ap") {
  return [renderApprovalPanel(s), renderDrawer({ ...s, highlightApprovalId: id })];
}

function pending(): ApprovalItem {
  return {
    approvalId: "ap", taskId: "one", status: "pending", createdAt: 0,
    riskLevel: "L2_EXTERNAL_WRITE", actionSummary: "Publish", impactDetails: "Public",
  };
}

test("inbox filters archives and chat previews the first three actionable tasks in triage order", () => {
  const s = state(task("old"), task("queued", "queued"), task("recent", "running", 5),
    task("review", "waiting_review"), task("blocked", "waiting_approval"),
    { ...task("hidden", "waiting_approval", 10), archived: true });
  const ids = (html: string) => Array.from(html.matchAll(/data-task="([^"]+)"/g), m => m[1]);
  assert.deepEqual(ids(renderPage(s, "chat")), ["blocked", "review", "recent"]);
  assert.deepEqual(ids(renderPage(s, "tasks")), ["blocked", "review", "recent", "old", "queued"]);
  assert.deepEqual(ids(renderTaskPanel({ ...s, taskTab: "archived" })), ["hidden"]);
});

test("rail and top bar reflect the current page, theme and environment", () => {
  const s = state(task("one", "waiting_approval"));
  s.snapshot.approvals.push(pending());
  const rail = renderRail(s, "approvals");
  assert.match(rail, /data-id="approvals" aria-current="page"/);
  assert.match(rail, /class="count">1</);
  const bar = renderTopBar(s, "approvals", true);
  assert.match(bar, /审批台/);
  assert.match(bar, /浅色/);
  assert.match(bar, /data-action="switch"/);
  const local = renderTopBar({ ...s, live: false, theme: "dark" }, "tasks", false);
  assert.match(local, /深色/);
  assert.match(local, /data-action="reset"/);
  assert.doesNotMatch(local, /data-action="switch"/);
});

test("timeline is confined to the drawer, collapsed by default and expanded per task", () => {
  const s = state(task("one"), task("two"));
  assert.equal(renderDrawer(s), "");
  const closed = taskDetail(s);
  assert.match(closed, /data-action="timeline" data-id="one" aria-expanded="false"/);
  assert.doesNotMatch(closed, /<ol|started-/);
  s.expandedTimelines = new Set(["two"]);
  assert.doesNotMatch(renderTaskPanel(s), /data-action="timeline"|started-/);
  assert.match(taskDetail(s), /aria-expanded="false"/);
  const open = taskDetail(s, "two");
  assert.match(open, /data-id="two" aria-expanded="true"/);
  assert.match(open, /<ol[^>]*>.*started-two/);
  assert.doesNotMatch(open, /started-one/);
});

test("running card offers Steer while the drawer hosts both inline editors", () => {
  const s = state(task("one"), task("two"));
  const card = renderTaskPanel(s);
  assert.match(card, /data-action="task" data-id="one"/);
  assert.match(card, /data-action="steer" data-id="one"/);
  assert.doesNotMatch(card, /data-action="reassign"/);
  const initial = taskDetail(s);
  assert.match(initial, /data-action="steer"/);
  assert.match(initial, /data-action="reassign"/);
  assert.match(initial, /data-action="stop"/);
  assert.doesNotMatch(initial, /data-field=|data-action="advance"/);
  assert.match(taskDetail({ ...s, live: false }), /data-action="advance"/);

  const steer = taskDetail({ ...s, steerTaskId: "one", steerMode: "followup" });
  assert.match(steer, /data-id="followup" aria-pressed="true"/);
  assert.match(steer, /data-field="steerDraft" data-id="one"/);
  assert.match(steer, /data-action="submitSteer" data-id="one">/);
  assert.doesNotMatch(steer, /sheet-bottom|reassignEngine/);
  assert.doesNotMatch(taskDetail({ ...s, steerTaskId: "two" }), /steerDraft/);

  const reassign = taskDetail({ ...s, reassignTaskId: "one", reassignEngine: "agy" });
  assert.match(reassign, /data-field="reassignEngine"/);
  assert.match(reassign, /value="agy" selected/);
  assert.match(reassign, /data-field="reassignNote"/);
  assert.match(reassign, /data-action="submitReassign" data-id="one">/);
  assert.doesNotMatch(reassign, /sheet-bottom|steerDraft/);
  for (const lock of [{ busy: true }, { syncing: true }]) {
    assert.match(taskDetail({ ...s, ...lock, steerTaskId: "one" }), /data-action="submitSteer"[^>]* disabled/);
    assert.match(taskDetail({ ...s, ...lock, reassignTaskId: "one" }), /data-action="submitReassign"[^>]* disabled/);
  }
});

const payload = '" onfocus="bad"></textarea><img src=x><script>bad</script>';
const encoded = esc(payload);

function assertInert(html: string, ...fragments: string[]) {
  assert.doesNotMatch(html, /<img|<script| onfocus="|javascript:|data:text/i);
  for (const fragment of fragments) assert.ok(html.includes(fragment), fragment);
}

test("chat escapes both speakers, linked tasks, streamed text, drafts and feedback", () => {
  const s = state({ ...task(payload), title: "title" + payload });
  s.snapshot.messages.push(
    { messageId: "m", role: "user", text: "user" + payload, createdAt: 1 },
    { messageId: "r", role: "router", text: "router" + payload, spawnedTaskId: payload, createdAt: 2 },
  );
  s.chatDraft = "draft" + payload;
  s.streamingText = "stream" + payload;
  assertInert(renderChatPanel(s), "user" + encoded, "router" + encoded, "stream" + encoded,
    "draft" + encoded + "</textarea>", 'data-id="' + encoded + '"', "title" + encoded);
  s.errorBanner = s.toast = payload;
  for (const html of [renderFeedback(s), taskDetail(s, payload)]) {
    assertInert(html, 'role="alert">' + encoded, 'role="status">' + encoded);
  }
});

test("task cards and drawers escape identifiers, summaries, goals, timeline and editor drafts", () => {
  const s = state({ ...task(payload), title: "title" + payload, summary: "summary" + payload, goal: "goal" + payload });
  assertInert(renderTaskPanel(s), `data-task="${encoded}"`, `data-id="${encoded}"`,
    `title="title${encoded}">title${encoded}`, `title="summary${encoded}">summary${encoded}`);
  s.expandedTimelines = new Set([payload]);
  assertInert(taskDetail(s, payload), "#" + encoded, "title" + encoded, "summary" + encoded,
    "goal" + encoded, "started-" + encoded);
  assertInert(taskDetail({ ...s, steerTaskId: payload, steerDraft: payload }, payload), encoded + "</textarea>");
  assertInert(taskDetail({ ...s, reassignTaskId: payload, reassignNote: payload }, payload), encoded + "</textarea>");
});

test("drawer keeps unsafe evidence as inert labels and isolates valid external links", () => {
  const card = task("one");
  card.evidence = [
    { kind: "link", label: "script" + payload, href: "javascript:alert(1)" },
    { kind: "link", label: "data" + payload, href: "data:text/html,hello" },
    { kind: "pr", label: "PR" + payload, href: "https://example.org/" + payload },
  ];
  const html = taskDetail(state(card));
  assertInert(html, "script" + encoded, "data" + encoded, "PR" + encoded,
    `href="https://example.org/${encoded}" target="_blank" rel="noopener noreferrer"`);
  assert.equal(html.match(/<a\s/g)?.length, 1);
});

test("pending approval cards and drawers show risk, task links and enabled decisions", () => {
  const s = state(task("one", "waiting_approval"));
  for (const [riskLevel, label] of [
    ["L2_EXTERNAL_WRITE", "L2 · 对外写入"], ["L3_HIGH_SENSITIVE", "L3 · 高敏感操作"],
  ] as const) {
    s.snapshot.approvals = [{ ...pending(), riskLevel }];
    for (const html of [renderTaskPanel(s), taskDetail(s), renderPage(s, "approvals")]) {
      assert.match(html, /data-action="approval" data-id="ap"/);
    }
    for (const html of approvalViews(s)) {
      assert.ok(html.includes(label));
      assert.match(html, /data-action="task" data-id="one"/);
      assert.match(html, /data-action="approve" data-id="ap">/);
      assert.match(html, /data-action="reject" data-id="ap">/);
    }
  }
});

test("approval cards and drawers escape pending inputs and read-only rejection history", () => {
  const s = state({ ...task(payload, "waiting_approval"), title: "parent" + payload });
  const item = { ...pending(), approvalId: payload, taskId: payload,
    actionSummary: "action" + payload, impactDetails: "impact" + payload };
  s.snapshot.approvals.push(item);
  s.approvalReasons = new Map([[payload, payload]]);
  assertInert(renderApprovalPanel(s), `data-approval="${encoded}"`);
  for (const html of approvalViews(s, payload)) {
    assertInert(html, "parent" + encoded, "action" + encoded, "impact" + encoded,
      `data-id="${encoded}"`, `value="${encoded}"`);
  }
  s.snapshot.approvals = [{ ...item, status: "rejected", reason: "reason" + payload }];
  assert.doesNotMatch(renderApprovalPanel(s), /data-approval=/);
  assert.doesNotMatch(taskDetail(s, payload), /data-action="approval"/);
  s.showResolvedApprovals = true;
  for (const html of approvalViews(s, payload)) {
    assertInert(html, "reason" + encoded);
    assert.doesNotMatch(html, /data-action="(approve|reject)"|data-field="reason"/);
  }
});

test("stale approvals disable decisions and lose their task shortcuts", () => {
  for (const s of [state(), state(task("one", "running")), state(task("one", "cancelled")),
    state({ ...task("one", "waiting_approval"), archived: true })]) {
    s.snapshot.approvals.push(pending());
    if (s.snapshot.tasks[0]?.archived) s.taskTab = "archived";
    for (const html of [renderTaskPanel(s), taskDetail(s)]) {
      assert.doesNotMatch(html, /data-action="approval"/);
    }
    for (const html of approvalViews(s)) {
      assert.match(html, /data-field="reason"[^>]* disabled/);
      assert.match(html, /data-action="approve"[^>]* disabled/);
      assert.match(html, /data-action="reject"[^>]* disabled/);
    }
  }
});

test("archived tasks stay read-only even with stale editor selections", () => {
  for (const status of ["running", "cancelled"] as const) {
    const s = state({ ...task("one", status), archived: true });
    s.taskTab = "archived";
    s.live = false;
    s.steerTaskId = s.reassignTaskId = "one";
    for (const html of [renderTaskPanel(s), taskDetail(s)]) {
      assert.match(html, /已归档/);
      assert.doesNotMatch(html, /data-action="(advance|archive|stop|steer|reassign|submitSteer|submitReassign)"|data-field=/);
    }
  }
  const done = state(task("one", "done"));
  done.reassignTaskId = "one";
  for (const html of [renderTaskPanel(done), taskDetail(done)]) {
    assert.match(html, /data-action="archive"/);
    assert.doesNotMatch(html, /data-action="(reassign|submitReassign)"/);
  }
});

test("reports escape text, isolate artifact navigation and distinguish null from zero", () => {
  const s = state(task("t"));
  s.snapshot.receipts = [{ type: "receipt.ready", eventId: "wr1." + "a".repeat(32) + ".1.1",
    taskId: "t", attemptId: "a".repeat(32), sessionId: "s", phase: "done", outcome: "settled",
    timestamp: 1, report: "<script>alert(1)</script>", artifactRefs: ["artifact://node/t/x"],
    tokenUsage: { inputTokens: 0, outputTokens: null, cacheReadTokens: 2 } }];
  const html = renderTaskPanel(s);
  assert.match(html, /输入 0 · 输出 未知 · 缓存 2/);
  assert.match(html, /data-action="ackReceipt"/);
  assert.match(html, /\/artifacts\/0/);
  assert.doesNotMatch(html, /<script>|href="artifact:/);
});
