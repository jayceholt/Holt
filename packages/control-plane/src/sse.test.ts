import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ControlPlaneError } from "@holt/contracts";
import { initDataDir } from "@holt/bootstrap";
import { HoltStateStore } from "@holt/state-store";
import { ControlPlaneV1HttpClient, EventStream, EventState, decodeEvents } from "@holt/web-mvp/dist/api-client.js";
import { ingressVisibility, EventBridge, EventDispatcher, createControlPlaneServer, createSseWriter,
  type DispatcherOptions, type SseOptions, type Publication } from "./index.js";
import { cards } from "./fixture.js";

const actor = { actorId: "actor", principalId: "a", scopes: [] };
const ref = { turnId: "ing:1", inboxSeq: 1, claimNo: 1 };
function delta(index: number, text = "文", principalId = "a", claimNo = 1): Publication {
  return { principalId, event: { type: "chat.delta", data: { ...ref, claimNo, index, delta: text, sessionId: "session" } } };
}
const receipt: Publication = { principalId: "a", event: { type: "route.receipt",
  data: { ...ref, revision: 1, kind: "quick", sessionId: "s" } } };

async function database(run: (file: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "holt-sse-"));
  try { await run(initDataDir(root).paths.dbFile); }
  finally { rmSync(root, { force: true, recursive: true }); }
}

async function serve(file: string, run: (ctx: {
  store: HoltStateStore; stream: EventDispatcher; client: ControlPlaneV1HttpClient;
  denied: Set<string>;
  open(cursor?: string): Promise<Response>;
}) => Promise<void>, options: Partial<DispatcherOptions> = {}, sse?: SseOptions, dispatcherOnly = false) {
  const store = HoltStateStore.open(file);
  try {
    const denied = new Set(["hidden"]);
    const access: Pick<DispatcherOptions, "canAccessCard"> = { canAccessCard: (_, id) => !denied.has(id) };
    const stream = new EventDispatcher({ allocateEpoch: () => store.streamClock.allocateEpoch(), ...options,
      ...(dispatcherOnly ? access : {}) });
    const server = createControlPlaneServer({ store, dispatcher: stream, auth: () => actor, sse,
      ...(dispatcherOnly ? {} : { domain: access }) });
    try {
      await server.start();
      const client = new ControlPlaneV1HttpClient(server.url, randomUUID());
      const open = (cursor?: string) => fetch(server.url + "/v1/events", {
        headers: { Authorization: randomUUID(), ...(cursor === undefined ? {} : { "Last-Event-ID": cursor }) },
        signal: AbortSignal.timeout(5000),
      });
      await run({ store, client, stream, open, denied });
    } finally { await server.close(); }
  } finally { store.close(); }
}

function settle(stream: EventDispatcher, inboxSeq: number) {
  stream.publish({ principalId: "a", event: {
    type: "chat.settled", data: { turnId: `ing:${inboxSeq}`, inboxSeq, claimNo: 2, ok: false, code: "failed" },
  } });
}

test("older active drafts can continue below the eviction watermark", () => {
  const stream = new EventDispatcher({ allocateEpoch: () => 1, maxEvents: 2 });
  stream.publish(delta(0));
  for (const seq of [20, 10, 30]) settle(stream, seq);
  stream.publish(delta(1));
  assert.equal(stream.snapshot(actor).drafts[0]?.nextIndex, 2);
});

test("evicted settlements still fence stale claim starts", () => {
  const maxEvents = 2;
  const stream = new EventDispatcher({ allocateEpoch: () => 1, maxEvents });
  settle(stream, 1);
  for (let i = 0; i < maxEvents + 5; i++) settle(stream, 30 + i);
  const cursor = stream.head();
  stream.publish(delta(0));
  assert.equal(stream.head(), cursor);
  assert.equal(stream.snapshot(actor).drafts.length, 0);
});

