import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { initDataDir } from "@holt/bootstrap";
import type { AssembledContext, ContextBuildRequest, SteerMsg, TaskRecord } from "@holt/contracts";
import type { UnifiedPromptMessage } from "@holt/ingress-adapter";
import { HoltStateStore } from "@holt/state-store";
import { PromptCategoryHandler, RouteResolver, RouterDispatchError, RouterOrchestrator, type ActiveTask,
  type PromptCategoryHandlerOptions, type PromptRouteOutcome, type RouterIntentDecision,
  type RouterIntentLlmInput } from "./index.js";

const input = "  ÉCOLE 中文 École 42 one TWO three four five six!  ";
const message: UnifiedPromptMessage = {
  category: "prompt", source: "web_prompt", correlationId: "corr", receivedAt: 1,
  envelope: { messageId: "msg", channel: "web_client", senderId: "user", conversationKey: "dm",
    text: input, attachments: [{ kind: "file", uri: "holt://local/t/a.txt" }], anchor: { clientSessionId: "s" }, receivedAt: 1 },
};
const target = { taskId: "Task", sessionId: "old", nodeId: "node", engine: "pi" } as const;
const running: ActiveTask = { ...target, status: "running", goal: "ship", workspaceRef: "ws",
  constraints: [], artifactRefs: [], memoryHints: [], createdAt: 1, updatedAt: 2 };
const fast = { kind: "steer_worker", decision: { mode: "fast_table", action: "steer_worker",
  sessionId: "old", activeTaskId: "Task", targetNodeId: "node", engine: "pi", matchedRouteKey: "dm", reason: "match" } } as const;
const resume = { kind: "needs_llm", mode: "resume_session", reason: "session_match",
  sessionId: "old", matchedRouteKey: "dm", activeTasks: [running] } as const;
const expired = { kind: "needs_llm", mode: "unmatched", reason: "expired_sticky_dm", activeTasks: [running] } as const;
const fresh = { kind: "needs_llm", mode: "new_session", reason: "explicit_new", activeTasks: [] } as const;
const context: AssembledContext = {
  scope: "foreground_router", staticPrefixHash: "hash", systemStatic: ["system"],
  history: [{ role: "toolResult", content: "", timestamp: 0 }],
  latestUserDynamic: { recalledMemory: [], activeTaskSummaries: [], spilledFileRefs: [], userInput: input },
};
const quick = { kind: "quick_chat", reply: "hello" };
const dispatch = { kind: "dispatch_task", taskKind: "code", goal: "fix", constraints: ["safe"],
  acceptanceCriteria: ["green"], expectedHorizon: "short", preferredEngine: "agy", reason: "fit" };
const steer = { kind: "steer_task", taskId: "Task", guidance: "change", reason: "follow up" };
const receipt = { steerId: "id", taskId: "Task", nodeId: "node", accepted: true };
const rejected = { kind: "steer_rejected", routeMode: "llm_slow", sessionId: "old",
  reason: "target_unavailable", contextPrefixHash: "hash" };
const slowCalls = ["resolve", "keywords", "assemble", "decide"];

function fixture(route: PromptRouteOutcome = resume) {
  const calls: string[] = [];
  const state = {
    live: running as unknown, context: context as unknown, receipt: receipt as unknown,
    decide: (_arg: RouterIntentLlmInput): unknown => quick,
    request: undefined as ContextBuildRequest | undefined, sent: undefined as SteerMsg | undefined,
  };
  class Resolver {
    #route = route;
    resolvePrompt(envelope: UnifiedPromptMessage["envelope"]) {
      calls.push("resolve");
      assert.equal(envelope, message.envelope);
      return this.#route;
    }
  }
  const options: PromptCategoryHandlerOptions = {
    routeResolver: new Resolver(),
    createSessionId() { calls.push("session"); return "new"; },
    createSteerId() { calls.push("id"); return "id"; },
    now() { calls.push("now"); return 3; },
    extractRecallKeywords(value) { calls.push("keywords"); assert.equal(value, input); return ["b", "a", "b"]; },
    taskLedger: { get(id) { calls.push("get"); assert.equal(id, "Task"); return state.live as TaskRecord; } },
    contextAssembler: { async assemble(req) {
      calls.push("assemble"); state.request = req; return state.context as AssembledContext;
    } },
    intentLlm: { async decide(arg) { calls.push("decide"); return state.decide(arg) as never; } },
    workerSteer: { async steer(msg) {
      calls.push("steer"); state.sent = msg; return state.receipt as never;
    } },
  };
  function deliver(config = options) {
    return new RouterOrchestrator({ handlers: [new PromptCategoryHandler(config)] }).deliver(message);
  }
  return { calls, state, options, deliver };
}

