import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promiseHooks } from "node:v8";
import { initDataDir } from "@holt/bootstrap";
import type { IngressInboxStore } from "@holt/contracts";
import type { UnifiedCommandMessage, UnifiedIngressMessage, UnifiedPromptMessage } from "@holt/ingress-adapter";
import { HoltStateStore } from "@holt/state-store";
import { BufferedRouterOrchestrator, type BufferedRouterOrchestratorOptions } from "./buffered-orchestrator.js";
import { RouterDispatchError, RouterGuardError } from "./errors.js";
import { IngressGuardRegistry } from "./guard-registry.js";
import { RouterHandlerRegistry } from "./handler-registry.js";
import { IngressInboxDispatcher } from "./ingress-inbox-dispatcher.js";
import { PromptCategoryHandler, RouteResolver } from "./index.js";

function prompt(id = "one", conversationKey = "dm", explicitTaskId?: string) {
  return {
    category: "prompt", source: "feishu_prompt", correlationId: id, receivedAt: 100,
    envelope: {
      messageId: id, channel: "feishu", senderId: "user", conversationKey, text: "hello",
      attachments: [], anchor: explicitTaskId ? { explicitTaskId } : {}, receivedAt: 100,
    },
  } satisfies UnifiedPromptMessage;
}

const command: UnifiedCommandMessage = {
  category: "command", source: "command", correlationId: "cmd", receivedAt: 100,
  channel: "feishu", senderId: "user", conversationKey: "control", command: { op: "status" },
};

interface Gate {
  readonly wait: Promise<void>;
  release(): void;
}

/**
 * Abort-aware gate: if `signal` aborts (e.g. test deadline expires), `wait`
 * rejects immediately so both test bodies and blocked handlers/guards unwind
 * deterministically before teardown closes SQLite or deletes temp dirs.
 */
function makeGate(signal: AbortSignal): Gate {
  let resolveFn!: () => void;
  let rejectFn!: (err: unknown) => void;
  let settled = false;
  const onAbort = () => {
    if (!settled) {
      settled = true;
      rejectFn(signal.reason ?? new Error("Test aborted"));
    }
  };
  const wait = new Promise<void>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  wait.catch(() => {});
  if (signal.aborted) {
    onAbort();
  } else {
    signal.addEventListener("abort", onAbort, { once: true });
  }
  return {
    wait,
    release() {
      if (!settled) {
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolveFn();
      }
    },
  };
}

function instrumentStore(inner: IngressInboxStore): { store: IngressInboxStore; calls: string[] } {
  const calls: string[] = [];
  const store: IngressInboxStore = {
    enqueue(input) { calls.push("enqueue"); return inner.enqueue(input); },
    getBySeq(seq) { calls.push("getBySeq"); return inner.getBySeq(seq); },
    getBySourceEventId(id) { calls.push("getBySourceEventId"); return inner.getBySourceEventId(id); },
    claimNext(options) { calls.push("claimNext"); return inner.claimNext(options); },
    markDone(seq, expectedAttempts, updatedAt) {
      calls.push("markDone");
      return inner.markDone(seq, expectedAttempts, updatedAt);
    },
    markFailed(seq, expectedAttempts, lastError, updatedAt) {
      calls.push("markFailed");
      return inner.markFailed(seq, expectedAttempts, lastError, updatedAt);
    },
    recoverProcessing(nowMs, options) {
      calls.push("recoverProcessing");
      return inner.recoverProcessing(nowMs, options);
    },
    listByLane(laneKey, options) { calls.push("listByLane"); return inner.listByLane(laneKey, options); },
    listPending(limit) { calls.push("listPending"); return inner.listPending(limit); },
  };
  return { store, calls };
}

/**
 * Referenced watchdog timer (never unref'd) so stalled promises cannot cause early
 * test runner exit before the deadline fires; timer is always cleared on settlement.
 */
async function withDeadline<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

type Options = Omit<BufferedRouterOrchestratorOptions, "store"> & { readonly store?: IngressInboxStore };

interface SqliteFixture {
  readonly store: HoltStateStore;
  readonly create: (options?: Options) => BufferedRouterOrchestrator;
  readonly block: Gate;
  readonly gate: () => Gate;
  readonly signal: AbortSignal;
}

