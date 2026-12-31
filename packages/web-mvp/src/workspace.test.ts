import assert from "node:assert/strict";
import test from "node:test";
import type { ChatResponse, MvpClient, WorkspaceSnapshot } from "./model.js";
import { createSimulatorClient } from "./simulator.js";
import { createWorkspace } from "./workspace.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

async function setup() {
  const client: MvpClient = createSimulatorClient();
  const streams: string[] = [];
  const notices: string[] = [];
  const workspace = createWorkspace(client, true, {
    render() {}, focusChat() {}, stream(text) { streams.push(text); }, notify(text) { notices.push(text); },
  });
  workspace.state.conn = "online";
  await workspace.refresh();
  return { ...workspace, client, streams, notices };
}

test("double submit is ignored and a lost POST response retries the same ID without spawning twice", async () => {
  const { client, send, state } = await setup();
  const original = client.sendChat;
  const calls: string[] = [];
  client.sendChat = async input => {
    calls.push(input.messageId);
    const result = await original(input);
    if (calls.length === 1) throw new Error("lost response");
    return result;
  };
  state.chatDraft = "写周报";
  const first = send();
  state.chatDraft = "写周报";
  await Promise.all([first, send()]);
  assert.equal(calls.length, 1);
  assert.equal(state.errorBanner, "lost response");
  assert.equal(state.snapshot.messages.length, 2);
  assert.equal(state.sending, false);
  await send();
  assert.equal(calls.length, 2);
  assert.equal(calls[1], calls[0]);
  assert.equal(state.snapshot.messages.length, 4);
  assert.equal(state.snapshot.tasks.length, 4);
  assert.equal(state.errorBanner, null);
  state.chatDraft = "写周报";
  await send();
  assert.equal(calls.length, 3);
  assert.notEqual(calls[2], calls[0]);
});

test("failed sends restore the original text without overwriting a newer draft", async () => {
  const { client, send, state } = await setup();
  const post = deferred<ChatResponse>();
  client.sendChat = () => post.promise;
  state.chatDraft = "first";
  const sending = send();
  state.chatDraft = "second";
  post.reject(new Error("offline"));
  await sending;
  assert.equal(state.chatDraft, "second");
  await send();
  assert.equal(state.chatDraft, "second");
  assert.equal(state.snapshot.messages.length, 2);
});

test("snapshot load preserves an overlapping send and replays only unsettled streams", async () => {
  const { client, send, state, receive, refresh, streams } = await setup();
  const stale = await client.getWorkspace();
  const get = deferred<WorkspaceSnapshot>();
  client.getWorkspace = () => get.promise;
  const loading = refresh();
  state.chatDraft = "hello";
  await send();
  const delta = { type: "chat.delta", turnId: "a", timestamp: 1, delta: "<one>" } as const;
  const message = { messageId: "reply", role: "router", text: "final", createdAt: 2 } as const;
  const settled = { type: "chat.settled", turnId: "a", timestamp: 2, message } as const;
  receive(delta);
  receive({ ...delta, turnId: "b", delta: "two" });
  receive(settled);
  get.resolve(stale);
  await loading;
  assert.deepEqual(streams, ["<one>", "<one>\ntwo"]);
  assert.deepEqual(state.snapshot.messages.slice(2).map(m => m.text), ["hello", "final"]);
  receive(delta);
  receive({ ...settled, message: { ...message, messageId: "duplicate" } });
  assert.equal(state.streamingText, "two");
  receive({ ...settled, turnId: "b", message: { ...message, messageId: "reply2" } });
  assert.equal(state.streamingText, "");
  assert.equal(state.snapshot.messages.length, 5);
});

test("older task and request events cannot reopen a stopped task or its approval", async () => {
  const { state, reasons, receive, client, act } = await setup();
  const old = state.snapshot.tasks[0]!;
  const item = state.snapshot.approvals[0]!;
  reasons.set(item.approvalId, "stale");
  state.reassignTaskId = old.taskId;
  state.reassignNote = "stale";
  state.reassignEngine = "pi";
  const timestamp = old.updatedAt + 1;
  receive({ type: "task.updated", task: { ...old, status: "cancelled", updatedAt: timestamp }, timestamp });
  receive({ type: "task.updated", task: old, timestamp: old.updatedAt });
  const calls: string[] = [];
  client.stopTask = client.reassignTask = client.decideApproval = async id => { calls.push(id); };
  await act("approve", item.approvalId);
  await act("stop", old.taskId);
  await act("submitReassign", old.taskId);
  receive({ type: "approval.resolved", approval: { ...item, status: "rejected" }, timestamp });
  receive({ type: "approval.requested", approval: item, timestamp: item.createdAt });
  await act("reject", item.approvalId);
  assert.equal(state.snapshot.approvals[0]?.status, "rejected");
  assert.equal(state.snapshot.tasks[0]?.status, "cancelled");
  assert.deepEqual(calls, []);
  assert.equal(reasons.size, 0);
  assert.equal(state.reassignTaskId, null);
  assert.equal(state.reassignNote, "");
  assert.equal(state.reassignEngine, "");
});

