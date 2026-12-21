import assert from "node:assert/strict";
import test from "node:test";
import type { DownstreamIngressPort, IngressCategory, UnifiedIngressMessage } from "@holt/ingress-adapter";
import {
  IngressGuardRegistry, RouterDispatchError, RouterGuardError, RouterHandlerRegistry,
  RouterOrchestrator, type IngressGuard, type RouterCategoryHandler,
} from "./index.js";

const allow = () => ({ allow: true } as const);
const prompt = { category: "prompt" as const, handle: async () => "ok" };
const meta = { category: "prompt", correlationId: "id" };
const message = () => ({ ...meta, source: "web_prompt" } as UnifiedIngressMessage);
const unsupported = { ...meta, code: "UNSUPPORTED_CATEGORY", message: "No handler registered for category" };
const configure = (value: unknown) => new RouterOrchestrator(value as never);

class CountingHandlerRegistry<TResult = unknown> extends RouterHandlerRegistry<TResult> {
  lookups = 0;

  override get<TCategory extends IngressCategory>(
    category: TCategory,
  ): RouterCategoryHandler<TCategory, TResult> | undefined {
    this.lookups++;
    return super.get(category);
  }
}

function revoked() {
  const pair = Proxy.revocable({}, {});
  pair.revoke();
  return pair.proxy;
}

const trap = new Error("descriptor trap");
const trapped = new Proxy({}, { getOwnPropertyDescriptor() { throw trap; } });

test("defaults are independent, including explicit undefined", () => {
  const first = new RouterOrchestrator();
  const second = new RouterOrchestrator(undefined);
  first.registerGuard("auth", allow);
  first.registerHandler(prompt);
  for (const router of [second, new RouterOrchestrator({ guards: undefined, handlers: undefined })]) {
    assert.deepEqual(router.listGuards(), []);
    assert.deepEqual(router.listCategories(), []);
  }
});

test("registry mutations are visible in both directions", () => {
  const guards = new IngressGuardRegistry();
  const handlers = new RouterHandlerRegistry();
  const router = new RouterOrchestrator({ guards, handlers });
  guards.register("auth", allow);
  handlers.register(prompt);
  assert.deepEqual(router.listGuards(), ["auth"]);
  assert.deepEqual(router.listCategories(), ["prompt"]);
  router.unregisterGuard("auth");
  router.unregisterHandler("prompt");
  assert.equal(guards.has("auth"), false);
  assert.equal(handlers.has("prompt"), false);
});

test("arrays register once and preserve registry diagnostics", async () => {
  const guards: [string, IngressGuard][] = [[" auth ", allow]];
  const handlers = [prompt];
  const router = new RouterOrchestrator({ guards, handlers });
  guards.length = handlers.length = 0;
  assert.deepEqual(router.listGuards(), ["auth"]);
  assert.equal(await router.deliver(message()), "ok");
  assert.throws(() => configure({ guards: [["a", allow], [" a ", allow]] }),
    { code: "DUPLICATE_GUARD", details: ["a"] });
  assert.throws(() => configure({ handlers: [prompt, prompt] }),
    { code: "DUPLICATE_HANDLER", category: "prompt" });
});