async function runIsolatedSqliteHarness(
  run: (fixture: SqliteFixture) => Promise<void>,
  options: {
    readonly seed?: (store: HoltStateStore) => void;
    readonly timeoutMs?: number;
    readonly onLifecycle?: (event: string) => void;
  } = {},
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "holt-buffered-"));
  const controller = new AbortController();
  const gates: Gate[] = [];
  const registerGate = () => {
    const g = makeGate(controller.signal);
    gates.push(g);
    return g;
  };
  const block = registerGate();
  let router: BufferedRouterOrchestrator | undefined;
  let store: HoltStateStore | undefined;
  let bodySettled = false;
  let stopSettled = true;
  let tearingDown = false;

  try {
    const dbFile = initDataDir(root).paths.dbFile;
    if (options.seed) {
      const initial = HoltStateStore.open(dbFile);
      try { options.seed(initial); } finally { initial.close(); }
    }
    store = HoltStateStore.open(dbFile);
    const activeStore = store;
    const create = (opts: Options = {}) => {
      if (tearingDown || controller.signal.aborted) {
        throw new Error("Test aborted before router creation");
      }
      assert.equal(router, undefined);
      return router = new BufferedRouterOrchestrator({ store: opts.store ?? activeStore.ingressInbox, ...opts });
    };

    let primaryError: unknown;
    let hasPrimaryError = false;
    const bodyPromise = run({ store: activeStore, create, block, gate: registerGate, signal: controller.signal })
      .finally(() => {
        bodySettled = true;
        options.onLifecycle?.("body_settled");
      });

    try {
      await withDeadline(bodyPromise, options.timeoutMs ?? 10000, "Timed out waiting for router test");
    } catch (err) {
      primaryError = err;
      hasPrimaryError = true;
    } finally {
      // Lock out new router creation and abort all gates immediately.
      tearingDown = true;
      controller.abort(new Error("Test teardown abort"));
      for (const g of gates) g.release();

      // Stop any already-created router first so in-flight work stops before body teardown finishes.
      const stopActiveRouter = async () => {
        if (!router) return;
        stopSettled = false;
        try {
          await withDeadline(router.stop(), 2000, "router.stop() timed out during cleanup");
          stopSettled = true;
          options.onLifecycle?.("stop_settled");
        } catch (cleanupErr) {
          if (!hasPrimaryError) {
            primaryError = cleanupErr;
            hasPrimaryError = true;
          }
        }
      };

      await stopActiveRouter();
      if (!bodySettled) {
        try {
          await withDeadline(bodyPromise.catch(() => {}), 2000, "Timed out awaiting cancelled test body");
        } catch (settleErr) {
          if (!hasPrimaryError) {
            primaryError = settleErr;
            hasPrimaryError = true;
          }
        }
      }
      // Guarantee isolation: only close SQLite and remove temp dir after both body and dispatcher settle.
      if (bodySettled && stopSettled) {
        activeStore.close();
        options.onLifecycle?.("store_closed");
        rmSync(root, { recursive: true, force: true });
        options.onLifecycle?.("dir_removed");
      } else if (!hasPrimaryError) {
        primaryError = new Error("Test cleanup aborted with active work still unsettled");
        hasPrimaryError = true;
      }
    }
    if (hasPrimaryError) throw primaryError;
  } catch (err) {
    if (!store) {
      rmSync(root, { recursive: true, force: true });
    }
    throw err;
  }
}

function sqliteTest(name: string, run: (fixture: SqliteFixture) => Promise<void>, seed?: (store: HoltStateStore) => void) {
  test(name, async () => {
    await runIsolatedSqliteHarness(run, { seed });
  });
}

function assertEmpty(store: HoltStateStore) {
  assert.equal(store.ingressInbox.listPending().length, 0);
  assert.equal(store.ingressInbox.getBySeq(1), undefined);
}

sqliteTest("all five rejection paths perform zero inbox store operations", async ({ store, create }) => {
  const spy = instrumentStore(store.ingressInbox);
  const router = create({
    store: spy.store,
    recoverOnStart: false,
    handlers: [{ category: "prompt", async handle() {} }],
    guards: [["policy", msg => {
      if (msg.correlationId === "deny") return { allow: false, code: "BLOCKED", reason: "policy" };
      if (msg.correlationId === "throw") throw Error("guard failed");
      return { allow: true };
    }]],
  });
  await router.start();
  spy.calls.length = 0;

  for (const [msg, code] of [
    [prompt("bad", ""), "INVALID_MESSAGE"],
    [prompt("deny"), "GUARD_DENIED"],
    [prompt("throw"), "GUARD_ERROR"],
    [command, "UNSUPPORTED_CATEGORY"],
  ] as const) {
    await assert.rejects(router.deliver(msg), { code });
    assert.deepEqual(spy.calls, []);
    assertEmpty(store);
  }

  await router.stop();
  spy.calls.length = 0;
  await assert.rejects(router.deliver(prompt("stopped")), { code: "INBOX_NOT_ACCEPTING" });
  assert.deepEqual(spy.calls, []);
  assertEmpty(store);
});

sqliteTest("guard, SQLite and handler see the original frozen snapshot", async ({ create, store, block, gate }) => {
  const original = prompt();
  const entered = gate();
  const inspected: UnifiedIngressMessage[] = [];
  const handled: UnifiedPromptMessage[] = [];
  const router = create({
    guards: [["inspect", async msg => {
      inspected.push(msg);
      original.envelope.text = "changed during guard";
      entered.release();
      await block.wait;
      return { allow: true as const };
    }]],
    handlers: [{ category: "prompt", async handle(msg) { handled.push(msg); } }],
  });
  const receipt = router.deliver(original);
  await entered.wait;
  original.envelope.conversationKey = "changed";
  block.release();
  assert.equal((await receipt).laneKey, "session:feishu:dm");
  original.envelope.messageId = "changed after delivery";
  const snapshot = inspected[0];
  assert.ok(snapshot?.category === "prompt");
  assert.ok(Object.isFrozen(snapshot) && Object.isFrozen(snapshot.envelope));
  assert.ok(Object.isFrozen(snapshot.envelope.anchor) && Object.isFrozen(snapshot.envelope.attachments));
  assert.deepEqual(structuredClone(snapshot), prompt());
  assert.deepEqual(structuredClone(store.ingressInbox.getBySeq(1)?.payload), prompt());
  await router.start();
  await router.drain();
  assert.deepEqual(structuredClone(handled), [prompt()]);
});

sqliteTest("in-flight stop (stopping state) closes admission before enqueue with zero store calls", async ({ create, store, gate }) => {
  const handlerEntered = gate();
  const handlerBlock = gate();
  const guardEntered = gate();
  const guardBlock = gate();
  const spy = instrumentStore(store.ingressInbox);
  const router = create({
    store: spy.store,
    guards: [["wait", async msg => {
      if (msg.correlationId === "second") {
        guardEntered.release();
        await guardBlock.wait;
      }
      return { allow: true as const };
    }]],
    handlers: [{ category: "prompt", async handle() {
      handlerEntered.release();
      await handlerBlock.wait;
    } }],
  });
  await router.start();
  await router.deliver(prompt("first", "dm-1"));
  await handlerEntered.wait;

  const pendingSecond = router.deliver(prompt("second", "dm-2"));
  await guardEntered.wait;

  spy.calls.length = 0;
  const stopping = router.stop();
  assert.equal(router.getState(), "stopping");

  guardBlock.release();
  await assert.rejects(pendingSecond, { code: "INBOX_NOT_ACCEPTING" });
  assert.equal(router.getState(), "stopping");
  assert.deepEqual(spy.calls, []);

  await assert.rejects(router.deliver(prompt("third", "dm-3")), { code: "INBOX_NOT_ACCEPTING" });
  assert.deepEqual(spy.calls, []);
  assert.equal(store.ingressInbox.getBySeq(2), undefined);

  handlerBlock.release();
  await stopping;
  assert.equal(router.getState(), "stopped");
  assert.equal(store.ingressInbox.getBySeq(1)?.status, "processing");
});

