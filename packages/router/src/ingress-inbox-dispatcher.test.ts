import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import type {
  IngressInboxClaimOptions, IngressInboxEnqueueInput, IngressInboxListOptions,
  IngressInboxRecord as Row, IngressInboxRecoveryOptions, IngressInboxStore,
} from "@holt/contracts";
import { RouterDispatchError } from "./errors.js";
import { IngressInboxDispatcher } from "./ingress-inbox-dispatcher.js";
import { snapshotIngressMessage } from "./ingress-lane.js";

class MemoryInbox implements IngressInboxStore {
  readonly rows: Row[] = [];
  readonly events: string[] = [];
  failure?: "markDone" | "markFailed";

  replace(seq: number, patch: Partial<Row>) {
    return this.rows[seq - 1] = { ...this.rows[seq - 1]!, ...patch };
  }

  getBySeq(seq: number) { return this.rows[seq - 1]; }
  getBySourceEventId(id: string) { return this.rows.find(r => r.sourceEventId === id); }

  enqueue(input: IngressInboxEnqueueInput) {
    const existing = this.getBySourceEventId(input.sourceEventId);
    if (existing) {
      if (existing.category !== input.category || existing.priority !== input.priority ||
          existing.laneKey !== input.laneKey) throw new Error("sourceEventId conflict");
      assert.deepEqual(existing.payload, input.payload, "sourceEventId payload conflict");
      return { record: existing, deduplicated: true };
    }
    const record: Row = {
      ...input, inboxSeq: this.rows.length + 1, status: "pending",
      attempts: 0, updatedAt: input.createdAt,
    };
    this.rows.push(record);
    return { record, deduplicated: false };
  }

  listByLane(key: string, { statuses, limit }: IngressInboxListOptions = {}) {
    return this.rows.filter(r => r.laneKey === key && (!statuses || statuses.includes(r.status)))
      .slice(0, limit);
  }

  listPending(limit?: number) {
    return this.rows.filter(r => r.status === "pending").slice(0, limit);
  }

  claimNext({ priority, excludeLanes, nowMs }: IngressInboxClaimOptions) {
    this.events.push("claim");
    const blocked = new Set(excludeLanes);
    for (const row of this.rows) if (row.status === "processing") blocked.add(row.laneKey);
    for (const row of this.listPending()) {
      if (blocked.has(row.laneKey)) continue;
      // A head of the other priority still blocks its successors.
      blocked.add(row.laneKey);
      if (priority && priority !== row.priority) continue;
      return this.replace(row.inboxSeq, {
        status: "processing", attempts: row.attempts + 1, updatedAt: nowMs,
      });
    }
    return undefined;
  }

  private settle(seq: number, expectedAttempts: number, patch: Partial<Row>) {
    const row = this.getBySeq(seq);
    if (row?.status !== "processing" || row.attempts !== expectedAttempts) return false;
    this.replace(seq, patch);
    return true;
  }

  markDone(seq: number, attempts: number, updatedAt: number) {
    if (this.failure === "markDone") throw new Error("markDone");
    return this.settle(seq, attempts, { status: "done", updatedAt });
  }

  markFailed(seq: number, attempts: number, lastError: string, updatedAt: number) {
    if (this.failure === "markFailed") throw new Error("markFailed");
    return this.settle(seq, attempts, { status: "failed", lastError, updatedAt });
  }

  recoverProcessing(now: number, { olderThanMs = 0, maxAttempts = 3 }: IngressInboxRecoveryOptions = {}) {
    this.events.push("recover");
    let failed = 0, requeued = 0;
    for (const row of this.rows) {
      if (row.status !== "processing" || row.updatedAt > now - olderThanMs) continue;
      if (row.attempts >= maxAttempts) {
        this.markFailed(row.inboxSeq, row.attempts, "MAX_ATTEMPTS_EXCEEDED", now);
        failed++;
      } else {
        this.replace(row.inboxSeq, { status: "pending", updatedAt: now });
        requeued++;
      }
    }
    return { failed, requeued };
  }