test("rejects malformed configuration, forged registries, proxy arrays and forged traps", () => {
  let reads = 0;
  const getter = { get() { reads++; throw trap; } };
  class SubArray extends Array {}
  const forgedDispatch = new RouterDispatchError("UNSUPPORTED_CATEGORY", "forged");
  const forgedOptionsProxy = new Proxy({}, { getOwnPropertyDescriptor() { throw forgedDispatch; } });
  const hiddenGuardsProxy = new Proxy([["deny", () => ({ allow: false, code: "no", reason: "no" })]], {
    get(target, prop, receiver) {
      return prop === "length" ? 0 : Reflect.get(target, prop, receiver);
    },
  });
  const hiddenHandlersProxy = new Proxy([prompt], {
    get(target, prop, receiver) {
      return prop === "length" ? 0 : Reflect.get(target, prop, receiver);
    },
  });
  const forgedGuardReg = Object.create(IngressGuardRegistry.prototype);
  const forgedGuardArray = Object.setPrototypeOf([], IngressGuardRegistry.prototype);
  const forgedGuardShadowed = Object.assign(Object.create(IngressGuardRegistry.prototype), {
    guards: new Map(), evaluate: undefined,
  });
  const forgedHandlerReg = Object.create(RouterHandlerRegistry.prototype);
  const forgedHandlerArray = Object.setPrototypeOf([], RouterHandlerRegistry.prototype);
  const forgedHandlerShadowed = Object.assign(Object.create(RouterHandlerRegistry.prototype), {
    handlers: new Map(), get: undefined,
  });
  const proxiedGuardReg = new Proxy(new IngressGuardRegistry(), {});
  const proxiedHandlerReg = new Proxy(new RouterHandlerRegistry(), {});
  for (const value of [
    null, 1, false, "x", [], new class {}(), { ["__proto__"]: null }, revoked(),
    { guards: null }, { handlers: {} }, { guards: revoked() }, { handlers: trapped },
    { guards: forgedGuardReg }, { guards: forgedGuardArray }, { guards: forgedGuardShadowed }, { guards: proxiedGuardReg },
    { handlers: forgedHandlerReg }, { handlers: forgedHandlerArray }, { handlers: forgedHandlerShadowed }, { handlers: proxiedHandlerReg },
    { guards: hiddenGuardsProxy }, { handlers: hiddenHandlersProxy },
    { guards: [new Proxy(["a", allow], {})] },
    { guards: new SubArray() }, { handlers: new SubArray() }, { guards: [SubArray.of<unknown>("a", allow)] },
    { guards: Array(1) }, { handlers: Array(1) }, { handlers: [{}] },
    { guards: [["a"]] }, { guards: [["a", allow, 1]] }, { guards: [["", allow]] },
    { guards: [[, allow]] }, { guards: [["a", ,]] }, { guards: [null] },
    Object.defineProperty({}, "guards", getter), Object.defineProperty({}, "handlers", getter),
    { guards: Object.defineProperty([], "0", getter) }, { handlers: Object.defineProperty([], "0", getter) },
    ...["0", "1"].map(key => ({ guards: [Object.defineProperty(["a", allow], key, getter)] })),
  ]) {
    assert.throws(() => configure(value), { name: "RouterDispatchError", code: "INVALID_CONFIG" });
  }
  assert.throws(() => configure(trapped), { code: "INVALID_CONFIG", cause: trap });
  assert.throws(() => configure(forgedOptionsProxy), { code: "INVALID_CONFIG", cause: forgedDispatch });
  const throwingHandler = { get category(): "prompt" { throw trap; }, handle: async () => "ok" };
  assert.throws(() => configure({ handlers: [throwingHandler] }), { code: "INVALID_CONFIG", cause: trap });
  assert.equal(reads, 0);
});

test("port delivers all source pairs without reading payloads and delegates registration", async () => {
  const router = new RouterOrchestrator<string>();
  const port: DownstreamIngressPort<string> = router;
  let calls = 0;
  router.registerGuard("auth", () => { calls++; return allow(); });
  const categories = ["prompt", "command", "scheduled_wake"] as const;
  for (const category of categories) router.registerHandler({ category, handle: async () => category });
  assert.deepEqual(router.listCategories(), categories);
  assert.deepEqual(router.listGuards(), ["auth"]);
  let reads = 0;
  for (const [category, source] of [
    ["prompt", "web_prompt"], ["prompt", "feishu_prompt"],
    ["command", "command"], ["scheduled_wake", "scheduled_wake"],
  ] as const) {
    const input = { category, source, correlationId: "id" } as UnifiedIngressMessage;
    for (const key of ["envelope", "receivedAt", "command", "wake", "payload"]) {
      Object.defineProperty(input, key, { get() { reads++; throw trap; } });
    }
    assert.equal(await port.deliver(input), category);
  }
  assert.equal(reads, 0);
  assert.equal(calls, 4);
  assert.equal(router.unregisterGuard("auth"), true);
  assert.equal(router.unregisterGuard("auth"), false);
  assert.equal(router.unregisterHandler("command"), true);
  assert.equal(router.unregisterHandler("command"), false);
});

