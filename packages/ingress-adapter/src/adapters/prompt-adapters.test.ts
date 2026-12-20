import assert from "node:assert/strict";
import test from "node:test";
import { FeishuPromptAdapter, IngressAdaptationError, WebPromptAdapter } from "../index.js";

const web = new WebPromptAdapter();
const feishu = new FeishuPromptAdapter();
const base = { messageId: "m", text: "  hello  " };
const chat = { ...base, openId: "user", chatId: "chat" };
const file = Object.freeze({ kind: "file", uri: "file:///a" });
const fromWeb = (payload: unknown) => web.adapt({ source: web.source, payload, receivedAt: 10 });
const fromChat = (payload: unknown) => feishu.adapt({ source: feishu.source, payload, receivedAt: 10 });

function rejects(run: () => unknown, ...fields: string[]) {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof IngressAdaptationError);
    assert.equal(error.code, "VALIDATION_FAILED");
    for (const field of fields) assert.ok(error.details.some(detail => detail.includes(field)), field);
    return true;
  });
}

test("web defaults, metadata precedence and routing", () => {
  assert.deepEqual(fromWeb({ ...base, senderId: undefined, explicitEngine: undefined }), {
    category: "prompt", source: "web_prompt", receivedAt: 10, correlationId: "m",
    envelope: { __proto__: null,
      messageId: "m", text: "hello", senderId: "web_user", channel: "web_client",
      conversationKey: "web:default", attachments: [], receivedAt: 10, anchor: Object.create(null),
    },
  });
  const packet = Object.freeze({
    source: web.source, receivedAt: 10, correlationId: "c",
    payload: Object.freeze({ ...base, text: " /steer #task-42 focus tests ", receivedAt: 0,
      clientSessionId: "session", explicitEngine: "agy" }),
  });
  assert.ok(web.supports(packet));
  assert.equal(feishu.supports(packet), false);
  const result = web.adapt(packet);
  assert.equal(result.receivedAt, 0);
  assert.equal(result.correlationId, "c");
  assert.equal(result.envelope.conversationKey, "session");
  assert.equal(result.envelope.text, "/steer #task-42 focus tests");
  assert.deepEqual(result.envelope.anchor, { __proto__: null,
    clientSessionId: "session", explicitEngine: "agy", explicitCommand: "steer", explicitTaskId: "task-42",
  });
});

test("only complete leading controls and safe task IDs are recognized", () => {
  const anchor = (text: string) => ({ ...fromWeb({ ...base, text }).envelope.anchor });
  for (const command of ["new", "status", "cancel"]) {
    assert.deepEqual(anchor("/" + command), { explicitCommand: command });
    assert.deepEqual(anchor("/" + command + "\nmore"), { explicitCommand: command });
  }
  assert.deepEqual(anchor("#task-42"), { explicitTaskId: "task-42" });
  for (const text of ["/newer", "x #task", "/steer", "/steer #../secret", "#../secret", "#CON", "#NUL"]) {
    assert.deepEqual(anchor(text), {});
  }
});

test("Feishu strips literal mentions before routing and preserves line breaks", () => {
  const mentions = Object.freeze([Object.freeze({ key: "@_user_1" }), Object.freeze({ key: "$1.*" })]);
  const payload = Object.freeze({
    ...chat, mentions, text: "@_user_1 $1.* /new  a\t$1.* b\nc", threadId: "t", replyToMessageId: "r",
  });
  assert.deepEqual(fromChat(payload).envelope, { __proto__: null,
    messageId: "m", senderId: "user", conversationKey: "chat", channel: "feishu",
    attachments: [], text: "/new a b\nc", receivedAt: 10,
    anchor: { __proto__: null, explicitCommand: "new", feishuThreadId: "t", replyToMessageId: "r" },
  });
  assert.deepEqual(fromChat({ ...chat, mentions, text: "$1.* #task-7 go" }).envelope.anchor,
    { __proto__: null, explicitTaskId: "task-7" });
  rejects(() => fromChat({ ...chat, mentions, text: "$1.*" }));
});

for (const adapt of [fromWeb, fromChat]) {
  test(adapt.name + " accepts attachments alone and aggregates invalid fields", () => {
    const payload = Object.freeze({ ...chat, text: "", attachments: Object.freeze([file]) });
    const result = adapt(payload);
    const { envelope } = result;
    for (const value of [result, envelope, envelope.anchor, envelope.attachments, envelope.attachments[0]]) {
      assert.ok(Object.isFrozen(value));
    }
    assert.deepEqual(envelope.attachments, [{ __proto__: null, ...file }]);
    assert.notEqual(envelope.attachments[0], file);
    rejects(() => adapt({ ...payload, text: undefined }), "text");
    rejects(() => adapt({ ...chat, text: " \t" }), "text");
    rejects(() => adapt({ ...chat, messageId: "", receivedAt: -1, attachments: [{}] }),
      "messageId", "receivedAt", "attachments");
  });
}

