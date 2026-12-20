import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { WebPromptAdapter } from "./adapters/web-prompt-adapter.js";
import { FeishuPromptAdapter } from "./adapters/feishu-prompt-adapter.js";
import { IngressAdaptationError, isRawPacketForSource } from "./errors.js";
import { createDefaultMessageAdaptationGateway, MessageAdaptationGateway } from "./index.js";
import type {
  AnyInboundMessageAdapter, DownstreamIngressPort, InboundMessageAdapter, IngressMessageBySource,
  RawIngressPacket, UnifiedIngressMessage,
} from "./types.js";

const web = new WebPromptAdapter();
const feishu = new FeishuPromptAdapter();
const packet = { source: web.source, payload: { messageId: "m", text: "hello" }, receivedAt: 10 };
const prompt = web.adapt(packet);
const command = {
  source: "command", category: "command", correlationId: "c", receivedAt: 10,
  channel: "cli", senderId: "user", conversationKey: "chat", command: { op: "status" },
} as const;
const wake = {
  source: "scheduled_wake", category: "scheduled_wake", correlationId: "w", receivedAt: 10,
  wake: { wakeId: "w", triggerId: "daily", eventSummary: "news", suggestedGoal: "read", createdAt: 9 },
  envelope: prompt.envelope,
} as const;

class Custom<S extends "command" | "scheduled_wake"> implements InboundMessageAdapter<S> {
  checks = 0;
  calls = 0;
  constructor(readonly source: S, readonly output: IngressMessageBySource[S]) {}
  supports(input: unknown): input is RawIngressPacket<S> {
    this.checks++;
    return isRawPacketForSource(input, this.source);
  }
  adapt(input: RawIngressPacket<S>) {
    this.calls++;
    assert.equal(input.source, this.source);
    return this.output;
  }
}

class Recorder<T = void> implements DownstreamIngressPort<T> {
  messages: UnifiedIngressMessage[] = [];
  constructor(readonly result: T) {}
  async deliver(message: UnifiedIngressMessage) {
    this.messages.push(message);
    return this.result;
  }
}

function stub(overrides: object): AnyInboundMessageAdapter {
  return {
    source: "command",
    supports(input: unknown): input is RawIngressPacket<"command"> {
      return isRawPacketForSource(input, this.source);
    },
    adapt: () => command,
    ...overrides,
  };
}

test("one gateway routes all four sources, preserving receivers and result identity", async () => {
  const controls = new Custom("command", command);
  const timer = new Custom("scheduled_wake", wake);
  const downstream = new Recorder({ accepted: true });
  const gateway = new MessageAdaptationGateway({ downstream, adapters: [web, feishu, controls, timer] });
  const inputs = [
    packet, { source: feishu.source, payload: { ...packet.payload, openId: "u", chatId: "chat" } },
    { source: controls.source, payload: {} }, { source: timer.source, payload: {} },
  ];
  for (const [index, input] of inputs.entries()) {
    const result = await gateway.ingest(input);
    assert.ok(Object.isFrozen(result));
    assert.equal(result.downstreamResult, downstream.result);
    assert.equal(result.message.source, input.source);
    assert.equal(result.message, downstream.messages[index]);
    assert.equal(downstream.messages.length, index + 1);
  }
  for (const adapter of [controls, timer]) assert.deepEqual([adapter.checks, adapter.calls], [1, 1]);
});

test("registration is atomic and snapshots retain insertion order", async () => {
  const downstream = new Recorder(undefined);
  const gateway = new MessageAdaptationGateway({ downstream, adapters: [web] });
  const before = gateway.listSources();
  assert.ok(Object.isFrozen(before));
  assert.equal(gateway.hasAdapter("command"), false);
  assert.throws(() => gateway.register(stub({ source: web.source })), { code: "DUPLICATE_ADAPTER", source: web.source });
  for (const bad of [null, {}, stub({ source: "other" }), stub({ supports: false }), stub({ adapt: null })]) {
    assert.throws(() => gateway.register(bad as AnyInboundMessageAdapter), { code: "VALIDATION_FAILED" });
  }
  gateway.register(feishu);
  assert.ok(gateway.hasAdapter(feishu.source));
  assert.deepEqual(before, [web.source]);
  assert.deepEqual(gateway.listSources(), [web.source, feishu.source]);
  const result = await gateway.ingest(packet);
  assert.ok(Object.isFrozen(result) && Object.hasOwn(result, "downstreamResult"));
  assert.equal(result.downstreamResult, undefined);
  assert.deepEqual(downstream.messages, [prompt]);
});

