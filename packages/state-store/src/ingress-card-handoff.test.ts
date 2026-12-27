import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { initDataDir } from "@holt/bootstrap";
import type { CardDeliveryPlan, TaskCardSpec } from "@holt/contracts";
import { CardHandoffError, HoltStateStore } from "./index.js";

const dispatch = {
  taskId: "task", sessionId: "session", nodeId: "local", engine: "pi", goal: "Report",
  constraints: ["Read only"], workspaceRef: "repo", memoryHints: [], createdAt: 1,
} satisfies import("@holt/contracts").TaskDispatch;

const spec: TaskCardSpec = {
  taskKind: "report", expectedHorizon: "short", scopeSummary: "Inspect sources",
  paths: ["src/main.ts"], acceptanceCriteria: ["Report findings"],
  preferred: { engine: "pi", model: "m" }, fallbacks: [{ engine: "agy", model: "n" }],
  prefix: { staticPrefixHash: "a".repeat(64), promptVersion: "1", toolsetVersion: "1", staticInputsRef: "ref" },
};

export const create = { kind: "create", dispatch, spec, guidance: "Inspect" } satisfies CardDeliveryPlan;
export const broadcast = {
  kind: "explicit_broadcast", cardIds: ["B", "A"], guidance: "Check",
} satisfies CardDeliveryPlan;