  statuses() { return this.rows.map(r => r.status); }
}

function prompt(id: string, conversationKey = "room", task?: string) {
  return snapshotIngressMessage({
    category: "prompt", source: "web_prompt", correlationId: id, receivedAt: 0,
    envelope: { channel: "web_client", conversationKey, messageId: id, anchor: task ? { explicitTaskId: task } : {} },
  });
}

function command(id: string) {
  return snapshotIngressMessage({
    category: "command", source: "command", correlationId: id, receivedAt: 0,
    channel: "web_client", conversationKey: "room", command: { op: "status" },
  });
}

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

const closed = { code: "INBOX_NOT_ACCEPTING" };

for (const second of [prompt("two"), command("two")]) {
  test(`slow normal head precedes same-lane ${second.category} and tail`, async () => {
    const store = new MemoryInbox();
    const slow = gate();
    const order: string[] = [];
    const d = new IngressInboxDispatcher({ store, dispatch: async ({ correlationId: id }) => {
      order.push(id);
      if (id === "one") await slow.wait;
      order.push(id + " done");
    } });
    const head = d.enqueue(prompt("one"));
    const next = d.enqueue(second);
    assert.equal(next.laneKey, head.laneKey);
    assert.equal(next.priority, second.category === "command" ? "fast" : "normal");
    d.enqueue(prompt("three"));
    await d.start();
    await turn();
    assert.deepEqual(order, ["one"]);
    assert.deepEqual(store.statuses(), ["processing", "pending", "pending"]);
    slow.release();
    await d.drain();
    assert.deepEqual(order, ["one", "one done", "two", "two done", "three", "three done"]);
  });
}

test("different card lanes run concurrently", async () => {
  const store = new MemoryInbox();
  const slow = gate();
  const lanes: string[] = [];
  const d = new IngressInboxDispatcher({ store, dispatch: async (_, row) => {
    lanes.push(row.laneKey);
    await slow.wait;
  } });
  for (const id of ["a", "b"]) d.enqueue(prompt(id, "room", id));
  await d.start();
  await turn();
  assert.deepEqual(lanes, ["card:a", "card:b"]);
  slow.release();
  await d.drain();
});

test("fast pool settles a card while both normal workers remain occupied", async () => {
  const store = new MemoryInbox();
  const slow = gate();
  const d = new IngressInboxDispatcher({ store, maxNormalConcurrency: 2, dispatch: async (_, row) => {
    if (row.priority === "normal") await slow.wait;
  } });
  await d.start();
  for (const id of ["a", "b", "c"]) d.enqueue(prompt(id, id));
  await turn();
  assert.deepEqual(store.statuses(), ["processing", "processing", "pending"]);
  d.enqueue(prompt("urgent", "room", "task"));
  await turn();
  assert.deepEqual(store.statuses(), ["processing", "processing", "pending", "done"]);
  slow.release();
  await d.drain();
});

test("sourceEventId deduplicates before and after completion and rejects conflicts", async () => {
  const store = new MemoryInbox();
  let calls = 0;
  const d = new IngressInboxDispatcher({ store, dispatch: async () => { calls++; } });
  const original = d.enqueue(prompt("a"));
  assert.equal(original.deduplicated, false);
  assert.deepEqual(d.enqueue(prompt("a")), { ...original, deduplicated: true });
  await d.start();
  await d.drain();
  assert.deepEqual(d.enqueue(prompt("a")), { ...original, status: "done", deduplicated: true });
  assert.throws(() => d.enqueue(prompt("a", "other")), { code: "INBOX_ENQUEUE_FAILED" });
  await d.drain();
  assert.equal(calls, 1);
  assert.deepEqual(store.statuses(), ["done"]);
});

