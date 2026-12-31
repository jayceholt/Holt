import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeNdjson, Diagnostics, ProtocolFault } from "./ndjson.js";
async function collect<T>(frames: AsyncIterable<T>) { const items = []; for await (const item of frames) items.push(item); return items; }

test("split UTF-8 and CRLF, LF, final line, demand-driven reads", async () => {
  let advanced = false;
  async function* chunks() {
    for (const byte of Buffer.from('{"a":"中文🌎"}\r\n')) yield Buffer.of(byte);
    advanced = true;
    yield Buffer.from('{}\n{"b":1}');
  }
  const frames = decodeNdjson(chunks());
  assert.deepEqual((await frames.next()).value, { a: "中文🌎" });
  assert.equal(advanced, false);
  assert.deepEqual(await collect(frames), [{}, { b: 1 }]);
});
test("byte cap, malformed JSON and stream errors fail closed", async () => {
  for (const raw of ["{", JSON.stringify({ a: "界".repeat(350000) }), ""]) {
    async function* source() {
      if (!raw) throw new Error("stream");
      yield Buffer.from(raw);
    }
    await assert.rejects(collect(decodeNdjson(source())), ProtocolFault);
  }
});
test("diagnostics never retain raw content", () => {
  const log = new Diagnostics();
  for (let n = 0; n < 4000; n++) log.append(Buffer.from("private input"));
  assert.equal(Buffer.byteLength(String(log)), 65536);
  assert.doesNotMatch(String(log), /private/);
});

test("illegal UTF-8 inside a valid JSON string is rejected", async () => {
  async function* bytes() { yield Buffer.from('{"x":"'); yield Buffer.of(0xc3); yield Buffer.from('("}\n'); }
  await assert.rejects(collect(decodeNdjson(bytes())), ProtocolFault);
});
for (const ending of ["\n", "\r\n"]) test("payload byte limit with " + JSON.stringify(ending), async () => {
  async function* source(extra: number) {
    yield Buffer.from(JSON.stringify({ x: "a".repeat(1024 * 1024 - 8 + extra) }) + ending.slice(0, -1));
    yield Buffer.of(10);
  }
  assert.equal((await collect(decodeNdjson(source(0)))).length, 1);
  await assert.rejects(collect(decodeNdjson(source(1))), ProtocolFault);
});