test("invalid engine and malformed mentions fail validation", () => {
  rejects(() => fromWeb({ ...base, explicitEngine: "other" }), "explicitEngine");
  for (const mentions of [1, Array(1), [null], [{ key: " " }], [{ key: "a", name: "" }]]) {
    rejects(() => fromChat({ ...chat, mentions }), "mentions");
  }
});

test("accessors are rejected without invocation", () => {
  let calls = 0;
  function trap<T extends object>(obj: T, key: string) {
    return Object.defineProperty(obj, key, { get() { calls++; return undefined; } });
  }
  for (const key of ["payload", "receivedAt", "correlationId"]) {
    rejects(() => web.adapt(trap({ source: web.source, payload: base }, key)));
    rejects(() => feishu.adapt(trap({ source: feishu.source, payload: chat }, key)));
  }
  for (const adapt of [fromWeb, fromChat]) {
    for (const key of ["text", "messageId", "attachments", "receivedAt"]) {
      rejects(() => adapt(trap({ ...chat }, key)));
    }
  }
  rejects(() => fromChat(trap({ ...chat }, "mentions")));
  for (const mentions of [trap([], "0"), [trap({}, "key")], [trap({ key: "x" }, "name")]]) {
    rejects(() => fromChat({ ...chat, mentions }));
  }
  assert.equal(calls, 0);
});

test("inherited fields are ignored even during contract validation", () => {
  const keys = ["explicitEngine", "senderId", "mentions", "explicitCommand", "explicitTaskId"];
  try {
    for (const key of keys) Object.defineProperty(Object.prototype, key, {
      configurable: true, get() { throw new Error(key); },
    });
    assert.equal(fromWeb(base).envelope.senderId, "web_user");
    for (const adapt of [fromWeb, fromChat]) {
      const { anchor } = adapt(chat).envelope;
      assert.equal(anchor.explicitCommand, undefined);
      assert.equal(anchor.explicitTaskId, undefined);
    }
  } finally {
    for (const key of keys) Reflect.deleteProperty(Object.prototype, key);
  }
});

test("overlapping mentions use the longest literal match in either order", () => {
  for (const keys of [["@_user_1", "@_user_10"], ["@_user_10", "@_user_1"]]) {
    const mentions = keys.map(key => ({ key }));
    const { envelope } = fromChat({ ...chat, mentions, text: "@_user_10 /cancel" });
    assert.equal(envelope.text, "/cancel");
    assert.equal(envelope.anchor.explicitCommand, "cancel");
    assert.throws(() => fromChat({ ...chat, mentions, text: "@_user_1 @_user_10" }),
      { details: ["text or attachments required"] });
  }
  const mentions = [{ key: "@a" }, { key: "x y" }];
  assert.equal(fromChat({ ...chat, mentions, text: "x@ay" }).envelope.text, "x y");
});

test("sparse mentions fail with bounded diagnostics", () => {
  assert.throws(() => fromChat({ ...chat, mentions: new Array(10000) }),
    { details: ["mentions exceeds maximum length of 128"] });
  assert.throws(() => fromChat({ ...chat, mentions: new Array(128) }),
    (error: unknown) => error instanceof IngressAdaptationError && error.details.length === 16);
});

test("missing messageId produces only its own diagnostic", () => {
  for (const adapt of [fromWeb, fromChat]) {
    assert.throws(() => adapt({ text: "hello", openId: "user", chatId: "chat" }),
      { details: ["messageId must be a non-empty string"] });
  }
});

test("valid payload timestamps cannot mask invalid packet timestamps", () => {
  const payload = { ...chat, receivedAt: 1000 };
  rejects(() => web.adapt({ source: web.source, payload, receivedAt: -1 }), "receivedAt");
  rejects(() => feishu.adapt({ source: feishu.source, payload, receivedAt: -1 }), "receivedAt");
});

test("steer accepts tabs and newlines and preserves multiline prompts", () => {
  for (const separator of ["\t", "\n"]) {
    const text = "/steer" + separator + "#task-1\nnext  line";
    const { anchor, text: cleaned } = fromChat({ ...chat, text }).envelope;
    assert.equal(anchor.explicitCommand, "steer");
    assert.equal(anchor.explicitTaskId, "task-1");
    assert.equal(cleaned, text.replace("\t", " ").replace("  ", " "));
  }
});
