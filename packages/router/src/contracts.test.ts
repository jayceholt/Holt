import assert from "node:assert/strict";
import test from "node:test";
import type {
  DownstreamIngressPort,
  IngressCategory,
  UnifiedCommandMessage,
  UnifiedIngressMessage,
  UnifiedPromptMessage,
} from "@holt/ingress-adapter";
import {
  extractMessageMetadata,
  isRouterError,
  isRouterGuardError,
  RouterDispatchError,
  RouterError,
  RouterGuardError,
  type AnyRouterGuardError,
  type IngressMessageByCategory,
  type RouterCategoryHandler,
  type RouterDispatchErrorCode,
  type RouterErrorPhase,
  type RouterPort,
} from "./index.js";

type Equal<A, B> = [A, B] extends [B, A] ? true : false;
type Assert<T extends true> = T;
type Categories = Assert<Equal<keyof IngressMessageByCategory, IngressCategory>>;
type Messages = Assert<Equal<IngressMessageByCategory[IngressCategory], UnifiedIngressMessage>>;
type VoidPort = Assert<RouterPort<void> extends DownstreamIngressPort ? true : false>;
type ResultPort = Assert<RouterPort<{ ok: true }> extends DownstreamIngressPort<{ ok: true }> ? true : false>;

function checkTypes(command: RouterCategoryHandler<"command">) {
  // @ts-expect-error A command handler cannot handle prompts.
  const prompt: RouterCategoryHandler<"prompt"> = command;
  // @ts-expect-error Category must be explicit.
  type MissingCategory = RouterCategoryHandler;
  const mismatched: RouterCategoryHandler<"prompt"> = {
    category: "prompt",
    // @ts-expect-error Command messages are incompatible.
    handle: async (message: UnifiedCommandMessage) => message,
  };
  const narrow: RouterCategoryHandler<"prompt"> = {
    category: "prompt",
    // @ts-expect-error Must also accept Feishu prompts.
    handle: async (message: UnifiedPromptMessage & { source: "web_prompt" }) => message,
  };
  // @ts-expect-error Abstract base.
  new RouterError("INVALID_MESSAGE", "bad");
  const named = { guardName: "policy" };
  // @ts-expect-error Missing guardCode.
  new RouterGuardError("GUARD_DENIED", "", { ...named, reason: "blocked" });
  // @ts-expect-error Missing reason.
  new RouterGuardError("GUARD_DENIED", "", { ...named, guardCode: "blocked" });
  // @ts-expect-error Failure cannot carry guardCode.
  new RouterGuardError("GUARD_ERROR", "", { ...named, guardCode: "blocked" });
  // @ts-expect-error Failure cannot carry reason.
  new RouterGuardError("GUARD_ERROR", "", { ...named, reason: "blocked" });
  // @ts-expect-error Missing guardName.
  new RouterGuardError("GUARD_ERROR", "", {});
  const checkNarrowing = (err: AnyRouterGuardError) => {
    if (err.code === "GUARD_DENIED") {
      const code: string = err.guardCode;
      const reason: string = err.reason;
      return code + reason;
    }
    const noCode: undefined = err.guardCode;
    const noReason: undefined = err.reason;
    return String(noCode) + String(noReason);
  };
  void checkNarrowing;
}

test("dispatch codes determine phase and preserve error identity", () => {
  const phases: Record<RouterDispatchErrorCode, RouterErrorPhase> = {
    INVALID_CONFIG: "config",
    DUPLICATE_HANDLER: "config",
    DUPLICATE_GUARD: "config",
    INVALID_MESSAGE: "ingress",
    INBOX_ENQUEUE_FAILED: "enqueue",
    INBOX_NOT_ACCEPTING: "enqueue",
    UNSUPPORTED_CATEGORY: "dispatch",
    HANDLER_FAILED: "handler",
  };
  for (const code of Object.keys(phases) as RouterDispatchErrorCode[]) {
    const err = new RouterDispatchError(code, "failed");
    assert.equal(err.code, code);
    assert.equal(err.phase, phases[code]);
    assert.equal(err.name, "RouterDispatchError");
    assert.ok(err instanceof Error && err instanceof RouterError && err instanceof RouterDispatchError);
    assert.ok(isRouterError(err));
    assert.equal(isRouterGuardError(err), false);
  }
});

