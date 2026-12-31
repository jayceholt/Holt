import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { initDataDir } from "@holt/bootstrap";
import type { InboundEnvelope, RouteEntry, RouteTableStore, TaskRecord, TaskStatus } from "@holt/contracts";
import { HoltStateStore } from "@holt/state-store";
import { RouteResolver, RouterDispatchError, type RouteDiagnosticEvent, type RouteResolverOptions } from "./index.js";

const base = { channel: "web_client", sessionId: "s", nodeId: "remote", engine: "codex" } as const;
const dm = { ...base, bindingType: "sticky_dm", routeKey: "web_client:dm:d", stickyUntil: 100 } as const;
const thread = { ...base, bindingType: "permanent_thread", routeKey: "web_client:thread:x" } as const;
const worker: RouteEntry = { ...dm, targetKind: "worker_task", activeTaskId: "t", updatedAt: 20 };
const explicit = { explicitTaskId: "t" };
const invalid = (e: unknown) => e instanceof RouterDispatchError && e.code === "INVALID_CONFIG";

function prompt(anchor: InboundEnvelope["anchor"] = {}, conversationKey = "d"): InboundEnvelope {
  return { anchor, conversationKey, channel: base.channel, messageId: "m", senderId: "u",
    text: "continue", attachments: [], receivedAt: 20 };
}

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "holt-resolver-"));
  const store = HoltStateStore.open(initDataDir(root).paths.dbFile);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const { tasks, routes } = store;
  const events: RouteDiagnosticEvent[] = [];
  const clock = { at: 50, reads: 0 };
  const options = { routeTable: routes, taskLedger: tasks, now: () => { clock.reads++; return clock.at; },
    onDiagnostic: (event: RouteDiagnosticEvent) => { events.push(event); } };
  function add(status: TaskStatus, taskId = "t", sessionId = "s") {
    const queued = tasks.create({ taskId, sessionId, nodeId: base.nodeId, engine: base.engine,
      goal: "Report", constraints: [], workspaceRef: "workspace", memoryHints: [], createdAt: 10 });
    if (status === "queued") return queued;
    const running = tasks.transition(taskId, "running", 11);
    return status === "running" ? running : tasks.transition(taskId, status, 12);
  }
  return { routes, tasks, events, clock, options, add, resolver: new RouteResolver(options) };
}

for (const status of ["running", "queued", "waiting_approval", "done", "failed", "cancelled", "missing"] as const) {
  test(`SQLite explicit then implicit worker resolution: ${status}`, t => {
    const { resolver, routes, events, add } = setup(t);
    routes.upsert(worker);
    if (status !== "missing") add(status);
    for (const targeted of [true, false]) {
      const result = resolver.resolvePrompt(prompt(targeted ? explicit : {}));
      if (status === "running") {
        assert.equal(result.kind, "steer_worker");
        assert.ok(Object.isFrozen(result.decision));
        assert.equal(result.decision.activeTaskId, "t");
        assert.equal(result.decision.matchedRouteKey, dm.routeKey);
      } else if (status === "queued" || status === "waiting_approval") {
        assert.equal(result.kind, "needs_llm");
        assert.equal(result.mode, "resume_session");
        assert.equal(result.reason, "task_not_running");
        assert.equal(result.explicitTaskId, targeted ? "t" : undefined);
        assert.equal(result.activeTasks[0]?.status, status);
      } else {
        const cause = status === "missing" ? "not_found" : "terminal";
        if (targeted) assert.deepEqual(result, { kind: "explicit_task_unavailable", taskId: "t", reason: cause });
        else {
          assert.deepEqual(result, { kind: "needs_llm", mode: "resume_session", sessionId: "s",
            matchedRouteKey: dm.routeKey, reason: "stale_route_repaired", activeTasks: [] });
          assert.deepEqual(events, [{ type: "stale_route_repaired", at: 50, routeKey: dm.routeKey, sessionId: "s", taskId: "t", cause }]);
          assert.deepEqual(routes.getByKey(dm.routeKey), { ...dm, updatedAt: 50, targetKind: "router_session" });
          continue;
        }
      }
      assert.deepEqual(routes.getByKey(dm.routeKey), worker);
    }
  });
}

