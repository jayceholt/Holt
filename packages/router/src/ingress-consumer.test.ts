import assert from "node:assert/strict";
import { test } from "node:test";
import type { RoutingEventRecord } from "@holt/contracts";
import { SqliteCardRoutingTxBridge, SqliteRoutingCommitter } from "@holt/state-store";
import { fixture, gate, prompt, wake } from "./routing-test-fixture.js";

test("startup recovers, expires, replays including expiry, then claims without external completion", async t => {
  const f = fixture(t);
  f.seed();
  f.seed("b", "T-43");
  const initial = f.consumer({ now: () => 1 });
  await initial.start();
  await initial.enqueue(prompt("p", "retry.ts"));
  await initial.drain();
  await initial.stop();
  const trace: string[] = [];
  const inbox = f.ingressInbox;
  const recover = inbox.recoverProcessing.bind(inbox);
  const claim = inbox.claimNext.bind(inbox);
  inbox.recoverProcessing = (...args) => { trace.push("recover"); return recover(...args); };
  inbox.claimNext = opts => { trace.push("claim"); return claim(opts); };
  let done = 0;
  inbox.markDone = () => { done++; throw new Error("unexpected completion"); };
  const c = f.consumer({
    now: () => 500000,
    pending: { expireBatch(...args) { trace.push("expire"); return f.cardRouting.expireBatch(...args); } },
    receipts: {
      listUndelivered(limit) { trace.push("list"); return f.cardRouting.listUndelivered(limit); },
      markDelivered(id, now) { trace.push("mark"); return f.cardRouting.markDelivered(id, now); },
    },
    onReceipt: event => { trace.push(event.eventKind); },
  });
  await c.enqueue(wake());
  const result = await c.start();
  await c.drain();
  assert.equal(result.replayed, 2);
  assert.deepEqual(trace.slice(0, 8), ["recover", "expire", "list", "result", "mark", "expired", "mark", "claim"]);
  assert.equal(done, 0);
  assert.deepEqual(f.cardRouting.listUndelivered(), []);
  assert.equal(inbox.getBySeq(2)?.status, "done");
});

test("post-commit crash and failed replay leave the receipt durable without rerouting", async t => {
  const f = fixture(t);
  f.seed();
  let failures = 0;
  f.ingressInbox.markFailed = () => { failures++; return false; };
  const first = f.consumer({ routingCommit: new SqliteRoutingCommitter({ ...f.ports,
    faultInjector(stage) { if (stage === "after_commit") throw new Error("crash"); } }) });
  await first.start();
  const { inboxSeq } = await first.enqueue(prompt("p", "go", { cardId: "a" }));
  await first.drain();
  await first.stop();
  assert.equal(f.ingressInbox.getBySeq(inboxSeq)?.status, "done");
  assert.equal(f.cardRouting.listUndelivered().length, 1);
  assert.equal(failures, 0);
  const failed = f.consumer({ onReceipt: async () => { throw new Error("offline"); } });
  assert.equal((await failed.start()).replayed, 0);
  await failed.stop();
  const events: RoutingEventRecord[] = [];
  const next = f.consumer({ onReceipt: event => { events.push(event); } });
  assert.equal((await next.start()).replayed, 1);
  await next.drain();
  assert.equal(events[0]?.inboxSeq, inboxSeq);
  assert.equal(f.ingressInbox.getBySeq(inboxSeq)?.attempts, 1);
  assert.equal(f.db.prepare("SELECT * FROM card_inbox").all().length, 1);
  assert.deepEqual(f.cardRouting.listUndelivered(), []);
});

test("fast lane progresses while normal preparation waits and stale commit is fenced", async t => {
  const f = fixture(t);
  f.seed();
  const slow = gate(), resume = gate(), fast = gate();
  const lost: number[] = [];
  const c = f.consumer({ maxFastConcurrency: 1, maxNormalConcurrency: 1,
    onCommitted: record => { if (record.priority === "fast") fast.release(); },
    onLostClaim: record => { lost.push(record.inboxSeq); },
  }, async () => { slow.release(); await resume.ready; return { kind: "quick_chat", reply: "ok" }; });
  await c.start();
  const { inboxSeq } = await c.enqueue(prompt("slow", "hello"));
  await slow.ready;
  try {
    await c.enqueue(prompt("fast", "go", { cardId: "a" }));
    await fast.ready;
    assert.equal(f.ingressInbox.getBySeq(inboxSeq)?.status, "processing");
    f.ingressInbox.recoverProcessing(Date.now(), { olderThanMs: 0, maxAttempts: 3 });
  } finally { resume.release(); }
  await c.drain();
  assert.deepEqual(lost, [inboxSeq]);
  assert.equal(f.ingressInbox.getBySeq(inboxSeq)?.attempts, 2);
});

