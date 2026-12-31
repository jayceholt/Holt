import assert from "node:assert/strict";
import { test } from "node:test";
import type { WorkerDriverV2 } from "@holt/contracts";
import { ProtocolFault, type CliEngine, type CliOptions } from "../adapters/index.js";
import { launch, options, tools, uncertain, trackedOptions, worktreeSnapshot } from "./adapters.js";

export function cliSuite(engine: CliEngine, Driver: new (options: CliOptions) => WorkerDriverV2, faults: string[]) {
  const input = launch(engine);
  test(engine + " uses stdin, preserves turn numbers and session identity across steps", async t => {
    const session = await new Driver(options()).open(input, tools);
    t.after(async () => { await session.stop(); });
    for (const turnNo of [4, 17]) {
      const guidance = { cardSeq: turnNo, text: "指令\n第二行" };
      const result = await session.step({ turnNo, guidance });
      const value = JSON.parse(result.summary);
      assert.equal(value.turnNo, turnNo);
      assert.deepEqual(value.guidance, guidance);
      assert.equal(result.guidanceApplied, true);
      assert.deepEqual(result.tokenUsage, { inputTokens: 8, outputTokens: 2, cacheReadTokens: null });
    }
    assert.equal(await session.stop(), "stopped");
  });
  for (const mode of faults) test(engine + " protocol fault: " + mode, async t => {
    const { config, events } = trackedOptions();
    const session = await new Driver(config).open(launch(engine, mode), tools);
    t.after(async () => { await session.stop(); });
    events.confirmed = 0;
    if (["cross", "rollback", "late"].includes(mode)) await session.step({ turnNo: 1 });
    await assert.rejects(session.step({ turnNo: 2, guidance: { cardSeq: 2, text: "new" } }),
      (error: unknown) => error instanceof ProtocolFault && error.code === "protocol_fault");
    assert.ok(events.confirmed > 0);
    await assert.rejects(session.step({ turnNo: 3 }), ProtocolFault);
  });
  test(engine + " cannot dispatch or even probe an unverified binary", async t => {
    const { dir, snapshot } = worktreeSnapshot(t);
    const before = snapshot();
    let writes = 0;
    const driver = new Driver({ ...options(), verifyTextIsolation: undefined, probePort: {
      candidates: () => [], async probe() { writes++; throw new Error(); },
    } });
    assert.equal((await driver.probe()).available, false);
    await assert.rejects(driver.open({ ...input, worktreeDir: dir }, tools), /unavailable/);
    assert.deepEqual(snapshot(), before);
    assert.equal(writes, 0);
  });
  test(engine + " sends complete first task without guidance under host tree control", async t => {
    const { config, events } = trackedOptions();
    const driver = new Driver(config);
    assert.equal((await driver.probe()).available, true);
    const session = await driver.open(input, tools);
    t.after(async () => { await session.stop(); });
    events.confirmed = 0;
    const first = await session.step({ turnNo: 7 });
    const value = JSON.parse(first.summary);
    assert.deepEqual(value.constraints, input.start.dispatch.constraints);
    assert.equal(value.goal, input.start.dispatch.goal);
    assert.deepEqual(value.systemStatic, input.systemStatic);
    assert.deepEqual(value.spec, input.start.spec);
    assert.equal(first.guidanceApplied, false);
    assert.equal(await session.stop(), "stopped");
    assert.ok(events.confirmed > 0);
  });
  for (const platform of ["win32", "linux"] as const) test(engine + " requires tree proof on " + platform, async () => {
    const opts = options();
    const driver = new Driver({ ...opts, config: { ...opts.config!, platform }, tree: undefined });
    assert.equal((await driver.probe()).available, false);
    await assert.rejects(driver.open(input, tools), /Tree proof unavailable/);
  });
  for (const mode of ["silent", "noRead", ...(engine === "codex" ? ["hangExit"] : [])]) {
    test(engine + " bounds " + mode, { timeout: 8000 }, async t => {
      const { config, events } = trackedOptions();
      const session = await new Driver({ ...config, writeTimeoutMs: 250, turnTimeoutMs: 1200, exitTimeoutMs: 200 })
        .open(launch(engine, mode), tools);
      t.after(async () => { await session.stop(); });
      const text = mode === "noRead" ? "x".repeat(4 * 1024 * 1024) : "x";
      await assert.rejects(session.step({ turnNo: 1, guidance: { cardSeq: 1, text } }), ProtocolFault);
      assert.equal(events.terminated, 1);
      assert.equal(await session.stop(), "stopped");
    });
  }
  test(engine + " refuses positive stop until host Job Object is empty", async t => {
    const { config } = trackedOptions();
    let members = 0;
    const tree = { ...config.tree, async confirmedGone() { return members === 0; } };
    const session = await new Driver({ ...config, tree }).open(input, tools);
    t.after(async () => { await session.stop(); });
    members = 1;
    if (engine === "agy") await session.step({ turnNo: 1 });
    else await assert.rejects(session.step({ turnNo: 1 }), ProtocolFault);
    assert.equal(await session.stop(), "unconfirmed");
    members = 0;
    assert.equal(await session.stop(), "stopped");
  });
  test(engine + " unconfirmed stop", async () => {
    const driver = new Driver({ ...options(), tree: uncertain });
    assert.equal((await driver.probe()).available, false);
    await assert.rejects(driver.open(input, tools), /unconfirmed/);
  });
  test(engine + " unconfirmed worker after EOF", async () => {
    let confirmed = true;
    const tree = { ...uncertain, async confirmedGone() { return confirmed; } };
    const session = await new Driver({ ...options(), tree }).open(launch(engine, "eof"), tools);
    confirmed = false;
    await assert.rejects(session.step({ turnNo: 1 }), ProtocolFault);
    assert.equal(await session.stop(), "unconfirmed");
  });
}