test("inline actions retain failed drafts, reset on success and reject repeat clicks before SSE", async () => {
  const { state, reasons, act, client, notices } = await setup();
  state.steerTaskId = "t-102";
  state.steerMode = "followup";
  state.steerDraft = "next";
  const steer = client.steerTask;
  client.steerTask = async () => { throw new Error("failed steer"); };
  await act("submitSteer", "t-102");
  assert.equal(state.busy, false);
  assert.equal(state.errorBanner, "failed steer");
  assert.equal(state.steerDraft, "next");
  client.steerTask = steer;
  await act("submitSteer", "t-102");
  assert.equal(state.steerDraft, "");
  assert.equal(state.steerMode, "steer");
  state.reassignTaskId = "t-102";
  state.reassignNote = "note";
  state.reassignEngine = "pi";
  await act("submitReassign", "t-102");
  assert.equal(state.reassignTaskId, null);
  assert.equal(state.reassignEngine, "");
  assert.equal(state.reassignNote, "");
  const decisions: unknown[] = [];
  client.decideApproval = async (id, input) => { decisions.push([id, input]); };
  reasons.set("ap-101", " wait ");
  await Promise.all([act("reject", "ap-101"), act("approve", "ap-101")]);
  await act("approve", "ap-101");
  assert.deepEqual(decisions, [["ap-101", { decision: "reject", reason: "wait" }]]);
  assert.equal(reasons.size, 0);
  await act("stop", "t-102");
  await act("stop", "t-102");
  assert.equal(state.errorBanner, null);
  assert.deepEqual(notices, ["指令已发送", "已重派", "已拒绝", "已停止"]);
});

test("reconnect removes stale drafts and blocks decisions until the snapshot is ready", async () => {
  const { state, client, reasons, refresh, act, notices } = await setup();
  state.steerTaskId = "t-102";
  state.steerDraft = "old";
  reasons.set("ap-101", "stale");
  await client.stopTask("t-102");
  await client.stopTask("t-101");
  const loading = refresh();
  await act("approve", "ap-101");
  await loading;
  assert.equal(state.steerTaskId, null);
  assert.equal(state.steerDraft, "");
  assert.equal(state.errorBanner, null);
  assert.equal(reasons.size, 0);
  assert.deepEqual(notices, []);
});

test("a reconnect snapshot taken before successful POSTs cannot undo a decision or stop", async () => {
  const { client, state, refresh, act, notices } = await setup();
  const stale = await client.getWorkspace();
  const get = deferred<WorkspaceSnapshot>();
  client.getWorkspace = () => get.promise;
  await act("approve", "ap-101");
  const stop = act("stop", "t-102");
  const loading = refresh();
  await stop;
  get.resolve(stale);
  await loading;
  assert.equal(state.snapshot.approvals[0]?.status, "approved");
  assert.equal(state.snapshot.tasks[1]?.status, "cancelled");
  await act("reject", "ap-101");
  await act("stop", "t-102");
  assert.equal(state.errorBanner, null);
  assert.deepEqual(notices, ["已批准本次操作", "已停止"]);
});

test("SSE, reconnect and delayed snapshot cannot duplicate or ACK reports", async () => {
  const { state, receive, refresh, act, client } = await setup();
  const report = state.snapshot.receipts![0]!;
  let calls = 0;
  client.ackReceipt = async () => { calls++; };
  receive(report);
  await refresh();
  assert.equal(state.snapshot.receipts?.length, 1);
  assert.equal(calls, 0);
  await act("ackReceipt", report.eventId);
  receive(report);
  await refresh();
  assert.equal(calls, 1);
  assert.equal(state.snapshot.receipts?.length, 0);
});