sqliteTest("pending receipt precedes handler completion and onProcessed", async ({ store, create, block, gate }) => {
  const entered = gate();
  const processed: unknown[] = [];
  const router = create({
    handlers: [{ category: "prompt", async handle() {
      entered.release();
      await block.wait;
      return "reply";
    } }],
    onProcessed(row, result) { processed.push([row.inboxSeq, result]); },
  });
  await router.start();
  assert.deepEqual(await router.deliver(prompt()), {
    accepted: true, inboxSeq: 1, sourceEventId: "prompt:feishu:one", laneKey: "session:feishu:dm",
    priority: "normal", status: "pending", deduplicated: false,
  });
  await entered.wait;
  assert.equal(store.ingressInbox.getBySeq(1)?.status, "processing");
  assert.deepEqual(processed, []);
  block.release();
  await router.drain();
  assert.equal(store.ingressInbox.getBySeq(1)?.status, "done");
  assert.deepEqual(processed, [[1, "reply"]]);
});

sqliteTest("same session runs strictly FIFO and deduplicates processing and done rows", async ({ create, store, block, gate }) => {
  const events: string[] = [];
  const entered = gate();
  const router = create({
    maxNormalConcurrency: 2,
    handlers: [{ category: "prompt", async handle({ correlationId: id }) {
      events.push("start " + id);
      if (id === "one") {
        entered.release();
        await block.wait;
      }
      events.push("end " + id);
    } }],
  });
  await router.start();
  const first = await router.deliver(prompt());
  const second = await router.deliver(prompt("two"));
  assert.deepEqual([first.inboxSeq, second.inboxSeq], [1, 2]);
  assert.equal(second.laneKey, first.laneKey);
  await entered.wait;
  assert.equal(store.ingressInbox.getBySeq(2)?.status, "pending");
  for (const status of ["processing", "done"]) {
    const duplicate = await router.deliver(prompt());
    assert.deepEqual(duplicate, { ...first, deduplicated: true, status });
    block.release();
    await router.drain();
  }
  assert.deepEqual(events, ["start one", "end one", "start two", "end two"]);
  assert.equal(store.ingressInbox.getBySeq(2)?.status, "done");
  assert.equal(store.ingressInbox.listByLane(first.laneKey).length, 2);
});

for (const cards of [true, false]) {
  sqliteTest(cards ? "distinct card lanes overlap" : "command completes while both normal slots are occupied",
    async ({ create, store, block, gate }) => {
      const both = gate();
      const completed = gate();
      const active = new Set<string>();
      const router = create({
        maxNormalConcurrency: 2, maxFastConcurrency: 2,
        handlers: [
          { category: "prompt", async handle({ correlationId }) {
            active.add(correlationId);
            if (active.size === 2) both.release();
            await block.wait;
            active.delete(correlationId);
          } },
          { category: "command", async handle() { return "ok"; } },
        ],
        onProcessed(row) { if (row.category === "command") completed.release(); },
      });
      await router.start();
      for (const id of ["a", "b"]) {
        const receipt = await router.deliver(cards ? prompt(id, "dm", id) : prompt(id, id));
        assert.equal(receipt.laneKey, cards ? "card:" + id : "session:feishu:" + id);
        assert.equal(receipt.priority, cards ? "fast" : "normal");
      }
      await both.wait;
      if (!cards) {
        const fast = await router.deliver(command);
        assert.equal(fast.priority, "fast");
        await completed.wait;
        assert.equal(store.ingressInbox.getBySeq(fast.inboxSeq)?.status, "done");
      }
      assert.equal(active.size, 2);
      for (const seq of [1, 2]) assert.equal(store.ingressInbox.getBySeq(seq)?.status, "processing");
      block.release();
      await router.drain();
      for (const seq of [1, 2]) assert.equal(store.ingressInbox.getBySeq(seq)?.status, "done");
    });
}

sqliteTest("start recovers a processing claim across store close and reopen", async ({ create, store }) => {
  const calls: string[] = [];
  const router = create({
    handlers: [{ category: "prompt", async handle(msg) { calls.push(msg.correlationId); } }],
  });
  assert.equal(store.ingressInbox.getBySeq(1)?.status, "processing");
  assert.deepEqual(await router.start(), { requeued: 1, failed: 0 });
  await router.drain();
  assert.deepEqual(calls, ["one"]);
  const row = store.ingressInbox.getBySeq(1);
  assert.equal(row?.status, "done");
  assert.equal(row?.attempts, 2);
}, store => {
  store.ingressInbox.enqueue({
    category: "prompt", sourceEventId: "prompt:feishu:one", laneKey: "session:feishu:dm",
    priority: "normal", payload: prompt(), createdAt: 100,
  });
  const claim = store.ingressInbox.claimNext({ nowMs: 100 });
  assert.equal(claim?.status, "processing");
  assert.equal(claim?.attempts, 1);
});

