import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { test } from "node:test";
import { HoltStateStore, SqliteIngressCardHandoff } from "./index.js";
import { broadcast, claim, counts, create, fixture, invariants, seed } from "./ingress-card-handoff.test.js";

for (const stage of ["before_cas", "after_cas", "after_ledger_insert", "after_card_insert",
  "before_broadcast_second_target", "before_commit"] as const) {
  test(stage + " rolls back all writes", t => {
    const { store } = fixture(t);
    const fence = claim(store);
    const multi = stage === "before_broadcast_second_target";
    if (multi) {
      seed(store, "A");
      seed(store, "B");
    }
    const before = counts(store);
    const fault = new Error(stage);
    const handoff = new SqliteIngressCardHandoff(store.db, {
      faultInjector(point) {
        if (point !== stage) return;
        assert.ok(store.db.isTransaction);
        if (multi || stage === "before_commit") assert.equal(counts(store)[2], 1);
        throw fault;
      },
    });
    assert.throws(() => handoff.commit(fence, multi ? broadcast : create, 20), error => error === fault);
    assert.equal(store.db.isTransaction, false);
    assert.equal(store.ingressInbox.getBySeq(fence.inboxSeq)?.status, "processing");
    assert.deepEqual(counts(store), before);
  });
}

const worker = `
  import { HoltStateStore, SqliteIngressCardHandoff } from ${JSON.stringify(new URL("./index.js", import.meta.url).href)};
  const [file, fence, plan, stage] = JSON.parse(process.argv[1]);
  const store = HoltStateStore.open(file);
  const claimed = store.ingressInbox.claimNext({ nowMs: 10 });
  if (claimed?.inboxSeq !== fence.inboxSeq || claimed.attempts !== fence.expectedAttempts) throw new Error("Claim failed");
  new SqliteIngressCardHandoff(store.db, {
    faultInjector(point) {
      if (point !== stage) return;
      if (store.db.isTransaction !== (stage === "before_commit")) throw new Error("Wrong transaction boundary");
      process.kill(process.pid, "SIGKILL");
    }
  }).commit(fence, plan, 20);
`;

for (const stage of ["before_commit", "after_commit"]) {
  test("WAL recovery after SIGKILL at " + stage, t => {
    const { store, file } = fixture(t);
    const { record } = store.ingressInbox.enqueue({
      sourceEventId: "event", laneKey: "lane", priority: "normal", category: "prompt", payload: {}, createdAt: 5,
    });
    const fence = { inboxSeq: record.inboxSeq, sourceEventId: record.sourceEventId, expectedAttempts: 1 };
    store.close();
    const child = spawnSync(process.execPath,
      ["--input-type=module", "-e", worker, JSON.stringify([file, fence, create, stage])],
      { encoding: "utf8", timeout: 15000 });
    if (child.error) throw child.error;
    assert.equal(child.signal, "SIGKILL", child.stderr);
    assert.ok(statSync(file + "-wal").size > 0);
    const reopened = HoltStateStore.open(file);
    const { ingressInbox: inbox, cardHandoff: handoff } = reopened;
    try {
      const seq = fence.inboxSeq;
      if (stage === "after_commit") {
        assert.equal(inbox.getBySeq(seq)?.status, "done");
        assert.deepEqual(counts(reopened), [1, 1, 1]);
        assert.equal(reopened.cards.get("task")?.revision, 1);
        const rows = handoff.findCommittedDeliveries(seq);
        assert.equal(rows.length, 1);
        assert.equal(rows[0]?.cardId, "task");
        assert.equal(rows[0]?.guidance, create.guidance);
        assert.equal(rows[0]?.status, "queued");
        assert.deepEqual(inbox.recoverProcessing(30), { requeued: 0, failed: 0 });
        assert.equal(inbox.claimNext({ nowMs: 31 }), undefined);
        assert.deepEqual(handoff.commit(fence, create, 32), { kind: "stale_claim" });
        assert.deepEqual(handoff.findCommittedDeliveries(seq), rows);
      } else {
        assert.equal(inbox.getBySeq(seq)?.status, "processing");
        assert.deepEqual(inbox.recoverProcessing(30), { requeued: 1, failed: 0 });
        const newer = inbox.claimNext({ nowMs: 31 });
        assert.equal(newer?.attempts, 2);
        assert.equal(newer?.status, "processing");
        assert.deepEqual(handoff.commit(fence, create, 32), { kind: "stale_claim" });
        assert.deepEqual(inbox.getBySeq(seq), newer);
        assert.deepEqual(counts(reopened), [0, 0, 0]);
      }
      invariants(reopened);
    } finally {
      reopened.close();
    }
  });
}