test("new skips all anchors and explicit tasks override unrelated workers", t => {
  const { resolver, routes, add, clock, events } = setup(t);
  add("running");
  add("running", "other", "other");
  routes.upsert(worker);
  routes.upsert({ ...thread, sessionId: "other", activeTaskId: "other", targetKind: "worker_task", updatedAt: 20 });
  const anchor = { ...explicit, feishuThreadId: "x" };
  const result = resolver.resolvePrompt(prompt(anchor));
  assert.equal(result.kind, "steer_worker");
  assert.equal(result.decision.sessionId, "s");
  for (clock.at of [50, 101]) {
    assert.deepEqual(resolver.resolvePrompt(prompt({ ...anchor, explicitCommand: "new" })),
      { kind: "needs_llm", mode: "new_session", reason: "explicit_new", activeTasks: [] });
  }
  assert.deepEqual(events, []);
});

test("invalid, missing and unbound explicit targets never use synthesized defaults", t => {
  const { resolver, add, events } = setup(t);
  for (const explicitTaskId of ["../bad", "missing"]) {
    assert.deepEqual(resolver.resolvePrompt(prompt({ explicitTaskId })), {
      kind: "explicit_task_unavailable", taskId: explicitTaskId, reason: "not_found" });
  }
  add("running");
  for (const anchor of [explicit, { ...explicit, explicitCommand: "steer" } as const]) {
    assert.deepEqual(resolver.resolvePrompt(prompt(anchor)), {
      kind: "explicit_task_unavailable", taskId: "t", reason: "binding_mismatch" });
    assert.deepEqual(events.at(-1), { at: 50, type: "route_ledger_mismatch", taskId: "t", routeKey: null, fields: ["binding"] });
  }
});

for (const [binding, anchor] of [
  [thread, { feishuThreadId: "x" }],
  [{ ...thread, routeKey: "web_client:reply:x" }, { replyToMessageId: "x" }],
  [{ ...base, bindingType: "permanent_session", routeKey: "web_client:client_session:x" }, { clientSessionId: "x" }],
] as const) {
  test(`repair preserves ${binding.routeKey} metadata`, t => {
    const { resolver, routes, events } = setup(t);
    routes.upsert({ ...binding, targetKind: "worker_task", updatedAt: 10, activeTaskId: "t" });
    resolver.resolvePrompt(prompt(anchor));
    assert.deepEqual(routes.getByKey(binding.routeKey), { ...binding, targetKind: "router_session", updatedAt: 50 });
    assert.equal(events[0]?.type, "stale_route_repaired");
  });
}

for (const status of ["queued", "waiting_approval", "running"] as const) {
  test(`sticky ambiguity with a second ${status} task protects reads and writes`, t => {
    const { resolver, routes, events, add } = setup(t);
    resolver.bindSession(dm);
    add("done", "old");
    add("running");
    resolver.bindWorkerTask(dm.routeKey, "t");
    assert.equal(resolver.resolvePrompt(prompt()).kind, "steer_worker");
    add(status, "second");
    const result = resolver.resolvePrompt(prompt());
    assert.equal(result.kind, "needs_llm");
    assert.equal(result.mode, "resume_session");
    assert.equal(result.reason, "sticky_dm_ambiguous_multi_task");
    assert.equal(result.activeTasks.length, 2);
    assert.equal(resolver.resolvePrompt(prompt(explicit)).kind, "steer_worker");
    const row = resolver.bindWorkerTask(dm.routeKey, "t");
    assert.deepEqual(row, { ...dm, updatedAt: 50, targetKind: "router_session" });
    assert.deepEqual(routes.getByKey(dm.routeKey), row);
    assert.deepEqual(events, Array(2).fill({ type: "sticky_dm_ambiguous_multi_task",
      sessionId: "s", taskId: "t", routeKey: dm.routeKey, at: 50, activeTaskCount: 2 }));
  });
}

test("sticky deadline is inclusive and recovery never renews it", t => {
  const { resolver, routes, tasks, clock, add } = setup(t);
  routes.upsert(worker);
  const task = add("running");
  for (clock.at of [99, 100]) assert.equal(resolver.resolvePrompt(prompt()).kind, "steer_worker");
  clock.at++;
  assert.deepEqual(resolver.resolvePrompt(prompt()), { kind: "needs_llm", mode: "unmatched",
    reason: "expired_sticky_dm", authorizedSessionId: dm.sessionId, activeTasks: [task] });
  assert.throws(() => resolver.bindWorkerTask(dm.routeKey, "t"), invalid);
  assert.throws(() => resolver.bindSession({ ...dm, sessionId: "new", stickyUntil: 200 }), invalid);
  assert.throws(() => resolver.bindSession({ ...base, routeKey: dm.routeKey, sessionId: "new", bindingType: "permanent_session" }), invalid);
  tasks.transition("t", "done", 102);
  assert.deepEqual(resolver.resolvePrompt(prompt()), { kind: "needs_llm", mode: "unmatched", reason: "no_match", activeTasks: [] });
  assert.deepEqual(routes.getByKey(dm.routeKey), worker);
});

