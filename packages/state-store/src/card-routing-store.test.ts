import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Worker } from "node:worker_threads";
import { initDataDir } from "@holt/bootstrap";
import type { PreparedRoute, RoutingTx } from "@holt/contracts";
import { HoltStateStore, markExternalPort, SqliteRoutingCommitter, type RoutingFaultStage } from "./index.js";

const scope = { spaceId: "s", principalId: "p", channel: "cli", conversationKey: "c" } as const;
const answer = { kind: "quick_chat", reply: "Hello" } as const;
const unused = (): never => { throw new Error("Unexpected port call"); };

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "holt-routing-"));
  const file = initDataDir(root).paths.dbFile;
  const store = HoltStateStore.open(file);
  const { db, cardRouting: routing, ingressInbox } = store;
  t.after(() => {
    if (db.isOpen) db.close();
    rmSync(root, { recursive: true, force: true });
  });
  for (let i = 1; i <= 4; i++) {
    ingressInbox.enqueue({ sourceEventId: "event-" + i, laneKey: "lane", priority: "normal",
      category: i <= 2 ? "prompt" : "command", payload: { i }, createdAt: 1 });
  }
  function prompt(promptSeq: number) {
    return routing.create({ promptSeq, scope, reason: "hard_conflict", createdAt: 2, expiresAt: 10,
      choices: ["A", "B"].map(cardId => ({ kind: "deliver", cardId, revision: 1, title: cardId, cardNo: cardId })) });
  }
  function committer(fail?: RoutingFaultStage) {
    return new SqliteRoutingCommitter({
      db, cardRouting: routing, ingressInbox,
      cards: markExternalPort({ create: unused, reopen: unused, apply: unused }),
      cardInbox: markExternalPort({ append: unused, withdrawQueued: unused, rerouteQueued: unused, moveQueuedForMerge: unused }),
      catalog: markExternalPort({ getVisible: unused, listActive: unused, listRecentHistory: unused }),
      faultInjector(stage) { if (stage === fail) throw new Error(stage); },
    });
  }
  return { db, file, routing, ingressInbox, prompt, committer };
}

test("anchor tokens fence rebinding, deletion, ABA and bulk migration", t => {
  const { routing: r } = fixture(t);
  const key = [scope, "thread", "x"] as const;
  const first = r.create(...key, "A", 1)!;
  assert.equal(r.create(...key, "B", 1), undefined);
  const second = r.rebind(...key, first.bindingToken, "B", 2)!;
  assert.equal(r.rebind(...key, first.bindingToken, "A", 3), undefined);
  assert.equal(r.delete(...key, first.bindingToken), false);
  assert.equal(r.delete(...key, second.bindingToken), true);
  const third = r.create(...key, "B", 4)!;
  assert.notEqual(third.bindingToken, second.bindingToken);
  assert.equal(r.delete(...key, second.bindingToken), false);
  const other = r.create(scope, "reply", "x", "B", 4)!;
  assert.equal(r.migrateCard("B", "C", 5), 2);
  assert.equal(new Set([third, other, ...r.listByCard("C")].map(a => a.bindingToken)).size, 4);
  assert.equal(r.get(...key)?.updatedAt, 5);
  assert.equal(r.deleteByCard("C"), 2);
  assert.equal(r.get(...key), undefined);
});

test("two WAL connections race for one prompt", async t => {
  const { file, prompt, routing } = fixture(t);
  prompt(1);
  assert.equal(routing.pick(1, scope, 3, "C", 5), undefined);
  assert.equal(routing.pick(1, { ...scope, spaceId: "other" }, 3, "A", 5), undefined);
  const script = `
    import { workerData, parentPort } from "node:worker_threads";
    import { HoltStateStore } from "${new URL("./index.js", import.meta.url).href}";
    const { file, scope, id, command } = workerData;
    const store = HoltStateStore.open(file);
    parentPort.once("message", () => {
      const result = store.cardRouting.pick(1, scope, command, id, 5);
      store.close();
      parentPort.postMessage(result);
    });
    parentPort.postMessage("ready");
  `;
  const workers = ["A", "B"].map((id, i) => new Worker(new URL("data:text/javascript," + encodeURIComponent(script)),
    { workerData: { file, scope, id, command: i + 3 } }));
  t.after(async () => { await Promise.all(workers.map(w => w.terminate())); });
  await Promise.all(workers.map(w => once(w, "message")));
  const results = await Promise.all(workers.map(w => {
    const done = once(w, "message");
    w.postMessage("pick");
    return done;
  }));
  assert.deepEqual(results.flat().filter(Boolean), [structuredClone(routing.get(1))]);
  assert.equal(results.flat().filter(x => x === undefined).length, 1);
  assert.equal(routing.get(1)?.state, "picked");
});

