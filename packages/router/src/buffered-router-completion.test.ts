import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDataDir } from "@holt/bootstrap";
import { HoltStateStore, SqliteCardRoutingTxBridge } from "@holt/state-store";
import { normalizeWebPrompt } from "@holt/ingress-adapter";
import { BufferedRouterOrchestrator, CardPromptCategoryHandler, type IngressClaimContext,
  type PreparedRoutePlan } from "./index.js";
import { gate } from "./routing-test-fixture.js";

function resolveScope({ envelope }: ReturnType<typeof normalizeWebPrompt>) {
  return { spaceId: "space", principalId: envelope.senderId, channel: envelope.channel,
    conversationKey: envelope.conversationKey };
}
const prompt = (messageId: string, explicitCardId = "a") =>
  normalizeWebPrompt({ messageId, text: "hello", explicitCardId }, "user");

async function scenario(run: (f: {
  store: HoltStateStore;
  reader: HoltStateStore;
  router: BufferedRouterOrchestrator<PreparedRoutePlan>;
  started: string[];
  observed: string[];
  pause: (fn: (id: string, claim: IngressClaimContext) => Promise<void>) => void;
}) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "holt-completion-"));
  const file = initDataDir(root).paths.dbFile;
  const store = HoltStateStore.open(file);
  const reader = HoltStateStore.open(file);
  const bridge = new SqliteCardRoutingTxBridge({ db: store.db });
  const started: string[] = [], observed: string[] = [];
  let wait = async (_id: string, _claim: IngressClaimContext) => {};
  let modelCalls = 0;
  const handler = new CardPromptCategoryHandler({ catalog: bridge, anchors: store.cardRouting,
    resolveScope, legacyLineage: { resolveCardId: () => "a" },
    llm: { decide: async () => { modelCalls++; throw new Error("unexpected model"); } } });
  const router = new BufferedRouterOrchestrator<PreparedRoutePlan>({
    store: store.ingressInbox, completion: store.ingressCompletion, maxFastConcurrency: 2,
    handlers: [{ category: "prompt", async handle(message, claim) {
      started.push(message.correlationId);
      assert.ok(claim && Object.isFrozen(claim));
      await wait(message.correlationId, claim);
      return { kind: "posted", scope: resolveScope(message), route: await handler.handle(message) };
    } }],
    onCommitted({ inboxSeq }) {
      observed.push("committed:" + reader.controlResults.getByInboxSeq(inboxSeq)?.result.kind);
      throw new Error("observer");
    },
    onProcessed({ inboxSeq }) {
      observed.push("processed:" + reader.ingressInbox.getBySeq(inboxSeq)?.status + ":" +
        reader.cardInbox.listByIngress(inboxSeq).length);
      throw new Error("observer");
    },
    onError() { observed.push("error"); },
    eventSink: { publish(event) { observed.push(event.type); throw new Error("observer"); } },
  });
  try {
    for (const cardId of ["a", "b"]) bridge.createCardWithPaths(resolveScope(prompt("seed", cardId)), {
      cardId, cardNo: "T-" + cardId, title: cardId, brief: "test", engine: "pi",
    });
    await router.start();
    await run({ store, reader, router, started, observed, pause(fn) { wait = fn; } });
    assert.equal(modelCalls, 0);
  } finally {
    await router.stop();
    reader.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test("explicit delivery without workers is FIFO per card, independent across cards and visible before observers", () =>
  scenario(async ({ router, pause, reader, observed, started }) => {
    const first = gate(), other = gate(), resume = gate();
    pause(async id => {
      if (id === "one") { first.release(); await resume.ready; }
      if (id === "three") other.release();
    });
    const receipts = await Promise.all([router.deliver(prompt("one")), router.deliver(prompt("two")),
      router.deliver(prompt("three", "b"))]);
    try {
      await Promise.all([first.ready, other.ready]);
      assert.deepEqual(started, ["one", "three"]);
    } finally { resume.release(); }
    await router.drain();
    assert.deepEqual(reader.cardInbox.listByCard("a").map(r => r.ingressSeq), receipts.slice(0, 2).map(r => r.inboxSeq));
    assert.equal(reader.cardInbox.listByCard("b").length, 1);
    assert.deepEqual(observed.sort(), Array(3).fill(["committed:posted", "processed:done:1", "route.receipt"]).flat().sort());
    assert.equal(reader.cardRouting.listUndelivered().length, 3);
  }));

test("legacy task maps to a visible card", () => scenario(async ({ router, reader }) => {
  const message = prompt("old");
  message.envelope.anchor = { explicitTaskId: "legacy" };
  await router.deliver(message);
  await router.drain();
  assert.equal(reader.cardInbox.listByCard("a").length, 1);
}));

for (const shutdown of [false, true]) test("superseded claim suppresses writes and observers, shutdown=" + shutdown, () =>
  scenario(async ({ router, reader, pause, observed }) => {
    const entered = gate(), resume = gate();
    let context!: IngressClaimContext;
    pause(async (_, claim) => { context = claim; entered.release(); await resume.ready; });
    const { inboxSeq } = await router.deliver(prompt("old"));
    await entered.ready;
    try {
      const previous = reader.ingressInbox.getBySeq(inboxSeq)!;
      reader.ingressInbox.recoverProcessing(Date.now(), { olderThanMs: 0, maxAttempts: 3 });
      const next = reader.ingressInbox.claimNext({ priority: "fast", excludeLanes: [], nowMs: Date.now() });
      assert.equal(next?.attempts, context.claimNo + 1);
      assert.deepEqual(reader.ingressCompletion.commitFailed(previous, new Error()), { status: "stale_claim" });
      if (shutdown) { void router.stop(); assert.ok(context.signal.aborted); }
    } finally { resume.release(); }
    if (shutdown) await router.stop();
    else await router.drain();
    assert.ok(context.signal.aborted);
    assert.equal(reader.ingressInbox.getBySeq(inboxSeq)?.status, "processing");
    assert.deepEqual(reader.cardInbox.listByIngress(inboxSeq), []);
    assert.equal(reader.controlResults.getByInboxSeq(inboxSeq), undefined);
    assert.deepEqual(observed, []);
  }));

for (const failHandler of [false, true]) for (const atCommit of [false, true]) {
  test("rollback suppresses observers, failed=" + failHandler + ", deferred constraint=" + atCommit, () =>
    scenario(async ({ store, router, reader, pause, observed }) => {
      if (failHandler) pause(async () => { throw new Error("private detail"); });
      store.db.exec(atCommit ? `
        CREATE TABLE violation(id INTEGER REFERENCES ingress_inbox(inbox_seq) DEFERRABLE INITIALLY DEFERRED);
        CREATE TRIGGER inject AFTER INSERT ON control_turn_results BEGIN INSERT INTO violation VALUES(-1); END;
      ` : `CREATE TRIGGER inject BEFORE INSERT ON control_turn_results BEGIN SELECT RAISE(ABORT,'injected'); END;`);
      const { inboxSeq } = await router.deliver(prompt("roll"));
      await assert.rejects(router.drain());
      assert.equal(reader.ingressInbox.getBySeq(inboxSeq)?.status, "processing");
      assert.deepEqual(reader.cardInbox.listByIngress(inboxSeq), []);
      assert.equal(reader.controlResults.getByInboxSeq(inboxSeq), undefined);
      assert.deepEqual(reader.cardRouting.listUndelivered(), []);
      assert.deepEqual(observed, []);
    }));
}

test("handler failure commits a sanitized result before error observers", () =>
  scenario(async ({ router, reader, pause, observed }) => {
    pause(async () => { throw new Error("private detail"); });
    const { inboxSeq } = await router.deliver(prompt("fail"));
    await router.drain();
    assert.equal(reader.ingressInbox.getBySeq(inboxSeq)?.status, "failed");
    assert.deepEqual(reader.controlResults.getByInboxSeq(inboxSeq)?.result,
      { kind: "failed", code: "ROUTING_FAILED", retryable: false });
    assert.deepEqual(observed, ["committed:failed", "route.receipt", "chat.settled", "error"]);
  }));

test("conflicting persisted targets are quarantined before dispatch", () =>
  scenario(async ({ store, router, started, observed }) => {
    const message = prompt("corrupt");
    message.envelope.anchor.cardId = "b";
    const { record } = store.ingressInbox.enqueue({
      sourceEventId: "prompt:web_client:corrupt", laneKey: "card:a", priority: "fast", category: "prompt",
      createdAt: Date.now(), payload: JSON.parse(JSON.stringify(message)),
    });
    await router.drain();
    assert.deepEqual(started, []);
    assert.equal(store.ingressInbox.getBySeq(record.inboxSeq)?.status, "failed");
    assert.equal(store.controlResults.getByInboxSeq(record.inboxSeq)?.result.kind, "failed");
    assert.deepEqual(observed, ["committed:failed", "route.receipt", "chat.settled", "error"]);
  }));

for (const fail of [false, true]) test("shutdown discards unreclaimed dispatch, failure=" + fail, () =>
  scenario(async ({ router, reader, pause, observed }) => {
    const entered = gate(), resume = gate();
    pause(async () => {
      entered.release();
      await resume.ready;
      if (fail) throw new Error("late failure");
    });
    const { inboxSeq } = await router.deliver(prompt("cancel"));
    await entered.ready;
    const before = reader.ingressInbox.getBySeq(inboxSeq);
    const stopping = router.stop();
    resume.release();
    await stopping;
    assert.equal(before?.status, "processing");
    assert.deepEqual(reader.ingressInbox.getBySeq(inboxSeq), before);
    assert.deepEqual(reader.cardInbox.listByIngress(inboxSeq), []);
    assert.deepEqual(reader.cardRouting.listUndelivered(), []);
    assert.equal(reader.controlResults.getByInboxSeq(inboxSeq), undefined);
    assert.deepEqual(observed, []);
  }));