test("lifecycle captures one timestamp per operation and clears all matching rows once", t => {
  const { resolver, routes, clock, add } = setup(t);
  add("running");
  add("queued", "wrong", "elsewhere");
  for (const stickyUntil of [49, 50, Infinity]) assert.throws(() => resolver.bindSession({ ...dm, stickyUntil }), invalid);
  assert.throws(() => resolver.bindSession({ ...thread, stickyUntil: 100 } as never), invalid);
  assert.throws(() => resolver.bindWorkerTask(thread.routeKey, "t"), invalid);
  clock.reads = 0;
  for (const binding of [dm, thread]) {
    resolver.bindSession(binding);
    assert.throws(() => resolver.bindWorkerTask(binding.routeKey, "wrong"), invalid);
    resolver.bindWorkerTask(binding.routeKey, "t");
  }
  assert.equal(clock.reads, 6);
  clock.at++;
  assert.equal(resolver.clearTaskBinding("s", "t"), 2);
  assert.equal(resolver.clearTaskBinding("s", "t"), 0);
  assert.deepEqual(routes.getByKey(dm.routeKey), { ...dm, updatedAt: 51, targetKind: "router_session" });
  const result = resolver.resolvePrompt(prompt());
  assert.equal(result.kind, "needs_llm");
  assert.equal(result.reason, "session_match");
  assert.equal(resolver.unbindRoute(" "), false);
  assert.equal(resolver.unbindRoute(dm.routeKey), true);
  assert.equal(resolver.unbindRoute(dm.routeKey), false);
  assert.equal(resolver.pruneExpired(), 0);
  assert.equal(clock.reads, 13);
});

test("SQLite strict pruning preserves the earliest active expiry and all newer rows", t => {
  const { resolver, routes, tasks, clock, add } = setup(t);
  for (const [i, status] of (["done", "waiting_approval", "running", "queued", "failed"] as const).entries()) {
    const sessionId = String(i);
    add(status, sessionId, sessionId);
    resolver.bindSession({ ...dm, routeKey: dm.routeKey + i, sessionId, stickyUntil: 60 + i });
  }
  clock.at = 100;
  assert.equal(resolver.pruneExpired(), 1);
  assert.equal(routes.getByKey(dm.routeKey + 0), undefined);
  for (const i of [1, 2, 3, 4]) assert.ok(routes.getByKey(dm.routeKey + i));
  for (const id of ["1", "2", "3"]) tasks.transition(id, "cancelled", 90);
  assert.equal(resolver.pruneExpired(), 4);
});

// Deterministic fault-injection store for concurrent modification and fallback paths impossible via SQLite constraints.
class VolatileRoutes implements RouteTableStore {
  reads = 0;
  writes = 0;
  constructor(public row: RouteEntry | undefined, readonly changeAt = 0, readonly replacement?: RouteEntry) {}
  getByKey(key: string) {
    if (++this.reads === this.changeAt) this.row = this.replacement;
    return this.row?.routeKey === key ? this.row : undefined;
  }
  upsert(row: RouteEntry) { this.writes++; this.row = row; }
  deleteByKey(key: string) {
    if (this.row?.routeKey !== key) return false;
    this.row = undefined;
    return true;
  }
  listBySession(id: string) { return this.row?.sessionId === id ? [this.row] : []; }
  pruneExpired(at: number) {
    return Number(this.row?.stickyUntil !== undefined && this.row.stickyUntil < at && this.deleteByKey(this.row.routeKey));
  }
}

function corruptLedger(record: TaskRecord, rows: TaskRecord[] = [record]) {
  return {
    get: () => record, listBySession: () => rows, listByStatus: (s: TaskStatus) => rows.filter(r => r.status === s),
    create: (): never => { throw Error("read only"); }, transition: (): never => { throw Error("read only"); },
  };
}