test("invalid configuration fails at construction", () => {
  const downstream = new Recorder(undefined);
  for (const options of [null, {}, { downstream: null }, { downstream: { deliver: 1 } },
    { downstream, adapters: {} }, { downstream, adapters: new class extends Array {}() },
    { downstream, adapters: [null] }]) {
    assert.throws(() => new MessageAdaptationGateway(options as never), { code: "VALIDATION_FAILED" });
  }
});

test("rejects malformed packets and unsupported sources without invoking getters", async () => {
  const downstream = new Recorder(undefined);
  let reads = 0;
  const gateway = new MessageAdaptationGateway({ downstream, adapters: [web] });
  for (const bad of [null, [], new Date(), {}, { source: " " }, { source: 1 },
    { get source() { reads++; return web.source; } }]) {
    await assert.rejects(gateway.ingest(bad), { code: "INVALID_PACKET" });
  }
  assert.equal(reads, 0);
  for (const source of ["command", "unknown", "__proto__"]) {
    await assert.rejects(gateway.ingest({ source }), { code: "UNSUPPORTED_SOURCE", source });
  }
  for (const value of [false, 1, "true"]) {
    const adapter = stub({ supports: () => value, adapt: () => assert.fail() });
    await assert.rejects(new MessageAdaptationGateway({ downstream, adapters: [adapter] }).ingest(command),
      { code: "INVALID_PACKET" });
  }
  assert.equal(downstream.messages.length, 0);
});

test("adapter errors retain identity or cause at either invocation stage", async () => {
  const downstream = new Recorder(undefined);
  for (const stage of ["supports", "adapt"]) {
    for (const cause of [new TypeError("bug"), new IngressAdaptationError("INVALID_PACKET", "bad")]) {
      const adapter = stub({ [stage]() { throw cause; } });
      const gateway = new MessageAdaptationGateway({ downstream, adapters: [adapter] });
      await assert.rejects(gateway.ingest(command), (error: unknown) => {
        if (cause instanceof IngressAdaptationError) return error === cause;
        return error instanceof IngressAdaptationError && error.code === "VALIDATION_FAILED" && error.cause === cause;
      });
    }
  }
  assert.equal(downstream.messages.length, 0);
});

test("invalid normalized outputs never reach delivery", async () => {
  const downstream = new Recorder(undefined);
  async function reject(source: string, ...outputs: unknown[]) {
    for (const output of outputs) {
      const adapter = stub({ source, adapt: () => output });
      const gateway = new MessageAdaptationGateway({ downstream, adapters: [adapter] });
      await assert.rejects(gateway.ingest({ source }), (error: unknown) =>
        error instanceof IngressAdaptationError && error.code === "VALIDATION_FAILED" &&
        error.source === source && error.details.length > 0);
    }
  }
  await reject(command.source, null, Promise.resolve(command), { ...command, then() {} },
    ...[{ source: web.source }, { category: "prompt" }, { correlationId: " " }, { receivedAt: Infinity },
      { sessionId: "" }, { channel: "other" }, { senderId: "" }, { conversationKey: " " },
    ].map(fields => ({ ...command, ...fields })),
    { ...command, get sessionId() { return "s"; } },
    ...[{ op: "unknown" }, { op: "stop" }, { op: "archive", taskId: "../x" }, { op: "status", taskId: "" },
      { op: "new_session", engine: "other" }, { op: "reassign", taskId: "t", note: " " },
      { op: "steer", taskId: "t", mode: "steer", text: " " }, { op: "steer", taskId: "t", text: "ok" },
    ].map(action => ({ ...command, command: action })));
  await reject(web.source, ...[{}, { ...prompt.envelope, channel: "feishu" },
    { ...prompt.envelope, receivedAt: 0 }].map(envelope => ({ ...prompt, envelope })));
  await reject(wake.source, { ...wake, envelope: {} }, { ...wake, receivedAt: 11 },
    ...[{ triggerId: "../bad" }, { suggestedGoal: "" }, { createdAt: 11 }, { createdAt: -1 }]
      .map(fields => ({ ...wake, wake: { ...wake.wake, ...fields } })));
  assert.equal(downstream.messages.length, 0);
});