test("handler failures persist only safe codes and release the lane", async () => {
  const store = new MemoryInbox();
  const d = new IngressInboxDispatcher({ store, dispatch: async (_, row) => {
    if (row.inboxSeq === 1) throw new Error("secret-token");
    if (row.inboxSeq === 2) throw new RouterDispatchError("INVALID_MESSAGE", "secret-token");
  } });
  for (const id of ["a", "b", "c"]) d.enqueue(prompt(id));
  await d.start();
  await d.drain();
  assert.deepEqual(store.statuses(), ["failed", "failed", "done"]);
  assert.deepEqual(store.rows.map(r => r.lastError),
    ["HANDLER_EXECUTION_FAILED", "ROUTER_ERROR:INVALID_MESSAGE", undefined]);
  assert.doesNotMatch(JSON.stringify(store.rows), /secret-token|stack/);
});

test("start recovers before claiming and fences stale workers", async () => {
  const store = new MemoryInbox();
  const slow = gate();
  const seen: number[] = [];
  const d = new IngressInboxDispatcher({ store, now: () => 100, maxAttempts: 2,
    dispatch: async (_, row) => { seen.push(row.inboxSeq); await slow.wait; },
  });
  d.enqueue(prompt("retry", "a"));
  d.enqueue(prompt("loop", "b"));
  d.enqueue(prompt("tail", "b"));
  store.claimNext({ nowMs: 10 });
  store.claimNext({ nowMs: 10 });
  store.replace(2, { attempts: 2 });
  store.events.length = 0;
  assert.deepEqual(await d.start(), { requeued: 1, failed: 1 });
  await turn();
  assert.equal(store.events[0], "recover");
  assert.deepEqual(seen, [1, 3]);
  assert.equal(store.getBySeq(1)?.attempts, 2);
  assert.equal(store.markDone(1, 1, 100), false);
  assert.equal(store.markFailed(1, 1, "stale", 100), false);
  assert.deepEqual(store.statuses(), ["processing", "failed", "processing"]);
  slow.release();
  await d.drain();
  assert.deepEqual(store.statuses(), ["done", "failed", "done"]);
});

test("drain yields while a recent processing claim blocks the lane", async () => {
  const store = new MemoryInbox();
  const d = new IngressInboxDispatcher({ store, now: () => 100, recoveryOlderThanMs: 20,
    dispatch: async () => {},
  });
  d.enqueue(prompt("a"));
  d.enqueue(prompt("b"));
  store.claimNext({ nowMs: 90 });
  assert.deepEqual(await d.start(), { requeued: 0, failed: 0 });
  const draining = d.drain();
  await turn();
  assert.deepEqual(store.statuses(), ["processing", "pending"]);
  assert.ok(store.markDone(1, 1, 100));
  await draining;
  assert.deepEqual(store.statuses(), ["done", "done"]);
});

test("corrupt payload, changed event, lane and priority are quarantined before dispatch", async () => {
  const store = new MemoryInbox();
  const seen: string[] = [];
  const d = new IngressInboxDispatcher({ store, dispatch: async msg => { seen.push(msg.correlationId); } });
  for (const id of ["a", "b", "c", "d", "tail"]) d.enqueue(prompt(id));
  store.replace(1, { payload: {} });
  store.replace(2, { payload: store.getBySeq(3)!.payload });
  store.replace(3, { payload: { ...prompt("c", "changed") } });
  store.replace(4, { priority: "fast" });
  await d.start();
  await d.drain();
  assert.deepEqual(seen, ["tail"]);
  assert.deepEqual(store.statuses(), ["failed", "failed", "failed", "failed", "done"]);
  for (const row of store.rows.slice(0, 4)) assert.equal(row.lastError, "QUARANTINED_CORRUPT_PAYLOAD");
});