test("expiry is exclusive for picks and atomic with ordered receipts", t => {
  const { prompt, routing: r, db } = fixture(t);
  prompt(1);
  prompt(2);
  assert.equal(r.pick(1, scope, 3, "A", 10), undefined);
  assert.equal(r.pick(2, scope, 4, "B", 11), undefined);
  db.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON routing_events WHEN NEW.inbox_seq=2
    BEGIN SELECT RAISE(ABORT,'failed'); END`);
  assert.throws(() => r.expireBatch(10), /failed/);
  assert.equal(r.listOpenByScope(scope).length, 2);
  assert.deepEqual(r.listUndelivered(), []);
  db.exec("DROP TRIGGER fail_second");
  assert.deepEqual(r.expireBatch(10, 1).map(e => e.payload), [{ promptSeq: 1, expiredAt: 10 }]);
  assert.equal(r.expireBatch(11)[0]?.inboxSeq, 2);
  assert.equal(r.getByInboxSeq(2, "expired")?.eventKind, "expired");
  assert.equal(r.get(2)?.state, "expired");
  assert.deepEqual(r.expireBatch(12), []);
});

const apply: PreparedRoute = (tx, claim, now) => {
  assert.deepEqual(claim.payload, { i: claim.inboxSeq });
  assert.equal(tx.getOriginalInbox(claim.inboxSeq)?.status, "done");
  tx.anchors.create(tx.scope, "reply", claim.sourceEventId, "A", now);
  return answer;
};

test("fence, callback failures and receipt faults leave the claim processing and no business writes", t => {
  const { committer, ingressInbox, routing } = fixture(t);
  const claim = ingressInbox.claimNext({ nowMs: 3 })!;
  const c = committer();
  assert.deepEqual(c.commit({ ...claim, attempts: 2 }, scope, unused, 4), { kind: "lost_claim" });
  const unchanged = () => {
    assert.deepEqual(ingressInbox.getBySeq(1), claim);
    assert.deepEqual(routing.listByCard("A"), []);
    assert.deepEqual(routing.listUndelivered(), []);
  };
  unchanged();
  for (const stage of ["before_fence", "after_fence", "before_apply", "after_apply", "before_receipt"] as const) {
    assert.throws(() => committer(stage).commit(claim, scope, apply, 4), new RegExp(stage));
    unchanged();
  }
  assert.throws(() => c.commit(claim, scope, (...args) => {
    apply(...args);
    throw new Error("write failed");
  }, 4), /write failed/);
  unchanged();
  for (const bad of [async () => answer, () => Promise.reject(new Error()), () => ({ then() {} }), () => ({})]) {
    assert.throws(() => c.commit(claim, scope, bad as unknown as PreparedRoute, 4));
    unchanged();
  }
  routing.appendResult(1, scope, answer, 3);
  assert.throws(() => c.commit(claim, scope, apply, 4), /UNIQUE/);
  assert.deepEqual(ingressInbox.getBySeq(1), claim);
  assert.deepEqual(routing.listByCard("A"), []);
});

test("savepoint isolation, durable commit, cursor pagination and delivery", t => {
  const { committer, ingressInbox, db, file } = fixture(t);
  const claim = ingressInbox.claimNext({ nowMs: 5 })!;
  const result = committer().commit(claim, scope, (tx, full, now) => {
    assert.throws(() => tx.withSavepoint(async () => 1), TypeError);
    assert.throws(() => tx.withSavepoint(() => {
      tx.anchors.create(scope, "thread", "rollback", "A", now);
      return Promise.resolve();
    }), TypeError);
    return apply(tx, full, now);
  }, 4);
  assert.equal(result.kind, "committed");
  assert.equal(ingressInbox.getBySeq(1)?.updatedAt, 5);
  assert.throws(() => committer("after_commit").commit(ingressInbox.claimNext({ nowMs: 6 })!, scope, apply, 7), /after_commit/);
  db.close();
  const reopened = HoltStateStore.open(file);
  t.after(() => reopened.close());
  const r = reopened.cardRouting;
  assert.equal(r.listByCard("A").length, 2);
  assert.deepEqual(r.getByInboxSeq(1), result.event);
  assert.deepEqual(r.listByScopeAfter(scope, 0, 1), [result.event]);
  assert.deepEqual(r.listByScopeAfter(scope, result.event.eventSeq), [r.getByInboxSeq(2)]);
  assert.equal(r.markDelivered(result.event.eventSeq, 10), true);
  assert.equal(r.markDelivered(result.event.eventSeq, 11), false);
  assert.equal(r.getByEventSeq(result.event.eventSeq)?.deliveredAt, 10);
  assert.deepEqual(r.listUndelivered(), [r.getByInboxSeq(2)]);
});

test("decoders reject malformed stored choices, outcomes and truncated text", t => {
  const { db, prompt, routing } = fixture(t);
  prompt(1);
  routing.appendResult(1, scope, answer, 2);
  routing.create(scope, "reply", "id", "A", 2);
  db.exec(`UPDATE pending_disambiguations SET choices_json='[{},{}]';
    UPDATE routing_events SET payload_json='{"kind":"quick_chat","reply":1}';
    DROP TRIGGER validate_card_route_anchors_UPDATE;
    UPDATE card_route_anchors SET binding_token=binding_token||char(0)||'suffix'`);
  assert.throws(() => routing.get(1), RangeError);
  assert.throws(() => routing.listUndelivered(), RangeError);
  assert.throws(() => routing.get(scope, "reply", "id"), RangeError);
});

test("committer rejects participants on another connection or unregistered closure adapters before writing", t => {
  const { db, file } = fixture(t);
  const other = HoltStateStore.open(file);
  t.after(() => other.close());
  const ports = {
    db, cards: markExternalPort({ create: unused, reopen: unused, apply: unused }),
    cardInbox: markExternalPort({ append: unused, withdrawQueued: unused, rerouteQueued: unused, moveQueuedForMerge: unused }),
    catalog: markExternalPort({ getVisible: unused, listActive: unused, listRecentHistory: unused }),
  };
  class PrivateDbAdapter {
    #db = other.db;
    create = unused; reopen = unused; apply = unused;
    getOwner() { return this.#db; }
  }
  const changes = () => [db, other.db].map(conn => conn.prepare("SELECT total_changes() AS n").get()?.n);
  const before = changes();
  for (const override of [
    { cardRouting: other.cardRouting }, { ingressInbox: other.ingressInbox },
    { cards: markExternalPort({ create: unused, reopen: unused, apply: unused, db: other.db }) },
    { cardInbox: { append: unused, withdrawQueued: unused, rerouteQueued: unused, moveQueuedForMerge: unused } },
    { catalog: { getVisible: unused, listActive: unused, listRecentHistory: unused } },
    { cards: new PrivateDbAdapter() },
  ]) {
    assert.throws(() => new SqliteRoutingCommitter({ ...ports, ...override }), {
      name: "RangeError", message: "All database-backed committer participants must share the same DatabaseSync connection",
    });
  }
  assert.deepEqual(changes(), before);
});

function assertNoCommit(db: HoltStateStore["db"]) {
  for (const query of ["routing_events", "card_route_anchors", "pending_disambiguations", "ingress_inbox WHERE status='done'"]) {
    assert.equal(db.prepare("SELECT 1 FROM " + query).get(), undefined);
  }
}

test("caught transaction rollback inside a savepoint or reentrant getter cannot leave orphan writes", t => {
  const { db, committer, ingressInbox } = fixture(t);
  const claim = ingressInbox.claimNext({ nowMs: 3 })!;
  db.exec(`CREATE TEMP TRIGGER fail_anchor BEFORE INSERT ON card_route_anchors
    WHEN NEW.anchor_id='fail' BEGIN SELECT RAISE(ROLLBACK, 'boom'); END;`);
  assert.throws(() => committer().commit(claim, scope, tx => {
    tx.anchors.create(scope, "reply", "first", "A", 4);
    assert.throws(() => tx.withSavepoint(() => tx.anchors.create(scope, "reply", "fail", "A", 4)), /boom/);
    return answer;
  }, 4), /Transaction context is closed/);
  assertNoCommit(db);
  assert.deepEqual(ingressInbox.getBySeq(1), claim);

  // Reentrant getter on pending.create input must be rejected before executing the getter or SQLite write
  let getterCalls = 0;
  assert.throws(() => committer().commit(claim, scope, tx => {
    const hostilePrompt = {
      get promptSeq() {
        getterCalls++;
        try { tx.anchors.create(scope, "reply", "fail", "A", 4); } catch {}
        return 1;
      },
      scope, reason: "hard_conflict" as const, createdAt: 2, expiresAt: 10,
      choices: ["A", "B"].map(cardId => ({ kind: "deliver" as const, cardId, revision: 1, title: cardId, cardNo: cardId })),
    };
    tx.pending.create(hostilePrompt);
    return answer;
  }, 4), RangeError);
  assert.equal(getterCalls, 0);
  assertNoCommit(db);
  assert.deepEqual(ingressInbox.getBySeq(1), claim);
});

test("a rejected promise-returning route cannot write from a microtask", async t => {
  const { db, committer, ingressInbox } = fixture(t);
  const claim = ingressInbox.claimNext({ nowMs: 3 })!;
  let escaped!: Promise<unknown>;
  function deferred(tx: RoutingTx) {
    return escaped = Promise.resolve().then(() => tx.anchors.create(scope, "reply", "late", "A", 4));
  }
  assert.throws(() => committer().commit(claim, scope, deferred as unknown as PreparedRoute, 4), /synchronous result/);
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(escaped, /Transaction context is closed/);
  assertNoCommit(db);
});

test("detached methods stay revoked even during a later transaction", t => {
  const { db, committer, ingressInbox } = fixture(t);
  const claim = ingressInbox.claimNext({ nowMs: 3 })!;
  let create!: RoutingTx["anchors"]["create"];
  let save!: RoutingTx["withSavepoint"];
  assert.equal(committer().commit(claim, scope, tx => {
    create = tx.anchors.create;
    save = tx.withSavepoint;
    return answer;
  }, 4).kind, "committed");
  const check = () => {
    assert.throws(() => create(scope, "reply", "late", "A", 5), /Transaction context is closed/);
    assert.throws(() => save(unused), /Transaction context is closed/);
    assert.equal(db.prepare("SELECT 1 FROM card_route_anchors").get(), undefined);
  };
  check();
  db.exec("BEGIN");
  try { check(); } finally { db.exec("ROLLBACK"); }
});

test("inherited prompt fields cannot select an overload or satisfy expiry decoding", t => {
  const { db, routing } = fixture(t);
  const inherited = Object.create({ promptSeq: 1, expiredAt: 2 });
  assert.throws(() => routing.create(Object.assign(inherited, scope), "reply", "id", "A", 2), /Invalid routing scope/);
  assert.throws(() => routing.create(inherited), /Invalid prompt/);
  routing.appendExpired(1, "scope", 2);
  for (const json of [
    '{"a":1,"b":2}',
    '{"promptSeq":1,"expiredAt":2,"extra":3}',
    '{"promptSeq":1,"expiredAt":-1}',
    '{"promptSeq":1.5,"expiredAt":2}',
  ]) {
    db.prepare("UPDATE routing_events SET payload_json=? WHERE inbox_seq=1 AND event_kind='expired'").run(json);
    assert.throws(() => routing.getByInboxSeq(1, "expired"), RangeError);
  }
  // Inherited Object.prototype properties cannot satisfy missing own keys in decoded expiry payload
  db.prepare("UPDATE routing_events SET payload_json=? WHERE inbox_seq=1 AND event_kind='expired'").run('{"a":1,"b":2}');
  const prevSeq = Object.getOwnPropertyDescriptor(Object.prototype, "promptSeq");
  const prevExp = Object.getOwnPropertyDescriptor(Object.prototype, "expiredAt");
  try {
    Object.defineProperty(Object.prototype, "promptSeq", { configurable: true, value: 1 });
    Object.defineProperty(Object.prototype, "expiredAt", { configurable: true, value: 2 });
    assert.throws(() => routing.getByInboxSeq(1, "expired"), RangeError);
  } finally {
    if (prevSeq) Object.defineProperty(Object.prototype, "promptSeq", prevSeq);
    else Reflect.deleteProperty(Object.prototype, "promptSeq");
    if (prevExp) Object.defineProperty(Object.prototype, "expiredAt", prevExp);
    else Reflect.deleteProperty(Object.prototype, "expiredAt");
  }
});

test("opening a store rejects receipt-deleting triggers", t => {
  const { db, file } = fixture(t);
  db.exec(`CREATE TRIGGER discard_receipt AFTER INSERT ON routing_events
    BEGIN DELETE FROM routing_events WHERE event_seq = NEW.event_seq; END;`);
  assert.throws(() => HoltStateStore.open(file), /discard_receipt/);
});