test("guard errors distinguish denial from execution failure", () => {
  const options = { guardName: "policy", category: "prompt", correlationId: "abc" };
  const denied = new RouterGuardError("GUARD_DENIED", "denied", {
    ...options, guardCode: "quota", reason: "limit reached",
  });
  const failed = new RouterGuardError("GUARD_ERROR", "failed", options);
  for (const err of [denied, failed]) {
    assert.ok(err instanceof Error && err instanceof RouterError && err instanceof RouterGuardError);
    assert.ok(isRouterError(err) && isRouterGuardError(err));
    assert.equal(err.name, "RouterGuardError");
    assert.equal(err.phase, "guard");
    assert.equal(err.guardName, "policy");
    assert.equal(err.category, "prompt");
    assert.equal(err.correlationId, "abc");
  }
  assert.equal(denied.code, "GUARD_DENIED");
  assert.equal(denied.guardCode, "quota");
  assert.equal(denied.reason, "limit reached");
  assert.equal(failed.code, "GUARD_ERROR");
  assert.equal(Object.hasOwn(failed, "guardCode"), false);
  assert.equal(Object.hasOwn(failed, "reason"), false);
  assert.equal(failed.guardCode, undefined);
  assert.equal(failed.reason, undefined);
});

test("details are frozen snapshots and cause preserves presence and identity", () => {
  const details = ["first"];
  const err = new RouterDispatchError("INVALID_CONFIG", "", { details });
  details.push("later");
  assert.deepEqual(err.details, ["first"]);
  assert.ok(Object.isFrozen(err.details));
  assert.equal(Object.hasOwn(err, "cause"), false);
  for (const cause of [undefined, Symbol(), {}]) {
    const failure = new RouterGuardError("GUARD_ERROR", "", { guardName: "policy", cause });
    assert.ok(Object.hasOwn(failure, "cause"));
    assert.equal(failure.cause, cause);
    assert.deepEqual(failure.details, []);
    assert.ok(Object.isFrozen(failure.details));
  }
});

test("revoked proxies are safe for predicates and metadata extraction", () => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  assert.equal(isRouterError(proxy), false);
  assert.equal(isRouterGuardError(proxy), false);
  assert.deepEqual({ ...extractMessageMetadata(proxy) }, {});
  assert.equal(Object.getPrototypeOf(extractMessageMetadata(proxy)), null);
});

test("metadata accepts only own nonblank string data fields", () => {
  for (const input of [null, undefined, 1, "text", false, Symbol(), [], { category: " ", correlationId: 2 }]) {
    const res = extractMessageMetadata(input);
    assert.equal(Object.getPrototypeOf(res), null);
    assert.deepEqual({ ...res }, {});
  }
  const frozen = Object.freeze({ category: "prompt", correlationId: "abc", receivedAt: 1 });
  assert.deepEqual({ ...extractMessageMetadata(frozen) }, { category: "prompt", correlationId: "abc" });
  let calls = 0;
  const getter = () => {
    calls++;
    throw new Error("unexpected access");
  };
  const message = Object.defineProperty({ correlationId: "abc" }, "category", { get: getter });
  assert.deepEqual({ ...extractMessageMetadata(message) }, { correlationId: "abc" });
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, "correlationId");
  const prevGet = Object.getOwnPropertyDescriptor(Object.prototype, "get");
  try {
    Object.defineProperty(Object.prototype, "correlationId", { configurable: true, get: getter });
    Object.defineProperty(Object.prototype, "get", { configurable: true, get: getter });
    const extracted = extractMessageMetadata({ category: "prompt" });
    assert.equal(Object.getPrototypeOf(extracted), null);
    assert.equal(extracted.category, "prompt");
    assert.equal(extracted.correlationId, undefined);
    const fallback = extractMessageMetadata(null);
    assert.equal(Object.getPrototypeOf(fallback), null);
    assert.equal(fallback.correlationId, undefined);
  } finally {
    if (previous) Object.defineProperty(Object.prototype, "correlationId", previous);
    else Reflect.deleteProperty(Object.prototype, "correlationId");
    if (prevGet) Object.defineProperty(Object.prototype, "get", prevGet);
    else Reflect.deleteProperty(Object.prototype, "get");
  }
  assert.equal(calls, 0);
});
