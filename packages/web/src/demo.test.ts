import assert from "node:assert/strict";
import { test } from "node:test";
import {
  canTransitionTaskStatus,
  parseArtifactUri,
  validateCreateSessionRequest,
  validateInboundEnvelope,
  validateSubmitApprovalRequest,
  validateTaskDispatch,
  type ControlPlaneEvent,
  type SubmitApprovalRequest,
} from "@holt/contracts";
import { createDemoClient } from "./demo.js";
import type { Client, SendInput, Workspace } from "./model.js";

function message(text: string, overrides: Partial<SendInput> = {}): SendInput {
  return {
    conversationKey: "web-demo", messageId: crypto.randomUUID(), senderId: "tester",
    receivedAt: Date.now(), attachments: [], intent: "auto", text, ...overrides,
  };
}

function decision(approvalId: string, action: SubmitApprovalRequest["decision"], branch?: string): SubmitApprovalRequest {
  return {
    approvalId, decision: action, decidedBy: "tester", decidedAt: Date.now(),
    ...(branch ? { editedArgs: { branch } } : {}),
  };
}

async function lookup(client: Client, id: string) {
  const task = (await client.read()).tasks.find(row => row.taskId === id);
  assert.ok(task, "expected task " + id);
  return task;
}

async function start(client: Client, input: SendInput) {
  const { sessionId } = await client.send(input);
  const task = (await client.read()).tasks.find(row => row.sessionId === sessionId && row.goal === input.text);
  assert.ok(task);
  assert.equal(task.status, "running");
  assert.ok(validateTaskDispatch(task).ok);
  return task;
}

test("demo keeps chat separate, honors explicit engine choice and rejects unavailable targets", async () => {
  const client = createDemoClient(() => {});
  const { tasks } = await client.read();
  await client.send(message("请整理周报", { intent: "chat" }));
  await client.send(message("哪些设备在线？"));
  assert.deepEqual((await client.read()).tasks, tasks);

  const check = await start(client, message("检查云服务器的磁盘空间和服务状态，只读检查，给我一份报告。"));
  assert.equal(check.kind, "inspect");
  assert.equal(check.nodeId, "cloud");
  const forced = await start(client, message("周报", { intent: "task", preferredNodeId: "cloud", preferredEngine: "agy" }));
  assert.equal(forced.engine, "agy");
  assert.equal(forced.nodeId, "cloud");
  const before = await client.read();
  await assert.rejects(client.send(message("帮我看代码", { preferredNodeId: "desk" })));
  await assert.rejects(client.send(message("帮我看代码", { preferredNodeId: "cloud", preferredEngine: "codex" })));
  assert.deepEqual(await client.read(), before);
});

