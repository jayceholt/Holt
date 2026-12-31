import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  validateIngressInboxEnqueueInput,
  type IngressInboxRecord,
  type IngressInboxStore,
} from "./index.js";

const valid = {
  sourceEventId: "event-\u{1F680}",
  laneKey: "lane-\u{1F680}",
  priority: "normal",
  category: "prompt",
  payload: { items: [null, true, 42, { text: "hello" }] },
  createdAt: Number.MAX_SAFE_INTEGER,
};

function rejects(input: unknown, field: string): void {
  const result = validateIngressInboxEnqueueInput(input);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.startsWith(field)));
}

describe("validateIngressInboxEnqueueInput", () => {
  for (const category of ["prompt", "command", "scheduled_wake"]) {
    for (const priority of ["fast", "normal"]) {
      it("accepts " + category + " with priority " + priority, () => {
        const value = { ...valid, category, priority };
        const result = validateIngressInboxEnqueueInput({ ...value, extra: true });
        assert.equal(result.ok, true);
        assert.equal(result.value.sourceEventId, value.sourceEventId);
        assert.equal(result.value.laneKey, value.laneKey);
        assert.equal(result.value.category, category);
        assert.equal(result.value.priority, priority);
        assert.equal(result.value.createdAt, value.createdAt);
        assert.equal(Object.getPrototypeOf(result.value.payload), null);
        assert.equal(JSON.stringify(result.value.payload), JSON.stringify(value.payload));
        assert.equal("extra" in result.value, false);
      });
    }
  }

  it("requires a plain object", () => {
    for (const value of [null, "input", 1, []]) rejects(value, "IngressInboxEnqueueInput");
  });

  for (const field of ["sourceEventId", "laneKey"]) {
    it("rejects blank or malformed " + field, () => {
      for (const value of ["", " \t", "a\0b", "a\uD800b", "a\uDC00b", 1]) {
        rejects({ ...valid, [field]: value }, field);
      }
    });
  }

  it("rejects unknown priorities and categories", () => {
    rejects({ ...valid, priority: "urgent" }, "priority");
    rejects({ ...valid, category: "wake" }, "category");
  });

  it("rejects non-plain payloads and own __proto__ properties", () => {
    for (const payload of [[], null, new Date(), { ["__proto__"]: {} }]) {
      rejects({ ...valid, payload }, "payload must be a plain object");
    }
  });

  it("rejects cyclic, lossy, and hostile payloads without invoking getters", () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    let nestedGetterCalls = 0;
    let outerPayloadGetterCalls = 0;
    function fail(): never {
      throw new Error("unexpected access");
    }
    for (const payload of [
      cycle,
      { n: 1n },
      { n: NaN },
      { items: [undefined] },
      { get secret() { nestedGetterCalls++; return fail(); } },
      { toJSON: fail },
      new Proxy({}, { ownKeys: fail }),
    ]) {
      rejects({ ...valid, payload }, "payload must be JSON-serializable");
    }
    rejects(
      { ...valid, get payload() { outerPayloadGetterCalls++; return fail(); } },
      "payload must be JSON-serializable",
    );
    assert.equal(nestedGetterCalls, 0);
    assert.equal(outerPayloadGetterCalls, 0);
  });

  it("rejects negative, fractional, non-finite, and oversized timestamps", () => {
    for (const createdAt of [-1, 0.1, 1.5, NaN, Infinity, 2 ** 53]) {
      rejects({ ...valid, createdAt }, "createdAt");
    }
  });

  it("handles hostile outer proxies without throwing", () => {
    const revocable = Proxy.revocable({ ...valid }, {});
    revocable.revoke();
    rejects(revocable.proxy, "IngressInboxEnqueueInput");

    const throwingProto = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error("trap");
        },
      },
    );
    rejects(throwingProto, "IngressInboxEnqueueInput");
  });

  it("rejects inherited required fields and avoids invoking extra-property getters", () => {
    const origPriority = Object.getOwnPropertyDescriptor(Object.prototype, "priority");
    try {
      Object.defineProperty(Object.prototype, "priority", {
        value: "fast",
        configurable: true,
        writable: true,
      });
      const missingPriority = {
        sourceEventId: valid.sourceEventId,
        laneKey: valid.laneKey,
        category: valid.category,
        payload: valid.payload,
        createdAt: valid.createdAt,
      };
      rejects(missingPriority, "priority");
    } finally {
      if (origPriority) Object.defineProperty(Object.prototype, "priority", origPriority);
      else delete (Object.prototype as Record<string, unknown>).priority;
    }

    let extraGetterCalled = false;
    const withExtraGetter = { ...valid };
    Object.defineProperty(withExtraGetter, "unrelated", {
      enumerable: true,
      get() {
        extraGetterCalled = true;
        throw new Error("should not run");
      },
    });
    const okResult = validateIngressInboxEnqueueInput(withExtraGetter);
    assert.equal(okResult.ok, true);
    assert.equal(extraGetterCalled, false);

    let requiredGetterCalled = false;
    const withRequiredGetter = { ...valid };
    Object.defineProperty(withRequiredGetter, "laneKey", {
      enumerable: true,
      get() {
        requiredGetterCalled = true;
        return "lane-1";
      },
    });
    rejects(withRequiredGetter, "laneKey");
    assert.equal(requiredGetterCalled, false);
  });

  it("reconstructs an isolated snapshot that neutralizes deceptive toJSON proxies and mutations", () => {
    let trapHit = false;
    const deceptivePayload = new Proxy(
      { ok: true, nested: [1, 2] },
      {
        get(target, prop, receiver) {
          if (prop === "toJSON") {
            trapHit = true;
            throw new Error("deceptive toJSON");
          }
          return Reflect.get(target, prop, receiver);
        },
      },
    );
    const result = validateIngressInboxEnqueueInput({ ...valid, payload: deceptivePayload });
    assert.equal(result.ok, true);
    assert.equal(trapHit, false);
    assert.equal(JSON.stringify(result.value.payload), '{"ok":true,"nested":[1,2]}');
    assert.equal(trapHit, false);

    const mutableNested = [1, 2];
    const sourcePayload = { items: mutableNested };
    const snap = validateIngressInboxEnqueueInput({ ...valid, payload: sourcePayload });
    assert.equal(snap.ok, true);
    mutableNested.push(3);
    assert.equal(JSON.stringify(snap.value.payload), '{"items":[1,2]}');
  });

  it("resists Array.prototype index setters, polluted toJSON, and supports snapshot revalidation", () => {
    let setterCalls = 0;
    const origProtoLength = Array.prototype.length;
    const origArr0 = Object.getOwnPropertyDescriptor(Array.prototype, "0");
    const origObjToJson = Object.getOwnPropertyDescriptor(Object.prototype, "toJSON");
    const origArrToJson = Object.getOwnPropertyDescriptor(Array.prototype, "toJSON");
    try {
      Object.defineProperty(Array.prototype, "0", {
        configurable: true,
        get() { return undefined; },
        set() { setterCalls++; throw new Error("prototype setter"); },
      });
      Object.defineProperty(Object.prototype, "toJSON", {
        configurable: true,
        writable: true,
        value: () => "changed",
      });
      Object.defineProperty(Array.prototype, "toJSON", {
        configurable: true,
        writable: true,
        value: () => "changed-array",
      });
      const result = validateIngressInboxEnqueueInput({
        ...valid,
        payload: { list: [123], nested: { ok: true } },
      });
      assert.equal(result.ok, true);
      assert.equal(setterCalls, 0);
      assert.equal(JSON.stringify(result.value.payload), '{"list":[123],"nested":{"ok":true}}');

      // Revalidating our own validated snapshot (including arrays) must succeed cleanly.
      const revalidated = validateIngressInboxEnqueueInput(result.value);
      assert.equal(revalidated.ok, true);
      assert.equal(JSON.stringify(revalidated.value.payload), '{"list":[123],"nested":{"ok":true}}');

      // Malformed input must also not trigger Array.prototype[0] setter during error collection.
      const bad = validateIngressInboxEnqueueInput({ ...valid, priority: "bad", createdAt: -1 });
      assert.equal(bad.ok, false);
      assert.equal(setterCalls, 0);
    } finally {
      if (origArr0) Object.defineProperty(Array.prototype, "0", origArr0);
      else delete (Array.prototype as unknown as Record<string, unknown>)["0"];
      Array.prototype.length = origProtoLength;
      if (origObjToJson) Object.defineProperty(Object.prototype, "toJSON", origObjToJson);
      else delete (Object.prototype as Record<string, unknown>).toJSON;
      if (origArrToJson) Object.defineProperty(Array.prototype, "toJSON", origArrToJson);
      else delete (Array.prototype as unknown as Record<string, unknown>).toJSON;
    }
  });

  it("rejects exponential DAG expansion bombs and escaped-string oversized payloads within budget", () => {
    let dag: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 25; i++) {
      dag = { a: dag, b: dag };
    }
    rejects({ ...valid, payload: dag }, "payload must be JSON-serializable");

    const hugeString = "x".repeat(262_144);
    rejects(
      { ...valid, payload: { list: [hugeString, hugeString, hugeString, hugeString, hugeString] } },
      "payload must be JSON-serializable",
    );

    // NUL bytes expand 6x (\u0000) in JSON; 200k chars -> 1.2M serialized chars > 1 MiB budget.
    rejects(
      { ...valid, payload: { x: "\0".repeat(200_000) } },
      "payload must be JSON-serializable",
    );
  });

  it("enforces mandatory fencing tokens and readonly contract types at compile time", () => {
    const _typeCheck = (store: IngressInboxStore, record: IngressInboxRecord) => {
      // @ts-expect-error expectedAttempts fencing token is mandatory
      store.markDone(record.inboxSeq, 100);
      // @ts-expect-error expectedAttempts fencing token is mandatory
      store.markFailed(record.inboxSeq, "err", 100);
      // @ts-expect-error listPending returns a readonly array
      store.listPending().pop();
      // @ts-expect-error listByLane returns a readonly array
      store.listByLane("lane").pop();
      // @ts-expect-error record.payload is readonly
      record.payload.mutated = 1;
    };
    assert.equal(typeof _typeCheck, "function");
  });
});