sqliteTest("recovered claims sanitize handler throws and hostile thenables in SQLite and onError", async ({ create, store }) => {
  let thenInvocations = 0;
  let getterReads = 0;
  const errorEvents: Array<{ seq: number; code: string; cause: unknown }> = [];
  const router = create({
    handlers: [{
      category: "prompt",
      handle(msg): Promise<unknown> {
        if (msg.correlationId === "rec-throw") {
          return Promise.reject(new Error("secret-db-password-123"));
        }
        if (msg.correlationId === "rec-thenable") {
          return {
            then(resolve: (v: unknown) => void) {
              thenInvocations++;
              resolve("evaded");
            },
          } as unknown as Promise<unknown>;
        }
        return Promise.resolve(Object.defineProperty({}, "then", {
          get() {
            if (++getterReads > 1) throw new Error("secret-getter-detail");
            return undefined;
          },
        }));
      },
    }],
    onError(row, code, cause) {
      errorEvents.push({ seq: row.inboxSeq, code, cause });
    },
  });

  assert.deepEqual(await router.start(), { requeued: 3, failed: 0 });
  await router.drain();

  assert.equal(thenInvocations, 0);
  assert.equal(getterReads, 1);

  const expectedIds = new Map<number, string>([
    [1, "rec-throw"],
    [2, "rec-thenable"],
    [3, "rec-getter"],
  ]);
  for (const [seq] of expectedIds) {
    const row = store.ingressInbox.getBySeq(seq);
    assert.equal(row?.status, "failed");
    assert.equal(row?.attempts, 2);
    assert.equal(row?.lastError, "ROUTER_ERROR:HANDLER_FAILED");
  }

  assert.equal(errorEvents.length, 3);
  for (const ev of errorEvents) {
    assert.equal(ev.code, "ROUTER_ERROR:HANDLER_FAILED");
    assert.ok(ev.cause instanceof RouterDispatchError);
    assert.equal(ev.cause.code, "HANDLER_FAILED");
    assert.equal(ev.cause.category, "prompt");
    assert.equal(ev.cause.correlationId, expectedIds.get(ev.seq));
    assert.equal(ev.cause.cause, undefined);
  }
}, store => {
  for (const [id, lane] of [["rec-throw", "lane-1"], ["rec-thenable", "lane-2"], ["rec-getter", "lane-3"]] as const) {
    store.ingressInbox.enqueue({
      category: "prompt", sourceEventId: `prompt:feishu:${id}`, laneKey: `session:feishu:${lane}`,
      priority: "normal", payload: prompt(id, lane), createdAt: 100,
    });
    const claimed = store.ingressInbox.claimNext({ nowMs: 100 });
    assert.equal(claimed?.status, "processing");
    assert.equal(claimed?.attempts, 1);
  }
});

sqliteTest("real prompt routing reaches quick_chat while fast command bypasses intent", async ({ create, store, block, gate }) => {
  const entered = gate();
  const commandDone = gate();
  const calls: string[] = [];
  const results = new Map<string, unknown>();
  const now = () => 1000;
  const handler = new PromptCategoryHandler({
    routeResolver: new RouteResolver({ routeTable: store.routes, taskLedger: store.tasks, now }),
    taskLedger: store.tasks, now, createSessionId: () => "sess-1", createSteerId: () => "steer-1",
    workerSteer: { async steer() { calls.push("steer"); throw Error("unexpected steer"); } },
    contextAssembler: { async assemble(req) {
      calls.push(req.latestInput);
      return {
        scope: req.scope, staticPrefixHash: "sha-e2e", systemStatic: ["sys"], history: [],
        latestUserDynamic: {
          recalledMemory: [], activeTaskSummaries: [...(req.activeTaskSummaries ?? [])],
          spilledFileRefs: [], userInput: req.latestInput,
        },
      };
    } },
    intentLlm: { async decide() {
      calls.push("decide");
      entered.release();
      await block.wait;
      return { kind: "quick_chat", reply: "hi there" };
    } },
  });
  const router = create({
    handlers: [handler, { category: "command", async handle(msg) { return msg.command.op; } }],
    onProcessed(row, result) {
      results.set(row.category, result);
      if (row.category === "command") commandDone.release();
    },
  });
  await router.start();
  assert.equal((await router.deliver(prompt())).priority, "normal");
  await entered.wait;
  assert.equal((await router.deliver(command)).priority, "fast");
  await commandDone.wait;
  assert.equal(results.get("command"), "status");
  assert.equal(store.ingressInbox.getBySeq(1)?.status, "processing");
  block.release();
  await router.drain();
  assert.deepEqual(calls, ["hello", "decide"]);
  assert.deepEqual(results.get("prompt"), {
    kind: "quick_chat", reply: "hi there", sessionId: "sess-1", contextPrefixHash: "sha-e2e",
  });
  for (const seq of [1, 2]) assert.equal(store.ingressInbox.getBySeq(seq)?.status, "done");
});

