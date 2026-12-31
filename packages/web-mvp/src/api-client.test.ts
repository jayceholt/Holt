import assert from "node:assert/strict";
import test from "node:test";
import { createHttpMvpClient } from "./api-client.js";
import type { ApprovalItem, ChatMessage, ConnectionState, MvpEvent, TaskCard } from "./model.js";

const message: ChatMessage = { messageId: "m", role: "router", text: "OK", createdAt: 1 };
const task: TaskCard = {
  taskId: "t", title: "Review", goal: "Check changes", engine: "codex", status: "running",
  summary: "", archived: false, createdAt: 1, updatedAt: 2,
  evidence: [{ kind: "pr", label: "PR", href: "/pull/2" }],
  timeline: [{ at: 2, text: "Started" }],
};
const approval: ApprovalItem = {
  approvalId: "a", taskId: "t", riskLevel: "L2_EXTERNAL_WRITE", actionSummary: "Post",
  impactDetails: "Public", status: "pending", createdAt: 3,
};
const workspace = { messages: [message], tasks: [task], approvals: [approval] };
const chat = { messageId: "u", text: "Review" };

test("HTTP routes, payloads, same-origin settings and typed responses", async () => {
  const reply = { accepted: true, turnId: "r", action: "spawn_task", taskId: "t" };
  const calls: unknown[] = [];
  const client = createHttpMvpClient({
    baseUrl: "/api/",
    async fetchImpl(url, init) {
      assert.equal(init?.credentials, "same-origin");
      assert.equal(init?.mode, "same-origin");
      assert.ok(init?.signal instanceof AbortSignal);
      const body = init.body;
      if (body) assert.equal(new Headers(init.headers).get("content-type"), "application/json");
      calls.push([init.method, url, body ? JSON.parse(String(body)) : undefined]);
      if (url === "/api/v1/workspace") return Response.json(workspace);
      if (url === "/api/v1/chat") return Response.json(reply);
      return new Response(null, { status: 204 });
    },
  });
  assert.deepEqual(await client.getWorkspace(), workspace);
  assert.deepEqual(await client.sendChat(chat), reply);
  await client.steerTask("t ?", { text: "Next", mode: "followup" });
  await client.stopTask("t ?");
  await client.reassignTask("t ?", { engine: "pi", note: "Retry" });
  await client.archiveTask("t ?");
  await client.decideApproval("a#", { decision: "reject", reason: "Wait" });
  assert.deepEqual(calls, [
    ["GET", "/api/v1/workspace", undefined],
    ["POST", "/api/v1/chat", { messageId: "u", text: "Review" }],
    ["POST", "/api/v1/tasks/t%20%3F/steer", { text: "Next", mode: "followup" }],
    ["POST", "/api/v1/tasks/t%20%3F/stop", undefined],
    ["POST", "/api/v1/tasks/t%20%3F/reassign", { engine: "pi", note: "Retry" }],
    ["POST", "/api/v1/tasks/t%20%3F/archive", undefined],
    ["POST", "/api/v1/approvals/a%23/decision", { decision: "reject", reason: "Wait" }],
  ]);
});

test("unsafe task and approval IDs fail before fetch", async () => {
  const client = createHttpMvpClient({ fetchImpl: async () => assert.fail("unexpected fetch") });
  for (const id of ["../x", "a/b", "", ".", "..", "a\\b", "x\0y", " .. ", "%2e%2E", "%252f", "x\ry", "\ud800"]) {
    await assert.rejects(client.stopTask(id), /无效的路径标识符/);
    await assert.rejects(client.decideApproval(id, { decision: "approve" }), /无效的路径标识符/);
  }
});

test("rejects invalid workspace records and chat replies", async () => {
  const mock = (value: unknown) => createHttpMvpClient({ fetchImpl: async () => Response.json(value) });
  for (const invalid of [
    null, {}, { ...workspace, messages: [{ ...message, role: "system" }] },
    { ...workspace, tasks: [{ ...task, timeline: [{ at: "now", text: "" }] }] },
    { ...workspace, tasks: [{ ...task, evidence: [null] }] },
    { ...workspace, approvals: [{ ...approval, riskLevel: "unknown" }] },
    { ...workspace, messages: [message, message] },
    { ...workspace, tasks: [task, task] },
    { ...workspace, approvals: [approval, approval] },
    { ...workspace, messages: [{ ...message, spawnedTaskId: ".." }] },
    { ...workspace, tasks: [{ ...task, taskId: "%2f" }] },
    { ...workspace, approvals: [{ ...approval, taskId: "../other" }] },
    { ...workspace, approvals: [{ ...approval, approvalId: "\r" }] },
  ]) {
    await assert.rejects(mock(invalid).getWorkspace(), /工作区响应格式无效/);
  }
  const reply = { accepted: true, action: "quick_reply", turnId: "r", replyText: "OK" };
  assert.deepEqual(await mock(reply).sendChat(chat), reply);
  for (const invalid of [
    { ...reply, accepted: false }, { ...reply, action: "other" }, { ...reply, replyText: 1 },
    { ...reply, turnId: "" }, { ...reply, action: "spawn_task" }, { ...reply, action: "spawn_task", taskId: ".." },
    { ...reply, taskId: "unexpected" },
  ]) {
    await assert.rejects(mock(invalid).sendChat(chat), /聊天响应格式无效/);
  }
});

