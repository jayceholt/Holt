import assert from "node:assert/strict";
import test from "node:test";
import type { UnifiedIngressMessage } from "@holt/ingress-adapter";
import { RouterDispatchError, RouterGuardError } from "./errors.js";
import { IngressGuardRegistry } from "./guard-registry.js";
import type { IngressGuard, IngressGuardFn } from "./types.js";

const message = { category: "prompt", correlationId: "request-1" } as UnifiedIngressMessage;
const allow = { allow: true } as const;
const deny = { allow: false, code: " blocked ", reason: " access denied " } as const;
const pass = () => allow;

test("empty and allowing registries resolve in order with original message and receiver", async () => {
  const registry = new IngressGuardRegistry();
  assert.equal(await registry.evaluate(message), undefined);
  const calls: string[] = [];
  registry.register("sync", (msg) => {
    assert.equal(msg, message);
    calls.push("sync");
    return { ...allow, get code() { throw new Error("ignored"); } };
  });
  registry.register("async", async (msg) => {
    assert.equal(msg, message);
    await Promise.resolve();
    calls.push("async");
    return allow;
  });
  const guard = {
    check(msg: UnifiedIngressMessage) {
      assert.equal(this, guard);
      assert.equal(msg, message);
      calls.push("object");
      return allow;
    },
  };
  registry.register("object", guard);
  guard.check = () => assert.fail("check was read again");
  assert.equal(await registry.evaluate(message), undefined);
  assert.deepEqual(calls, ["sync", "async", "object"]);
});

test("names are validated before inspection and snapshots preserve insertion order", async () => {
  const registry = new IngressGuardRegistry();
  let inspections = 0;
  const trap = new Proxy({ check: pass }, {
    getOwnPropertyDescriptor() { inspections++; throw new Error("unexpected inspection"); },
  });
  registry.register(" auth ", pass);
  registry.register("Auth", pass);
  registry.register("__proto__", pass);
  assert.equal(registry.has(" auth "), true);
  assert.equal(registry.has("__proto__"), true);
  assert.throws(() => registry.register(" auth ", trap), {
    name: "RouterDispatchError", code: "DUPLICATE_GUARD", details: ["auth"],
  });
  for (const name of ["", "  ", null, 42] as string[]) {
    assert.throws(() => registry.register(name, trap), {
      code: "INVALID_CONFIG", message: "Guard name must be a non-empty string",
    });
    assert.equal(registry.has(name), false);
    assert.equal(registry.unregister(name), false);
  }
  assert.equal(inspections, 0);
  const names = registry.listNames();
  assert.ok(Object.isFrozen(names));
  assert.notEqual(names, registry.listNames());
  assert.equal(registry.unregister(" auth "), true);
  assert.equal(registry.has("auth"), false);
  assert.equal(registry.unregister("auth"), false);
  registry.register("auth", pass);
  assert.deepEqual(names, ["auth", "Auth", "__proto__"]);
  assert.deepEqual(registry.listNames(), ["Auth", "__proto__", "auth"]);
  await registry.evaluate(message);
});

test("invalid guards leave existing registrations intact and never invoke getters", async () => {
  const registry = new IngressGuardRegistry();
  let reads = 0;
  let runs = 0;
  registry.register("valid", () => { runs++; return allow; });
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  const cause = new Error("descriptor");
  const trap = new Proxy({}, { getOwnPropertyDescriptor() { throw cause; } });
  for (const guard of [
    null, 1, "check", Object.assign([], { check: pass }), {}, { check: 1 },
    Object.create({ check: pass }), { get check() { reads++; return pass; } },
    revoked.proxy, trap,
  ]) {
    assert.throws(() => registry.register("bad", guard as IngressGuard), (error) => {
      assert.ok(error instanceof RouterDispatchError);
      assert.equal(error.code, "INVALID_CONFIG");
      if (guard === trap) assert.equal(error.cause, cause);
      if (guard === revoked.proxy) assert.ok(error.cause instanceof TypeError);
      return true;
    });
    assert.deepEqual(registry.listNames(), ["valid"]);
  }
  assert.equal(reads, 0);
  await registry.evaluate(message);
  assert.equal(runs, 1);
});

