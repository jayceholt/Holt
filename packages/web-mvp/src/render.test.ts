import assert from "node:assert/strict";
import test from "node:test";
import type { TaskCard } from "./model.js";
import {
  esc, renderApprovalPanel, renderChatPanel, renderTaskPanel, renderTopBar, safeHref, sortTasksForTriage, type UiState,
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

test("timelines start collapsed and only expand for the selected task", () => {
  const s = state(task("one"), task("two"));
  const closed = renderTaskPanel(s);
  assert.match(closed, /data-id="one" aria-expanded="false"/);
  assert.doesNotMatch(closed, /<ol>|started-/);
  s.expandedTimelines = new Set(["two"]);
  const open = renderTaskPanel(s);
  assert.match(open, /data-id="one" aria-expanded="false"/);
  assert.match(open, /data-id="two" aria-expanded="true"/);
  assert.match(open, /started-two/);
  assert.doesNotMatch(open, /started-one/);
});

test("running tasks expose Steer and Reassign with the active inline editor", () => {
  const s = state(task("one"));
  const initial = renderTaskPanel(s);
  assert.match(initial, /data-action="steer"/);
  assert.match(initial, /data-action="reassign"/);
  assert.doesNotMatch(initial, /class="editor"/);
  const steer = renderTaskPanel({ ...s, steerTaskId: "one" });
  assert.match(steer, /data-field="steerDraft"/);
  assert.match(steer, /data-action="submitSteer"/);
  const reassign = renderTaskPanel({ ...s, reassignTaskId: "one" });
  assert.match(reassign, /data-field="reassignEngine"/);
  assert.match(reassign, /data-field="reassignNote"/);
  assert.match(reassign, /data-action="submitReassign"/);
});

test("task titles and summaries escape scripts in text and attributes", () => {
  const html = renderTaskPanel(state({
    ...task("one"), title: "<script>title</script>", summary: '"<script>summary</script>',
  }));
  assert.doesNotMatch(html, /<script>/);
  assert.ok(html.includes("<h3>&lt;script&gt;title&lt;/script&gt;</h3>"));
  const summary = "&quot;&lt;script&gt;summary&lt;/script&gt;";
  assert.ok(html.includes(`title="${summary}">${summary}</p>`));
});

test("pending approvals show risk, escaped action and impact, and both decisions", () => {
  const s = state(task("one", "waiting_approval"));
  for (const riskLevel of ["L2_EXTERNAL_WRITE", "L3_HIGH_SENSITIVE"] as const) {
    s.snapshot.approvals = [{
      approvalId: "ap", taskId: "one", status: "pending", createdAt: 0, riskLevel,
      actionSummary: "Publish <script>bad</script>", impactDetails: "<img src=x>",
    }];
    const html = renderApprovalPanel(s);
    assert.ok(html.includes(riskLevel === "L3_HIGH_SENSITIVE"
      ? 'class="pill failed">L3 · 高风险' : 'class="pill waiting_approval">L2 · 需确认'));
    assert.ok(html.includes("<h3>Publish &lt;script&gt;bad&lt;/script&gt;</h3>"));
    assert.match(html, /&lt;img src=x&gt;/);
    assert.doesNotMatch(html, /<script>|<img/);
    assert.match(html, /data-action="approve" data-id="ap"[^>]*>批准本次/);
    assert.match(html, /data-action="reject" data-id="ap"[^>]*>拒绝/);
  }
});

test("untrusted attributes, links, drafts, notices and history stay inert", () => {
  const payload = '" onfocus="bad"><img src=x></textarea>';
  const card = task(payload);
  card.evidence = [
    { kind: "link", label: payload, href: "javascript:alert(1)" },
    { kind: "pr", label: payload, href: "https://example.org/" + payload },
  ];
  const s = state(card, task("blocked", "waiting_approval"));
  s.errorBanner = s.toast = s.chatDraft = s.streamingText = s.steerDraft = s.reassignNote = payload;
  s.steerTaskId = s.reassignTaskId = payload;
  s.expandedTimelines = new Set([payload]);
  s.snapshot.messages.push({ messageId: "m", role: "user", text: payload, spawnedTaskId: payload, createdAt: 1 });
  const item = {
    taskId: "blocked", actionSummary: "post", impactDetails: "public",
    riskLevel: "L2_EXTERNAL_WRITE" as const, createdAt: 1,
  };
  s.snapshot.approvals.push(
    { ...item, approvalId: payload, status: "pending" },
    { ...item, approvalId: "resolved", status: "rejected", reason: payload },
  );
  s.showResolvedApprovals = true;
  s.approvalReasons = new Map([[payload, payload]]);
  const html = [renderTopBar(s), renderTaskPanel(s), renderApprovalPanel(s), renderChatPanel(s)].join("");
  assert.doesNotMatch(html, /<img| onfocus="|javascript:/i);
  assert.match(html, /data-id="&quot; onfocus=&quot;/);
  assert.match(html, /data-approval="&quot; onfocus=&quot;/);
  assert.match(html, /value="&quot; onfocus=&quot;/);
  assert.match(html, /href="https:\/\/example.org\/&quot;.*?rel="noopener noreferrer"/);
  assert.match(html, /started-&quot;/);
  assert.match(html, /role="alert">&quot;/);
  assert.match(html, /role="status">&quot;/);
  assert.match(html, /class="record"[^]*?<p>&quot;/);
});

test("stale editors and pending decisions are unavailable on archived or stopped tasks", () => {
  const s = state({ ...task("old", "cancelled"), archived: true });
  s.taskTab = "archived";
  s.reassignTaskId = "old";
  s.snapshot.approvals.push({
    approvalId: "pending", taskId: "old", actionSummary: "publish", impactDetails: "public",
    riskLevel: "L2_EXTERNAL_WRITE", status: "pending", createdAt: 1,
  });
  assert.doesNotMatch(renderTaskPanel(s), /data-action="submitReassign"/);
  assert.match(renderApprovalPanel(s), /data-action="approve"[^>]* disabled/);
});