test("invalid entries and forged trap errors never reach guards or lookup", async () => {
  const handlers = new CountingHandlerRegistry();
  handlers.register(prompt);
  let calls = 0;
  const router = new RouterOrchestrator({ handlers, guards: [["auth", () => { calls++; return allow(); }]] });
  let reads = 0;
  const forgedDispatch = new RouterDispatchError("UNSUPPORTED_CATEGORY", "forged");
  const forgedMessageProxy = new Proxy({}, { getOwnPropertyDescriptor() { throw forgedDispatch; } });
  const inputs: unknown[] = [null, 0, [], new class {}(), revoked(), { ...message(), ["__proto__"]: {} },
    { ...message(), category: "other" }, { ...message(), category: "command" },
    { ...message(), category: "scheduled_wake", source: "command" }];
  for (const key of ["category", "source", "correlationId"]) {
    const missing = message();
    Reflect.deleteProperty(missing, key);
    inputs.push(missing, Object.assign(Object.create(message()), missing),
      { ...message(), [key]: "  " }, { ...message(), [key]: 1 },
      Object.defineProperty(message(), key, { get() { reads++; throw trap; } }));
  }
  for (const input of inputs) {
    await assert.rejects(router.deliver(input as UnifiedIngressMessage), { code: "INVALID_MESSAGE" });
  }
  await assert.rejects(router.deliver(trapped as UnifiedIngressMessage), { code: "INVALID_MESSAGE", cause: trap });
  await assert.rejects(router.deliver(forgedMessageProxy as UnifiedIngressMessage),
    { code: "INVALID_MESSAGE", cause: forgedDispatch });
  await assert.rejects(router.deliver({ ...message(), source: "command" } as UnifiedIngressMessage),
    { code: "INVALID_MESSAGE", ...meta });
  assert.equal(reads, 0);
  assert.equal(calls, 0);
  assert.equal(handlers.lookups, 0);
});

for (const code of ["GUARD_DENIED", "GUARD_ERROR"]) {
  test(`${code} propagates by identity before any lookup`, async () => {
    const handlers = new CountingHandlerRegistry();
    const guards = new IngressGuardRegistry();
    guards.register("auth", () => {
      if (code === "GUARD_ERROR") throw trap;
      return { allow: false, code: "blocked", reason: "denied" };
    });
    const evaluate = guards.evaluate.bind(guards);
    let original: unknown;
    guards.evaluate = async input => {
      try { await evaluate(input); } catch (error) { original = error; throw error; }
    };
    const router = new RouterOrchestrator({ guards, handlers });
    await assert.rejects(router.deliver(message()), error =>
      error instanceof RouterGuardError && error === original && error.code === code);
    assert.equal(handlers.lookups, 0);
  });
}

test("lookup happens once after async authorization using captured metadata", async () => {
  const handlers = new CountingHandlerRegistry();
  const router = new RouterOrchestrator({ handlers });
  await assert.rejects(router.deliver(message()), unsupported);
  handlers.lookups = 0;
  let release!: () => void;
  router.registerGuard("wait", async input => {
    Object.assign(input, { category: "command", correlationId: "changed" });
    await new Promise<void>(resolve => { release = resolve; });
    return allow();
  });
  const first = router.deliver(message());
  assert.equal(handlers.lookups, 0);
  handlers.register(prompt);
  release();
  assert.equal(await first, "ok");
  const second = router.deliver(message());
  assert.equal(handlers.lookups, 1);
  handlers.unregister("prompt");
  release();
  await assert.rejects(second, unsupported);
  assert.equal(handlers.lookups, 2);
});

