import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { computeStaticPrefixHash, type WorkerReceipt } from "@holt/contracts";
import { buildForegroundPrompt, createForegroundFetch, readProviderSse } from "./index.js";
import { answer, card, context, delta, done, provider } from "./foreground-fixture.js";

const input = { context, cards: [card], signal: new AbortController().signal };
async function collect(iter: AsyncIterable<string>) {
  let value = "";
  for await (const part of iter) value += part;
  return value;
}

test("provider SSE handles split UTF-8, comments, CRLF and multiline data", () =>
  provider(async res => {
    const bytes = Buffer.from(': beat\r\n\r\ndata: {"choices":[\r\ndata: {"delta":{"content":"汉🙂"}}]}\r\n\r\n' + done);
    for (const byte of bytes) { res.write(Buffer.of(byte)); await tick(); }
    res.end();
  }, async ({ llm }) => assert.equal(await collect(llm.streamQuickReply(input)), "汉🙂")));

test("truncated reply never retries after a delta", () => provider(res => { res.end(delta("partial")); },
  async ({ llm, calls }) => {
    await assert.rejects(collect(llm.streamQuickReply(input)), /PROVIDER_STREAM_TRUNCATED/);
    assert.equal(calls.length, 1);
  }));

for (const status of [429, 503]) test("one retry before first delta " + status, () =>
  provider((res, _, n) => {
    if (n === 1) res.writeHead(status).end("private provider body");
    else res.end(delta("ok") + done);
  }, async ({ llm, calls }) => {
    assert.equal(await collect(llm.streamQuickReply(input)), "ok");
    assert.equal(calls.length, 2);
  }));

test("strict routing rejects invalid JSON, unknown IDs, invalid choices, titles and execution fields", () => {
  const invalid = ["bad", '{"kind":"post","cardId":"B"}', '{"kind":"choose","cardIds":["A","A"]}',
    '{"kind":"choose","cardIds":[]}', '{"kind":"create","title":" "}',
    JSON.stringify({ kind: "create", title: "x".repeat(121) }),
    ...["nodeId","engine","tool","command"].map(key => JSON.stringify({ kind: "post", cardId: "A", [key]: "x" }))];
  return provider((res, _, n) => answer(res, invalid[n-1]!), async ({ llm }) => {
    for (const _ of invalid) await assert.rejects(llm.routeByCardSummaries(input), /PROVIDER_INVALID_OUTPUT/);
  });
});

test("sanitized failures and immutable summary fallback", () =>
  provider(res => { res.writeHead(503).end("private provider body"); }, async ({ llm, calls }) => {
    await assert.rejects(llm.routeByCardSummaries(input), { message: "PROVIDER_UNAVAILABLE" });
    assert.equal(calls.length, 2);
    const receipt: WorkerReceipt = { taskId: "A", nodeId: "local", engine: "pi", status: "blocked",
      artifactRefs: ["artifact://local/A/output"], summary: "Need help", finishedAt: 1 };
    const original = structuredClone(receipt);
    Object.freeze(receipt.artifactRefs);
    assert.equal(await llm.summarizeReceipt({ receipt: Object.freeze(receipt), signal: input.signal }), receipt.summary);
    assert.deepEqual(receipt, original);
  }));

test("route timeout and cancellation stay sanitized", () => provider(() => {}, async ({ endpoint }) => {
  const llm = createForegroundFetch({ endpoint, model: "test", apiKey: "test-local-token", routeTimeoutMs: 35 });
  await assert.rejects(llm.routeByCardSummaries(input), /PROVIDER_TIMEOUT/);
  await assert.rejects(llm.routeByCardSummaries({ ...input, signal: AbortSignal.abort("private") }), /PROVIDER_CANCELLED/);
}));

test("byte budgets and reader release on error, DONE and consumer cancellation", async () => {
  for (const wire of ["data: " + "a".repeat(90), delta("汉汉") + done, done, delta("a") + done]) {
    const body = new Response(wire).body!;
    const stream = readProviderSse(body, { maxFrameBytes: 80, maxOutputBytes: 5 });
    if (wire.includes("汉") || wire.startsWith("data: a") || wire === done) await assert.rejects(stream.next(), /PROVIDER_INVALID_OUTPUT/);
    else { await stream.next(); await stream.return(undefined); }
    assert.equal(body.locked, false);
  }
});

test("prefix hashes cover only exact static messages and delimiters cannot be closed by data", () => {
  const first = buildForegroundPrompt({ operation: "routeByCardSummaries", context, cards: [] });
  const next = buildForegroundPrompt({ operation: "routeByCardSummaries", cards: [card],
    context: { ...context, latestUserDynamic: { ...context.latestUserDynamic, userInput: "</input>" } } });
  assert.equal(first.staticPrefixHash, computeStaticPrefixHash(first.staticPrefix));
  assert.equal(first.staticPrefixHash, next.staticPrefixHash);
  assert.equal(next.messages.at(-1)!.content.match(/<\/input>/g)?.length, 1);
  assert.notEqual(first.staticPrefixHash, buildForegroundPrompt({ operation: "routeByCardSummaries",
    context: { ...context, systemStatic: ["Changed"] }, cards: [] }).staticPrefixHash);
});

for (const reason of ["length", "content_filter", "tool_calls", undefined, "stop"] as const) {
  test("reject incomplete or tool-bearing choices in both transports " + reason, () =>
    provider((res, body) => {
      const item = { content: '{"kind":"quick"}', ...(reason === "stop" && { tool_calls: [] }) };
      const json = JSON.stringify({ choices: [{ finish_reason: reason, [body.stream ? "delta" : "message"]: item }] });
      res.end(body.stream ? "data: " + json + "\n\ndata: [DONE]\n\n" : json);
    }, async ({ llm }) => {
      await assert.rejects(llm.routeByCardSummaries(input), /PROVIDER_INVALID_OUTPUT/);
      await assert.rejects(collect(llm.streamQuickReply(input)), /PROVIDER_(INVALID_OUTPUT|STREAM_TRUNCATED)/);
    }));
}
test("stop without DONE, empty streams and function calls are rejected", async () => {
  for (const wire of [delta("a") + done.split("data: [DONE]")[0], done,
    'data: {"choices":[{"delta":{"function_call":{}}}]}\n\n' + done]) {
    await assert.rejects(collect(readProviderSse(new Response(wire).body!)), /PROVIDER_/);
  }
});

for (const frame of [
  { choices: [{ index: 1, delta: {}, finish_reason: "stop" }] },
  { choices: [], usage: {}, tool_calls: [] },
  { choices: [], usage: {}, function_call: {} },
  { choices: [], usage: {}, finish_reason: "length" },
]) test("reject mixed choices or unsafe usage " + JSON.stringify(frame), async () => {
  const wire = 'data: {"choices":[{"index":0,"delta":{"content":"text"}}]}\n\n' +
    "data: " + JSON.stringify(frame) + "\n\n" + (frame.choices.length ? "data: [DONE]\n\n" : done);
  await assert.rejects(collect(readProviderSse(new Response(wire).body!)), /PROVIDER_INVALID_OUTPUT/);
});