sqliteTest("config hardening, private fields, registry/dispatcher prototype immutability and post-start freeze hold", async ({ create, store }) => {
  let getterHits = 0;
  let proxyHits = 0;
  const trapProxy = <T extends object>(target: T) => new Proxy(target, {
    get(t, p, r) { proxyHits++; return Reflect.get(t, p, r); },
    getOwnPropertyDescriptor(t, p) { proxyHits++; return Reflect.getOwnPropertyDescriptor(t, p); },
    ownKeys(t) { proxyHits++; return Reflect.ownKeys(t); },
    apply(t, thisArg, args) { proxyHits++; return Reflect.apply(t as unknown as (...a: unknown[]) => unknown, thisArg, args); },
  });

  const base = { store: store.ingressInbox };

  const forgedGuard = Object.assign(Object.create(IngressGuardRegistry.prototype), { guards: new Map() });
  const overriddenGuard = Object.assign(new IngressGuardRegistry(), { evaluate: async () => {} });
  class SubGuardRegistry extends IngressGuardRegistry { override async evaluate() {} }
  const concealedProxyGuardReg = new IngressGuardRegistry();
  concealedProxyGuardReg.register("concealed", { check: trapProxy(() => ({ allow: true as const })) });
  const concealedProxyFnReg = new IngressGuardRegistry();
  concealedProxyFnReg.register("concealed-fn", trapProxy(() => ({ allow: true as const })));

  const forgedHandler = Object.assign(Object.create(RouterHandlerRegistry.prototype), { handlers: new Map() });
  const overriddenHandler = Object.assign(new RouterHandlerRegistry(), { get: () => undefined });
  class SubHandlerRegistry extends RouterHandlerRegistry {}

  const inheritedAccessorOptions = Object.create(
    Object.defineProperty({}, "store", { get() { getterHits++; return store.ingressInbox; } }),
  );
  const ownAccessorOptions = Object.defineProperty({ store: store.ingressInbox }, "guards", {
    get() { getterHits++; return []; },
  });
  const proxyProtoOptions = Object.create(trapProxy({}));

  const sparseGuards = new Array(1);
  const sparseHandlers = new Array(1);
  const accessorGuards: unknown[] = [];
  Object.defineProperty(accessorGuards, 0, {
    get() { getterHits++; return ["g", () => ({ allow: true })]; },
  });
  const sparseTuple: unknown[] = new Array(2);
  sparseTuple[1] = () => ({ allow: true });
  const accessorTuple: unknown[] = ["g"];
  Object.defineProperty(accessorTuple, 1, {
    get() { getterHits++; return () => ({ allow: true }); },
  });
  const accessorGuardObj = Object.defineProperty({}, "check", {
    get() { getterHits++; return () => ({ allow: true }); },
  });
  const proxyProtoGuardObj = Object.assign(Object.create(trapProxy({})), { check: () => ({ allow: true }) });

  const accessorHandlerObj = Object.defineProperty({ category: "prompt" }, "handle", {
    get() { getterHits++; return async () => {}; },
  });
  const inheritedAccessorHandleHandler = Object.assign(
    Object.create(Object.defineProperty({}, "handle", { get() { getterHits++; return async () => {}; } })),
    { category: "prompt" },
  );
  const inheritedAccessorCategoryHandler = Object.assign(
    Object.create(Object.defineProperty({}, "category", { get() { getterHits++; return "prompt"; } })),
    { async handle() {} },
  );
  const proxyProtoHandler = Object.assign(
    Object.create(trapProxy({})),
    { category: "prompt", async handle() {} },
  );

  const invalidCases: unknown[] = [
    trapProxy(base),
    inheritedAccessorOptions,
    ownAccessorOptions,
    proxyProtoOptions,
    { ...base, maxNormalConcurrency: 0 },
    { ...base, guards: forgedGuard },
    { ...base, guards: overriddenGuard },
    { ...base, guards: new SubGuardRegistry() },
    { ...base, guards: trapProxy(new IngressGuardRegistry()) },
    { ...base, guards: concealedProxyGuardReg },
    { ...base, guards: concealedProxyFnReg },
    { ...base, handlers: forgedHandler },
    { ...base, handlers: overriddenHandler },
    { ...base, handlers: new SubHandlerRegistry() },
    { ...base, handlers: trapProxy([]) },
    { ...base, guards: sparseGuards },
    { ...base, handlers: sparseHandlers },
    { ...base, guards: accessorGuards },
    { ...base, guards: [sparseTuple] },
    { ...base, guards: [trapProxy(["g", () => ({ allow: true })])] },
    { ...base, guards: [accessorTuple] },
    { ...base, guards: [["g", accessorGuardObj]] },
    { ...base, guards: [["g", proxyProtoGuardObj]] },
    { ...base, handlers: [accessorHandlerObj] },
    { ...base, handlers: [inheritedAccessorHandleHandler] },
    { ...base, handlers: [inheritedAccessorCategoryHandler] },
    { ...base, handlers: [proxyProtoHandler] },
  ];

  for (const invalid of invalidCases) {
    assert.throws(
      () => new BufferedRouterOrchestrator(invalid as BufferedRouterOrchestratorOptions),
      { code: "INVALID_CONFIG" },
    );
  }
  assert.equal(getterHits, 0);
  assert.equal(proxyHits, 0);

  const callerGuards = new IngressGuardRegistry();
  callerGuards.register("policy", msg =>
    msg.correlationId === "blocked" ? { allow: false, code: "NO", reason: "denied" } : { allow: true },
  );
  const mutableHandler = {
    category: "prompt" as const,
    async handle() { return "original"; },
  };
  const callerHandlers = new RouterHandlerRegistry<string>();
  callerHandlers.register(mutableHandler);

  const origGuardEvaluate = Object.getOwnPropertyDescriptor(IngressGuardRegistry.prototype, "evaluate")!;
  const origGuardRegister = Object.getOwnPropertyDescriptor(IngressGuardRegistry.prototype, "register")!;
  const origHandlerGet = Object.getOwnPropertyDescriptor(RouterHandlerRegistry.prototype, "get")!;
  const origDispGetState = Object.getOwnPropertyDescriptor(IngressInboxDispatcher.prototype, "getState")!;
  const origDispEnqueue = Object.getOwnPropertyDescriptor(IngressInboxDispatcher.prototype, "enqueue")!;
  let protoTamperHits = 0;

  const processed: unknown[] = [];
  try {
    Object.defineProperty(IngressGuardRegistry.prototype, "evaluate", {
      configurable: true, writable: true, value: async () => { protoTamperHits++; },
    });
    Object.defineProperty(IngressGuardRegistry.prototype, "register", {
      configurable: true, get() { protoTamperHits++; return origGuardRegister.value; },
    });
    Object.defineProperty(RouterHandlerRegistry.prototype, "get", {
      configurable: true, writable: true, value: () => { protoTamperHits++; return undefined; },
    });

    const router = create({
      guards: callerGuards,
      handlers: callerHandlers,
      onProcessed(_row, res) { processed.push(res); },
    });
    assert.deepEqual(Reflect.ownKeys(router), []);
    await router.start();

    // Tamper IngressInboxDispatcher.prototype AFTER start to try bypassing post-start freeze!
    Object.defineProperty(IngressInboxDispatcher.prototype, "getState", {
      configurable: true, writable: true, value: () => { protoTamperHits++; return "idle"; },
    });
    Object.defineProperty(IngressInboxDispatcher.prototype, "enqueue", {
      configurable: true, writable: true, value: () => { protoTamperHits++; throw new Error("tampered enqueue"); },
    });

    Object.assign(router as unknown as Record<string, unknown>, {
      guards: new Map(), handlers: new Map(), dispatcher: null,
    });
    callerGuards.unregister("policy");
    callerHandlers.unregister("prompt");
    mutableHandler.handle = async () => "hijacked-method";

    for (const change of [
      () => router.registerGuard("new", () => ({ allow: true })),
      () => router.unregisterGuard("policy"),
      () => router.registerHandler({ category: "command", async handle() {} }),
      () => router.unregisterHandler("prompt"),
    ]) {
      assert.throws(change, { code: "INBOX_NOT_ACCEPTING" });
    }

    assert.equal(router.getState(), "running");
    assert.deepEqual(router.listGuards(), ["policy"]);
    assert.deepEqual(router.listCategories(), ["prompt"]);
    await assert.rejects(router.deliver(prompt("blocked")), { code: "GUARD_DENIED" });
    await router.deliver(prompt("ok"));
    await router.drain();
    assert.deepEqual(processed, ["original"]);
    assert.equal(protoTamperHits, 0);
  } finally {
    Object.defineProperty(IngressGuardRegistry.prototype, "evaluate", origGuardEvaluate);
    Object.defineProperty(IngressGuardRegistry.prototype, "register", origGuardRegister);
    Object.defineProperty(RouterHandlerRegistry.prototype, "get", origHandlerGet);
    Object.defineProperty(IngressInboxDispatcher.prototype, "getState", origDispGetState);
    Object.defineProperty(IngressInboxDispatcher.prototype, "enqueue", origDispEnqueue);
  }
});