test("10,000 exact IDs, bounded count, byte eviction and independent claim drafts", () => database(file =>
  serve(file, async ({ stream, store }) => {
    const previous = BigInt(stream.head());
    assert.equal(previous, 1n << 64n);
    stream.publish(delta(0));
    for (let i = 0; i < 10000; i++) {
      const id = stream.publish(receipt)!;
      assert.equal(id, String(previous + 2n + BigInt(i)));
    }
    assert.equal(BigInt(stream.head()) - stream.floor, 4096n);
    assert.equal(stream.snapshot(actor).drafts[0]?.text, "文");
    stream.publishBatch([delta(1), delta(0, "new", "a", 2)]);
    const active = stream.head();
    stream.publishBatch([delta(0), delta(2), delta(3, "gap", "a", 2)]);
    assert.equal(stream.head(), active);
    assert.equal(stream.snapshot(actor).drafts[0]?.text, "new");
    stream.publish({ principalId: "a", event: { type: "chat.settled", data: { ...ref, claimNo: 2, ok: false, code: "failed" } } });
    const settled = stream.head();
    stream.publishBatch([delta(0), delta(0, "late", "a", 2)]);
    assert.equal(stream.head(), settled);
    assert.deepEqual(stream.snapshot(actor).drafts, []);
    const tiny = new EventDispatcher({ allocateEpoch: () => store.streamClock.allocateEpoch(), maxBytes: 600 });
    try {
      tiny.publishBatch([delta(0, "文".repeat(80)), delta(1, "文".repeat(80))]);
      assert.equal(tiny.floor, BigInt(tiny.head()) - 1n);
      assert.equal(tiny.snapshot(actor).drafts[0]?.nextIndex, 2);
    } finally { tiny.close(); }
  })));

test("snapshot gap, visibility on replay/live/drafts, cursor boundaries and SQLite restart", () => database(async file => {
  let old = "";
  await serve(file, async ({ client, stream, open }) => {
    const { cursor } = await client.workspace();
    old = cursor;
    for (const value of [undefined, String(BigInt(cursor) + 1n), String(2n << 64n), "0", "01", "-1", "x", ""]) {
      const response = await open(value);
      const malformed = ["01", "-1", "x", ""].includes(value ?? "missing");
      assert.equal(response.status, malformed ? 400 : 409);
      assert.equal((await response.json() as ControlPlaneError).error.code, malformed ? "INVALID_REQUEST" : "RESYNC_REQUIRED");
    }
    stream.publishBatch([delta(0, "private", "b"), { ...delta(0), cardId: "hidden" }, receipt]);
    assert.deepEqual((await client.workspace()).drafts, []);
    const first = stream.head();
    const response = await open(cursor);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/event-stream; charset=utf-8");
    assert.equal(response.headers.get("cache-control"), "no-cache, no-transform");
    assert.equal(response.headers.get("x-accel-buffering"), "no");
    assert.equal(response.headers.get("connection"), "keep-alive");
    const events = decodeEvents(response.body!);
    try {
      assert.equal((await events.next()).value?.eventId, first);
      stream.publishBatch([delta(1, "private", "b"), receipt]);
      assert.equal((await events.next()).value?.eventId, stream.head());
      assert.equal((await open(cursor)).status, 409);
      const later = decodeEvents((await open(first)).body!);
      try { assert.equal((await later.next()).value?.eventId, stream.head()); }
      finally { await later.return(undefined); }
    } finally { await events.return(undefined); }
  }, { maxEvents: 3 });
  await serve(file, async ({ open }) => { assert.equal((await open(old)).status, 409); });
}));

test("heartbeats, capacity, cleanup and durable processing claim", () => database(file =>
  serve(file, async ({ store, client, stream, open }) => {
    await client.chat({ conversationKey: "conversation", text: "hello" });
    const claim = store.ingressInbox.claimNext({ nowMs: Date.now() })!;
    const cursor = stream.head();
    const reader = (await open(cursor)).body!.getReader();
    try {
      const busy = await open(cursor);
      assert.equal(busy.status, 503);
      assert.equal((await busy.json() as ControlPlaneError).error.code, "UNAVAILABLE");
      assert.match(new TextDecoder().decode((await reader.read()).value), /^: heartbeat\n\n/);
      assert.equal(stream.head(), cursor);
      assert.equal(stream.floor, BigInt(cursor));
    } finally { await reader.cancel(); }
    for (let i = 0; stream.connections && i < 100; i++) await sleep(10);
    assert.equal(stream.connections, 0);
    assert.equal(store.ingressInbox.getBySeq(claim.inboxSeq)?.status, "processing");
  }, {}, { heartbeatMs: 10, maxConnections: 1 })));

