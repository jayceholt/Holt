import assert from "node:assert/strict";
import { test } from "node:test";
import { PiAdapter } from "./pi.js";
import { host, launch, tools, worktreeSnapshot } from "../testing/adapters.js";

test("Pi rejects absent or unguarded hosts before open", async t => {
  const { dir, snapshot } = worktreeSnapshot(t);
  const before = snapshot();
  let writes = 0;
  for (const driver of [new PiAdapter(), new PiAdapter({
    async probe() { return { allToolsBrokered: false, version: null }; },
    async open() { writes++; throw new Error(); },
  })]) {
    assert.equal((await driver.probe()).available, false);
    await assert.rejects(driver.open({ ...launch("pi"), worktreeDir: dir }, tools), /unavailable/);
  }
  assert.deepEqual(snapshot(), before);
  assert.equal(writes, 0);
});
test("one host session routes both turns to the supplied tool port", async () => {
  let opens = 0, calls = 0;
  const driver = new PiAdapter({ ...host, async open(input, port) {
    opens++;
    const session = await host.open(input, port);
    return { ...session, async step(step) {
      await port.invoke({ toolCallId: String(step.turnNo), toolName: "read", args: {} });
      return session.step(step);
    } };
  } });
  const session = await driver.open(launch("pi"), { async invoke() { calls++; return { kind: "result", result: null }; } });
  for (const turnNo of [2, 9]) await session.step({ turnNo });
  assert.equal(opens, 1);
  assert.equal(calls, 2);
  assert.equal(await session.stop(), "stopped");
});
