import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { initDataDir } from "@holt/bootstrap";
import { validateWakePolicy, type TriggerRecord } from "@holt/contracts";
import { HoltStateStore, inImmediateTx, SqliteTriggerStore } from "./index.js";
import { getDbOwner } from "./transaction.js";

function checkedPolicy(input: unknown) {
  const result = validateWakePolicy(input);
  assert.ok(result.ok);
  return result.value;
}

function trigger(triggerId: string, spaceId = "s"): TriggerRecord {
  const scope = { spaceId, principalId: "p", channel: "cli", conversationKey: "trigger:" + triggerId } as const;
  return {
    triggerId, cron: "* * * * *", scriptGateCommand: "check", suggestedGoal: "report", enabled: true,
    policy: checkedPolicy({ mode: "report", scope }), misfire: "catch_up", catchUpLimit: 3,
    revision: 1, nextFireAt: 10, createdAt: 1, updatedAt: 1,
  };
}

function fixture(t: TestContext, ...records: TriggerRecord[]) {
  const root = mkdtempSync(join(tmpdir(), "holt-triggers-"));
  let store: HoltStateStore;
  t.after(() => {
    store?.close();
    rmSync(root, { recursive: true, force: true });
  });
  store = HoltStateStore.open(initDataDir(root).paths.dbFile);
  inImmediateTx(store.db, () => records.forEach(r => store.triggers.createInTx(r)));
  return store;
}

const a = trigger("a");
const b = trigger("b");
const suppressed = { kind: "suppressed" } as const;
const retry = { kind: "failed", retryable: true, code: "gate_timeout" } as const;

test("transaction ownership, owner pagination, due times and one-shot policy", t => {
  const { cron, ...base } = a;
  const once: TriggerRecord = {
    ...base, runAt: 10,
    policy: checkedPolicy({ mode: "inspection", suppressActiveDuplicate: false, scope: a.policy.scope }),
  };
  const { db, triggers: q } = fixture(t, b, trigger("c", "other"));
  assert.equal(getDbOwner(q), db);
  assert.throws(() => new SqliteTriggerStore(db, fixture(t).ingressInbox), /connection/);
  assert.throws(() => q.createInTx(once), /transaction/);
  assert.throws(() => q.replaceInTx(b, 1), /transaction/);
  inImmediateTx(db, () => q.createInTx(once));
  assert.deepEqual(q.get("a"), once);
  assert.equal(q.get("missing"), undefined);
  assert.equal(q.getEnabledPolicy("missing"), undefined);
  assert.deepEqual(q.list("s", "p", undefined, 1), [once]);
  assert.deepEqual(q.list("s", "p", "a", 5), [b]);
  assert.deepEqual(q.list("s", "other", undefined, 5), []);
  assert.deepEqual(q.listDue("s", 9, 5), []);
  assert.deepEqual(q.listDue("s", 10, 1), [once]);
  assert.throws(() => q.materialize(once, [10], 20, 10), RangeError);
  assert.ok(q.materialize(once, [10], null, 10));
  assert.equal(q.get("a")?.nextFireAt, null);
  assert.deepEqual(q.getEnabledPolicy("a"), once.policy);
  assert.deepEqual(q.listDue("s", 10, 5), [b]);
});

test("cursor CAS, stable wake IDs, history pagination and configuration cancellation", t => {
  const { db, triggers: q } = fixture(t, a);
  assert.equal(q.materialize({ ...a, revision: 2 }, [5], 20, 10), false);
  assert.ok(q.materialize(a, [10, 10, 20, 30], 40, 30));
  assert.equal(q.materialize(a, [15], 50, 31), false);
  assert.deepEqual(q.get("a"), { ...a, nextFireAt: 40, updatedAt: 30 });
  assert.deepEqual(q.listRuns("a", undefined, 2).map(r => r.scheduledAt), [30, 20]);
  assert.deepEqual(q.listRuns("a", 20, 4).map(r => r.wakeId), ["tw-a-10"]);
  assert.equal(q.getRunByWakeId("tw-a-15"), undefined);
  assert.ok(q.settle(q.claimNext("s", 31, 100)!, suppressed, 32));
  const claim = q.claimNext("s", 33, 100)!;
  const disabled = { ...a, enabled: false, nextFireAt: null, revision: 2, updatedAt: 34 };
  assert.equal(inImmediateTx(db, () => q.replaceInTx({ ...disabled, revision: 3 }, 2)), false);
  assert.equal(q.getRunByWakeId(claim.wakeId)?.status, "running");
  assert.ok(inImmediateTx(db, () => q.replaceInTx(disabled, 1)));
  assert.deepEqual(q.get("a"), disabled);
  assert.equal(q.getEnabledPolicy("a"), undefined);
  assert.equal(q.settle(claim, suppressed, 35), false);
  assert.deepEqual(q.listRuns("a", undefined, 5).map(r => [r.status, r.leaseUntil]),
    [["cancelled", null], ["cancelled", null], ["suppressed", null]]);
});