test("delivery failures always wrap the original cause behind a safe message", async () => {
  const secret = "sk-secret-token-123";
  for (const cause of [new Error(secret), new IngressAdaptationError("INVALID_PACKET", secret), secret]) {
    let calls = 0;
    const downstream = { async deliver() { calls++; throw cause; } };
    const gateway = new MessageAdaptationGateway({ downstream, adapters: [web] });
    await assert.rejects(gateway.ingest(packet), (error: unknown) => {
      assert.ok(error instanceof IngressAdaptationError);
      assert.equal(error.code, "DOWNSTREAM_FAILED");
      assert.equal(error.message, "Downstream delivery failed");
      assert.ok(!error.message.includes(secret));
      assert.equal(error.cause, cause);
      return true;
    });
    assert.equal(calls, 1);
  }
});

test("default gateway delivers all real sources and every command operation", async () => {
  const downstream = new Recorder("accepted");
  const gateway = createDefaultMessageAdaptationGateway(downstream);
  const taskId = "task-1";
  const actions = [
    { op: "steer", taskId, text: "next" }, { op: "stop", taskId },
    { op: "reassign", taskId }, { op: "archive", taskId }, { op: "new_session" }, { op: "status" },
  ];
  const inputs = [
    packet,
    { source: feishu.source, payload: { ...packet.payload, openId: "u", chatId: "chat" } },
    { source: wake.source, payload: wake.wake },
    ...actions.map(action => ({
      source: command.source,
      payload: { channel: "cli", senderId: "user", conversationKey: "chat", commandId: action.op, ...action },
    })),
  ];
  for (const [index, input] of inputs.entries()) {
    const { message, downstreamResult } = await gateway.ingest(input);
    assert.equal(message.source, input.source);
    assert.equal(message, downstream.messages[index]);
    assert.equal(downstreamResult, "accepted");
    if (message.source === "command" && "op" in input.payload) {
      assert.equal(message.command.op, input.payload.op);
    }
  }
  assert.equal(downstream.messages.length, inputs.length);
});

test("rejected supports and adapt promises leave no unhandled rejections", async () => {
  const unhandled: unknown[] = [];
  const listener = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", listener);
  try {
    const downstream = new Recorder(undefined);
    const factories = [
      (label: string) => Promise.reject(new Error(label)),
      (label: string) => vm.runInNewContext("Promise.reject(new Error(label))", { label }),
    ];
    for (const makeRejected of factories) {
      for (const method of ["supports", "adapt"]) {
        const adapter = stub({ [method]: () => makeRejected(method) });
        const gateway = new MessageAdaptationGateway({ downstream, adapters: [adapter] });
        await assert.rejects(gateway.ingest({ source: "command", payload: {} }), {
          code: method === "supports" ? "INVALID_PACKET" : "VALIDATION_FAILED",
        });
      }
    }
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
    assert.deepEqual(downstream.messages, []);
  } finally {
    process.off("unhandledRejection", listener);
  }
});

test("throwing configuration getters preserve the cause", () => {
  for (const cause of [new Error("getter"), new IngressAdaptationError("DOWNSTREAM_FAILED", "spoofed")]) {
    const getter = { get() { throw cause; } };
    const matches = (err: unknown) =>
      err instanceof IngressAdaptationError && err.code === "VALIDATION_FAILED" && err.cause === cause;
    const downstream = new Recorder(undefined);
    const gateway = new MessageAdaptationGateway({ downstream });
    for (const key of ["source", "supports", "adapt"]) {
      assert.throws(() => gateway.register(Object.defineProperty(stub({}), key, getter)), matches);
    }
    for (const key of ["downstream", "adapters"]) {
      assert.throws(() => new MessageAdaptationGateway(Object.defineProperty({ downstream }, key, getter)), matches);
    }
    Object.defineProperty(downstream, "deliver", getter);
    assert.throws(() => new MessageAdaptationGateway({ downstream }), matches);
  }
});

test("adapt can throw a revoked proxy without breaking error handling", async () => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  const gateway = new MessageAdaptationGateway({
    downstream: new Recorder(undefined),
    adapters: [stub({ adapt() { throw proxy; } })],
  });
  await assert.rejects(gateway.ingest({ source: "command", payload: {} }), (err: unknown) =>
    err instanceof IngressAdaptationError && err.code === "VALIDATION_FAILED" && err.cause === proxy);
});
