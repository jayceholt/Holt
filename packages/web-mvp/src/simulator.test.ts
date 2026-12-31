import assert from "node:assert/strict";
import test from "node:test";
import type { MvpEvent } from "./model.js";
import { createSimulatorClient } from "./simulator.js";

function setup() {
  let time = 100_000;
  const client = createSimulatorClient({ now: () => time++ });
  const events: MvpEvent[] = [];
  const unsubscribe = client.subscribe(event => events.push(event), state => assert.equal(state, "online"));
  const types = () => events.map(event => event.type);
  const task = async (id: string) => {
    const card = (await client.getWorkspace()).tasks.find(t => t.taskId === id);
    assert.ok(card);
    return card;
  };
  return { client, events, unsubscribe, types, task };
}

test("seed shows Holt, three triage states, review evidence and one pending approval", async () => {
  const { client } = setup();
  const { messages, tasks, approvals } = await client.getWorkspace();
  assert.deepEqual(messages.map(m => m.role), ["router", "router"]);
  assert.match(messages[0]!.text, /Holt/);
  assert.deepEqual(tasks.map(t => [t.taskId, t.engine, t.status]), [
    ["t-101", "codex", "waiting_approval"],
    ["t-102", "agy", "running"],
    ["t-103", "pi", "waiting_review"],
  ]);
  assert.equal(tasks[1]!.timeline.length, 2);
  assert.deepEqual(tasks[2]!.evidence.map(e => e.label), ["weekly-report.md", "PR #12"]);
  assert.deepEqual(approvals.map(a => [a.approvalId, a.taskId, a.status, a.riskLevel]),
    [["ap-101", "t-101", "pending", "L2_EXTERNAL_WRITE"]]);
});

test("questions stream a reply and duplicate IDs replay the original response without events", async () => {
  const { client, types } = setup();
  await assert.rejects(client.sendChat({ messageId: "a", text: " " }), /不能为空/);
  const reply = await client.sendChat({ messageId: "a", text: "怎么审批？" });
  assert.equal(reply.action, "quick_reply");
  assert.ok(reply.replyText);
  assert.deepEqual(await client.sendChat({ messageId: "a", text: "帮我部署" }), reply);
  assert.deepEqual(types(), ["chat.delta", "chat.settled"]);
  const snapshot = await client.getWorkspace();
  assert.equal(snapshot.tasks.length, 3);
  assert.equal(snapshot.messages.length, 4);
  assert.equal(snapshot.messages.at(-1)?.text, reply.replyText);
});

test("action verbs override question marks and retries never spawn twice", async () => {
  const { client, task, types } = setup();
  for (const [text, engine] of [["帮我重构接口？", "codex"], ["巡检网页", "agy"], ["写周报", "pi"]] as const) {
    const input = { messageId: engine, text };
    const response = await client.sendChat(input);
    assert.equal(response.action, "spawn_task");
    assert.ok(response.taskId);
    const card = await task(response.taskId);
    assert.equal(card.engine, engine);
    assert.equal(card.status, "running");
    assert.equal((await client.getWorkspace()).messages.at(-1)?.spawnedTaskId, card.taskId);
    response.taskId = "mutated";
    assert.equal((await client.sendChat(input)).taskId, card.taskId);
  }
  assert.deepEqual(types(), Array(3).fill(["task.updated", "chat.settled"]).flat());
  assert.equal((await client.getWorkspace()).tasks.length, 6);
});

test("steer and followup stay on the running task", async () => {
  const { client, task, types } = setup();
  const before = await client.getWorkspace();
  await client.steerTask("t-102", { mode: "steer", text: "先看日志" });
  await client.steerTask("t-102", { mode: "followup", text: "整理异常" });
  const card = await task("t-102");
  assert.deepEqual(card.timeline.slice(-2).map(t => t.text), ["[立刻改向] 先看日志", "[排下一步] 整理异常"]);
  assert.equal(card.summary, card.timeline.at(-1)?.text);
  assert.ok(card.updatedAt > before.tasks[1]!.updatedAt);
  assert.deepEqual((await client.getWorkspace()).messages, before.messages);
  await assert.rejects(client.steerTask("t-101", { mode: "steer", text: "继续" }), /running/);
  await assert.rejects(client.steerTask("t-102", { mode: "followup", text: " " }), /不能为空/);
  await assert.rejects(client.steerTask("missing", { mode: "steer", text: "继续" }), /不存在/);
  assert.deepEqual(types(), ["task.updated", "task.updated"]);
});

test("approval submits evidence for review and cannot be decided twice", async () => {
  const { client, types, task } = setup();
  await client.decideApproval("ap-101", { decision: "approve" });
  const card = await task("t-101");
  assert.equal(card.status, "waiting_review");
  assert.ok(card.evidence[0]?.href);
  const { approvals } = await client.getWorkspace();
  assert.equal(approvals[0]?.status, "approved");
  assert.equal(approvals[0]?.decidedAt, card.updatedAt);
  await assert.rejects(client.decideApproval("ap-101", { decision: "reject" }), /已处理/);
  assert.deepEqual(types(), ["approval.resolved", "task.updated", "chat.settled"]);
});

test("rejection returns the reason to the worker and a retry requires fresh approval", async () => {
  const { client, types, task } = setup();
  await client.decideApproval("ap-101", { decision: "reject", reason: "先补测试" });
  const card = await task("t-101");
  assert.equal(card.status, "running");
  assert.match(card.timeline.at(-1)!.text, /先补测试/);
  assert.deepEqual(types(), ["approval.resolved", "task.updated"]);
  await client.advanceTask("t-101");
  assert.deepEqual((await client.getWorkspace()).approvals.map(a => a.status), ["rejected", "pending"]);
});