test("old revisions are skipped and running claims exclude only their own trigger", t => {
  const c = trigger("c");
  const { db, triggers: q } = fixture(t, a, b, c);
  q.materialize(c, [10], 60, 40);
  q.materialize(a, [30, 20], 60, 40);
  q.materialize(b, [40], 60, 40);
  db.exec("UPDATE triggers SET revision=2 WHERE trigger_id='c'");
  assert.equal(q.claimNext("other", 40, 10), undefined);
  assert.equal(q.claimNext("s", 40, 10)?.wakeId, "tw-a-20");
  assert.equal(q.claimNext("s", 40, 10)?.wakeId, "tw-b-40");
  assert.equal(q.claimNext("s", 40, 10), undefined);
  assert.equal(q.recoverExpired("other", 50, 2), 0);
  assert.equal(q.recoverExpired("s", 50, 1), 1);
});

test("expired leases retain attempts, reject stale claims and fail after three leases", t => {
  const { triggers: q } = fixture(t, a);
  q.materialize(a, [10], 60, 10);
  const first = q.claimNext("s", 10, 10)!;
  assert.equal(q.recoverExpired("s", 19, 1), 0);
  assert.equal(q.settle(first, suppressed, 20), false);
  assert.equal(q.recoverExpired("s", 20, 1), 1);
  const ready = q.getRunByWakeId(first.wakeId)!;
  assert.deepEqual([ready.status, ready.attempts, ready.retryAt, ready.leaseUntil], ["ready", 1, 20, null]);
  assert.equal(q.claimNext("s", 20, 10)?.attempts, 2);
  assert.equal(q.settle(first, suppressed, 21), false);
  q.recoverExpired("s", 30, 1);
  assert.equal(q.claimNext("s", 30, 10)?.attempts, 3);
  q.recoverExpired("s", 40, 1);
  const failed = q.getRunByWakeId(first.wakeId)!;
  assert.deepEqual([failed.status, failed.errorCode, failed.leaseUntil], ["failed", "lease_expired", null]);
});

test("recovery cancels disabled and superseded claims even when configuration changed outside replace", t => {
  const { db, triggers: q } = fixture(t, a, b);
  for (const r of [a, b]) q.materialize(r, [10], 60, 10);
  const claims = [q.claimNext("s", 10, 10)!, q.claimNext("s", 10, 10)!];
  db.exec("UPDATE triggers SET enabled=0,next_fire_at=NULL WHERE trigger_id='a'; UPDATE triggers SET revision=2 WHERE trigger_id='b'");
  for (const claim of claims) assert.equal(q.settle(claim, suppressed, 11), false);
  assert.equal(q.recoverExpired("s", 20, 5), 2);
  for (const claim of claims) {
    const run = q.getRunByWakeId(claim.wakeId)!;
    assert.deepEqual([run.status, run.leaseUntil], ["cancelled", null]);
  }
});

test("backoff blocks later runs, preserves legal failure codes and maps unknown codes", t => {
  const { triggers: q } = fixture(t, a);
  q.materialize(a, [10, 20], 60, 20);
  for (const [now, next] of [[20, 1020], [1020, 6020]] as const) {
    const claim = q.claimNext("s", now, 10)!;
    assert.equal(claim.scheduledAt, 10);
    assert.ok(q.settle(claim, retry, now));
    assert.equal(q.getRunByWakeId(claim.wakeId)?.retryAt, next);
    assert.equal(q.claimNext("s", next - 1, 10), undefined);
  }
  assert.ok(q.settle(q.claimNext("s", 6020, 10)!, retry, 6021));
  assert.equal(q.getRunByWakeId("tw-a-10")?.errorCode, "gate_timeout");
  assert.ok(q.settle(q.claimNext("s", 6022, 10)!, { ...retry, retryable: false, code: "unknown" }, 6023));
  assert.equal(q.getRunByWakeId("tw-a-20")?.errorCode, "gate_failed");
});

test("inbox insertion rolls back on settlement failure and existing messages cannot be claimed", t => {
  const { db, triggers: q, ingressInbox } = fixture(t, a);
  q.materialize(a, [10, 20], 60, 20);
  const first = q.claimNext("s", 20, 100)!;
  const enqueue = (wakeId: string) => ({ kind: "enqueue", input: {
    sourceEventId: "wake:" + wakeId, laneKey: "schedule:a", priority: "normal",
    category: "scheduled_wake", payload: { wake: { wakeId } }, createdAt: 20,
  } } as const);
  const result = enqueue(first.wakeId);
  db.exec(`CREATE TEMP TRIGGER abort_enqueue AFTER INSERT ON ingress_inbox
    BEGIN SELECT RAISE(FAIL,'enqueue failure'); END`);
  assert.throws(() => q.settle(first, result, 21), /enqueue failure/);
  assert.equal(ingressInbox.getBySourceEventId(result.input.sourceEventId), undefined);
  assert.equal(q.getRunByWakeId(first.wakeId)?.status, "running");
  db.exec("DROP TRIGGER abort_enqueue");
  db.exec(`CREATE TEMP TRIGGER abort_run BEFORE UPDATE ON trigger_runs WHEN NEW.status='enqueued'
    BEGIN SELECT RAISE(ABORT,'forced failure'); END`);
  assert.throws(() => q.settle(first, result, 21), /forced failure/);
  assert.equal(ingressInbox.getBySourceEventId(result.input.sourceEventId), undefined);
  assert.equal(q.getRunByWakeId(first.wakeId)?.status, "running");
  db.exec("DROP TRIGGER abort_run");
  assert.ok(q.settle(first, result, 22));
  const run = q.getRunByWakeId(first.wakeId)!;
  assert.deepEqual([run.status, run.leaseUntil], ["enqueued", null]);
  assert.equal(ingressInbox.getBySeq(run.inboxSeq!)?.sourceEventId, result.input.sourceEventId);
  assert.equal(q.settle(first, result, 23), false);
  const second = q.claimNext("s", 24, 100)!;
  const duplicate = enqueue(second.wakeId);
  ingressInbox.enqueue(duplicate.input);
  assert.ok(q.settle(second, duplicate, 25));
  const conflict = q.getRunByWakeId(second.wakeId)!;
  assert.deepEqual([conflict.status, conflict.inboxSeq, conflict.leaseUntil, conflict.errorCode],
    ["failed", null, null, "source_conflict"]);
});