for (const accepted of [true, false]) {
  test(`fast steering accepted=${accepted} bypasses session and LLM`, async () => {
    const { calls, state, options, deliver } = fixture(fast);
    if (!accepted) state.receipt = { ...receipt, accepted, reason: "busy" };
    const base = { ...target, routeMode: "fast_table" };
    assert.deepEqual(await deliver({ ...options, interruptCurrentTool: true }), accepted
      ? { ...base, kind: "steered_worker", receipt }
      : { ...base, kind: "steer_rejected", reason: "worker_declined", workerReason: "busy" });
    assert.deepEqual(calls, ["resolve", "id", "now", "steer"]);
    assert.ok(Object.isFrozen(state.sent));
    assert.deepEqual(state.sent, { steerId: "id", taskId: "Task", nodeId: "node",
      guidance: input, interruptCurrentTool: true, createdAt: 3 });
  });
}

test("explicit rejection stops at resolver and validates shape", async () => {
  const route = { kind: "explicit_task_unavailable", taskId: "absent", reason: "not_found" } as const;
  const f = fixture(route);
  assert.deepEqual(await f.deliver(), route);
  assert.deepEqual(f.calls, ["resolve"]);
  const malformed = fixture({ kind: "explicit_task_unavailable", taskId: " ", reason: "not_found" } as PromptRouteOutcome);
  await assert.rejects(new PromptCategoryHandler(malformed.options).handle(message), TypeError);
});

for (const route of [fresh, { ...expired, reason: "no_match", activeTasks: [] },
  { ...expired, reason: "binding_mismatch", activeTasks: [] }, expired, resume] as const) {
  test(`foreground quick chat for ${route.reason} isolates nested envelope refs`, async () => {
    const { state, options, calls, deliver } = fixture(route);
    const { extractRecallKeywords, ...defaults } = options;
    const sessionId = route === resume ? "old" : "new";
    state.decide = arg => {
      assert.ok(Object.isFrozen(arg.envelope));
      assert.ok(Object.isFrozen(arg.envelope.anchor));
      assert.ok(Object.isFrozen(arg.envelope.attachments));
      assert.ok(Object.isFrozen(arg.envelope.attachments[0]));
      assert.notEqual(arg.envelope, message.envelope);
      assert.notEqual(arg.envelope.anchor, message.envelope.anchor);
      assert.notEqual(arg.envelope.attachments, message.envelope.attachments);
      assert.notEqual(arg.envelope.attachments[0], message.envelope.attachments[0]);
      assert.deepEqual(arg.route, route);
      assert.deepEqual(arg.context, context);
      arg.context.staticPrefixHash = "changed";
      return quick;
    };
    assert.deepEqual(await deliver(defaults), { ...quick, sessionId, contextPrefixHash: "hash" });
    assert.equal(context.staticPrefixHash, "hash");
    assert.deepEqual(calls, ["resolve", ...(route === resume ? [] : ["session"]), "assemble", "decide"]);
    assert.deepEqual(state.request, { scope: "foreground_router", sessionId, latestInput: input,
      recallKeywords: ["école", "中文", "42", "one", "two", "three", "four", "five"],
      activeTaskSummaries: route.activeTasks.length ? ["[Task] (running, pi): ship"] : [] });
  });
}

test("dispatch preserves resolver order, deferred tasks and custom keyword order", async () => {
  const f = fixture({ ...resume, reason: "task_not_running", activeTasks: [
    { ...running, status: "waiting_approval" }, { ...running, taskId: "A", status: "queued" }] });
  f.state.decide = () => dispatch;
  assert.deepEqual(await f.deliver(), { ...dispatch, sessionId: "old", contextPrefixHash: "hash" });
  assert.deepEqual(f.calls, slowCalls);
  assert.deepEqual(f.state.request?.recallKeywords, ["b", "a"]);
  assert.deepEqual(f.state.request?.activeTaskSummaries, ["[Task] (waiting_approval, pi): ship", "[A] (queued, pi): ship"]);
});

