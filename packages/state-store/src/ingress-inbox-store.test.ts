import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { initDataDir } from "@holt/bootstrap";
import type { IngressInboxPriority } from "@holt/contracts";
import { HoltStateStore } from "./index.js";
import { verifySchema } from "./sqlite.js";

function storeTest(name: string, check: (store: HoltStateStore, file: string) => void) {
  test(name, () => {
    const root = mkdtempSync(join(tmpdir(), "holt-inbox-"));
    let store: HoltStateStore | undefined;
    try {
      const file = initDataDir(root).paths.dbFile;
      store = HoltStateStore.open(file);
      assert.equal(store.db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
      check(store, file);
    } finally {
      store?.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

function event(sourceEventId: string, laneKey = "a", priority: IngressInboxPriority = "normal") {
  return { sourceEventId, laneKey, priority, category: "prompt" as const, payload: { items: [1] }, createdAt: 10 };
}

storeTest("enqueue isolates payloads and preserves the first write even after completion", ({ ingressInbox: q }) => {
  const input = event("one");
  const first = q.enqueue(input);
  assert.equal(first.deduplicated, false);
  assert.equal(first.record.status, "pending");
  assert.equal(first.record.attempts, 0);
  input.payload.items.push(2);
  assert.deepEqual(first.record.payload.items, [1]);
  const seq = first.record.inboxSeq;
  assert.deepEqual(q.enqueue({ ...input, priority: "fast", createdAt: 12 }),
    { record: first.record, deduplicated: true });
  (first.record.payload.items as number[]).push(3);
  assert.deepEqual(q.getBySeq(seq)?.payload.items, [1]);
  assert.throws(() => q.enqueue(event("one", "b")), /Conflicting/);
  assert.throws(() => q.enqueue({ ...input, category: "command" }), /Conflicting/);
  assert.equal(q.claimNext({ nowMs: 20 })?.inboxSeq, seq);
  assert.equal(q.markDone(seq, 1, 15), true);
  const done = q.getBySourceEventId("one");
  assert.equal(done?.status, "done");
  assert.equal(done?.updatedAt, 20);
  assert.deepEqual(q.enqueue(input), { record: done, deduplicated: true });
  assert.equal(q.claimNext({ nowMs: 30 }), undefined);
  assert.ok(q.enqueue(event("two")).record.inboxSeq > seq);
});

storeTest("invalid inputs are rejected before writing", ({ ingressInbox: q }) => {
  for (const input of [event(""), event("a", " "), { ...event("a"), createdAt: 1.5 },
    { ...event("a"), payload: { bad: BigInt(1) } }]) {
    assert.throws(() => q.enqueue(input), /Invalid IngressInboxEnqueueInput/);
  }
  for (const call of [
    () => q.getBySeq(0), () => q.getBySourceEventId("a\0b"),
    () => q.claimNext({ nowMs: 0.5 }), () => q.claimNext({ nowMs: 1, excludeLanes: ["\ud800"] }),
    () => q.claimNext({ nowMs: 1, priority: "slow" as never }),
    () => q.markDone(1, 0, 1), () => q.markFailed(1, 1, " ", 1),
    () => q.markFailed(1, 1, "x\0", 1), () => q.recoverProcessing(1, { maxAttempts: 0 }),
    () => q.listByLane(" "), () => q.listByLane("a", { statuses: ["bad" as never] }),
    () => q.listPending(0),
  ]) assert.throws(call, RangeError);
  assert.deepEqual(q.listPending(), []);
});

storeTest("peer claims respect lane heads, active lanes, exclusions and cross-lane priority", (store, file) => {
  const q = store.ingressInbox;
  const peer = HoltStateStore.open(file);
  try {
    q.enqueue(event("one"));
    q.enqueue(event("two", "a", "fast"));
    const options = { nowMs: 20 };
    assert.equal(q.claimNext({ ...options, priority: "fast" }), undefined);
    q.enqueue(event("three", "b", "fast"));
    assert.equal(q.claimNext({ ...options, priority: "fast", excludeLanes: ["b"] }), undefined);
    assert.equal(q.claimNext(options)?.sourceEventId, "three");
    assert.equal(peer.ingressInbox.claimNext(options)?.sourceEventId, "one");
    assert.equal(q.claimNext(options), undefined);
    assert.equal(peer.ingressInbox.markDone(1, 1, 21), true);
    assert.equal(q.claimNext(options)?.sourceEventId, "two");
  } finally {
    peer.close();
  }
});

storeTest("only the current processing attempt can finish", ({ ingressInbox: q }) => {
  q.enqueue(event("one"));
  assert.equal(q.claimNext({ nowMs: 20 })?.attempts, 1);
  assert.equal(q.markDone(1, 2, 21), false);
  assert.equal(q.markFailed(1, 2, "wrong", 21), false);
  assert.deepEqual(q.recoverProcessing(22), { requeued: 1, failed: 0 });
  assert.equal(q.claimNext({ nowMs: 23 })?.attempts, 2);
  assert.equal(q.markDone(1, 1, 24), false);
  assert.equal(q.markFailed(1, 1, "stale", 24), false);
  assert.equal(q.markDone(1, 2, 25), true);
  assert.equal(q.markFailed(1, 2, "late", 26), false);
});

storeTest("failure truncates at a Unicode boundary and releases the lane", ({ ingressInbox: q }) => {
  q.enqueue(event("one"));
  q.enqueue(event("two"));
  for (const length of [511, 510]) {
    const row = q.claimNext({ nowMs: 20 })!;
    const prefix = "x".repeat(length);
    assert.ok(q.markFailed(row.inboxSeq, 1, prefix + "😀extra", 19));
    const failed = q.getBySeq(row.inboxSeq);
    assert.equal(failed?.status, "failed");
    assert.equal(failed?.updatedAt, 20);
    assert.equal(failed?.lastError, length === 511 ? prefix : prefix + "😀");
  }
});

storeTest("recovery applies an inclusive age cutoff and fails crash loops", ({ ingressInbox: q }) => {
  q.enqueue(event("one"));
  q.claimNext({ nowMs: 20 });
  assert.deepEqual(q.recoverProcessing(29, { olderThanMs: 10 }), { requeued: 0, failed: 0 });
  assert.deepEqual(q.recoverProcessing(30, { olderThanMs: 10 }), { requeued: 1, failed: 0 });
  q.claimNext({ nowMs: 31 });
  q.enqueue(event("two", "b"));
  q.claimNext({ nowMs: 32 });
  assert.deepEqual(q.recoverProcessing(33, { maxAttempts: 2 }), { requeued: 1, failed: 1 });
  assert.equal(q.getBySeq(1)?.status, "failed");
  assert.equal(q.getBySeq(1)?.lastError, "Recovered crash-loop exceeded max attempts");
  assert.equal(q.getBySeq(2)?.status, "pending");
  assert.equal(q.getBySeq(2)?.lastError, undefined);
});

storeTest("lane listings use FIFO while pending listings use priority then sequence", ({ ingressInbox: q }) => {
  q.enqueue(event("one"));
  q.claimNext({ nowMs: 12 });
  const a = q.enqueue(event("two")).record;
  const b = q.enqueue(event("three", "a", "fast")).record;
  const c = q.enqueue(event("four", "b", "fast")).record;
  assert.deepEqual(q.listByLane("a", { statuses: [] }), []);
  assert.deepEqual(q.listByLane("a", { statuses: ["pending"] }), [a, b]);
  assert.deepEqual(q.listByLane("a", { limit: 2 }), [q.getBySeq(1), a]);
  assert.deepEqual(q.listPending(), [b, c, a]);
  assert.deepEqual(q.listPending(1), [b]);
});

storeTest("schema requires the partial unique processing lane index", ({ db }) => {
  db.exec("DROP INDEX idx_inbox_processing_lane");
  assert.throws(() => verifySchema(db), /Incompatible Holt database schema for ingress_inbox/);
});

storeTest("schema requires source event uniqueness independently of lane uniqueness", ({ db }) => {
  const sql = String(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'ingress_inbox'").get()?.sql);
  db.exec("DROP TABLE ingress_inbox");
  db.exec(sql.replace("source_event_id TEXT NOT NULL UNIQUE", "source_event_id TEXT NOT NULL"));
  db.exec("CREATE UNIQUE INDEX idx_inbox_processing_lane ON ingress_inbox(lane_key) WHERE status = 'processing'");
  assert.throws(() => verifySchema(db), /Incompatible Holt database schema for ingress_inbox/);
  db.exec("CREATE UNIQUE INDEX source_unique ON ingress_inbox(source_event_id)");
  verifySchema(db);
});

storeTest("schema rejects NOCASE uniqueness and non-rowid DESC primary keys", ({ db }) => {
  const sql = String(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'ingress_inbox'").get()?.sql);
  db.exec("DROP TABLE ingress_inbox");
  db.exec(sql.replace("source_event_id TEXT NOT NULL UNIQUE", "source_event_id TEXT NOT NULL COLLATE NOCASE UNIQUE"));
  db.exec("CREATE UNIQUE INDEX idx_inbox_processing_lane ON ingress_inbox(lane_key) WHERE status = 'processing'");
  assert.throws(() => verifySchema(db), /Incompatible Holt database schema for ingress_inbox/);

  db.exec("DROP TABLE ingress_inbox");
  db.exec(sql.replace("inbox_seq INTEGER PRIMARY KEY AUTOINCREMENT", "inbox_seq INTEGER PRIMARY KEY /* inbox_seq INTEGER PRIMARY KEY AUTOINCREMENT */"));
  db.exec("CREATE UNIQUE INDEX idx_inbox_processing_lane ON ingress_inbox(lane_key) WHERE status = 'processing'");
  assert.throws(() => verifySchema(db), /Incompatible Holt database schema for ingress_inbox/);

  db.exec("DROP TABLE ingress_inbox");
  db.exec(sql.replace("lane_key TEXT NOT NULL", "lane_key TEXT NOT NULL COLLATE NOCASE"));
  db.exec("CREATE UNIQUE INDEX idx_inbox_processing_lane ON ingress_inbox(lane_key COLLATE BINARY) WHERE status = 'processing'");
  assert.throws(() => verifySchema(db), /Incompatible Holt database schema for ingress_inbox/);

  db.exec("DROP TABLE ingress_inbox");
  db.exec(sql.replace("lane_key TEXT NOT NULL", 'lane_key TEXT NOT NULL COLLATE"NOCASE"'));
  db.exec("CREATE UNIQUE INDEX idx_inbox_processing_lane ON ingress_inbox(lane_key COLLATE BINARY) WHERE status = 'processing'");
  assert.throws(() => verifySchema(db), /Incompatible Holt database schema for ingress_inbox/);

  db.exec("DROP TABLE ingress_inbox");
  db.exec(sql.replace("inbox_seq INTEGER PRIMARY KEY AUTOINCREMENT", 'inbox_seq INTEGER PRIMARY KEY, "inbox_seq INTEGER PRIMARY KEY AUTOINCREMENT" TEXT'));
  db.exec("CREATE UNIQUE INDEX idx_inbox_processing_lane ON ingress_inbox(lane_key) WHERE status = 'processing'");
  assert.throws(() => verifySchema(db), /Incompatible Holt database schema for ingress_inbox/);

  db.exec("DROP TABLE ingress_inbox");
  db.exec(sql);
  db.exec("CREATE UNIQUE INDEX idx_inbox_processing_lane ON ingress_inbox(lane_key) WHERE status = 'processing' -- /*\nAND 0 /* */ AND 0");
  assert.throws(() => verifySchema(db), /Incompatible Holt database schema for ingress_inbox/);

  db.exec("DROP TABLE ingress_inbox");
  db.exec(sql.replace("lane_key TEXT NOT NULL", "lane_key TEXT NOT NULL COLLATE 'NOCASE'"));
  db.exec("CREATE UNIQUE INDEX idx_inbox_processing_lane ON ingress_inbox(lane_key COLLATE BINARY) WHERE status = 'processing'");
  assert.throws(() => verifySchema(db), /Incompatible Holt database schema for ingress_inbox/);

  db.exec("DROP TABLE ingress_inbox");
  db.exec(sql.replace("updated_at INTEGER NOT NULL", 'updated_at INTEGER NOT NULL, "status\u00A0" TEXT'));
  db.exec("CREATE UNIQUE INDEX idx_inbox_processing_lane ON ingress_inbox(lane_key) WHERE status\u00A0 = 'processing'");
  assert.throws(() => verifySchema(db), /Incompatible Holt database schema for ingress_inbox/);

  db.exec("DROP TABLE ingress_inbox");
  db.exec(sql.replace("lane_key TEXT NOT NULL", "lane_key TEXT NOT NULL \uFEFFCOLLATE 'NOCASE'"));
  db.exec("CREATE UNIQUE INDEX idx_inbox_processing_lane ON ingress_inbox(lane_key COLLATE BINARY) WHERE status = 'processing'");
  assert.throws(() => verifySchema(db), /Incompatible Holt database schema for ingress_inbox/);

  db.exec("DROP TABLE ingress_inbox");
  db.exec(sql.replace(
    "inbox_seq INTEGER PRIMARY KEY AUTOINCREMENT",
    "inbox_seq INTEGER PRIMARY KEY, inbox_seq\u00A0INTEGER\u00A0PRIMARY\u00A0KEY\u00A0AUTOINCREMENT TEXT",
  ));
  db.exec("CREATE UNIQUE INDEX idx_inbox_processing_lane ON ingress_inbox(lane_key) WHERE status = 'processing'");
  assert.throws(() => verifySchema(db), /Incompatible Holt database schema for ingress_inbox/);

  db.exec("DROP TABLE ingress_inbox");
  db.exec(sql.replace("updated_at INTEGER NOT NULL", 'updated_at INTEGER NOT NULL, "status\uFEFF" TEXT'));
  db.exec("CREATE UNIQUE INDEX idx_inbox_processing_lane ON ingress_inbox(lane_key) WHERE status\uFEFF = 'processing'");
  assert.throws(() => verifySchema(db), /Incompatible Holt database schema for ingress_inbox/);

  db.exec("DROP TABLE ingress_inbox");
  db.exec(sql.replace(
    "inbox_seq INTEGER PRIMARY KEY AUTOINCREMENT",
    "inbox_seq INTEGER PRIMARY KEY, inbox_seq\uFEFFINTEGER\uFEFFPRIMARY\uFEFFKEY\uFEFFAUTOINCREMENT TEXT",
  ));
  db.exec("CREATE UNIQUE INDEX idx_inbox_processing_lane ON ingress_inbox(lane_key) WHERE status = 'processing'");
  assert.throws(() => verifySchema(db), /Incompatible Holt database schema for ingress_inbox/);
});

storeTest("markFailed rejects whitespace-only text after 512-char truncation", ({ ingressInbox: q }) => {
  q.enqueue(event("ws"));
  const claimed = q.claimNext({ nowMs: 20 });
  assert.ok(claimed);
  assert.throws(() => q.markFailed(claimed.inboxSeq, claimed.attempts, " ".repeat(512) + "x", 30), RangeError);
  assert.equal(q.getBySeq(claimed.inboxSeq)?.status, "processing");
});

storeTest("corrupt pending and processing rows fail closed across claim, finish, and recovery", ({ db, ingressInbox: q }) => {
  q.enqueue(event("one"));
  const triggers = db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='ingress_inbox'").all();
  for (const { name } of triggers) db.exec('DROP TRIGGER "' + String(name).replaceAll('"', '""') + '"');
  db.exec("PRAGMA ignore_check_constraints = ON");

  // Corrupted pending row with negative attempts must NOT be silently repaired to 0 by claimNext.
  db.exec("UPDATE ingress_inbox SET attempts = -1 WHERE inbox_seq = 1");
  assert.throws(() => q.claimNext({ nowMs: 20 }), /Invalid ingress_inbox row/);
  assert.equal(db.prepare("SELECT status, attempts FROM ingress_inbox WHERE inbox_seq = 1").get()?.status, "pending");

  // Corrupted JSON fails closed on read and claim.
  db.exec("UPDATE ingress_inbox SET attempts = 0, payload_json = '{' WHERE inbox_seq = 1");
  assert.throws(() => q.getBySeq(1), /Invalid ingress_inbox row/);
  assert.throws(() => q.claimNext({ nowMs: 20 }), /Invalid ingress_inbox row/);
  assert.equal(db.prepare("SELECT attempts FROM ingress_inbox WHERE inbox_seq = 1").get()?.attempts, 0);

  // Processing row with attempts = 0 is corrupt and must fail closed on read and recovery.
  db.exec("UPDATE ingress_inbox SET payload_json = '{}', status = 'processing', attempts = 0, last_error = NULL WHERE inbox_seq = 1");
  assert.throws(() => q.getBySeq(1), /Invalid ingress_inbox row/);
  assert.throws(() => q.recoverProcessing(40), /Invalid ingress_inbox row/);

  // Corrupted processing row with NUL in last_error fails closed on markDone, markFailed, and recoverProcessing.
  db.exec("UPDATE ingress_inbox SET payload_json = '{}', status = 'processing', attempts = 1, last_error = 'bad' || char(0) || 'tail' WHERE inbox_seq = 1");
  assert.throws(() => q.getBySourceEventId("one"), /Invalid ingress_inbox row/);
  assert.throws(() => q.markDone(1, 1, 30), /Invalid ingress_inbox row/);
  assert.throws(() => q.markFailed(1, 1, "clean", 30), /Invalid ingress_inbox row/);
  assert.throws(() => q.recoverProcessing(40), /Invalid ingress_inbox row/);
  assert.equal(db.prepare("SELECT status FROM ingress_inbox WHERE inbox_seq = 1").get()?.status, "processing");
});

storeTest("Web-only recovery and claims respect processing locks but skip foreign pending lane heads", ({ ingressInbox: q }) => {
  for (const category of ["command", "scheduled_wake", "prompt"] as const) {
    q.enqueue({ ...event(category, category), category, payload: { source: category === "prompt" ? "feishu_prompt" : category } });
    assert.equal(q.claimNext({ nowMs: 11 })?.sourceEventId, category);
  }
  const payload = { source: "web_prompt", envelope: { channel: "web_client" } };
  q.enqueue({ ...event("behind", "command"), payload });
  q.enqueue({ ...event("web", "web"), payload });
  assert.equal(q.claimNext({ webOnly: true, nowMs: 12 })?.sourceEventId, "web");
  assert.deepEqual(q.recoverProcessing(13, { webOnly: true }), { requeued: 1, failed: 0 });
  assert.equal(q.claimNext({ webOnly: true, nowMs: 14 })?.sourceEventId, "web");
  assert.equal(q.claimNext({ webOnly: true, nowMs: 14 }), undefined);
  assert.deepEqual(q.recoverProcessing(15), { requeued: 4, failed: 0 });
  assert.equal(q.claimNext({ webOnly: true, nowMs: 16 })?.sourceEventId, "behind");
  assert.equal(q.getBySourceEventId("command")?.status, "pending");
  assert.equal(q.claimNext({ webOnly: true, nowMs: 16 })?.sourceEventId, "web");
  assert.equal(q.claimNext({ webOnly: true, nowMs: 16 }), undefined);
});