test("all ledger discrepancies precede terminal repair and explicit terminal rejection", t => {
  const { options, routes, events, add } = setup(t);
  routes.upsert(worker);
  const task = add("done");
  const changes = { taskId: "different", sessionId: "other", nodeId: "local", engine: "agy" } as const;
  for (const patch of [...Object.entries(changes).map(([k, v]) => ({ [k]: v })), changes]) {
    const resolver = new RouteResolver({ ...options, taskLedger: corruptLedger({ ...task, ...patch }) });
    for (const anchor of [{}, explicit]) {
      const result = resolver.resolvePrompt(prompt(anchor));
      assert.ok(result.kind === "needs_llm" || result.kind === "explicit_task_unavailable");
      assert.equal(result.reason, "binding_mismatch");
      assert.deepEqual(events.at(-1), { type: "route_ledger_mismatch", at: 50, routeKey: dm.routeKey,
        taskId: "t", fields: Object.keys(patch) });
      assert.deepEqual(routes.getByKey(dm.routeKey), worker);
    }
  }
});

test("explicit terminal task detects mismatched fallback session binding when findByActiveTaskId is absent", t => {
  const { options, events, add } = setup(t);
  const terminalTask = add("done");
  const routeTable = new VolatileRoutes({ ...worker, nodeId: "local" });
  const resolver = new RouteResolver({ ...options, routeTable, taskLedger: corruptLedger(terminalTask) });
  const result = resolver.resolvePrompt(prompt(explicit, "elsewhere"));
  assert.deepEqual(result, { kind: "explicit_task_unavailable", taskId: "t", reason: "binding_mismatch" });
  assert.deepEqual(events[0], { type: "route_ledger_mismatch", at: 50, routeKey: dm.routeKey, taskId: "t", fields: ["nodeId"] });
});

test("rehydration and repair refuse deleted or replaced snapshots", t => {
  const { options } = setup(t);
  for (const [read, replacement] of [[2, undefined], [2, { ...worker, engine: "pi" }],
    [3, undefined], [3, { ...worker, updatedAt: 21 }], [3, { ...worker, stickyUntil: 101 }]] as const) {
    const routeTable = new VolatileRoutes(worker, read, replacement);
    const resolver = new RouteResolver({ ...options, routeTable });
    assert.deepEqual(resolver.resolvePrompt(prompt()), { kind: "needs_llm", mode: "unmatched", reason: "binding_mismatch", activeTasks: [] });
    assert.equal(routeTable.writes, 0);
  }
  const session = new VolatileRoutes({ ...dm, targetKind: "router_session", updatedAt: 10 }, 2);
  assert.deepEqual(new RouteResolver({ ...options, routeTable: session }).resolvePrompt(prompt()),
    { kind: "needs_llm", mode: "unmatched", reason: "binding_mismatch", activeTasks: [] });
});

test("explicit rehydration reports both binding and ledger changes, fallback verifies session rows", t => {
  const { options, add, events } = setup(t);
  add("running");
  const routeTable = new VolatileRoutes(worker, 2, { ...worker, nodeId: "local" });
  const resolver = new RouteResolver({ ...options, routeTable });
  assert.deepEqual(resolver.resolvePrompt(prompt(explicit)), { kind: "explicit_task_unavailable", taskId: "t", reason: "binding_mismatch" });
  assert.deepEqual(events[0], { type: "route_ledger_mismatch", at: 50, routeKey: dm.routeKey, taskId: "t", fields: ["binding", "nodeId"] });
  routeTable.row = worker;
  const result = resolver.resolvePrompt(prompt({ ...explicit, explicitCommand: "steer" }, "elsewhere"));
  assert.equal(result.kind, "steer_worker");
  assert.equal(result.decision.targetNodeId, "remote");
  assert.equal(result.decision.engine, "codex");
});

test("inconsistent session lists fail closed or yield frozen, unique, ordered snapshots", t => {
  const { options, routes, add } = setup(t);
  routes.upsert(worker);
  const task = add("running");
  const rows: TaskRecord[] = [];
  const resolver = new RouteResolver({ ...options, taskLedger: corruptLedger(task, rows) });
  assert.deepEqual(resolver.resolvePrompt(prompt()), { kind: "needs_llm", mode: "unmatched", reason: "binding_mismatch", activeTasks: [] });
  rows.push(task, { ...task, updatedAt: 999 }, { ...task, sessionId: "other", taskId: "foreign" },
    { ...task, taskId: "a" }, { ...task, taskId: "z", updatedAt: 22 });
  const result = resolver.resolvePrompt(prompt());
  assert.equal(result.kind, "needs_llm");
  assert.deepEqual(result.activeTasks.map(r => r.taskId), ["z", "a", "t"]);
  assert.ok(Object.isFrozen(result.activeTasks) && result.activeTasks.every(Object.isFrozen));
  assert.notEqual(result.activeTasks[2], task);
});