for (const route of [resume, expired]) {
  test(`authorized steering uses live session for ${route.reason}`, async () => {
    const f = fixture(route);
    f.state.decide = () => steer;
    assert.deepEqual(await f.deliver(), { ...target, kind: "steered_worker", receipt,
      routeMode: "llm_slow", contextPrefixHash: "hash" });
    assert.deepEqual(f.calls, ["resolve", ...(route === expired ? ["session"] : []),
      ...slowCalls.slice(1), "get", "id", "now", "steer"]);
    assert.equal(f.state.sent?.guidance, steer.guidance);
    assert.equal(f.state.sent?.interruptCurrentTool, false);
  });
}

for (const taskId of ["invented", "other-session", "task", "Task ", " Task"]) {
  test(`rejects exact ID mismatch ${JSON.stringify(taskId)} before lookup despite injected candidate`, async () => {
    const f = fixture();
    f.state.decide = ({ route }) => {
      (route.activeTasks as ActiveTask[]).push({ ...running, taskId });
      return { ...steer, taskId };
    };
    assert.deepEqual(await f.deliver(), rejected);
    assert.deepEqual(f.calls, slowCalls);
  });
}

for (const status of ["queued", "waiting_approval"] as const) {
  test(`cannot promote ${status} inside decide`, async () => {
    const f = fixture({ ...resume, activeTasks: [{ ...running, status }] });
    f.state.decide = ({ route }) => {
      Object.assign(route.activeTasks[0]!, { status: "running" });
      return steer;
    };
    assert.deepEqual(await f.deliver(), rejected);
    assert.deepEqual(f.calls, slowCalls);
  });
}

for (const patch of [undefined, { status: "done" }, { taskId: "else" }, { nodeId: "else" },
  { engine: "codex" }, { sessionId: "else" }]) {
  test(`live race ${JSON.stringify(patch)} fails closed`, async () => {
    const f = fixture();
    f.state.decide = () => { f.state.live = patch && { ...running, ...patch }; return steer; };
    assert.deepEqual(await f.deliver(), rejected);
    assert.deepEqual(f.calls, [...slowCalls, "get"]);
  });
}

test("newly allocated session grants no access, even on ID collision", async () => {
  const f = fixture(fresh);
  f.state.decide = () => steer;
  assert.deepEqual(await f.deliver({ ...f.options, createSessionId: () => "old" }), rejected);
  assert.deepEqual(f.calls, slowCalls);
});

test("invalid resolver candidates fail before any downstream work", async () => {
  const other = { ...running, taskId: "B", sessionId: "else" };
  for (const route of [{ ...resume, activeTasks: [running, running] }, { ...resume, activeTasks: [other] },
    { ...expired, activeTasks: [running, other] }, { ...fresh, activeTasks: [running] },
    { ...expired, reason: "no_match" }, { ...resume, sessionId: "" }, { ...resume, activeTasks: Array(1) }] as const) {
    const f = fixture(route);
    await assert.rejects(new PromptCategoryHandler(f.options).handle(message), TypeError);
    assert.deepEqual(f.calls, ["resolve"]);
  }
});

function hostile(obj: object, key: string) {
  return Object.defineProperty({ ...obj }, key, { get() { throw new Error("getter executed"); } });
}

test("closed constructor rejects malformed dependencies, proxied callables and never invokes accessors", () => {
  const { options } = fixture();
  let reads = 0;
  for (const value of [null, new Proxy(options, {}), { ...options, extra: true },
    { ...options, workerSteer: { get steer() { reads++; return options.workerSteer.steer; } } },
    { ...options, workerSteer: { steer: new Proxy(options.workerSteer.steer, {}) } },
    { ...options, createSessionId: new Proxy(options.createSessionId!, {}) },
    { ...options, now: new Proxy(options.now!, {}) },
    { ...options, get now() { reads++; return Date.now; } }, { ...options, interruptCurrentTool: 1 },
    ...Object.keys(options).map(key => ({ ...options, [key]: undefined })), { ...options, taskLedger: { get: 2 } }]) {
    assert.throws(() => new PromptCategoryHandler(value as PromptCategoryHandlerOptions),
      (e: unknown) => e instanceof RouterDispatchError && e.code === "INVALID_CONFIG");
  }
  assert.equal(reads, 0);
});

test("resolver accessors and inconsistent mode/reason pairs fail before authorization", async () => {
  for (const route of [hostile(resume, "activeTasks"), { ...resume, reason: "binding_mismatch" }]) {
    const f = fixture(route as PromptRouteOutcome);
    await assert.rejects(new PromptCategoryHandler(f.options).handle(message), TypeError);
    assert.deepEqual(f.calls, ["resolve"]);
  }
});