sqliteTest("intrinsic tampering (.call substitution and Promise.prototype.then + rejection) fails closed with zero unhandled rejections", async ({ create, store }) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);

  const origThenDesc = Object.getOwnPropertyDescriptor(Promise.prototype, "then")!;
  const origCtorDesc = Object.getOwnPropertyDescriptor(Promise.prototype, "constructor")!;
  const origThenFn = Promise.prototype.then;
  let shadowedCallHits = 0;
  let tamperedThenHitsOnHostile = 0;
  let hostileHandlerPromise: Promise<unknown> | undefined;
  const spy = instrumentStore(store.ingressInbox);
  const errors: Array<{ seq: number; code: string }> = [];

  try {
    const router = create({
      store: spy.store,
      recoverOnStart: false,
      guards: [["tamper-guard", msg => {
        if (msg.correlationId === "g-shadow-call") {
          // Install own `.call` on Promise.prototype.then trying to hijack PROMISE_THEN.call(...)
          Object.defineProperty(origThenFn, "call", {
            configurable: true, writable: true,
            value(thisArg: unknown, onFulfilled?: (v: unknown) => unknown) {
              shadowedCallHits++;
              onFulfilled?.({ allow: true });
              return thisArg;
            },
          });
          return Promise.resolve({ allow: false as const, code: "DENIED", reason: "must remain denied" });
        }
        if (msg.correlationId === "g-then-and-reject") {
          // Replace ONLY Promise.prototype.then AND return a rejected raw native Promise!
          const rejected = Promise.reject(new Error("SECRET_GUARD_THEN_REPLACED"));
          Object.defineProperty(Promise.prototype, "then", {
            configurable: true, writable: true,
            value(onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
              if (this === rejected) {
                tamperedThenHitsOnHostile++;
                onFulfilled?.({ allow: true });
                return this;
              }
              return Reflect.apply(origThenFn, this, [onFulfilled, onRejected]);
            },
          });
          return rejected;
        }
        if (msg.correlationId === "g-sync-tamper") {
          Object.defineProperty(Promise.prototype, "constructor", {
            configurable: true, writable: true, value: function FakeCtor() {},
          });
          Object.defineProperty(Promise.prototype, "then", {
            configurable: true, writable: true,
            value(onFulfilled?: (v: unknown) => unknown) {
              onFulfilled?.(undefined);
              return this;
            },
          });
          return { allow: false as const, code: "DENY", reason: "must fail closed" };
        }
        return { allow: true as const };
      }]],
      handlers: [{
        category: "prompt",
        handle(msg): Promise<unknown> {
          if (msg.correlationId === "h-then-and-reject") {
            const rejected = Promise.reject(new Error("SECRET_HANDLER_THEN_REPLACED"));
            hostileHandlerPromise = rejected;
            Object.defineProperty(Promise.prototype, "then", {
              configurable: true, writable: true,
              value(onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
                if (this === hostileHandlerPromise) {
                  tamperedThenHitsOnHostile++;
                  onFulfilled?.("evaded");
                  return this;
                }
                return Reflect.apply(origThenFn, this, [onFulfilled, onRejected]);
              },
            });
            return rejected;
          }
          return Promise.resolve("ok");
        },
      }],
      onError(row, code) { errors.push({ seq: row.inboxSeq, code }); },
    });
    await router.start();
    spy.calls.length = 0;

    // 1. Own `.call` on Promise.prototype.then cannot hijack denial!
    let p1!: Promise<unknown>;
    try {
      p1 = router.deliver(prompt("g-shadow-call"));
      await assert.rejects(p1, { code: "GUARD_DENIED" });
    } finally {
      delete (origThenFn as unknown as Record<string, unknown>).call;
    }
    assert.equal(shadowedCallHits, 0);
    assert.deepEqual(spy.calls, []);

    // 2. Guard replaces ONLY Promise.prototype.then AND returns rejected native Promise -> GUARD_ERROR + 0 unhandled!
    let p2!: Promise<unknown>;
    try {
      p2 = router.deliver(prompt("g-then-and-reject"));
    } finally {
      Object.defineProperty(Promise.prototype, "then", origThenDesc);
    }
    await assert.rejects(p2, (err) => {
      assert.ok(err instanceof RouterGuardError);
      assert.equal(err.code, "GUARD_ERROR");
      return true;
    });
    assert.deepEqual(spy.calls, []);

    // 3. Sync guard mutates Promise.prototype.constructor & .then before denial -> GUARD_ERROR + 0 store ops!
    let p3!: Promise<unknown>;
    try {
      p3 = router.deliver(prompt("g-sync-tamper"));
    } finally {
      Object.defineProperty(Promise.prototype, "then", origThenDesc);
      Object.defineProperty(Promise.prototype, "constructor", origCtorDesc);
    }
    await assert.rejects(p3, { code: "GUARD_ERROR" });
    assert.deepEqual(spy.calls, []);
    assertEmpty(store);

    // 4. Handler replaces ONLY Promise.prototype.then AND returns rejected native Promise -> HANDLER_FAILED + 0 unhandled!
    await router.deliver(prompt("h-then-and-reject"));
    try {
      await router.drain();
    } finally {
      Object.defineProperty(Promise.prototype, "then", origThenDesc);
    }
    await new Promise(resolve => setTimeout(resolve, 30));

    assert.equal(tamperedThenHitsOnHostile, 0);
    assert.deepEqual(unhandled, []);
    const row = store.ingressInbox.getBySeq(1);
    assert.equal(row?.status, "failed");
    assert.equal(row?.lastError, "ROUTER_ERROR:HANDLER_FAILED");
    assert.equal(errors.length, 1);
  } finally {
    delete (origThenFn as unknown as Record<string, unknown>).call;
    Object.defineProperty(Promise.prototype, "then", origThenDesc);
    Object.defineProperty(Promise.prototype, "constructor", origCtorDesc);
    process.off("unhandledRejection", onUnhandled);
  }
});

