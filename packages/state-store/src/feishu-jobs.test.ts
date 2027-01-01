import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { installFeishuSchema } from "@holt/bootstrap";
import { SqliteFeishuBotStore } from "./index.js";

const input = { scope: "s", eventKey: "a", kind: "webhook", bodyHash: "a".repeat(64), payloadJson: "{}", now: 1 } as const;
const otherHash = "b".repeat(64);
function fixture(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  installFeishuSchema(db);
  return { db, store: new SqliteFeishuBotStore(db) };
}

test("accept validates before deduplication and isolates scopes", t => {
  const { store } = fixture(t);
  assert.equal(store.acceptEvent(input), "inserted");
  assert.equal(store.acceptEvent(input), "duplicate");
  assert.equal(store.acceptEvent({ ...input, bodyHash: otherHash }), "conflict");
  assert.equal(store.acceptEvent({ ...input, scope: "other" }), "inserted");
  for (const bad of [{ scope: " " }, { eventKey: "" }, { bodyHash: "A".repeat(64) }, { bodyHash: "a" },
    { now: 1.1 }, { readyAt: 2 ** 53 }, { payloadJson: "{" }, { kind: "unknown" as never }]) {
    assert.throws(() => store.acceptEvent({ ...input, ...bad }));
  }
  assert.deepEqual(store.claimBatch(1, 2, 10).map(j => j.scope), ["s", "other"]);
});

test("expired lease is reclaimed and stale claims cannot mutate it", t => {
  const { store, db } = fixture(t);
  store.acceptEvent(input);
  assert.throws(() => store.claimBatch(Number.MAX_SAFE_INTEGER, 1, 1));
  assert.deepEqual(store.claimBatch(0, 1, 5), []);
  const first = store.claimBatch(1, 1, 5)[0]!;
  assert.equal(first.claimNo, 1);
  assert.equal(first.readyAt, 6);
  assert.deepEqual(store.claimBatch(5, 1, 5), []);
  const job = store.claimBatch(6, 1, 5)[0]!;
  assert.equal(job.seq, first.seq);
  assert.equal(job.claimNo, 2);
  assert.equal(store.complete(first.seq, first.claimNo, 6), false);
  assert.equal(store.retry(first.seq, first.claimNo, 7), false);
  assert.equal(store.deadLetter(first.seq, first.claimNo), false);
  assert.equal(store.complete(job.seq, job.claimNo, 7), true);
  assert.equal(store.complete(job.seq, job.claimNo, 8), false);
  const row = db.prepare("SELECT * FROM feishu_dedup_events").get()!;
  assert.equal(row.payload_json, null);
  assert.equal(row.expires_at, 7 + 7 * 86_400_000);
  assert.equal(store.acceptEvent(input), "duplicate");
});

test("retry delays delivery and pruning only removes expired done jobs in seq order", t => {
  const { store, db } = fixture(t);
  for (const eventKey of "abcde") store.acceptEvent({ ...input, eventKey });
  assert.deepEqual(store.claimBatch(1, 4, 100).map(j => j.seq), [1, 2, 3, 4]);
  assert.ok(store.complete(1, 1, 2, 5));
  assert.ok(store.complete(2, 1, 2, 5));
  assert.ok(store.retry(3, 1, 5));
  assert.equal(store.claimBatch(4, 1, 100)[0]?.seq, 5);
  assert.equal(store.claimBatch(5, 1, 100)[0]?.claimNo, 2);
  assert.ok(store.deadLetter(3, 2));
  assert.ok(store.retry(4, 1, 200));
  db.exec("UPDATE feishu_dedup_events SET expires_at=1 WHERE state!='done'");
  assert.equal(store.pruneCompleted(6, 10), 0);
  assert.equal(store.pruneCompleted(7, 1), 1);
  assert.equal(db.prepare("SELECT min(seq) AS n FROM feishu_dedup_events").get()?.n, 2);
  assert.equal(store.pruneCompleted(999, 10), 1);
  assert.deepEqual(db.prepare("SELECT state FROM feishu_dedup_events ORDER BY seq").all().map(r => r.state),
    ["dead", "pending", "leased"]);
  assert.deepEqual(store.claimBatch(999, 10, 10).map(j => j.seq), [4, 5]);
});

test("stream insert and cursor share a savepoint inside and outside caller transactions", t => {
  const { store, db } = fixture(t);
  const stream = { ...input, eventId: "1" };
  assert.equal(store.getCursor("s"), undefined);
  assert.equal(store.acceptStreamEventInTx(stream), "inserted");
  assert.equal(store.getCursor("s"), "1");
  db.exec("BEGIN");
  assert.equal(store.acceptStreamEventInTx({ ...stream, eventId: "2" }), "inserted");
  assert.equal(store.acceptStreamEventInTx({ ...stream, bodyHash: otherHash }), "conflict");
  assert.equal(store.getCursor("s"), "2");
  assert.equal(store.acceptStreamEventInTx(stream), "duplicate");
  assert.equal(store.getCursor("s"), "1");
  db.exec("ROLLBACK");
  db.exec(`CREATE TRIGGER fail_cursor BEFORE UPDATE ON feishu_stream_cursors
    BEGIN SELECT RAISE(ABORT,'cursor failed'); END; BEGIN`);
  assert.throws(() => store.acceptStreamEventInTx({ ...stream, eventId: "3" }), /cursor failed/);
  assert.equal(store.getCursor("s"), "1");
  db.exec("COMMIT");
  assert.deepEqual(store.claimBatch(1, 10, 1).map(j => [j.kind, j.eventKey]), [["sse", "sse:1"]]);
});

test("pruned claims cannot mutate a new lease in another scope", t => {
  const { store } = fixture(t);
  store.acceptEvent(input);
  const { seq, claimNo } = store.claimBatch(1, 1, 5)[0]!;
  assert.ok(store.complete(seq, claimNo, 2, 5));
  assert.equal(store.pruneCompleted(7, 1), 1);
  store.acceptEvent({ ...input, scope: "other", now: 7 });
  const job = store.claimBatch(7, 1, 5)[0]!;
  assert.equal(job.claimNo, claimNo);
  assert.equal(store.complete(seq, claimNo, 8), false);
  assert.equal(store.retry(seq, claimNo, 9), false);
  assert.equal(store.deadLetter(seq, claimNo), false);
  assert.ok(store.complete(job.seq, job.claimNo, 8));
});