test("reports HTTP errors, malformed JSON and timeouts", async () => {
  const get = (fetchImpl: typeof fetch) => createHttpMvpClient({ fetchImpl }).getWorkspace();
  await assert.rejects(get(async () => new Response(null, { status: 503 })), /请求失败.*503/);
  await assert.rejects(get(async () => new Response("{")), /有效的 JSON/);
  await assert.rejects(get(async () => { throw new DOMException("", "TimeoutError"); }), /请求超时/);
});

function subscribe() {
  let source!: FakeSource;
  class FakeSource extends EventTarget {
    closed = false;
    constructor(readonly url: string) {
      super();
      source = this;
    }
    close() { this.closed = true; }
    emit(type: string, data: string, lastEventId = "") {
      this.dispatchEvent(new MessageEvent(type, { data, lastEventId }));
    }
  }
  const events: MvpEvent[] = [];
  const states: ConnectionState[] = [];
  const client = createHttpMvpClient({ EventSourceImpl: FakeSource as unknown as typeof EventSource });
  const unsubscribe = client.subscribe(event => events.push(event), state => states.push(state));
  return { source, events, states, unsubscribe };
}

const delta = { type: "chat.delta", turnId: "r", delta: "OK", timestamp: 1 } as const;

test("SSE handles named and generic events, reconnects, invalid data and cleanup", () => {
  const { source, events, states, unsubscribe } = subscribe();
  assert.equal(source.url, "/v1/events");
  source.dispatchEvent(new Event("open"));
  source.emit("message", "{", "0");
  source.emit("message", JSON.stringify({ ...delta, delta: false }), "0");
  source.emit("task.updated", JSON.stringify({ type: "task.updated", task: {}, timestamp: 1 }));
  const expected: MvpEvent[] = [
    delta,
    { type: "chat.settled", turnId: "r", message, timestamp: 2 },
    { type: "task.updated", task, timestamp: 3 },
    { type: "approval.requested", approval, timestamp: 4 },
    { type: "approval.resolved", approval: { ...approval, status: "approved" }, timestamp: 5 },
  ];
  expected.forEach((event, i) => source.emit(event.type, JSON.stringify(event), String(i)));
  source.dispatchEvent(new Event("error"));
  source.dispatchEvent(new Event("open"));
  source.emit("message", JSON.stringify(delta), "0");
  assert.deepEqual(events, expected);
  source.emit("message", JSON.stringify(delta));
  source.emit("message", JSON.stringify(delta));
  unsubscribe();
  assert.ok(source.closed);
  source.emit("message", JSON.stringify(delta));
  source.dispatchEvent(new Event("error"));
  assert.deepEqual(events, [...expected, delta, delta]);
  assert.deepEqual(states, ["connecting", "online", "offline", "online"]);
});

test("SSE rejects contradictory names, statuses and unsafe IDs before deduplication", () => {
  const { source, events, unsubscribe } = subscribe();
  source.emit("chat.settled", JSON.stringify(delta), "1");
  for (const value of [
    { type: "approval.requested", approval: { ...approval, status: "approved" } },
    { type: "approval.resolved", approval },
    { type: "task.updated", task: { ...task, taskId: "%2e." } },
    { type: "chat.delta", turnId: " ", delta: "text" },
  ]) source.emit("message", JSON.stringify({ ...value, timestamp: 2 }), "1");
  source.emit("message", JSON.stringify(delta), "1");
  const settled = { type: "chat.settled", turnId: "r", message, timestamp: 2 };
  source.emit("message", JSON.stringify(settled), "1");
  source.emit("message", JSON.stringify(settled), "1");
  assert.deepEqual(events, [delta, settled]);
  unsubscribe();
});

test("SSE remembers only the last 512 distinct events with IDs", () => {
  const { source, events, unsubscribe } = subscribe();
  const emit = (id: number) => source.emit("message", JSON.stringify(delta), String(id));
  for (let i = 0; i < 513; i++) emit(i);
  emit(1);
  assert.equal(events.length, 513);
  emit(0);
  assert.equal(events.length, 514);
  unsubscribe();
});

test("workspace receipt validation and explicit same-origin ACK", async () => {
  const attemptId = "a".repeat(32);
  const eventId = "wr1." + attemptId + ".1.1";
  const receipt = { type: "receipt.ready", eventId, attemptId, taskId: "t", sessionId: "s", phase: "done",
    outcome: "settled", timestamp: 1, report: "ok", artifactRefs: ["artifact://node/t/attempts/" + attemptId + "/x"],
    tokenUsage: { inputTokens: 0, outputTokens: null, cacheReadTokens: 2 } };
  let posts = 0;
  const client = createHttpMvpClient({ async fetchImpl(url, options) {
    if (options?.method === "POST") {
      assert.equal(url, "/v1/receipts/" + eventId + "/ack");
      posts++;
      return new Response(null, { status: 204 });
    }
    return Response.json({ ...workspace, receipts: [receipt] });
  } });
  await client.getWorkspace();
  receipt.artifactRefs = ["javascript:alert(1)"];
  await assert.rejects(client.getWorkspace());
  assert.equal(posts, 0);
  await client.ackReceipt(eventId);
  assert.equal(posts, 1);
});
