import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { ControlPlaneEvent, SendMessageResponse } from "@holt/contracts";
import { createHttpClient, isWorkspace } from "./http.js";
import type { Connection, SendInput, Workspace } from "./model.js";

const workspace: Workspace = {
  sessions: [{ sessionId: "s1", channel: "web_client", title: "周报", messages: [
    { role: "user", text: "写周报", timestamp: 1 },
  ] }],
  tasks: [{
    taskId: "t1", sessionId: "s1", nodeId: "mac", engine: "pi", status: "waiting_approval",
    goal: "写周报", createdAt: 1, updatedAt: 2, workspaceRef: "work", constraints: [],
    memoryHints: [], artifactRefs: ["artifact://mac/t1/周报.md"], timeline: [{ at: 2, text: "已整理" }],
  }],
  nodes: [{ nodeId: "mac", label: "Mac mini", status: "online", os: "macos", engines: ["pi"],
    tags: [], lastHeartbeatAt: 2 }],
  approvals: [{ type: "approval.requested", approvalId: "a1", taskId: "t1", sessionId: "s1",
    nodeId: "mac", riskLevel: "L2_EXTERNAL_WRITE", actionSummary: "推送周报", timestamp: 3 }],
};
const input: SendInput = {
  text: "写周报", messageId: "m1", conversationKey: "web-1", senderId: "user",
  receivedAt: 1, attachments: [], intent: "task", preferredNodeId: "mac", preferredEngine: "pi",
};
const ack: SendMessageResponse = {
  sessionId: "s1", turnId: "turn1", accepted: true,
  routeDecision: { mode: "fast_table", action: "resume_session", targetNodeId: "mac",
    engine: "pi", reason: "会话已匹配" },
};

function mockApi(t: TestContext, handler: (path: string, init: RequestInit) => Response) {
  const requests: { path: string; init: RequestInit }[] = [];
  const logs: unknown[][] = [];
  t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
    requests.push({ path, init });
    return handler(path, init);
  });
  return { requests, logs, client: createHttpClient((...entry) => logs.push(entry)) };
}

test("workspace validation checks embedded messages, ownership of results and approval decisions", () => {
  assert.equal(isWorkspace(workspace), true);
  for (const patch of [
    { sessions: [{ ...workspace.sessions[0], messages: [{ role: "user", text: 3, timestamp: 2 }] }] },
    { tasks: [{ ...workspace.tasks[0], artifactRefs: ["artifact://mac/another/file"] }] },
    { tasks: [{ ...workspace.tasks[0], timeline: [{ at: 1, text: null }] }] },
    { approvals: [{ ...workspace.approvals[0], decision: "maybe" }] },
    { nodes: [{ ...workspace.nodes[0], engines: ["missing"] }] },
    { artifacts: { result: { text: "incorrect" } } },
  ]) assert.equal(isWorkspace({ ...workspace, ...patch }), false);
});

test("workspace reads all pages, encodes cursor values and keeps all endpoints same-origin", async t => {
  const pages: Record<string, unknown> = {
    "/v1/sessions?include=messages": { items: [], nextCursor: "a/&b" },
    "/v1/sessions?include=messages&cursor=a%2F%26b": { items: workspace.sessions, nextCursor: null },
    "/v1/tasks?include=timeline": { items: [], nextCursor: "2" },
    "/v1/tasks?include=timeline&cursor=2": { items: workspace.tasks },
    "/v1/nodes": workspace.nodes,
    "/v1/approvals": workspace.approvals,
  };
  const { requests, client } = mockApi(t, path => Response.json(pages[path]));
  assert.deepEqual(await client.read(), workspace);
  assert.deepEqual(requests.map(r => r.path).sort(), Object.keys(pages).sort());
  for (const { init } of requests) {
    assert.equal(init.method, "GET");
    assert.equal(init.mode, "same-origin");
    assert.equal(init.credentials, "same-origin");
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    assert.ok(init.signal instanceof AbortSignal);
  }
});

test("pagination stops on a repeated cursor instead of looping forever", async t => {
  const { requests, client } = mockApi(t, path =>
    Response.json(path.includes("/sessions") ? { items: [], nextCursor: "same" } :
      path.includes("/tasks") ? { items: [] } : []));
  await assert.rejects(client.read(), /接口约定/);
  assert.equal(requests.filter(r => r.path.includes("/sessions")).length, 2);
});

test("retrying the first message preserves the created session and the same message ID", async t => {
  let failed = false;
  const { requests, client, logs } = mockApi(t, path => {
    if (path === "/v1/sessions") {
      return Response.json({ sessionId: "s1", nodeId: "mac", engine: "pi", createdAt: 1 });
    }
    if (failed) return Response.json(ack);
    failed = true;
    return new Response("sensitive upstream information", { status: 503 });
  });
  await assert.rejects(client.send(input), /503/);
  assert.deepEqual(await client.send(input), ack);
  const post = "/v1/messages?intent=task&preferredNodeId=mac";
  assert.deepEqual(requests.map(r => r.path), ["/v1/sessions", post, post]);
  const body = JSON.parse(String(requests[1]?.init.body));
  assert.equal(body.messageId, input.messageId);
  assert.equal(body.conversationKey, input.conversationKey);
  assert.equal(body.anchor.clientSessionId, "s1");
  assert.equal(requests[1]?.init.body, requests[2]?.init.body);
  assert.doesNotMatch(JSON.stringify(logs), /写周报|sensitive upstream information/);
});