test("periodic sweep emits expired receipt once and stop clears timer", async t => {
  const f = fixture(t);
  f.seed();
  f.seed("b", "T-43");
  let now = 1;
  const events: RoutingEventRecord[] = [];
  const c = f.consumer({ now: () => now, expirySweepIntervalMs: 5, onReceipt: event => { events.push(event); } });
  await c.start();
  await c.enqueue(prompt("p", "retry.ts"));
  await c.drain();
  now += 500000;
  for (let i = 0; i < 100 && events.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 5));
  await c.stop();
  assert.equal(c.getState(), "stopped");
  assert.deepEqual(events.map(e => e.eventKind), ["result", "expired"]);
  assert.deepEqual(f.cardRouting.listUndelivered(), []);
});

test("denied guards prevent persistence and malformed guard config fails closed", async t => {
  const f = fixture(t);
  assert.throws(() => f.consumer({ guards: { bad: true } as never }),
    { code: "INVALID_CONFIG" });
  const c = f.consumer({ guards: [["deny", () => ({ allow: false, code: "deny", reason: "blocked" })]] });
  await assert.rejects(c.enqueue(wake()), /blocked/);
  assert.deepEqual(f.ingressInbox.listPending(), []);
});

test("throwing onCommitted still delivers receipts and stop inside callbacks never deadlocks", async t => {
  const f = fixture(t);
  f.seed();
  const delivered: number[] = [];
  let consumerRef!: ReturnType<typeof f.consumer>;
  consumerRef = f.consumer({
    onCommitted: () => { throw new Error("observer boom"); },
    onReceipt: async event => {
      delivered.push(event.eventSeq);
      await consumerRef.stop();
    },
  });
  await consumerRef.start();
  await consumerRef.enqueue(prompt("p", "go", { cardId: "a" }));
  for (let i = 0; i < 100 && delivered.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 5));
  await consumerRef.stop();
  assert.equal(delivered.length, 1);
  assert.deepEqual(f.cardRouting.listUndelivered(), []);
  assert.equal(consumerRef.getState(), "stopped");
});

test("managed prompt commits its queue before wake hint and isolates observer failure", async t => {
  const f = fixture(t);
  const bridge = new SqliteCardRoutingTxBridge({ db: f.db, managedPlan: {
    baseOid: "b".repeat(40), model: "model", workspaceRef: "repo", prefixManifestRef: "manifest",
    prefix: { staticPrefixHash: "a".repeat(64), staticInputsRef: "inputs", promptVersion: "p", toolsetVersion: "t" },
  } });
  const hints: string[] = [];
  const failure = new Error("observer offline");
  const consumer = f.consumer({
    routingCommit: new SqliteRoutingCommitter({ ...f.ports, cards: bridge, cardInbox: bridge, catalog: bridge }),
    async onWakeHint(ids) {
      assert.equal(f.db.isTransaction, false);
      for (const id of ids) {
        assert.equal(f.store.coordinator.getCard(id)?.queuePosition, 1);
        assert.equal(f.store.cardInbox.listByCard(id)[0]?.status, "queued");
        hints.push(id);
      }
      throw failure;
    },
  }, async () => ({ kind: "spawn_card", draft: { title: "Retries", brief: "Retry network" } }));
  await consumer.start();
  const { inboxSeq } = await consumer.enqueue(prompt("spawn", "Please retry the network request"));
  await consumer.drain();
  assert.deepEqual(f.errors, [failure]);
  assert.equal(hints.length, 1);
  assert.equal(f.ingressInbox.getBySeq(inboxSeq)?.status, "done");
});

test("unsettled wake hints leave receipt delivery and the lane free", { timeout: 3000 }, async t => {
  const f = fixture(t);
  f.seed();
  const pending = gate();
  let hints = 0;
  const receipts: number[] = [];
  const consumer = f.consumer({ maxNormalConcurrency: 1,
    onWakeHint() { hints++; return pending.ready; },
    onReceipt(event) { receipts.push(event.inboxSeq); },
  });
  await consumer.start();
  try {
    for (const id of ["first", "second"]) await consumer.enqueue(prompt(id, "go", { cardId: "a" }));
    await consumer.drain();
    assert.equal(hints, 2);
    assert.deepEqual(receipts, [1, 2]);
    assert.deepEqual(f.cardRouting.listUndelivered(), []);
  } finally {
    pending.release();
    await consumer.stop();
  }
});