test("clock rollback preserves timestamps and replacement cancels only the target", t => {
  const future = { ...a, createdAt: 100, updatedAt: 120 };
  const { db, triggers: q } = fixture(t, future, b);
  assert.ok(q.materialize(future, [10, 20, 30], 40, 50));
  assert.equal(q.get("a")?.updatedAt, 120);
  const first = q.claimNext("s", 40, 10)!;
  assert.equal(first.leaseUntil, 60);
  assert.ok(q.settle(first, suppressed, 30));
  assert.equal(q.getRunByWakeId(first.wakeId)?.updatedAt, 50);
  const second = q.claimNext("s", 70, 10)!;
  q.materialize(b, [10, 20], 30, 70);
  q.claimNext("s", 70, 10);
  const other = q.listRuns("b", undefined, 2);
  for (const revision of [1, 3]) {
    assert.throws(() => inImmediateTx(db, () => q.replaceInTx({ ...a, revision }, 1)), RangeError);
  }
  assert.equal(q.getRunByWakeId(second.wakeId)?.status, "running");
  assert.ok(inImmediateTx(db, () => q.replaceInTx({ ...a, revision: 2 }, 1)));
  assert.equal(q.get("a")?.updatedAt, 120);
  assert.deepEqual(q.listRuns("a", undefined, 3).map(r => [r.status, r.updatedAt]),
    [["cancelled", 50], ["cancelled", 70], ["suppressed", 50]]);
  assert.deepEqual(q.listRuns("b", undefined, 2), other);
});

test("invalid fire times and failed inserts preserve the cursor and all runs", t => {
  const { db, triggers: q } = fixture(t, a);
  for (const at of [NaN, -1, 1.5, 8640000000000001]) {
    assert.throws(() => q.materialize(a, [at], 20, 10), RangeError);
    assert.throws(() => q.materialize(a, [10], at, 10), RangeError);
  }
  for (const cursor of [null, 9, 10]) {
    assert.throws(() => q.materialize(a, [10], cursor, 10), RangeError);
  }
  assert.deepEqual(q.get("a"), a);
  db.exec(`CREATE TEMP TRIGGER invalid_run AFTER INSERT ON trigger_runs WHEN NEW.scheduled_at=20
    BEGIN UPDATE trigger_runs SET attempts=-1 WHERE wake_id=NEW.wake_id; END`);
  assert.throws(() => q.materialize(a, [10, 20], 30, 20), /CHECK/);
  assert.deepEqual(q.get("a"), a);
  assert.deepEqual(q.listRuns("a", undefined, 5), []);
});

test("query and lease boundaries reject malformed text and unsafe numbers", t => {
  const { triggers: q } = fixture(t, a);
  const bad = "\uD800";
  for (const query of [
    () => q.get(bad), () => q.getEnabledPolicy(bad), () => q.getRunByWakeId(bad),
    () => q.list(bad, "p", undefined, 1), () => q.list("s", bad, undefined, 1),
    () => q.list("s", "p", bad, 1), () => q.listRuns(bad, undefined, 1),
    () => q.list("s", "p", undefined, -1), () => q.listDue("s", 1, 0),
    () => q.listRuns("a", undefined, -1), () => q.recoverExpired("s", 1, -1),
    () => q.claimNext("s", 1, 0), () => q.claimNext("s", 1.5, 1),
    () => q.listRuns("a", NaN, 1), () => q.listRuns("a", -1, 1),
    () => q.listRuns("a", 0.5, 1), () => q.materialize(a, [], 20, -1),
  ]) assert.throws(query, RangeError);
  const max = Number.MAX_SAFE_INTEGER;
  q.materialize(a, [10], 20, max - 10);
  assert.throws(() => q.claimNext("s", 0, 11), RangeError);
  const claim = q.claimNext("s", 0, 10)!;
  assert.equal(claim.leaseUntil, max);
  assert.ok(q.settle(claim, retry, max - 1));
  assert.equal(q.getRunByWakeId(claim.wakeId)?.retryAt, max);
});