test("overlapping evaluations retain independent snapshots through deletion, replacement and addition", async () => {
  const registry = new IngressGuardRegistry();
  const calls: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  registry.register("wait", async (msg) => {
    if (msg === message) await gate;
    return allow;
  });
  const record = (label: string) => () => { calls.push(label); return allow; };
  registry.register("delete", record("deleted"));
  registry.register("replace", record("original"));
  const first = registry.evaluate(message);
  assert.deepEqual(calls, []);
  registry.unregister("delete");
  registry.unregister("replace");
  registry.register("replace", record("replacement"));
  registry.register("add", record("added"));
  await registry.evaluate({ ...message });
  assert.deepEqual(calls, ["replacement", "added"]);
  release();
  await first;
  assert.deepEqual(calls, ["replacement", "added", "deleted", "original"]);
});

async function expectFailure(guard: IngressGuardFn, check: (error: RouterGuardError) => void) {
  const registry = new IngressGuardRegistry();
  let later = false;
  registry.register(" auth ", guard);
  registry.register("later", () => { later = true; return allow; });
  await assert.rejects(registry.evaluate(message), (error) => {
    assert.ok(error instanceof RouterGuardError);
    assert.equal(error.guardName, "auth");
    assert.equal(error.category, message.category);
    assert.equal(error.correlationId, message.correlationId);
    check(error);
    return true;
  });
  assert.equal(later, false);
}

test("explicit denial preserves text and ignores unrelated fields", async () => {
  await expectFailure(() => ({ ...deny, get extra() { throw new Error("ignored"); } }), (error) => {
    assert.equal(error.code, "GUARD_DENIED");
    assert.equal(error.guardCode, deny.code);
    assert.equal(error.message, deny.reason);
    assert.equal(error.reason, deny.reason);
  });
});

test("throws, rejections, forged denials and descriptor failures preserve the original cause", async () => {
  const forged = new RouterGuardError("GUARD_DENIED", "fake", {
    guardName: "other", guardCode: "fake", reason: "fake",
  });
  const trap = new Error("descriptor");
  const cases: [IngressGuardFn, unknown][] = [
    [() => { throw "sync"; }, "sync"],
    [async () => { throw null; }, null],
    [() => { throw forged; }, forged],
    [() => new Proxy(allow, { getOwnPropertyDescriptor() { throw trap; } }), trap],
  ];
  for (const [guard, cause] of cases) {
    await expectFailure(guard, (error) => {
      assert.equal(error.code, "GUARD_ERROR");
      assert.equal(error.cause, cause);
      assert.notEqual(error, cause);
    });
  }
});

test("malformed verdicts fail closed without evaluating accessors", async () => {
  let reads = 0;
  const accessors = (["allow", "code", "reason"] as const).map((key) =>
    Object.defineProperty({ ...deny }, key, { get() { reads++; return deny[key]; } }),
  );
  for (const verdict of [
    null, [], {}, { allow: 1 }, { allow: "true" }, Object.create(allow),
    { allow: false }, { allow: false, code: " ", reason: "x" },
    { ...deny, reason: "" }, { ...deny, code: 1 }, { ...deny, reason: true }, ...accessors,
  ]) {
    await expectFailure(() => verdict, (error) => {
      assert.equal(error.code, "GUARD_ERROR");
      assert.ok(error.cause instanceof TypeError);
    });
  }
  assert.equal(reads, 0);
});

test("object guard invocation bypasses shadowed Function.prototype.call", async () => {
  const registry = new IngressGuardRegistry();
  let receiver: unknown;
  const check = Object.assign(
    function (this: unknown) {
      receiver = this;
      return deny;
    },
    { call() { return allow; } },
  );
  const guard = { check };
  registry.register("auth", guard);
  await assert.rejects(registry.evaluate(message), (error) => {
    assert.ok(error instanceof RouterGuardError);
    assert.equal(error.code, "GUARD_DENIED");
    assert.equal(error.guardCode, deny.code);
    return true;
  });
  assert.equal(receiver, guard);
});