for (const failure of ["markDone", "markFailed"] as const) {
  test(`${failure} failure faults, rejects drain and stops claims`, async () => {
    const store = new MemoryInbox();
    store.failure = failure;
    const slow = gate();
    const d = new IngressInboxDispatcher({ store, dispatch: async () => {
      await slow.wait;
      if (failure === "markFailed") throw new Error("handler");
    } });
    d.enqueue(prompt("a"));
    d.enqueue(prompt("b"));
    await d.start();
    await turn();
    const before = store.events.length;
    const rejected = assert.rejects(d.drain(), { message: failure });
    slow.release();
    await rejected;
    await turn();
    assert.equal(d.getState(), "faulted");
    assert.equal(store.events.length, before);
    assert.deepEqual(store.statuses(), ["processing", "pending"]);
    assert.throws(() => d.enqueue(prompt("c")), closed);
    await d.stop();
    assert.equal(d.getState(), "faulted");
  });
}

test("drain includes work admitted while the first handler is running", async () => {
  const store = new MemoryInbox();
  const first = gate(), second = gate();
  const d = new IngressInboxDispatcher({ store, dispatch: async (_, row) =>
    row.inboxSeq === 1 ? first.wait : second.wait });
  await d.start();
  d.enqueue(prompt("a"));
  await turn();
  let finished = false;
  const draining = d.drain().then(() => { finished = true; });
  d.enqueue(prompt("b"));
  first.release();
  await turn();
  assert.deepEqual(store.statuses(), ["done", "processing"]);
  assert.equal(finished, false);
  second.release();
  await draining;
  assert.deepEqual(store.statuses(), ["done", "done"]);
});

test("stop closes admission and rejects drain immediately but waits for cancelled handlers", async () => {
  const store = new MemoryInbox();
  const slow = gate();
  const d = new IngressInboxDispatcher({ store, dispatch: async (_, row) => {
    await slow.wait;
    if (row.inboxSeq === 2) throw new Error("handler");
  } });
  d.enqueue(prompt("a"));
  d.enqueue(prompt("b", "other"));
  d.enqueue(prompt("tail"));
  await d.start();
  await turn();
  const rejected = assert.rejects(d.drain(), closed);
  let stopped = false;
  const stopping = d.stop().then(() => { stopped = true; });
  assert.throws(() => d.enqueue(prompt("c")), closed);
  await rejected;
  await turn();
  assert.equal(stopped, false);
  assert.deepEqual(store.statuses(), ["processing", "processing", "pending"]);
  slow.release();
  await stopping;
  assert.equal(d.getState(), "stopped");
  assert.deepEqual(store.statuses(), ["processing", "processing", "pending"]);
});

test("stop during start prevents running and claiming", async () => {
  const store = new MemoryInbox();
  const d = new IngressInboxDispatcher({ store, dispatch: async () => {} });
  d.enqueue(prompt("a"));
  const starting = d.start();
  assert.equal(d.getState(), "starting");
  const stopping = d.stop();
  await starting;
  assert.notEqual(d.getState(), "running");
  await stopping;
  assert.equal(d.getState(), "stopped");
  assert.deepEqual(store.events, ["recover"]);
  assert.throws(() => d.enqueue(prompt("b")), closed);
});

for (const mode of ["throw", "reject"]) {
  test(`both observers can ${mode} without affecting settlement`, async () => {
    const store = new MemoryInbox();
    const calls: string[] = [];
    function observe(kind: string) {
      calls.push(kind);
      const error = new Error("observer");
      if (mode === "throw") throw error;
      return Promise.reject(error);
    }
    const d = new IngressInboxDispatcher({ store,
      dispatch: async (_, row) => { if (row.inboxSeq === 2) throw new Error("handler"); },
      onProcessed: () => observe("processed"),
      onError: (_, code) => observe(code),
    });
    for (const id of ["a", "b", "c"]) d.enqueue(prompt(id));
    await d.start();
    await d.drain();
    await turn();
    assert.deepEqual(calls, ["processed", "HANDLER_EXECUTION_FAILED", "processed"]);
    assert.deepEqual(store.statuses(), ["done", "failed", "done"]);
    assert.equal(d.getState(), "running");
  });
}