test("diagnostic failures are isolated, storage failures propagate unchanged", async t => {
  const { options, routes } = setup(t);
  const failure = Error("offline");
  for (const onDiagnostic of [() => { throw failure; }, async () => { throw failure; },
    () => ({ then: () => { throw failure; } }) as unknown as Promise<void>]) {
    routes.upsert(worker);
    const result = new RouteResolver({ ...options, onDiagnostic }).resolvePrompt(prompt());
    assert.equal(result.kind, "needs_llm");
    assert.equal(result.reason, "stale_route_repaired");
  }
  await new Promise(resolve => setImmediate(resolve));
  class BrokenRoutes extends VolatileRoutes {
    override upsert(): never { throw failure; }
  }
  const resolver = new RouteResolver({ ...options, routeTable: new BrokenRoutes(worker) });
  assert.throws(() => resolver.resolvePrompt(prompt()), e => e === failure);
});

test("rejects malformed configuration, hostile getters, proxies and invalid clocks", t => {
  const { options } = setup(t);
  let getterReads = 0;
  const getterRoutes = Object.defineProperty(new VolatileRoutes(worker), "getByKey", {
    get() { getterReads++; return () => undefined; },
  });
  const getterOptions = Object.defineProperty({ ...options }, "now", {
    get() { getterReads++; return () => 50; },
  });
  for (const value of [null, 0, [], {}, new Proxy(options, {}), { ...options, extra: true },
    { ...options, [Symbol()]: true }, { ...options, routeTable: {} }, { ...options, taskLedger: {} },
    { ...options, routeTable: new Proxy(options.routeTable, {}) },
    { ...options, taskLedger: new Proxy(options.taskLedger, {}) },
    { ...options, now: new Proxy(options.now, {}) },
    { ...options, onDiagnostic: new Proxy(options.onDiagnostic, {}) },
    { ...options, routeTable: getterRoutes }, getterOptions,
    { ...options, routeTable: Object.assign(new VolatileRoutes(worker), { findByActiveTaskId: true }) },
    { ...options, defaultNodeId: "../bad" }, { ...options, defaultEngine: "bad" }, { ...options, now: null },
    { ...options, onDiagnostic: false }]) {
    assert.throws(() => new RouteResolver(value as RouteResolverOptions), invalid);
  }
  assert.equal(getterReads, 0);
  for (const at of [-1, NaN, Infinity, "10"]) {
    const resolver = new RouteResolver({ ...options, now: () => at as number });
    assert.throws(() => resolver.resolvePrompt(prompt({ explicitCommand: "new" })), RangeError);
  }
});

test("catalog excludes unmanaged active targets from direct and broadcast routes", t => {
  const { options, routes, add } = setup(t);
  routes.upsert(worker);
  add("running");
  const resolver = new RouteResolver({ ...options, cardCatalog: { get: () => undefined, listActiveBySession: () => [] } });
  for (const anchor of [explicit, { explicitBroadcast: { taskIds: ["t", "b"] } } as const]) {
    assert.deepEqual(resolver.resolvePrompt(prompt(anchor)),
      { kind: "explicit_task_unavailable", taskId: "t", reason: "unmanaged" });
  }
  const result = resolver.resolvePrompt(prompt());
  assert.equal(result.kind, "needs_llm");
  assert.deepEqual(result.activeCards, []);
});

test("broadcast requires active targets in one session and rejects conflicting anchors", t => {
  const { resolver, add } = setup(t);
  add("running");
  add("queued", "other", "another");
  add("done", "finished");
  const explicitBroadcast = { taskIds: ["t", "other"] } as const;
  for (const anchor of [{ explicitBroadcast }, { explicitBroadcast, explicitCommand: "new" },
    { explicitBroadcast, clientSessionId: "wrong" }, { explicitBroadcast, ...explicit },
    { explicitBroadcast: { taskIds: ["t", "t"] } }] as const) {
    const result = resolver.resolvePrompt(prompt(anchor));
    assert.equal(result.kind, "explicit_task_unavailable");
    assert.equal(result.reason, "binding_mismatch");
  }
  for (const [id, reason] of [["finished", "terminal"], ["missing", "not_found"]] as const) {
    assert.deepEqual(resolver.resolvePrompt(prompt({ explicitBroadcast: { taskIds: ["t", id] } })),
      { kind: "explicit_task_unavailable", taskId: id, reason });
  }
});