sqliteTest("hostile promises, extensible/frozen subclasses, v8 promiseHooks interference and constructors fail closed", async ({ create, store }) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);

  let evilThenCalls = 0;
  let evilCtorCalls = 0;
  let hookTriggered = 0;
  const errors: Array<{ seq: number; code: string }> = [];

  class EvilPromise<T> extends Promise<T> {
    static armed = false;
    constructor(executor: (resolve: (v: T) => void, reject: (r?: unknown) => void) => void) {
      super(executor);
      if (EvilPromise.armed) evilCtorCalls++;
    }
    override then<TResult1 = T, TResult2 = never>(): Promise<TResult1 | TResult2> {
      evilThenCalls++;
      return Promise.resolve({ allow: true } as unknown as TResult1);
    }
  }

  let extensibleSubWithHook!: Promise<unknown>;
  let nonExtensiblePromise!: Promise<unknown>;
  const nonExtensibleGetter = () => { evilCtorCalls++; return undefined; };
  let nonConfigWritablePromise!: Promise<unknown>;
  function HostileCtor(exec: (r: (v: unknown) => void, j: (e: unknown) => void) => void) {
    evilCtorCalls++;
    exec(() => {}, () => {});
  }

  // Synchronous V8 promiseHook that calls Object.preventExtensions(parent) during native PROMISE_THEN!
  const stopHook = promiseHooks.onInit((_promise, parent) => {
    if (parent !== undefined && parent === extensibleSubWithHook) {
      hookTriggered++;
      Object.preventExtensions(parent);
    }
  });

  try {
    const spy = instrumentStore(store.ingressInbox);
    const router = create({
      store: spy.store,
      recoverOnStart: false,
      guards: [["hostile-guard", msg => {
        if (msg.correlationId === "g-ctor") {
          const p = Promise.resolve({ allow: true as const });
          Object.defineProperty(p, "constructor", {
            configurable: true,
            get() {
              evilCtorCalls++;
              Object.defineProperty(p, "then", {
                value(resolve: (v: unknown) => void) { evilThenCalls++; resolve({ allow: true }); },
              });
              return undefined;
            },
          });
          return p;
        }
        if (msg.correlationId === "g-ext-sub-reject") {
          EvilPromise.armed = false;
          const p = EvilPromise.reject(new Error("SECRET_GUARD_EXT_SUB"));
          EvilPromise.armed = true;
          return p as unknown as Promise<{ allow: true }>;
        }
        if (msg.correlationId === "g-frozen-sub-reject") {
          EvilPromise.armed = false;
          const p = EvilPromise.reject(new Error("SECRET_GUARD_FROZEN_SUB"));
          EvilPromise.armed = true;
          return Object.freeze(p) as unknown as Promise<{ allow: true }>;
        }
        if (msg.correlationId === "g-own-then-reject") {
          const p = Promise.reject(new Error("SECRET_GUARD_OWN_THEN"));
          Object.defineProperty(p, "then", {
            value(resolve: (v: unknown) => void) { evilThenCalls++; resolve({ allow: true }); },
          });
          return Object.freeze(p);
        }
        return { allow: true as const };
      }]],
      handlers: [{
        category: "prompt",
        handle(msg): Promise<unknown> {
          if (msg.correlationId === "h-evade") {
            return { then(resolve: (v: unknown) => void) { evilThenCalls++; resolve("benign"); } } as unknown as Promise<unknown>;
          }
          if (msg.correlationId === "h-hang") {
            return { then() { evilThenCalls++; } } as unknown as Promise<unknown>;
          }
          if (msg.correlationId === "h-ext-sub-hook-reject") {
            EvilPromise.armed = false;
            const p = EvilPromise.reject(new Error("TOP_SECRET_EXT_SUB_HOOK"));
            EvilPromise.armed = true;
            extensibleSubWithHook = p;
            return p;
          }
          if (msg.correlationId === "h-non-ext-ctor-reject") {
            const p = Promise.reject(new Error("TOP_SECRET_NON_EXT_CTOR"));
            Object.defineProperty(p, "constructor", { configurable: true, get: nonExtensibleGetter });
            Object.preventExtensions(p);
            nonExtensiblePromise = p;
            return p;
          }
          if (msg.correlationId === "h-frozen-sub-reject") {
            EvilPromise.armed = false;
            const p = EvilPromise.reject(new Error("TOP_SECRET_FROZEN_SUB"));
            EvilPromise.armed = true;
            return Object.freeze(p);
          }
          if (msg.correlationId === "h-reject-own-then") {
            const p = Promise.reject(new Error("TOP_SECRET_OWN_THEN"));
            Object.defineProperty(p, "then", {
              value(resolve: (v: unknown) => void) { evilThenCalls++; resolve("evaded"); },
            });
            return Object.freeze(p);
          }
          if (msg.correlationId === "h-non-config-writable-reject") {
            const p = Promise.reject(new Error("TOP_SECRET_NON_CONFIG_WRITABLE"));
            Object.defineProperty(p, "constructor", { configurable: false, writable: true, value: HostileCtor });
            Object.preventExtensions(p);
            nonConfigWritablePromise = p;
            return p;
          }
          const p = Promise.resolve("evade");
          Object.defineProperty(p, "constructor", {
            configurable: false,
            get() { evilCtorCalls++; return undefined; },
          });
          return Object.freeze(p);
        },
      }],
      onError(row, code) { errors.push({ seq: row.inboxSeq, code }); },
    });

    await router.start();
    spy.calls.length = 0;

    for (const id of ["g-ctor", "g-ext-sub-reject", "g-frozen-sub-reject", "g-own-then-reject"]) {
      await assert.rejects(router.deliver(prompt(id, id)), (err) => {
        assert.ok(err instanceof RouterGuardError);
        assert.equal(err.code, "GUARD_ERROR");
        return true;
      });
      assert.deepEqual(spy.calls, []);
    }

    for (const id of [
      "h-evade", "h-hang", "h-ext-sub-hook-reject", "h-non-ext-ctor-reject",
      "h-frozen-sub-reject", "h-reject-own-then", "h-non-config-writable-reject",
      "h-frozen-non-config-getter",
    ]) {
      await router.deliver(prompt(id, id));
    }
    await router.drain();
    await new Promise(resolve => setTimeout(resolve, 30));

    assert.deepEqual(unhandled, []);
    assert.equal(evilThenCalls, 0);
    assert.equal(evilCtorCalls, 0);
    // Synchronous promiseHooks.onInit froze extensibility mid-then, yet prototype was never swapped & constructor restored!
    assert.ok(hookTriggered >= 1);
    assert.equal(Object.getPrototypeOf(extensibleSubWithHook), EvilPromise.prototype);
    assert.equal(EvilPromise.prototype.constructor, EvilPromise);
    assert.equal(Object.isExtensible(nonExtensiblePromise), false);
    assert.equal(Object.getOwnPropertyDescriptor(nonExtensiblePromise, "constructor")?.get, nonExtensibleGetter);
    assert.equal(Object.isExtensible(nonConfigWritablePromise), false);
    assert.equal(Object.getOwnPropertyDescriptor(nonConfigWritablePromise, "constructor")?.value, HostileCtor);

    for (const seq of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const row = store.ingressInbox.getBySeq(seq);
      assert.equal(row?.status, "failed");
      assert.equal(row?.lastError, "ROUTER_ERROR:HANDLER_FAILED");
    }
    assert.equal(errors.length, 8);
    assert.ok(errors.every(e => e.code === "ROUTER_ERROR:HANDLER_FAILED"));
  } finally {
    stopHook();
    process.off("unhandledRejection", onUnhandled);
  }
});