test("observers calling stop() or drain() do not deadlock lifecycle", async () => {
  const store = new MemoryInbox();
  let stoppedFromObserver = false;
  const d = new IngressInboxDispatcher({
    store,
    dispatch: async () => "ok",
    onProcessed: async () => {
      await d.stop();
      stoppedFromObserver = true;
    },
  });
  d.enqueue(prompt("a"));
  await d.start();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(stoppedFromObserver, true);
  assert.equal(d.getState(), "stopped");
});

test("high fast concurrency does not starve normal pool and yields to event loop", async () => {
  const store = new MemoryInbox();
  const seen: string[] = [];
  let timerRan = false;
  const d = new IngressInboxDispatcher({
    store,
    maxFastConcurrency: 40,
    maxNormalConcurrency: 2,
    dispatch: async (msg) => { seen.push(msg.correlationId); },
  });
  for (let i = 0; i < 40; i++) {
    d.enqueue(prompt(`fast-${i}`, `conv-${i}`, `task-${i}`));
  }
  d.enqueue(prompt("normal-0", "normal-lane"));
  setImmediate(() => { timerRan = true; });
  await d.start();
  await d.drain();
  assert.equal(timerRan, true);
  assert.ok(seen.includes("normal-0"));
  assert.equal(seen.length, 41);
  // normal-0 must not wait until all 40 fast items finish when each pool gets an independent budget.
  assert.ok(seen.indexOf("normal-0") < 20);
  await d.stop();
});

test("externally unblocked lane resumes without an active drain() waiter", async () => {
  const store = new MemoryInbox();
  const processed: number[] = [];
  const d = new IngressInboxDispatcher({
    store,
    recoverOnStart: false,
    externalPollIntervalMs: 10,
    dispatch: async (_, row) => { processed.push(row.inboxSeq); },
  });
  d.enqueue(prompt("a"));
  d.enqueue(prompt("b"));
  // Simulate another process owning seq=1.
  assert.equal(store.claimNext({ nowMs: 10 })?.inboxSeq, 1);
  await d.start();
  await new Promise(r => setTimeout(r, 25));
  assert.deepEqual(processed, []);
  // External process completes seq=1; dispatcher must pick up seq=2 automatically.
  assert.equal(store.markDone(1, 1, 20), true);
  await new Promise(r => setTimeout(r, 40));
  assert.deepEqual(processed, [2]);
  await d.stop();
});

test("callbacks receive frozen records and hostile prototype-chain proxy errors do not trap", async () => {
  const store = new MemoryInbox();
  let trapHits = 0;
  let observedFrozen = false;
  let observedPayloadFrozen = false;
  const protoProxy = new Proxy({}, {
    getPrototypeOf() { trapHits++; return null; },
  });
  const thrown = Object.create(protoProxy);
  const d = new IngressInboxDispatcher({
    store,
    dispatch: async (_, record) => {
      observedFrozen = Object.isFrozen(record);
      observedPayloadFrozen = Object.isFrozen(record.payload);
      throw thrown;
    },
  });
  d.enqueue(prompt("a"));
  await d.start();
  await d.drain();
  assert.equal(observedFrozen, true);
  assert.equal(observedPayloadFrozen, true);
  assert.equal(trapHits, 0);
  assert.equal(store.getBySeq(1)?.status, "failed");
  assert.equal(store.getBySeq(1)?.lastError, "HANDLER_EXECUTION_FAILED");
  await d.stop();
});

test("invalid configuration is rejected at construction", () => {
  const valid = { store: new MemoryInbox(), dispatch: async () => {} };
  for (const override of [
    { maxFastConcurrency: 0 }, { maxNormalConcurrency: 1.5 }, { maxAttempts: NaN },
    { recoveryOlderThanMs: -1 }, { recoverOnStart: "yes" }, { externalPollIntervalMs: 0 },
    { store: {} }, { dispatch: null }, { now: 1 },
    { onProcessed: false }, { onError: "invalid" },
  ]) {
    assert.throws(() => new IngressInboxDispatcher({ ...valid, ...override } as typeof valid),
      { code: "INVALID_CONFIG" });
  }
});