test("stop cancels running and blocked work and resolves pending approval", async () => {
  const { client, task, types } = setup();
  for (const id of ["t-102", "t-101"]) {
    await client.stopTask(id);
    assert.equal((await task(id)).status, "cancelled");
  }
  const [item] = (await client.getWorkspace()).approvals;
  assert.equal(item?.status, "rejected");
  assert.equal(item?.reason, "任务已停止");
  assert.deepEqual(types(), ["task.updated", "approval.resolved", "task.updated"]);
});

test("reassignment clears approval, records note and announces engine change", async () => {
  const { client, task, types } = setup();
  await client.reassignTask("t-101", { engine: "pi", note: "重新评估" });
  const card = await task("t-101");
  assert.equal(card.engine, "pi");
  assert.equal(card.status, "running");
  assert.match(card.timeline.at(-1)!.text, /codex.*pi.*重新评估/);
  assert.equal((await client.getWorkspace()).approvals[0]?.status, "rejected");
  assert.deepEqual(types(), ["approval.resolved", "task.updated", "chat.settled"]);
  await client.reassignTask("t-101", {});
  assert.notEqual((await task("t-101")).engine, "pi");
});

test("archive accepts review and refuses running tasks", async () => {
  const { client, task, types } = setup();
  await assert.rejects(client.archiveTask("t-102"), /running/);
  await client.archiveTask("t-103");
  const card = await task("t-103");
  assert.equal(card.status, "done");
  assert.equal(card.archived, true);
  assert.deepEqual(types(), ["task.updated"]);
});

test("advance gates sensitive and external writes, but completes ordinary tasks", async () => {
  const { client, task, events, types } = setup();
  for (const [text, level] of [["删除生产日志", "L3_HIGH_SENSITIVE"], ["发布周报", "L2_EXTERNAL_WRITE"]] as const) {
    const { taskId } = await client.sendChat({ messageId: text, text });
    assert.ok(taskId);
    await client.advanceTask(taskId);
    assert.equal((await task(taskId)).status, "waiting_approval");
    const request = events.at(-2);
    assert.ok(request?.type === "approval.requested");
    assert.equal(request.approval.riskLevel, level);
    assert.equal(request.approval.taskId, taskId);
    await assert.rejects(client.advanceTask(taskId), /running/);
  }
  await client.advanceTask("t-102");
  const card = await task("t-102");
  assert.equal(card.status, "waiting_review");
  assert.ok(card.evidence.length);
  assert.deepEqual(types().slice(-2), ["task.updated", "chat.settled"]);
});

test("initial data, snapshots and subscriber events are isolated; reset clears retries", async () => {
  const { client, events, unsubscribe } = setup();
  const initial = await client.getWorkspace();
  const other = createSimulatorClient({ initial });
  initial.tasks.length = 0;
  assert.equal((await other.getWorkspace()).tasks.length, 3);
  let online = false;
  client.subscribe(event => {
    if (event.type === "task.updated") event.task.timeline.length = 0;
  }, state => { online = state === "online"; });
  assert.ok(online);
  await client.stopTask("t-102");
  const event = events[0];
  assert.ok(event?.type === "task.updated");
  assert.equal(event.task.timeline.length, 3);
  event.task.timeline.length = 0;
  assert.equal((await client.getWorkspace()).tasks[1]?.timeline.length, 3);
  unsubscribe();
  await client.sendChat({ messageId: "retry", text: "写周报" });
  await client.reset();
  const fresh = await client.getWorkspace();
  assert.equal(fresh.tasks[1]?.status, "running");
  assert.equal(fresh.messages.length, 2);
  assert.equal((await client.sendChat({ messageId: "retry", text: "你好" })).action, "quick_reply");
  assert.equal(events.length, 1);
});

test("archived cancellations cannot restart, mutate or be archived twice", async () => {
  const { client, events } = setup();
  await client.stopTask("t-101");
  await client.archiveTask("t-101");
  const before = await client.getWorkspace();
  const count = events.length;
  await assert.rejects(client.reassignTask("t-101", {}), /已归档/);
  await assert.rejects(client.archiveTask("t-101"), /已归档/);
  await assert.rejects(client.decideApproval("ap-101", { decision: "approve" }), /已处理/);
  assert.deepEqual(await client.getWorkspace(), before);
  assert.equal(events.length, count);
});

test("a historical approval does not authorize a fresh operation on the same task", async () => {
  const initial = await createSimulatorClient().getWorkspace();
  initial.approvals[0]!.status = "approved";
  initial.tasks[0]!.status = "running";
  const client = createSimulatorClient({ initial });
  await client.advanceTask("t-101");
  const snapshot = await client.getWorkspace();
  assert.equal(snapshot.tasks[0]!.status, "waiting_approval");
  assert.deepEqual(snapshot.approvals.map(a => a.status), ["approved", "pending"]);
});

test("seeded and empty message IDs cannot introduce duplicate messages", async () => {
  const { client, events } = setup();
  for (const messageId of ["m-1", " "]) await assert.rejects(client.sendChat({ messageId, text: "你好" }), /标识符/);
  assert.equal(events.length, 0);
  assert.equal((await client.getWorkspace()).messages.length, 2);
});

test("simulator keeps the report until explicit acknowledgement", async () => {
  const client = createSimulatorClient();
  const id = (await client.getWorkspace()).receipts![0]!.eventId;
  assert.equal((await client.getWorkspace()).receipts?.length, 1);
  await client.ackReceipt(id);
  assert.deepEqual((await client.getWorkspace()).receipts, []);
});