test("demo isolates steering by session and task, emits valid request bodies and deduplicates sends", async () => {
  const requests: { path: string; body: unknown }[] = [];
  const client = createDemoClient((method, path, body) => {
    if (method === "POST") requests.push({ path, body });
  });
  const attachment = await client.upload(new File(["not uploaded"], "details.txt"));
  assert.equal(attachment.name, "details.txt");
  assert.match(attachment.uri, /^demo:\/\//);
  const original = message("帮我审查代码并推送新分支", { attachments: [attachment] });
  const first = await start(client, original);
  const { taskId, sessionId } = first;
  const before = await client.read();
  assert.equal((await client.send(original)).sessionId, sessionId);
  assert.deepEqual(await client.read(), before);
  const second = await start(client, message("帮我整理周报", { sessionId }));
  await assert.rejects(client.send(message("改成另一份报告", { sessionId: "s-103", taskId })));
  const result = await client.send(message("只检查，不要推送", { sessionId, taskId }));
  assert.equal(result.routeDecision.action, "steer_worker");
  assert.equal(result.routeDecision.activeTaskId, taskId);
  assert.deepEqual(await lookup(client, second.taskId), second);
  await client.advance!(taskId);
  const done = await lookup(client, taskId);
  assert.equal(done.status, "done");
  assert.ok(!(await client.read()).approvals.some(a => a.taskId === taskId));
  const uri = done.artifactRefs[0]!;
  assert.equal(parseArtifactUri(uri).taskId, taskId);
  assert.match((await client.artifact(uri)).text, /只检查，不要推送/);
  await assert.rejects(client.send(message("再加一条", { sessionId, taskId })));

  const opens = requests.filter(r => r.path === "/v1/sessions");
  assert.equal(opens.length, 1);
  assert.ok(validateCreateSessionRequest(opens[0]!.body).ok);
  const sends = requests.filter(r => r.path.startsWith("/v1/messages"));
  assert.equal(sends.length, 3);
  for (const { body } of sends) assert.ok(validateInboundEnvelope(body).ok);
  const last = validateInboundEnvelope(sends.at(-1)!.body);
  assert.ok(last.ok);
  assert.equal(last.value.anchor.explicitCommand, "steer");
  assert.equal(last.value.anchor.explicitTaskId, taskId);
});

test("demo gates external writes, exposes local results and accepts an edited branch exactly once", async () => {
  const events: ControlPlaneEvent[] = [];
  const decisions: unknown[] = [];
  const client = createDemoClient((method, path, request) => {
    if (method === "POST" && path.endsWith("/decision")) decisions.push(request);
  });
  const off = client.subscribe(e => events.push(e), () => {});
  const { taskId } = await start(client, message("帮我修复代码，推送到远端"));
  await client.advance!(taskId);
  const waiting = await lookup(client, taskId);
  assert.equal(waiting.status, "waiting_approval");
  assert.ok((await client.artifact(waiting.artifactRefs[0]!)).text);
  const gate = (await client.read()).approvals.find(a => a.taskId === taskId)!;
  assert.equal(gate.riskLevel, "L2_EXTERNAL_WRITE");
  await assert.rejects(client.advance!(taskId));
  await assert.rejects(client.decide(decision(gate.approvalId, "edit_args", "main")));
  assert.deepEqual(await lookup(client, taskId), waiting);
  const change = decision(gate.approvalId, "edit_args", "fix/login");
  await client.decide(change);
  await assert.rejects(client.decide(change));
  assert.deepEqual(decisions, [change]);
  assert.ok(validateSubmitApprovalRequest(decisions[0]).ok);
  assert.equal((await client.read()).approvals.find(a => a.taskId === taskId)?.branch, "fix/login");
  assert.equal((await lookup(client, taskId)).status, "done");
  const states = events.filter(e => e.type === "task.updated").map(e => e.status);
  assert.deepEqual(states, ["queued", "running", "waiting_approval", "running", "done"]);
  states.slice(1).forEach((status, i) => assert.ok(canTransitionTaskStatus(states[i]!, status)));
  assert.equal(events.filter(e => e.type === "approval.requested").length, 1);
  assert.equal(events.filter(e => e.type === "approval.resolved").length, 1);
  off();
  const count = events.length;
  await client.cancel("t-102");
  assert.equal(events.length, count);
});

test("demo approval rejection preserves local files, cancellation withdraws approval, and expired requests cannot run", async () => {
  const client = createDemoClient(() => {});
  const seed = await client.read();
  const uri = (await lookup(client, "t-104")).artifactRefs[0]!;
  const local = await client.artifact(uri);
  await client.decide(decision("ap-104", "reject"));
  assert.equal((await lookup(client, "t-104")).status, "done");
  assert.deepEqual(await client.artifact(uri), local);
  await assert.rejects(client.cancel("t-104"));

  const cancelled = createDemoClient(() => {}, seed);
  await cancelled.cancel("t-104");
  assert.equal((await lookup(cancelled, "t-104")).status, "cancelled");
  assert.equal((await cancelled.read()).approvals.find(a => a.approvalId === "ap-104")?.withdrawn, true);
  await assert.rejects(cancelled.decide(decision("ap-104", "approve")));
  seed.approvals.find(a => a.approvalId === "ap-104")!.expiresAt = 1;
  const expired = createDemoClient(() => {}, seed);
  await assert.rejects(expired.decide(decision("ap-104", "approve")));
  assert.equal((await lookup(expired, "t-104")).status, "waiting_approval");
});

test("demo snapshots survive JSON round trips without sharing mutable state, and retries leave failures intact", async () => {
  const client = createDemoClient(() => {});
  const job = await start(client, message("在本地运行测试，模拟失败"));
  await client.advance!(job.taskId);
  const failure = await lookup(client, job.taskId);
  assert.equal(failure.status, "failed");
  await assert.rejects(client.advance!(job.taskId));
  const retry = await start(client, message("重新运行测试", { intent: "task", sessionId: job.sessionId }));
  assert.notEqual(retry.taskId, job.taskId);
  const snapshot: Workspace = JSON.parse(JSON.stringify(await client.read()));
  const restored = createDemoClient(() => {}, snapshot);
  snapshot.tasks.length = 0;
  await restored.advance!(retry.taskId);
  const done = await lookup(restored, retry.taskId);
  assert.equal(done.status, "done");
  assert.deepEqual(await lookup(restored, job.taskId), failure);
  assert.equal((await lookup(client, retry.taskId)).status, "running");
  const again = createDemoClient(() => {}, JSON.parse(JSON.stringify(await restored.read())));
  assert.ok((await again.artifact(done.artifactRefs[0]!)).text);
  await assert.rejects(again.artifact("artifact://mac/unknown/ghost.md"));
  await assert.rejects(again.artifact("__proto__"));
});
