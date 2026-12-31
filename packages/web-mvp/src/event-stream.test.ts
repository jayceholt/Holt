import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { ControlEventInput, CardMessageId, WorkspaceSnapshotV1, EventId } from "@holt/contracts";
import { ControlPlaneV1HttpClient, EventState, EventStream, decodeEvents, InvalidFrame } from "./api-client.js";

const base = 1n << 64n;
const id = (offset: number): EventId => `${base + BigInt(offset)}`;
const ref = { inboxSeq: 1, turnId: "ing:1", claimNo: 1 };
const attempt = { cardId: "A", taskId: "A", attemptId: "try", nodeId: "node" };
const approval = { type: "approval.requested", data: { ...attempt, approvalId: "one", revision: 1,
  riskLevel: "L2_EXTERNAL_WRITE", proposedAction: "act", impactSummary: "impact", requestedAt: 1 } } as const;
const choice = { type: "route.disambiguate", data: { ...ref, kind: "choose", choiceId: "one",
  candidates: [{ cardId: "A", title: "title" }], revision: 1, expiresAt: 500 } } as const;
const delta = { type: "chat.delta", data: { ...ref, sessionId: "s", index: 1, delta: "界" } } as const;
const settled: ControlEventInput = { type: "chat.settled", data: { ...ref, sessionId: "s", ok: true, reply: {
  replyId: "full", channel: "web_client", conversationKey: "chat", mode: "instant_reply", summary: "世界!",
  artifactRefs: [], notifyLevel: "silent", createdAt: 2 } } };
const card = { type: "card.updated", data: { cardId: "A", sessionId: "s", title: "title", revision: 2,
  currentAttemptId: null, state: "open" } } as const;
const report = { type: "mailbox.report", data: { ...attempt, mailboxId: "report", status: "done",
  summary: "done", consumed: false, artifactRefs: [], createdAt: 5 } } as const;
function envelope(offset: number, event: ControlEventInput) {
  return { ...event, eventId: id(offset), timestamp: 1, attention: "strong" as const };
}
function wire(offset: number, event: ControlEventInput) {
  const data = JSON.stringify(envelope(offset, event)).replace(",", ",\r\ndata: ");
  return `: heartbeat\r\n\r\nid: ${id(offset)}\r\nevent: ${event.type}\r\ndata: ${data}\r\n\r\n`;
}

test("all ten shapes, multiline UTF-8 split at every byte, invalid frames and revision reconciliation", async () => {
  const events: ControlEventInput[] = [choice, approval, delta, settled, card, report,
    { type: "route.receipt", data: { ...ref, revision: 1, kind: "quick", sessionId: "s" } },
    { type: "card.inbox.updated", data: { cardId: "A", messageId: "m" as CardMessageId, inboxSeq: 1, state: "pending", revision: 1 } },
    { type: "attempt.updated", data: { ...attempt, engine: "pi", revision: 1, status: "done",
      stopRequested: false, superseded: false, artifactRefs: [] } },
    { type: "approval.resolved", data: { ...attempt, revision: 2, approvalId: "one", outcome: "expired", resolvedAt: 2 } },
  ];
  const decode = (frame: string) => decodeEvents(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of new TextEncoder().encode(frame)) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  })).next();
  for (const event of events) {
    const frame = wire(1, event);
    assert.deepEqual((await decode(frame)).value, envelope(1, event));
    await assert.rejects(decode(frame.replace(JSON.stringify(event.data), "{}")), InvalidFrame);
  }
  const frame = wire(1, delta);
  for (const invalid of [frame.replace("id: ", "id: 0"), frame.replace("event: chat.delta", "event: chat.settled"),
    frame.replace("strong", "urgent"), frame.replace(id(1), id(2)), frame.replace("data: {", "data: [")]) {
    await assert.rejects(decode(invalid), InvalidFrame);
  }
  const state = new EventState();
  state.apply(envelope(1, card));
  state.apply(envelope(2, { ...card, data: { ...card.data, revision: 1 } }));
  assert.equal(state.cards.get("A")?.revision, 2);
  state.apply(envelope(3, report));
  state.apply(envelope(4, report));
  assert.equal(state.reports.size, 1);
});

