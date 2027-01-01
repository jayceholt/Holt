import assert from "node:assert/strict";
import test from "node:test";
import {
  extractPromptAnchors, FeishuPromptAdapter, IngressAdaptationError, normalizeFeishuPrompt,
  type FeishuIngressRequest,
} from "./index.js";

const context = { senderId: "principal", openId: "user", conversationKey: "chat/1", receivedAt: 12 };
const request = { messageId: "message", chatId: "chat", text: "hello" };
const adapter = new FeishuPromptAdapter(context);

test("Feishu uses authenticated identity and time, strips longest mentions first and freezes output", () => {
  const payload = {
    ...request, senderId: "other", openId: "other", receivedAt: 99, conversationKey: "other",
    threadId: "thread", replyToMessageId: "reply", rootMessageId: "root",
    mentions: [{ key: "@a" }, { key: "@abc", name: "A" }],
    text: " @abc /steer   #t-1\t@a go  ",
  };
  const prompt = normalizeFeishuPrompt(payload, context);
  const { envelope } = prompt;
  assert.equal(prompt.source, "feishu_prompt");
  assert.equal(envelope.channel, "feishu");
  assert.equal(envelope.messageId, request.messageId);
  assert.ok(!("sourceEventId" in envelope));
  assert.equal(envelope.senderId, context.senderId);
  assert.equal(envelope.conversationKey, context.conversationKey);
  assert.equal(envelope.receivedAt, context.receivedAt);
  assert.equal(envelope.text, "/steer #t-1 go");
  assert.deepEqual(envelope.anchor, {
    feishuThreadId: "thread", replyToMessageId: "reply", explicitCommand: "steer", explicitTaskId: "t-1",
  });
  for (const item of [prompt, envelope, envelope.anchor, envelope.attachments]) assert.ok(Object.isFrozen(item));
  const packet = { source: "feishu_prompt", payload, correlationId: "trace" };
  assert.ok(adapter.supports(packet));
  assert.deepEqual(adapter.adapt(packet), { ...prompt, correlationId: "trace" });
  assert.equal(adapter.supports({ source: "web_prompt" }), false);
});

test("Feishu strips only complete mention placeholders at token boundaries", () => {
  const mentions = [{ key: "@_user_1" }];
  for (const body of [
    "/steer #task@_user_10 go",
    "/steer #task-@_user_1 go",
    "/steer #task.@_user_1 go",
    "联系 abc@_user_10.com",
    "@_user_10 abc@_user_1.com #@_user_1",
  ]) {
    const { envelope } = normalizeFeishuPrompt({ ...request, mentions, text: "@_user_1 " + body }, context);
    assert.equal(envelope.text, body);
    assert.deepEqual(envelope.anchor, {});
  }
});

test("only leading commands and safe task segments anchor a prompt", () => {
  for (const command of ["new", "status", "cancel"])
    assert.deepEqual(extractPromptAnchors("/" + command + " now"), { explicitCommand: command });
  assert.deepEqual(extractPromptAnchors("#task more"), { explicitTaskId: "task" });
  for (const text of ["#../", "/steer", "go #task", "/steer #a/b"]) assert.deepEqual(extractPromptAnchors(text), {});
});

test("Feishu rejects malformed fields and bounds mentions and diagnostics", () => {
  const mentions = Array(128).fill({ key: "@a" });
  assert.equal(normalizeFeishuPrompt({ ...request, mentions }, context).envelope.text, "hello");
  for (const input of [
    { text: 1 }, { text: " " }, { messageId: "" }, { chatId: null }, { threadId: false },
    { text: "@a", mentions }, { mentions: [...mentions, ...mentions] }, { mentions: {} },
    { mentions: [{ key: "x", name: 1 }] },
  ]) assert.throws(() => normalizeFeishuPrompt({ ...request, ...input } as FeishuIngressRequest, context),
    IngressAdaptationError);
  assert.throws(() => normalizeFeishuPrompt({ ...request, mentions: Array(100) }, context),
    (e: unknown) => e instanceof IngressAdaptationError && e.details.length === 16);
  for (const input of [{ senderId: "" }, { receivedAt: -1 }, { receivedAt: NaN }])
    assert.throws(() => normalizeFeishuPrompt(request, { ...context, ...input }), IngressAdaptationError);
});

test("accessors and proxies are rejected without execution", () => {
  let reads = 0;
  const get = () => ++reads;
  const source = adapter.source;
  for (const payload of [
    Object.defineProperty({ ...request }, "text", { get }),
    { ...request, mentions: [Object.defineProperty({}, "key", { get })] },
    { ...request, mentions: Object.defineProperty([], "0", { get }) },
    new Proxy(request, { getPrototypeOf() { reads++; return null; } }),
  ]) assert.throws(() => adapter.adapt({ source, payload }), IngressAdaptationError);
  assert.throws(() => adapter.adapt({ source, get payload() { return get(); } }), IngressAdaptationError);
  assert.throws(() => normalizeFeishuPrompt(request, { ...context, get senderId() { return String(get()); } }),
    IngressAdaptationError);
  assert.equal(reads, 0);
});