test("steering requires an existing session and never redirects a request to a preferred node", async t => {
  const { requests, client } = mockApi(t, () => Response.json({
    ...ack, routeDecision: { ...ack.routeDecision, action: "steer_worker", activeTaskId: "t1" },
  }));
  await assert.rejects(client.send({ ...input, taskId: "t1" }), /指定会话/);
  await client.send({ ...input, sessionId: "s1", taskId: "t1" });
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.path, "/v1/messages");
  const body = JSON.parse(String(requests[0]?.init.body));
  assert.equal(body.anchor.explicitCommand, "steer");
  assert.equal(body.anchor.explicitTaskId, "t1");
  assert.equal(body.anchor.clientSessionId, "s1");
});

test("send rejects an unrelated turn, negative receipt or malformed server response", async t => {
  let response: unknown;
  const { client } = mockApi(t, () => Response.json(response));
  for (response of [{ ...ack, sessionId: "other" }, { ...ack, accepted: false },
                    { ...ack, routeDecision: {} }, { ...ack, reply: { summary: "bad" } }]) {
    await assert.rejects(client.send({ ...input, sessionId: "s1" }), /接口约定/);
  }
});

test("approval parameters and cancellation are sent once; conflicts and invalid paths are explicit", async t => {
  const { requests, client } = mockApi(t, path => path.endsWith("decision") ?
    new Response(null, { status: 204 }) : new Response(null, { status: 409 }));
  const decision = { approvalId: "a b", decision: "edit_args" as const, editedArgs: { branch: "fix/one" },
    decidedBy: "user", decidedAt: 10 };
  await client.decide(decision);
  await assert.rejects(client.cancel("t1"), /刷新/);
  await assert.rejects(client.cancel(".."), /接口约定/);
  assert.deepEqual(requests.map(r => r.path), ["/v1/approvals/a%20b/decision", "/v1/tasks/t1/cancel"]);
  assert.deepEqual(JSON.parse(String(requests[0]?.init.body)), decision);
  assert.deepEqual(JSON.parse(String(requests[1]?.init.body)), { taskId: "t1" });
});

test("file uploads use the browser multipart boundary; artifact reads use an encoded logical URI", async t => {
  const ref = { kind: "file", uri: "upload://f1", name: "notes.txt" };
  const { requests, client } = mockApi(t, path => path.endsWith("attachments") ?
    Response.json(ref) : Response.json({ name: "周报.md", text: "完成" }));
  const file = new File(["notes"], ref.name, { type: "text/plain" });
  assert.deepEqual(await client.upload(file), ref);
  const init = requests[0]!.init;
  assert.ok(init.body instanceof FormData);
  assert.equal((init.body.get("file") as File).name, file.name);
  assert.equal(new Headers(init.headers).has("Content-Type"), false);
  const uri = "artifact://mac/t1/周报.md";
  assert.equal((await client.artifact(uri)).text, "完成");
  assert.equal(requests[1]?.path, "/v1/artifacts?uri=" + encodeURIComponent(uri));
  await assert.rejects(client.artifact("artifact://mac/t1/../private"), /接口约定/);
  assert.equal(requests.length, 2);
});

test("a non-JSON success body is not treated as an accepted command", async t => {
  const { client } = mockApi(t, () => new Response("<html>Login</html>"));
  await assert.rejects(client.cancel("t1"), /无法解析/);
});

test("SSE handles typed and default events, bad JSON, replay, reconnect and teardown", t => {
  let stream: FakeSource;
  class FakeSource extends EventTarget {
    closed = false;
    onopen?: () => void;
    onerror?: () => void;
    constructor(url: string) {
      super();
      assert.equal(url, "/v1/events");
      stream = this;
    }
    close() { this.closed = true; }
    push(type: string, data: unknown, lastEventId: string) {
      this.dispatchEvent(new MessageEvent(type, {
        data: typeof data === "string" ? data : JSON.stringify(data), lastEventId,
      }));
    }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, "EventSource");
  Object.defineProperty(globalThis, "EventSource", { value: FakeSource, configurable: true });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "EventSource", original);
    else Reflect.deleteProperty(globalThis, "EventSource");
  });
  const events: ControlPlaneEvent[] = [], connections: Connection[] = [];
  const stop = createHttpClient(() => {}).subscribe(e => events.push(e), c => connections.push(c));
  const delta = { type: "session.delta", delta: "文本", sessionId: "s1", turnId: "turn1", timestamp: 3 };
  stream!.onopen?.();
  stream!.push("message", "{", "1");
  stream!.push("session.delta", { ...delta, delta: null }, "1");
  stream!.push("session.delta", delta, "1");
  stream!.onerror?.();
  stream!.onopen?.();
  stream!.push("session.delta", delta, "1");
  stream!.push("message", workspace.approvals[0], "2");
  stop();
  assert.deepEqual(events, [delta, workspace.approvals[0]]);
  assert.deepEqual(connections, ["connecting", "online", "offline", "online"]);
  assert.equal(stream!.closed, true);
});
