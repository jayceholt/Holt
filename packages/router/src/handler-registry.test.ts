import assert from "node:assert/strict";
import test from "node:test";
import type { IngressCategory, UnifiedCommandMessage, UnifiedPromptMessage } from "@holt/ingress-adapter";
import { RouterDispatchError } from "./errors.js";
import { RouterHandlerRegistry } from "./handler-registry.js";
import type { AnyRouterCategoryHandler } from "./types.js";

function checkTypes(registry: RouterHandlerRegistry<string>, prompt: UnifiedPromptMessage, command: UnifiedCommandMessage) {
  const handler = registry.get("prompt")!;
  const result: Promise<string> = handler.handle(prompt);
  // @ts-expect-error A prompt handler cannot receive a command.
  handler.handle(command);
  // @ts-expect-error The message parameter must match the declared category.
  registry.register({ category: "prompt", handle: async (_message: UnifiedCommandMessage) => "command" });
  return result;
}
void checkTypes;

const categories = ["prompt", "command", "scheduled_wake"] as const;
const handle = async () => "plain";

class Handler<C extends IngressCategory> {
  #value = "instance";
  constructor(readonly category: C) {}
  async handle() {
    return this.#value;
  }
}

test("preserves plain and prototype handlers for every category", async () => {
  const registry = new RouterHandlerRegistry<string>();
  for (const category of categories) {
    const plain = { category, handle };
    registry.register(plain);
    assert.ok(registry.has(category));
    assert.equal(registry.get(category), plain);
    assert.ok(registry.unregister(category));

    const instance = new Handler(category);
    registry.register(instance);
    const stored = registry.get(category);
    assert.equal(stored, instance);
    assert.ok(stored instanceof Handler);
    assert.equal(await stored.handle(), "instance");
  }
});

test("validates shape before rejecting duplicates and preserves identity and order", () => {
  const registry = new RouterHandlerRegistry();
  const original = new Handler("prompt");
  registry.register(original);
  registry.register(new Handler("command"));
  for (const handler of [original, new Handler("prompt")]) {
    assert.throws(() => registry.register(handler), {
      name: "RouterDispatchError", code: "DUPLICATE_HANDLER", category: "prompt",
      message: "Handler already registered for category",
    });
  }
  assert.throws(() => registry.register({ category: "prompt", handle: "bad" } as unknown as AnyRouterCategoryHandler),
    { code: "INVALID_CONFIG" });
  assert.equal(registry.get("prompt"), original);
  assert.deepEqual(registry.listCategories(), ["prompt", "command"]);
});

const invalidCategories = ["unknown", " prompt ", "", null, undefined, 1, false, Symbol(), ["prompt"], new String("prompt")];

test("rejects malformed handlers without registering anything", () => {
  const registry = new RouterHandlerRegistry();
  const valid = { category: "prompt", handle };
  for (const value of [
    null, undefined, 1, true, "prompt", Symbol(), {}, [], Object.assign([], valid),
    Object.assign(() => {}, valid), { category: "prompt" }, { category: "prompt", handle: 1 },
    ...invalidCategories.map(category => ({ category, handle })),
  ]) {
    assert.throws(() => registry.register(value as AnyRouterCategoryHandler), (error) => {
      assert.ok(error instanceof RouterDispatchError);
      assert.equal(error.code, "INVALID_CONFIG");
      assert.equal(error.message, "Handler must declare a valid category and handle function");
      return true;
    });
  }
  assert.deepEqual(registry.listCategories(), []);
});

test("reads each property once and preserves getter and proxy failures", () => {
  const registry = new RouterHandlerRegistry();
  const cause = new Error("read failed");
  for (const failure of ["category", "handle", "trap", "none"]) {
    const reads: string[] = [];
    const handler = new Proxy({
      get category() {
        reads.push("category");
        if (failure === "category") throw cause;
        return "prompt" as const;
      },
      get handle() {
        reads.push("handle");
        if (failure === "handle") throw cause;
        return handle;
      },
    }, failure === "trap" ? { get() { throw cause; } } : {});
    if (failure === "none") {
      registry.register(handler);
      assert.equal(registry.get("prompt"), handler);
    } else {
      assert.throws(() => registry.register(handler), (error) => {
        assert.ok(error instanceof RouterDispatchError);
        assert.equal(error.code, "INVALID_CONFIG");
        assert.equal(error.message, "Invalid category handler configuration");
        assert.equal(error.cause, cause);
        return true;
      });
    }
    assert.deepEqual(reads, failure === "trap" ? [] : failure === "category" ? ["category"] : ["category", "handle"]);
  }
  const objectRevoked = Proxy.revocable(new Handler("command"), {});
  objectRevoked.revoke();
  const callableRevoked = Proxy.revocable(() => {}, {});
  callableRevoked.revoke();
  for (const revokedProxy of [objectRevoked.proxy, callableRevoked.proxy]) {
    assert.throws(() => registry.register(revokedProxy as unknown as AnyRouterCategoryHandler), (error) => {
      assert.ok(error instanceof RouterDispatchError);
      assert.equal(error.code, "INVALID_CONFIG");
      assert.equal(error.message, "Invalid category handler configuration");
      assert.ok(error.cause instanceof TypeError);
      return true;
    });
  }
  assert.deepEqual(registry.listCategories(), ["prompt"]);
});

test("missing and invalid categories are harmless", () => {
  const registry = new RouterHandlerRegistry();
  registry.register(new Handler("prompt"));
  for (const value of ["command", ...invalidCategories]) {
    const category = value as IngressCategory;
    assert.equal(registry.get(category), undefined);
    assert.equal(registry.has(category), false);
    assert.equal(registry.unregister(category), false);
  }
  assert.ok(registry.has("prompt"));
});

test("fresh frozen snapshots retain insertion order across removal and re-registration", () => {
  const registry = new RouterHandlerRegistry();
  for (const category of categories) registry.register(new Handler(category));
  const before = registry.listCategories();
  assert.ok(Object.isFrozen(before));
  assert.notEqual(before, registry.listCategories());
  assert.equal(registry.unregister("command"), true);
  const removed = registry.listCategories();
  registry.register(new Handler("command"));
  assert.deepEqual(before, categories);
  assert.deepEqual(removed, ["prompt", "scheduled_wake"]);
  assert.deepEqual(registry.listCategories(), ["prompt", "scheduled_wake", "command"]);
});

test("polluted Object.prototype.details does not break config or duplicate handler errors", () => {
  Object.defineProperty(Object.prototype, "details", {
    configurable: true,
    get() {
      throw new Error("prototype pollution");
    },
  });
  try {
    const registry = new RouterHandlerRegistry();
    registry.register(new Handler("prompt"));
    assert.throws(() => registry.register({} as AnyRouterCategoryHandler), {
      name: "RouterDispatchError",
      code: "INVALID_CONFIG",
      details: [],
    });
    assert.throws(() => registry.register(new Handler("prompt")), {
      name: "RouterDispatchError",
      code: "DUPLICATE_HANDLER",
      category: "prompt",
      details: [],
    });
  } finally {
    delete (Object.prototype as Record<string, unknown>).details;
  }
});