test("factory values validated lazily before use", async () => {
  for (const overrides of [{ createSessionId: () => " " }, { extractRecallKeywords: () => [""] },
    { extractRecallKeywords: () => Array(2) }, { createSteerId: () => "" },
    ...[-1, Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1].map(n => ({ now: () => n }))]) {
    const f = fixture("now" in overrides || "createSteerId" in overrides ? fast : fresh);
    await assert.rejects(new PromptCategoryHandler({ ...f.options, ...overrides }).handle(message), TypeError);
    assert.equal(f.state.sent, undefined);
  }
});

async function fails(options: PromptCategoryHandlerOptions, error: Error | typeof TypeError = TypeError) {
  const handler = new PromptCategoryHandler(options);
  await assert.rejects(handler.handle(message), error);
  await assert.rejects(new RouterOrchestrator({ handlers: [handler] }).deliver(message),
    (e: unknown) => e instanceof RouterDispatchError && e.code === "HANDLER_FAILED" &&
      e.correlationId === "corr" && e.cause === undefined && e.message === "Category handler execution failed");
}

test("invalid context stops before intent", async () => {
  const { staticPrefixHash, ...missing } = context;
  for (const value of [missing, { ...context, scope: "worker:Task" }, new Proxy(context, {}),
    hostile(context, "staticPrefixHash"), { ...context, history: [{ role: "system", content: "" }] },
    { ...context, systemStatic: Array(1) }, { ...context, latestUserDynamic: hostile(context.latestUserDynamic, "userInput") }]) {
    const f = fixture();
    f.state.context = value;
    await fails(f.options);
    assert.ok(!f.calls.includes("decide"));
  }
});

test("closed decisions reject mixed variants, hostile data and invalid nested arrays", async () => {
  for (const value of [{ kind: "unknown" }, { ...quick, reply: " " }, { ...quick, guidance: "x" },
    { ...quick, constructor: 1 }, hostile(quick, "reply"), new Proxy(quick, {}), { ...steer, interruptCurrentTool: true },
    { ...steer, reason: "" }, { ...dispatch, preferredEngine: "bad" }, { ...dispatch, constraints: [""] },
    { ...dispatch, acceptanceCriteria: Object.defineProperty(["ok"], "0", { get() { throw Error(); } }) },
    { ...dispatch, constraints: new Proxy([], {}) }, { ...dispatch, expectedHorizon: "soon" }]) {
    const f = fixture();
    f.state.decide = () => value;
    await fails(f.options);
    assert.ok(!f.calls.includes("get"));
  }
});

test("malformed live task is a handler failure", async () => {
  for (const value of [null, new Proxy(running, {}), hostile(running, "nodeId"),
    { ...running, engine: "bad" }, { ...running, constraints: Array(1) }, { ...running, prototype: {} }]) {
    const f = fixture();
    f.state.decide = () => steer;
    f.state.live = value;
    await fails(f.options);
    assert.equal(f.state.sent, undefined);
  }
});

test("worker receipt must be correlated and internally consistent", async () => {
  for (const value of [new Proxy(receipt, {}), hostile(receipt, "accepted"), { ...receipt, accepted: 1 },
    { ...receipt, accepted: false }, { ...receipt, reason: undefined }, { ...receipt, extra: 1 },
    ...["steerId", "taskId", "nodeId"].map(key => ({ ...receipt, [key]: "wrong" }))]) {
    const f = fixture(fast);
    f.state.receipt = value;
    await fails(f.options);
  }
});

test("transport error propagates directly and is sanitized by orchestrator", async () => {
  const error = new Error("private transport details");
  await fails({ ...fixture(fast).options, workerSteer: { async steer() { throw error; } } }, error);
});