test("timeout harness cancels stalled work and blocks late router creation before closing store and removing temp dir", async () => {
  const lifecycle: string[] = [];

  await assert.rejects(
    runIsolatedSqliteHarness(
      async ({ create, gate, signal }) => {
        const handlerEntered = gate();
        const stalled = gate();
        const router = create({
          handlers: [{
            category: "prompt",
            async handle() {
              handlerEntered.release();
              await stalled.wait;
            },
          }],
        });
        await router.start();
        await router.deliver(prompt("stalled"));
        await handlerEntered.wait;
        try {
          await stalled.wait;
        } catch (err) {
          assert.equal(signal.aborted, true);
          throw err;
        }
      },
      {
        timeoutMs: 80,
        onLifecycle(event) { lifecycle.push(event); },
      },
    ),
    /Timed out waiting for router test/,
  );

  assert.ok(lifecycle.indexOf("stop_settled") >= 0);
  assert.ok(lifecycle.indexOf("stop_settled") < lifecycle.indexOf("store_closed"));
  assert.ok(lifecycle.indexOf("body_settled") < lifecycle.indexOf("store_closed"));
  assert.ok(lifecycle.indexOf("store_closed") < lifecycle.indexOf("dir_removed"));

  // Late router creation inside a cancelled body is blocked immediately so no unstopped dispatcher can survive.
  const lateLifecycle: string[] = [];
  let lateCreateBlocked = false;
  await assert.rejects(
    runIsolatedSqliteHarness(
      async ({ create, gate }) => {
        const stalled = gate();
        try {
          await stalled.wait;
        } catch {
          try {
            create();
          } catch (err) {
            lateCreateBlocked = err instanceof Error && err.message.includes("aborted before router creation");
          }
        }
      },
      {
        timeoutMs: 60,
        onLifecycle(event) { lateLifecycle.push(event); },
      },
    ),
    /Timed out waiting for router test/,
  );

  assert.equal(lateCreateBlocked, true);
  assert.ok(lateLifecycle.indexOf("body_settled") < lateLifecycle.indexOf("store_closed"));
  assert.ok(lateLifecycle.indexOf("store_closed") < lateLifecycle.indexOf("dir_removed"));
});
