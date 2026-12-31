import { cliSuite } from "../testing/cli-suite.js";
import { AgyCliAdapter } from "./agy-cli.js";

import type { DriverLaunch } from "@holt/contracts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { launch, tools, trackedOptions } from "../testing/adapters.js";
import { ProtocolFault } from "./ndjson.js";

cliSuite("agy", AgyCliAdapter, ["eof", "cross", "update", "error", "duplicate", "late", "rollback",
  "mismatch", "missing", "zero", "skip", "fraction", "negative", "overflow"]);

class CountingAgy extends AgyCliAdapter {
  writes = 0;
  protected override async launcher(input: DriverLaunch) {
    const launch = await super.launcher(input);
    return (args: readonly string[]) => {
      const child = launch(args);
      return { ...child, write: (text: string) => { this.writes++; return child.write(text); } };
    };
  }
}

for (const mode of ["idle", "unsolicited"]) test("idle failure locks Agy before next write: " + mode,
  { timeout: 6000 }, async t => {
    const { config, events } = trackedOptions();
    const driver = new CountingAgy(config);
    const session = await driver.open(launch("agy", mode), tools);
    t.after(async () => { await session.stop(); });
    await session.step({ turnNo: 1 });
    if (!session.fault.aborted) await new Promise(resolve => session.fault.addEventListener("abort", resolve));
    assert.equal(events.terminated, 1);
    await assert.rejects(session.step({ turnNo: 2 }), ProtocolFault);
    assert.equal(driver.writes, 1);
    assert.equal(await session.stop(), "stopped");
  });

test("Agy early result cannot acknowledge blocked write followed by EPIPE", { timeout: 8000 }, async t => {
  const { config, events } = trackedOptions();
  const session = await new AgyCliAdapter(config).open(launch("agy", "epipe"), tools);
  t.after(async () => { await session.stop(); });
  await assert.rejects(session.step({ turnNo: 1, guidance: { cardSeq: 1, text: "x".repeat(4194304) } }), ProtocolFault);
  assert.equal(events.terminated, 1);
});

test("Agy cumulative cache usage becomes per-step deltas", async t => {
  const { config } = trackedOptions();
  const session = await new AgyCliAdapter(config).open(launch("agy", "cache"), tools);
  t.after(async () => { await session.stop(); });
  for (const turnNo of [1, 2, 3]) {
    const result = await session.step({ turnNo });
    assert.deepEqual(result.tokenUsage, { inputTokens: 8, outputTokens: 2, cacheReadTokens: 2 * turnNo - 1 });
  }
});

test("Agy rebuilds each cumulative baseline independently after gaps", async t => {
  const { config } = trackedOptions();
  const session = await new AgyCliAdapter(config).open(launch("agy", "gaps"), tools);
  t.after(async () => { await session.stop(); });
  const usage = [];
  for (const turnNo of [1, 2, 3, 4, 5]) usage.push((await session.step({ turnNo })).tokenUsage);
  assert.deepEqual(usage.map(u => u.inputTokens), [8, null, null, 8, 8]);
  assert.deepEqual(usage.map(u => u.outputTokens), [2, 2, null, null, 2]);
  assert.deepEqual(usage.map(u => u.cacheReadTokens), [null, null, 3, 3, 3]);
});