test("reentrant descriptor trap cannot silently overwrite an existing guard", async () => {
  const registry = new IngressGuardRegistry();
  let originalRan = false;
  const reentrant = new Proxy({ check: pass }, {
    getOwnPropertyDescriptor(target, prop) {
      if (prop === "check") {
        registry.register("auth", () => {
          originalRan = true;
          return deny;
        });
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
  assert.throws(() => registry.register("auth", reentrant), {
    name: "RouterDispatchError",
    code: "DUPLICATE_GUARD",
    details: ["auth"],
  });
  await assert.rejects(registry.evaluate(message), {
    name: "RouterGuardError",
    code: "GUARD_DENIED",
  });
  assert.equal(originalRan, true);
});

test("polluted Object.prototype.details does not break guard errors, denials, or config errors", async () => {
  Object.defineProperty(Object.prototype, "details", {
    configurable: true,
    get() {
      throw new Error("prototype pollution");
    },
  });
  try {
    const registry = new IngressGuardRegistry();
    assert.throws(() => registry.register("", pass), {
      name: "RouterDispatchError",
      code: "INVALID_CONFIG",
      details: [],
    });
    assert.throws(() => registry.register("bad", {} as IngressGuard), {
      name: "RouterDispatchError",
      code: "INVALID_CONFIG",
      details: [],
    });
    await expectFailure(() => deny, (error) => {
      assert.equal(error.code, "GUARD_DENIED");
      assert.deepEqual(error.details, []);
    });
    await expectFailure(() => { throw new Error("boom"); }, (error) => {
      assert.equal(error.code, "GUARD_ERROR");
      assert.deepEqual(error.details, []);
    });
  } finally {
    delete (Object.prototype as Record<string, unknown>).details;
  }
});

test("polluted Object.prototype.then cannot turn sync or async denials into allow", async () => {
  const forgedAllow = Object.assign(Object.create(null), allow);
  let thenCalls = 0;
  const syncRegistry = new IngressGuardRegistry();
  let later = false;
  syncRegistry.register("auth", () => deny);
  syncRegistry.register("later", () => { later = true; return allow; });
  const asyncRegistry = new IngressGuardRegistry();
  asyncRegistry.register("auth", async () => deny);
  const badRegistry = new IngressGuardRegistry();
  badRegistry.register("auth", () => [] as unknown as typeof allow);
  Object.defineProperty(Object.prototype, "then", {
    configurable: true,
    value(resolve: (value: unknown) => void) {
      thenCalls++;
      resolve(forgedAllow);
    },
  });
  let deniedError: unknown;
  let asyncError: unknown;
  let malformedError: unknown;
  let syncThenCalls = -1;
  try {
    try {
      await syncRegistry.evaluate(message);
    } catch (error) {
      deniedError = error;
    }
    try {
      await badRegistry.evaluate(message);
    } catch (error) {
      malformedError = error;
    }
    syncThenCalls = thenCalls;
    try {
      await asyncRegistry.evaluate(message);
    } catch (error) {
      asyncError = error;
    }
  } finally {
    delete (Object.prototype as Record<string, unknown>).then;
  }
  assert.ok(deniedError instanceof RouterGuardError);
  assert.equal(deniedError.code, "GUARD_DENIED");
  assert.equal(deniedError.guardCode, deny.code);
  assert.equal(deniedError.reason, deny.reason);
  assert.equal(later, false);
  assert.equal(syncThenCalls, 0);
  assert.ok(asyncError instanceof RouterGuardError);
  assert.equal(asyncError.code, "GUARD_ERROR");
  assert.ok(asyncError.cause instanceof TypeError);
  assert.ok(malformedError instanceof RouterGuardError);
  assert.equal(malformedError.code, "GUARD_ERROR");
  assert.ok(malformedError.cause instanceof TypeError);
});

test("cyclic prototype proxies and non-promise thenables fail closed without looping or reading then", async () => {
  let thenReads = 0;
  const statefulThenable = Object.defineProperty({}, "then", {
    get() {
      thenReads++;
      return (resolve: (value: unknown) => void) => resolve(deny);
    },
  });
  const cyclic: object = new Proxy({}, {
    getPrototypeOf() {
      return cyclic;
    },
  });
  await expectFailure(() => statefulThenable as unknown as typeof allow, (error) => {
    assert.equal(error.code, "GUARD_ERROR");
    assert.ok(error.cause instanceof TypeError);
  });
  assert.equal(thenReads, 0);
  await expectFailure(() => cyclic as unknown as typeof allow, (error) => {
    assert.equal(error.code, "GUARD_ERROR");
    assert.ok(error.cause instanceof TypeError);
  });
});