test("real low highWaterMark accepts one frame, drains in order and isolates stalled response", () => database(file =>
  serve(file, async ({ stream }) => {
    const writer = createSseWriter(stream, { drainTimeoutMs: 300 });
    const responses: ServerResponse[] = [];
    const server = createServer({ highWaterMark: 1024 }, (req, res) => {
      writer(req, res, actor, stream.head());
      responses.push(res);
      if (req.url === "/stalled") res.cork();
    });
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const url = "http://127.0.0.1:" + address.port;
      const healthy = decodeEvents((await fetch(url, { signal: AbortSignal.timeout(5000) })).body!);
      const stalled = await fetch(url + "/stalled", { signal: AbortSignal.timeout(5000) });
      try {
        const first = stream.publish(delta(0, "x".repeat(32768)));
        assert.ok(responses.every(r => r.writableNeedDrain));
        const second = stream.publish(delta(1));
        assert.equal((await healthy.next()).value?.eventId, first);
        assert.equal((await healthy.next()).value?.eventId, second);
        await assert.rejects(stalled.text());
        assert.equal(stream.connections, 1);
        const third = stream.publish(delta(2));
        assert.equal((await healthy.next()).value?.eventId, third);
      } finally { await healthy.return(undefined); }
    } finally { server.close(); server.closeAllConnections(); }
  })));

test("committed command projections run outside SQLite transaction, skip rollback/replay and rotate on failure", () =>
  database(file => serve(file, async ({ store, client, stream, open }) => {
    cards(store);
    const { inboxSeq } = await client.chat({ conversationKey: "conversation", text: "choose" });
    const now = Date.now();
    store.controlResults.recordResult({ inboxSeq, claimNo: 1, now, result: { kind: "choose", choiceId: "pick",
      candidates: [{ cardId: "A", title: "A" }], expiresAt: now + 60000 } });
    const initial = stream.head();
    const transactions: boolean[] = [];
    const off = stream.subscribe({ pump() { transactions.push(store.db.isTransaction); }, disconnect() {} });
    try {
      const pick = () => client.pick("pick", { cardId: "A", expectedRevision: 1 }, "once");
      store.db.exec("CREATE TRIGGER rollback_pick BEFORE INSERT ON control_command_replays BEGIN SELECT RAISE(ABORT,'failure'); END");
      await assert.rejects(pick());
      assert.equal(stream.head(), initial);
      assert.equal(store.cardInbox.listByIngress(inboxSeq).length, 0);
      store.db.exec("DROP TRIGGER rollback_pick");
      const posted = await pick();
      assert.deepEqual(transactions, [false, false, false]);
      await pick();
      const cursor = stream.head();
      assert.equal(BigInt(cursor), BigInt(initial) + 3n);
      await assert.rejects(client.withdraw(posted.messageId, { expectedRevision: 2 }));
      assert.equal(stream.head(), cursor);
      const move = () => client.reroute(posted.messageId, { targetCardId: "B", expectedRevision: 1 }, "move");
      const { replacement } = await move();
      await move();
      assert.equal(BigInt(stream.head()), BigInt(cursor) + 2n);
      const withdraw = () => client.withdraw(replacement.messageId, { expectedRevision: 1 }, "withdraw");
      await withdraw();
      await withdraw();
      assert.equal(BigInt(stream.head()), BigInt(cursor) + 3n);
      stream.publish(delta(0));
      const before = stream.head();
      const connection = await open(before);
      const bridge = new EventBridge(stream, () => actor);
      bridge.publish(delta(1, "x".repeat(262144)).event);
      await assert.rejects(connection.text());
      assert.equal(stream.connections, 0);
      assert.equal(stream.head(), String(2n << 64n));
      assert.equal((await open(before)).status, 409);
      assert.deepEqual((await client.workspace()).drafts, []);
    } finally { off(); }
  })));

