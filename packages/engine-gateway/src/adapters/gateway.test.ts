import assert from "node:assert/strict";
import { test } from "node:test";
import { ProtocolFault } from "./ndjson.js";
import { EngineGateway } from "../gateway.js";
import { host, launch, options } from "../testing/adapters.js";

for (const engine of ["pi", "codex", "agy"] as const) {
  test("gateway default drivers: " + engine, { timeout: 15000 }, async t => {
    const input = launch(engine);
    let turnNo = 3;
    let resolve!: () => void, reject!: (error: unknown) => void;
    const finished = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
    const gateway = new EngineGateway({
      adapters: { ...options(), piHost: host },
      prefixLoader: { async load() { return ["base"]; } },
      checkpoint: {
        claimWithGuidance: ({ fence }) => turnNo === 3 ? { kind: "empty" } : {
          kind: "claimed", guidance: "next",
          token: { cardId: fence.taskId, attemptId: fence.attemptId, cardSeq: 5, claimEpoch: 1 },
        },
        beginApply: () => true,
      },
      runLookup: { getActiveRun: fence => ({
        binding: { fence, turnNo, approvalRunFence: "00000000-0000-0000-0000-000000000000" },
        engine, model: input.model, prefix: input.prefix,
      }) },
      receiptSink: { async submit(receipt) {
        assert.equal(JSON.parse(receipt.summary).turnNo, turnNo);
        if (turnNo === 3) { turnNo = 11; return { outcome: "continue_card_inbox" }; }
        assert.equal(receipt.appliedClaim?.cardSeq, 5);
        assert.deepEqual(JSON.parse(receipt.summary).guidance, { cardSeq: 5, text: "next" });
        resolve();
        return { outcome: "settled" };
      } },
      onSessionFault: (_, __, error) => reject(error),
    });
    assert.equal((await gateway.probe(engine)).available, true);
    const session = await gateway.createSession(input);
    t.after(async () => { await session.stop(); });
    await session.wake("run_confirmed");
    await finished;
    assert.equal(await session.stop(), "stopped");
  });
}

for (const [engine, mode] of [["agy", "idle"], ["agy", "late"], ["codex", "eof"], ["pi", "throw"]] as const) {
  test("gateway reports protocol_fault and cleans up " + engine + " " + mode, { timeout: 15000 }, async t => {
    const input = launch(engine, mode);
    let stops = 0, receipts = 0;
    let report!: (reason: string) => void;
    const fault = new Promise<string>(resolve => { report = resolve; });
    const gateway = new EngineGateway({
      adapters: { ...options(), piHost: { ...host, async open() {
        return {
          async step() { throw new ProtocolFault(); },
          async stop() { stops++; return "stopped"; },
        };
      } } },
      prefixLoader: { async load() { return ["base"]; } },
      checkpoint: {
        claimWithGuidance: ({ fence }) => mode === "late" && receipts === 1 ? {
          kind: "claimed", guidance: "next",
          token: { cardId: fence.taskId, attemptId: fence.attemptId, cardSeq: 5, claimEpoch: 1 },
        } : { kind: "empty" },
        beginApply: () => true,
      },
      runLookup: { getActiveRun: fence => ({
        binding: { fence, turnNo: receipts + 1, approvalRunFence: "00000000-0000-0000-0000-000000000000" },
        engine, model: input.model, prefix: input.prefix,
      }) },
      receiptSink: { async submit() {
        receipts++;
        return { outcome: "continue_card_inbox" };
      } },
      onSessionFault: (_, reason) => report(reason),
    });
    const session = await gateway.createSession(input);
    t.after(async () => { await session.stop(); });
    await session.wake("run_confirmed");
    assert.equal(await fault, "protocol_fault");
    assert.equal(await session.stop(), "stopped");
    assert.equal(receipts, engine === "agy" ? 1 : 0);
    assert.equal(stops, engine === "pi" ? 1 : 0);
  });
}