export function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "holt-handoff-"));
  const file = initDataDir(root).paths.dbFile;
  const store = HoltStateStore.open(file);
  t.after(() => {
    try {
      if (store.db.isOpen) {
        invariants(store);
        store.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  assert.equal(store.db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
  return { store, file };
}

export function invariants({ db }: HoltStateStore) {
  for (const sql of [
    "SELECT card_id FROM task_attempts WHERE phase <> 'superseded' GROUP BY card_id HAVING count(*) > 1",
    "SELECT card_id FROM card_inbox WHERE status = 'claimed' GROUP BY card_id HAVING count(*) > 1",
    `SELECT ingress_seq FROM card_inbox WHERE status IN ('claimed','acted')
      GROUP BY ingress_seq HAVING count(*) > 1`,
    `SELECT ingress_seq, card_id FROM card_inbox WHERE status IN ('queued','claimed','acted')
      GROUP BY ingress_seq, card_id HAVING count(*) > 1`,
    `SELECT q.card_seq FROM card_inbox q JOIN card_inbox w USING (ingress_seq)
      WHERE q.status = 'queued' AND w.status IN ('claimed','acted')`,
    `SELECT p.card_seq FROM card_inbox p LEFT JOIN card_inbox c ON c.parent_seq = p.card_seq
      WHERE (p.status = 'rerouted') <> (c.card_seq IS NOT NULL) OR c.ingress_seq <> p.ingress_seq
        OR c.card_id <> p.rerouted_to_card_id OR c.mode <> p.mode OR c.guidance <> p.guidance`,
  ]) assert.deepEqual(db.prepare(sql).all(), [], sql);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
}

function event(sourceEventId: string) {
  return { sourceEventId, laneKey: "lane", priority: "normal", category: "prompt", payload: {}, createdAt: 5 } as const;
}

export function claim({ ingressInbox }: HoltStateStore, id = "event") {
  ingressInbox.enqueue(event(id));
  const row = ingressInbox.claimNext({ nowMs: 10 });
  assert.ok(row);
  return { inboxSeq: row.inboxSeq, sourceEventId: row.sourceEventId, expectedAttempts: row.attempts };
}

export function seed(store: HoltStateStore, taskId: string, sessionId = "session") {
  store.tasks.create({ ...dispatch, taskId, sessionId });
  store.cards.adoptLegacyTask(taskId, spec, 2);
}

export function counts({ db }: HoltStateStore) {
  return ["task_ledger", "task_cards", "card_inbox"].map(table =>
    db.prepare("SELECT count(*) AS n FROM " + table).get()?.n);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  test("create survives notification failure and duplicate enqueue", t => {
    const { store } = fixture(t);
    const fence = claim(store);
    const result = store.cardHandoff.commit(fence, create, 9);
    assert.equal(result.kind, "committed");
    assert.ok(Object.isFrozen(result) && Object.isFrozen(result.deliveries));
    function notify() {
      assert.equal(store.db.isTransaction, false);
      throw new Error("notification failed");
    }
    assert.throws(notify, /notification failed/);
    const duplicate = store.ingressInbox.enqueue(event("event"));
    assert.ok(duplicate.deduplicated);
    assert.equal(duplicate.record.status, "done");
    assert.equal(duplicate.record.updatedAt, 10);
    assert.equal(store.ingressInbox.claimNext({ nowMs: 12 }), undefined);
    assert.deepEqual(store.cardHandoff.commit(fence, create, 12), { kind: "stale_claim" });
    assert.deepEqual(store.tasks.get("task"), { ...dispatch, status: "queued", artifactRefs: [], updatedAt: 1 });
    const card = store.cards.get("task");
    assert.equal(card?.revision, 1);
    assert.deepEqual(card, { ...card, ...spec });
    assert.deepEqual(counts(store), [1, 1, 1]);
    assert.deepEqual(store.cardHandoff.findCommittedDeliveries(fence.inboxSeq), result.deliveries);
    const row = result.deliveries[0]!;
    assert.deepEqual([row.cardId, row.mode, row.status, row.guidance, row.createdAt, row.updatedAt],
      ["task", "direct", "queued", "Inspect", 9, 9]);
  });

  test("direct accepts all active states and preserves event order", t => {
    const { store } = fixture(t);
    seed(store, "A");
    const seqs = [];
    for (const status of ["queued", "running", "waiting_approval"]) {
      store.db.prepare("UPDATE task_ledger SET status = ?").run(status);
      const fence = claim(store, status);
      seqs.push(fence.inboxSeq);
      assert.equal(store.cardHandoff.commit(fence, { kind: "direct", cardId: "A", guidance: status }, 20).kind,
        "committed");
    }
    assert.deepEqual(store.cardInbox.listByCard("A").map(row => row.ingressSeq), seqs);
  });

  test("broadcast preserves target order", t => {
    const { store } = fixture(t);
    seed(store, "A");
    seed(store, "B");
    const fence = claim(store);
    const result = store.cardHandoff.commit(fence, broadcast, 20);
    assert.equal(result.kind, "committed");
    assert.deepEqual(result.deliveries.map(row => row.cardId), broadcast.cardIds);
    assert.ok(result.deliveries.every(row => row.mode === broadcast.kind));
    assert.deepEqual(store.cardHandoff.findCommittedDeliveries(fence.inboxSeq), result.deliveries);
    assert.equal(store.ingressInbox.getBySeq(fence.inboxSeq)?.status, "done");
  });

  for (const code of ["TARGET_NOT_FOUND", "TARGET_UNMANAGED", "TARGET_TERMINAL", "TARGET_SESSION_MISMATCH"]) {
    test(code + " rolls back the whole handoff", t => {
      const { store } = fixture(t);
      seed(store, "B");
      if (code === "TARGET_UNMANAGED") store.tasks.create({ ...dispatch, taskId: "A" });
      if (code === "TARGET_SESSION_MISMATCH") seed(store, "A", "other");
      if (code === "TARGET_TERMINAL") {
        seed(store, "A");
        store.db.exec("UPDATE task_ledger SET status='done' WHERE task_id='A'");
      }
      const fence = claim(store);
      const plans: CardDeliveryPlan[] = [broadcast];
      if (code !== "TARGET_SESSION_MISMATCH") plans.push({ kind: "direct", cardId: "A", guidance: "go" });
      for (const plan of plans) {
        assert.throws(() => store.cardHandoff.commit(fence, plan, 20),
          error => error instanceof CardHandoffError && error.code === code && error.cardId === "A");
        assert.equal(store.ingressInbox.getBySeq(fence.inboxSeq)?.status, "processing");
        assert.equal(counts(store)[2], 0);
      }
    });
  }

  test("invalid inputs and stale callbacks cannot create ghost tasks", t => {
    const { store } = fixture(t);
    const fence = claim(store);
    const { cardHandoff: handoff, ingressInbox: inbox } = store;
    assert.throws(() => handoff.commit(fence, create, 1.5), RangeError);
    assert.throws(() => handoff.commit({ ...fence, expectedAttempts: 0 }, create, 10), RangeError);
    assert.throws(() => handoff.commit(fence, { ...broadcast, cardIds: ["A", "A"] }, 10), RangeError);
    assert.throws(() => handoff.findCommittedDeliveries(0), RangeError);
    function stale(input = fence) {
      const before = inbox.getBySeq(fence.inboxSeq);
      assert.deepEqual(handoff.commit(input, create, 30), { kind: "stale_claim" });
      assert.deepEqual(inbox.getBySeq(fence.inboxSeq), before);
      assert.deepEqual(counts(store), [0, 0, 0]);
    }
    stale({ ...fence, sourceEventId: "wrong" });
    inbox.recoverProcessing(11);
    stale();
    assert.equal(inbox.claimNext({ nowMs: 12 })?.attempts, 2);
    stale();
  });
}