test("oversize post-commit projection leaves durable pick and replay intact", () =>
  database(file => serve(file, async ({ store, client, stream, open }) => {
    cards(store);
    const { inboxSeq } = await client.chat({ conversationKey: "conversation", text: "choose" });
    const now = Date.now();
    store.controlResults.recordResult({ inboxSeq, claimNo: 1, now, result: { kind: "choose", choiceId: "large",
      candidates: [{ cardId: "A", title: "A" }], expiresAt: now + 60000 } });
    const before = stream.head();
    const pick = () => client.pick("large", { cardId: "A", expectedRevision: 1 }, "same");
    const posted = await pick();
    assert.equal(stream.head(), String(2n << 64n));
    assert.equal((await open(before)).status, 409);
    const snapshot = await client.workspace();
    assert.equal(snapshot.cardInbox[0]?.messageId, posted.messageId);
    assert.deepEqual(await pick(), posted);
    assert.equal(stream.head(), snapshot.cursor);
  }, { maxFrameBytes: 32 })));

test("V1 controller restores evicted draft from SQLite workspace and crosses invisible IDs", () =>
  database(file => serve(file, async ({ client, stream }) => {
    let snapshots = 0;
    const applied: string[] = [];
    const controller = new EventStream(client, {
      minRetryMs: 5, maxRetryMs: 10,
      onSnapshot() {
        snapshots++;
        if (snapshots === 1) {
          stream.publishBatch([delta(0, "A"), delta(0, "hidden", "b"), delta(1, "B")]);
        } else if (snapshots === 2) {
          stream.publishBatch([delta(1, "hidden", "b"), delta(2, "C")]);
        }
      },
      onEvent(event) { applied.push(event.eventId); },
    });
    const done = controller.start();
    try {
      for (let i = 0; !applied.length && i < 500; i++) await sleep(10);
      assert.equal(snapshots, 2);
      assert.deepEqual(applied, [stream.head()]);
      assert.equal(controller.state.drafts.size, 1);
      assert.equal(controller.state.drafts.get(ref.turnId)?.text, "ABC");
      stream.publish({ principalId: "a", event: { type: "chat.settled", data: { ...ref, ok: false, code: "failed" } } });
      for (let i = 0; applied.length < 2 && i < 500; i++) await sleep(10);
      assert.equal(controller.lastEventId, stream.head());
      assert.equal(controller.state.drafts.size, 0);
    } finally { controller.close(); await done; }
  }, { maxEvents: 2 })));

for (const policy of ["domain", "dispatcher"]) {
  test(`${policy} revocation hides candidate and posted cards from workspace, replay and live SSE`, () =>
    database(file => serve(file, async ({ store, stream, client, open, denied }) => {
      cards(store);
      const { inboxSeq } = await client.chat({ conversationKey: "chat", text: "choose" });
      const now = Date.now();
      const result = { kind: "choose", choiceId: "pick", expiresAt: now + 60000,
        candidates: [{ cardId: "A", title: "public" }, { cardId: "B", title: "private title" }] } as const;
      store.controlResults.recordResult({ inboxSeq, claimNo: 1, now, result });
      const choice: Publication = { principalId: "a", event: { type: "route.disambiguate",
        data: { ...ref, ...result, revision: 1 } } };
      const before = await client.workspace();
      assert.match(JSON.stringify(before.turns), /private title/);
      stream.publish(choice);
      denied.add("B");
      assert.doesNotMatch(JSON.stringify(await client.workspace()), /"B"|private title/);
      const events = decodeEvents((await open(before.cursor)).body!);
      try {
        stream.publishBatch([choice, receipt]);
        assert.equal((await events.next()).value?.eventId, stream.head());
      } finally { await events.return(undefined); }
      denied.delete("B");
      const cursor = stream.head();
      await client.pick("pick", { cardId: "B", expectedRevision: 1 });
      assert.equal((await client.workspace()).turns[0]?.result?.kind, "posted");
      denied.add("B");
      assert.doesNotMatch(JSON.stringify(await client.workspace()), /"B"|private title/);
      assert.equal(stream.readAfter(BigInt(cursor), actor,
        policy === "domain" ? (_, id) => !denied.has(id) : undefined)?.wire, undefined);
    }, {}, undefined, policy === "dispatcher")));
}