test("preserves private receiver, message identity and exact results", async () => {
  const input = message();
  for (const result of [0, false, "", null, undefined, {}, { then: "plain-data" }]) {
    class Handler {
      readonly category = "prompt";
      #result = result;
      async handle(value: UnifiedIngressMessage) {
        assert.equal(this, handler);
        assert.equal(value, input);
        return this.#result;
      }
    }
    const handler = new Handler();
    assert.equal(await new RouterOrchestrator({ handlers: [handler] }).deliver(input), result);
  }
});

test("handler failures and hostile stateful thenable results always produce fresh sanitized errors", async () => {
  const secret = "sk-live-secret-123";
  const failure = new Error(secret);
  const forged = new RouterGuardError("GUARD_DENIED", secret, {
    guardName: secret, guardCode: secret, reason: secret,
  });
  let inspections = 0;
  const hostile = new Proxy({}, {
    getPrototypeOf() { inspections++; throw failure; },
    get() { inspections++; throw failure; },
  });
  const makeStatefulThenable = () => {
    let n = 0;
    return {
      get then() {
        n++;
        if (n === 1) return undefined;
        throw failure;
      },
    };
  };
  const makeInheritedThenable = () => Object.create(makeStatefulThenable());
  const makeProxiedThenable = () => {
    let n = 0;
    return new Proxy({}, {
      get(target, prop, receiver) {
        if (prop === "then") {
          n++;
          if (n === 1) return undefined;
          throw failure;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
  };
  const makeInheritedProxiedThenable = () => Object.create(makeProxiedThenable());
  const seen = new Set<unknown>();
  for (const handle of [
    () => { throw failure; }, async () => { throw failure; }, () => { throw revoked(); },
    () => { throw forged; }, () => { throw hostile; },
    () => ({ then() { throw failure; } }),
    () => ({ then(_: unknown, reject: (reason: unknown) => void) { queueMicrotask(() => reject(failure)); } }),
    async () => makeStatefulThenable(),
    async () => makeInheritedThenable(),
    async () => makeProxiedThenable(),
    async () => makeInheritedProxiedThenable(),
    () => makeStatefulThenable(),
    undefined,
  ]) {
    const handler = { ...prompt };
    const router = new RouterOrchestrator({ handlers: [handler] });
    router.registerGuard("mutate", input => {
      Object.assign(input, { category: "command", correlationId: secret });
      return allow();
    });
    Object.defineProperty(handler, "handle", handle ? { value: handle } : { get() { throw failure; } });
    await assert.rejects(router.deliver(message()), error => {
      assert.ok(error instanceof RouterDispatchError);
      assert.ok(!seen.has(error));
      seen.add(error);
      assert.equal(error.code, "HANDLER_FAILED");
      assert.equal(error.message, "Category handler execution failed");
      assert.equal(error.phase, "handler");
      assert.equal(error.category, meta.category);
      assert.equal(error.correlationId, meta.correlationId);
      assert.deepEqual(error.details, []);
      assert.equal(Object.hasOwn(error, "cause"), false);
      assert.equal(error.cause, undefined);
      return true;
    });
  }
  assert.equal(inspections, 0);
});

test("inherited details getter cannot disrupt dispatch errors", async () => {
  const router = new RouterOrchestrator();
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, "details");
  Object.defineProperty(Object.prototype, "details", { configurable: true, get() { throw trap; } });
  try {
    assert.throws(() => configure(null), { code: "INVALID_CONFIG" });
    await assert.rejects(router.deliver({} as UnifiedIngressMessage), { code: "INVALID_MESSAGE" });
    await assert.rejects(router.deliver(message()), unsupported);
    router.registerHandler({ category: "prompt", handle: async () => { throw trap; } });
    await assert.rejects(router.deliver(message()), { code: "HANDLER_FAILED" });
  } finally {
    if (previous) Object.defineProperty(Object.prototype, "details", previous);
    else Reflect.deleteProperty(Object.prototype, "details");
  }
});