test("live gaps, duplicate IDs, reconnect, 409 draft restore, strong deduplication, epoch change and close", async () => {
  let snapshots = 0;
  const cursors: string[] = [];
  const alerts: string[] = [];
  const applied: string[] = [];
  let latest: ServerResponse | undefined;
  const server = createServer((req, res) => {
    if (req.url === "/v1/workspace") {
      snapshots++;
      const snapshot: WorkspaceSnapshotV1 = { cursor: snapshots === 3 ? `${2n * base}` : id(snapshots === 1 ? 0 : 20),
        generatedAt: 1, turns: [], approvals: [], reports: [], cards: [], attempts: [], cardInbox: [],
        drafts: snapshots === 2 ? [{ ...ref, sessionId: "s", text: "世", nextIndex: 1 }] : [] };
      return res.end(JSON.stringify(snapshot));
    }
    assert.equal(req.url, "/v1/events");
    assert.equal(req.headers.accept, "text/event-stream");
    cursors.push(String(req.headers["last-event-id"]));
    if (cursors.length === 3) {
      res.writeHead(409, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { code: "RESYNC_REQUIRED", message: "resync", retryable: false }, requestId: "r" }));
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.flushHeaders();
    latest = res;
    switch (cursors.length) {
      case 1: res.end(wire(2, approval) + wire(7, choice)); break;
      case 2: res.end(wire(6, card).replaceAll(id(6), "1") + wire(7, choice) + wire(3, choice) + wire(9, approval)); break;
      case 4: res.write(wire(21, choice) + wire(22, approval) + wire(24, delta) + wire(25, settled)); break;
    }
  });
  let stream: EventStream | undefined;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const client = new ControlPlaneV1HttpClient("http://127.0.0.1:" + address.port, randomUUID());
    const state = new EventState(e => alerts.push(e.type));
    let partial: string | undefined;
    stream = new EventStream(client, { minRetryMs: 5, maxRetryMs: 20, state, onEvent(e) {
      applied.push(e.eventId);
      if (e.type === "chat.delta") partial = state.drafts.get(ref.turnId)?.text;
    } });
    const done = stream.start();
    for (let i = 0; stream.lastEventId !== id(25) && i < 500; i++) await sleep(10);
    assert.equal(stream.lastEventId, id(25));
    assert.deepEqual(cursors, [0, 7, 9, 20].map(id));
    assert.deepEqual(applied, [2, 7, 9, 21, 22, 24, 25].map(id));
    assert.deepEqual(alerts, [approval.type, choice.type]);
    assert.equal(partial, "世界");
    assert.equal(state.drafts.size, 0);
    assert.deepEqual(state.settled.get(ref.turnId), settled.data);
    latest!.write(wire(26, card).replaceAll(id(26), String(2n * base + 1n)));
    for (let i = 0; cursors.length < 5 && i < 500; i++) await sleep(10);
    assert.equal(cursors[4], String(2n * base));
    assert.equal(snapshots, 3);
    stream.close();
    await done;
    await sleep(60);
    assert.equal(cursors.length, 5);
    assert.ok(latest!.destroyed);
  } finally {
    stream?.close();
    server.close();
    server.closeAllConnections();
  }
});

const empty: WorkspaceSnapshotV1 = { cursor: id(0), generatedAt: 1, turns: [], approvals: [],
  reports: [], cards: [], attempts: [], cardInbox: [], drafts: [] };

test("noncanonical turns and traversal artifacts never reach state or advance the cursor", async () => {
  const receipt: ControlEventInput = { type: "route.receipt", data: { ...ref, revision: 1, kind: "quick", sessionId: "s" } };
  const frames = [delta, settled, choice, receipt].map(e => wire(1, e).replace("ing:1", "ing:2"));
  for (const event of [report, settled]) {
    frames.push(wire(1, event).replace('"artifactRefs":[]', '"artifactRefs":["artifact://node/task/../file"]'));
  }
  for (const frame of frames) {
    const events = () => decodeEvents(new Response(frame).body!);
    await assert.rejects(events().next(), InvalidFrame);
    let snapshots = 0;
    const stream = new EventStream({
      async workspace() {
        if (++snapshots === 2) stream.close();
        return empty;
      },
      events,
    });
    await stream.start();
    assert.equal(stream.lastEventId, empty.cursor);
    assert.equal(stream.state.reports.size, 0);
  }
});

test("older epochs are ignored and consecutive conflicts back off", async () => {
  let snapshots = 0;
  const starts: number[] = [];
  const stream = new EventStream({
    async workspace() { snapshots++; return empty; },
    async *events() {
      starts.push(performance.now());
      if (starts.length === 1) yield { ...envelope(1, card), eventId: "1" };
      if (starts.length === 4) { stream.close(); return; }
      throw Object.assign(new Error("conflict"), { status: 409 });
    },
  }, { minRetryMs: 20, maxRetryMs: 100 });
  await stream.start();
  assert.equal(snapshots, 4);
  assert.equal(stream.state.cards.size, 0);
  assert.ok(starts[3]! - starts[1]! >= 55);
});