test("store-backed dispatcher checks direct deltas against the processing claim", () =>
  database(file => serve(file, async ({ store, client }) => {
    await client.chat({ conversationKey: "chat", text: "hello" });
    const stream = new EventDispatcher({ store, allocateEpoch: () => store.streamClock.allocateEpoch() });
    const cursor = stream.head();
    stream.publish(delta(0));
    const claim = store.ingressInbox.claimNext({ nowMs: Date.now() })!;
    stream.publish(delta(0, "wrong", "a", 2));
    assert.equal(stream.head(), cursor);
    stream.publish(delta(0));
    assert.equal(BigInt(stream.head()), BigInt(cursor) + 1n);
    assert.ok(store.ingressInbox.markDone(claim.inboxSeq, 1, Date.now()));
    stream.publish(delta(1));
    assert.equal(stream.snapshot(actor).drafts[0]?.nextIndex, 1);
  })));

test("ingress bridge requires the current processing claim even without a local settlement", () =>
  database(file => serve(file, async ({ store, client, stream }) => {
    await client.chat({ conversationKey: "chat", text: "hello" });
    const bridge = new EventBridge(stream, event => ingressVisibility(store, event));
    const cursor = stream.head();
    bridge.publish(delta(0).event);
    const claim = store.ingressInbox.claimNext({ nowMs: Date.now() })!;
    bridge.publish(delta(0, "wrong", "a", 2).event);
    assert.equal(stream.head(), cursor);
    bridge.publish(delta(0).event);
    const head = stream.head();
    assert.equal(BigInt(head), BigInt(cursor) + 1n);
    assert.ok(store.ingressInbox.markDone(claim.inboxSeq, 1, Date.now()));
    bridge.publish(delta(1).event);
    assert.equal(stream.head(), head);
  })));

test("strong reports notify once and only committed first ACK publishes silent state", () =>
  database(file => serve(file, async ({ store, client, stream, open }) => {
    cards(store);
    const alerts: string[] = [];
    const state = new EventState(e => alerts.push(e.type));
    const events = decodeEvents((await open(stream.head())).body!);
    try {
      for (const status of ["blocked", "failed"] as const) {
        store.mailbox.enqueue({ direction: "outbound", eventId: status, taskId: "A", nodeId: "local",
          payload: { kind: "report", attemptId: "try-A", status, summary: "issue", artifactRefs: [] }, createdAt: 5 });
        const data = (await client.workspace()).reports[0]!;
        const publication: Publication = { principalId: "a", event: { type: "mailbox.report", data } };
        stream.publishBatch([publication, publication]);
        state.apply((await events.next()).value!);
        state.apply((await events.next()).value!);
        const cursor = stream.head();
        store.db.exec("CREATE TRIGGER rollback_ack BEFORE INSERT ON control_command_replays BEGIN SELECT RAISE(ABORT,'failure'); END");
        await assert.rejects(client.ack(status, {}, status));
        assert.equal(stream.head(), cursor);
        store.db.exec("DROP TRIGGER rollback_ack");
        for (const key of [status, status, status + "-again"]) await client.ack(status, {}, key);
        assert.equal(BigInt(stream.head()), BigInt(cursor) + 1n);
        const update = (await events.next()).value!;
        assert.equal(update.attention, "silent");
        state.apply(update);
        assert.equal(state.reports.get(status)?.consumed, true);
      }
      assert.deepEqual(alerts, ["mailbox.report", "mailbox.report"]);
      stream.publish({ principalId: "a", event: { type: "route.receipt",
        data: { ...ref, revision: 1, kind: "failed", code: "failure", retryable: false } } });
      assert.equal((await events.next()).value?.attention, "live");
    } finally { await events.return(undefined); }
  })));
