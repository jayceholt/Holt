import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixture.js";

test("warm loopback ingress latency with SQLite WAL", () => fixture(async ({ client, store }) => {
  assert.equal(store.db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
  const samples: number[] = [];
  for (let i = 0; i < 110; i++) {
    const start = performance.now();
    await client.chat({ conversationKey: "warm", text: "measure" });
    if (i >= 10) samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  console.log([50, 95, 99].map(p => "p" + p + "=" + samples[p - 1]!.toFixed(2) + "ms").join(" "));
}));