test("end-to-end RouterOrchestrator + PromptCategoryHandler + RouteResolver with real SQLite HoltStateStore", async t => {
  const root = mkdtempSync(join(tmpdir(), "holt-prompt-e2e-"));
  const store = HoltStateStore.open(initDataDir(root).paths.dbFile);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  let nowMs = 1000;
  let seq = 0;
  const resolver = new RouteResolver({ routeTable: store.routes, taskLedger: store.tasks, now: () => nowMs });
  let assembleCalls = 0;
  let decideCalls = 0;
  let nextDecision: RouterIntentDecision = { kind: "quick_chat", reply: "hi there" };
  const steered: SteerMsg[] = [];
  const handler = new PromptCategoryHandler({
    routeResolver: resolver,
    taskLedger: store.tasks,
    now: () => nowMs,
    createSessionId: () => `sess-${++seq}`,
    createSteerId: () => `steer-${++seq}`,
    contextAssembler: {
      async assemble(req) {
        assembleCalls++;
        return {
          scope: req.scope, staticPrefixHash: "sha-e2e", systemStatic: ["sys"], history: [],
          latestUserDynamic: {
            recalledMemory: [], activeTaskSummaries: [...(req.activeTaskSummaries ?? [])],
            spilledFileRefs: [], userInput: req.latestInput,
          },
        };
      },
    },
    intentLlm: { async decide() { decideCalls++; return nextDecision; } },
    workerSteer: { async steer(msg) { steered.push(msg); return { steerId: msg.steerId, taskId: msg.taskId, nodeId: msg.nodeId, accepted: true }; } },
  });
  const router = new RouterOrchestrator({ handlers: [handler] });
  const makePrompt = (textVal: string, anchor: UnifiedPromptMessage["envelope"]["anchor"] = {}): UnifiedPromptMessage => ({
    category: "prompt", source: "feishu_prompt", correlationId: `c-${++seq}`, receivedAt: nowMs,
    envelope: { messageId: `m-${seq}`, channel: "feishu", senderId: "u-1", conversationKey: "dm-1",
      text: textVal, attachments: [], anchor, receivedAt: nowMs },
  });

  // 1) Initial unmatched prompt -> context + LLM -> dispatch_task with content profile
  nextDecision = {
    kind: "dispatch_task", taskKind: "coding", goal: "refactor router",
    constraints: ["no mocks"], acceptanceCriteria: ["npm test passes"], expectedHorizon: "long", preferredEngine: "codex",
  };
  const r1 = await router.deliver(makePrompt("帮我重构 router"));
  assert.equal(r1.kind, "dispatch_task");
  assert.equal(r1.taskKind, "coding");
  assert.equal(r1.expectedHorizon, "long");
  assert.equal(assembleCalls, 1);
  assert.equal(decideCalls, 1);

  // 2) Bind running task on sticky_dm -> Fast-Path direct steer bypasses ContextAssembler & LLM completely
  store.tasks.create({ taskId: "task-long", sessionId: r1.sessionId, nodeId: "local", engine: "codex",
    goal: "refactor router", constraints: [], workspaceRef: "ws", memoryHints: [], createdAt: 1000 });
  store.tasks.transition("task-long", "running", 1001);
  resolver.bindSession({ routeKey: "feishu:dm:dm-1", channel: "feishu", bindingType: "sticky_dm",
    sessionId: r1.sessionId, nodeId: "local", engine: "codex", stickyUntil: 2000 });
  resolver.bindWorkerTask("feishu:dm:dm-1", "task-long");

  const r2 = await router.deliver(makePrompt("顺便补齐单测"));
  assert.equal(r2.kind, "steered_worker");
  assert.equal(r2.routeMode, "fast_table");
  assert.equal(assembleCalls, 1);
  assert.equal(decideCalls, 1);
  assert.equal(steered.at(-1)?.guidance, "顺便补齐单测");

  // 3) Advance clock past stickyUntil -> long-running task survives via expired_sticky_dm -> LLM disambiguates steer_task -> live verified!
  nowMs = 5000;
  nextDecision = { kind: "steer_task", taskId: "task-long", guidance: "继续补文档" };
  const r3 = await router.deliver(makePrompt("顺便把文档也更新下"));
  assert.equal(r3.kind, "steered_worker");
  assert.equal(r3.routeMode, "llm_slow");
  assert.equal(r3.sessionId, r1.sessionId);
  assert.equal(assembleCalls, 2);
  assert.equal(decideCalls, 2);

  // 4) Explicit #missing-task -> rejected cleanly without touching ContextAssembler/LLM/Worker
  const r4 = await router.deliver(makePrompt("#missing-task status", { explicitTaskId: "missing-task" }));
  assert.deepEqual(r4, { kind: "explicit_task_unavailable", taskId: "missing-task", reason: "not_found" });
  assert.equal(assembleCalls, 2);
  assert.equal(decideCalls, 2);
});