test("foreground completion records new cards, quick replies and choices alongside routing receipts", async t => {
  const f = fixture(t);
  const reader = f.connect();
  const events: string[] = [], results: string[] = [];
  const turns: string[] = [];
  let spawn = true;
  const consumer = f.consumer({
    completion: f.store.ingressCompletion,
    eventSink: { publish(event) { events.push(event.type);
      if ("turnId" in event.data) turns.push(event.data.turnId);
      throw new Error("offline"); } },
    onCommitted(record) {
      results.push(reader.store.controlResults.getByInboxSeq(record.inboxSeq)?.result.kind ?? "missing");
    },
    onReceipt() {},
  }, async () => spawn ? { kind: "spawn_card", draft: { title: "Retries", brief: "Retry network" } }
    : { kind: "quick_chat", reply: "ok" });
  await consumer.start();
  const created = await consumer.enqueue(prompt("spawn", "Please retry the network request"));
  await consumer.drain();
  const posted = reader.store.controlResults.getByInboxSeq(created.inboxSeq)?.result;
  assert.ok(posted?.kind === "posted" && posted.createdCard);
  spawn = false;
  const quick = await consumer.enqueue(prompt("quick", "hello"));
  await consumer.drain();
  f.seed();
  f.seed("b", "T-43");
  const choice = await consumer.enqueue(prompt("choose", "fix retry.ts"));
  await consumer.drain();
  assert.equal(reader.cardRouting.get(choice.inboxSeq)?.state, "open");
  assert.deepEqual(results, ["posted", "quick", "choose"]);
  assert.deepEqual(turns, [created, quick, quick, choice, choice].map(row => "ing:" + row.inboxSeq));
  assert.deepEqual(events, ["route.receipt", "route.receipt", "chat.settled", "route.receipt", "route.disambiguate"]);
  assert.deepEqual(reader.cardRouting.listUndelivered(), []);
});

test("legacy pre-commit exception fails only its own claim", async t => {
  const f = fixture(t);
  f.seed();
  const failure = new Error("before receipt");
  let inject = true;
  const consumer = f.consumer({ routingCommit: new SqliteRoutingCommitter({ ...f.ports,
    faultInjector(stage) {
      if (inject && stage === "before_receipt") {
        inject = false;
        throw failure;
      }
    },
  }) });
  await consumer.start();
  const first = await consumer.enqueue(prompt("first", "go", { cardId: "a" }));
  const second = await consumer.enqueue(prompt("second", "go", { cardId: "a" }));
  await consumer.drain();
  assert.deepEqual(f.errors, [failure]);
  assert.equal(f.ingressInbox.getBySeq(first.inboxSeq)?.status, "failed");
  assert.equal(f.ingressInbox.getBySeq(second.inboxSeq)?.status, "done");
  assert.equal(consumer.getState(), "running");
});

for (const fail of [false, true]) test("shutdown discards unreclaimed consumer work, failure=" + fail, async t => {
  const f = fixture(t);
  const entered = gate(), resume = gate();
  const observed: string[] = [];
  const consumer = f.consumer({
    completion: f.store.ingressCompletion,
    onCommitted() { observed.push("committed"); },
    onReceipt() { observed.push("receipt"); },
    eventSink: { publish(event) { observed.push(event.type); } },
  }, async () => {
    entered.release();
    await resume.ready;
    if (fail) throw new Error("late failure");
    return { kind: "quick_chat", reply: "late" };
  });
  await consumer.start();
  const { inboxSeq } = await consumer.enqueue(prompt("cancel", "hello"));
  await entered.ready;
  const before = f.ingressInbox.getBySeq(inboxSeq);
  const stopping = consumer.stop();
  resume.release();
  await stopping;
  assert.equal(before?.status, "processing");
  assert.deepEqual(f.ingressInbox.getBySeq(inboxSeq), before);
  assert.equal(f.store.controlResults.getByInboxSeq(inboxSeq), undefined);
  assert.deepEqual(f.cardRouting.listUndelivered(), []);
  assert.deepEqual(f.errors, []);
  assert.deepEqual(observed, []);
});
