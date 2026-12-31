import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { TriggerRecord, TriggerRunView } from "@holt/contracts";
import { ScheduledWakeAdapter } from "@holt/ingress-adapter";
import { deriveIngressRoutingMeta } from "@holt/router";
import { SqliteCardRoutingTxBridge, SqliteIngressInboxStore, HoltStateStore } from "@holt/state-store";
import { createTriggerRuntime } from "./trigger-runtime.js";
import { fixture } from "./fixture.js";
import { createControlPlaneRuntime, localBearer, type RuntimeTriggerOptions } from "./index.js";

const access = { spaceId: "s", hasGate: () => true, authorize: () => true, canCreateInspectionCard: () => true };
const config = { cron: "* * * * *", scriptGateCommand: "check", enabled: true,
  suggestedGoal: "Inspect", policy: { mode: "inspection", suppressActiveDuplicate: true }, misfire: "fire_once" };
const auth = localBearer("runtime-token", { actorId: "actor", principalId: "user", scopes: ["workspace"] });

function setup() {
  let time = 100, calls = 0;
  const timers = new Set<() => void>();
  const clock = {
    now: () => time,
    setTimeout(callback: () => void) {
      timers.add(callback);
      return () => { timers.delete(callback); };
    },
  };
  const unexpected = (): never => { calls++; throw new Error("Unexpected LLM call"); };
  const llm = { streamQuickReply: unexpected, routeByCardSummaries: unexpected, summarizeReceipt: unexpected };
  const triggers: RuntimeTriggerOptions = { access, clock, gate: {
    async check({ trigger }) {
      return { triggerId: trigger.triggerId, checkedAt: time, shouldWake: true, summary: "OK" };
    },
  } };
  return { options: { port: 0, auth, llm, triggers }, timers, calls: () => calls, advance(ms: number) { time = ms; } };
}

function api(url: string, authorization = "Bearer runtime-token") {
  async function request<T = TriggerRecord>(path: string, body?: unknown) {
    const response = await fetch(url + "/v1/triggers" + path, {
      method: body ? "POST" : "GET", body: JSON.stringify(body),
      headers: { Origin: url, Authorization: authorization, "Content-Type": "application/json",
        "Idempotency-Key": randomUUID() },
    });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result as T;
  }
  async function latest(trigger: TriggerRecord) {
    const { runs } = await request<{ runs: TriggerRunView[] }>("/" + trigger.triggerId + "/runs");
    assert.equal(runs[0]?.ingressStatus, "done", JSON.stringify(runs));
    return runs[0]!.outcome;
  }
  return { request, latest };
}

function enqueue(store: HoltStateStore, trigger: TriggerRecord) {
  const { triggers } = store;
  assert.ok(triggers.materialize(trigger, [60000], 120000, 60000));
  const claim = triggers.claimNext(trigger.policy.scope.spaceId, 60000, 100)!;
  const message = new ScheduledWakeAdapter().adapt({ source: "scheduled_wake", payload: {
    wakeId: claim.wakeId, triggerId: trigger.triggerId, suggestedGoal: "Inspect", eventSummary: "OK", createdAt: 60000,
  } });
  assert.ok(triggers.settle(claim, { kind: "enqueue", input: {
    ...deriveIngressRoutingMeta(message), category: message.category, createdAt: 60000,
    payload: JSON.parse(JSON.stringify(message)),
  } }, 60000));
  return triggers.getRunByWakeId(claim.wakeId)!.inboxSeq!;
}

test("wake filter isolates pending, claim and crash recovery by space and linked run", () =>
  fixture(async ({ store, url, headers }) => {
    const { db } = store;
    const filtered = (scheduledWakeSpaceId: string) => new SqliteIngressInboxStore(db, { scheduledWakeSpaceId });
    for (const id of ["", "  ", "a\0b", "\ud800"]) assert.throws(() => filtered(id), RangeError);
    assert.throws(() => new SqliteIngressInboxStore(db, { webOnly: true, scheduledWakeSpaceId: "s" }), RangeError);
    const all = new SqliteIngressInboxStore(db);
    const local = filtered("s"), remote = filtered("other");
    for (const category of ["prompt", "command", "scheduled_wake"] as const)
      all.enqueue({ category, sourceEventId: category, laneKey: category, priority: "normal", createdAt: 100,
        payload: category === "prompt" ? { source: "web_prompt", envelope: { channel: "web_client" } } : { source: category } });
    const trigger = await api(url, headers.Authorization).request("", config);
    const other = { ...trigger, triggerId: "other", policy: { ...trigger.policy,
      scope: { ...trigger.policy.scope, spaceId: "other", conversationKey: "trigger:other" } } };
    db.exec("BEGIN");
    store.triggers.createInTx(other);
    db.exec("COMMIT");
    const foreign = enqueue(store, other);
    all.enqueue({ category: "scheduled_wake", sourceEventId: "fake", priority: "normal", createdAt: 100,
      laneKey: "schedule:" + encodeURIComponent(trigger.triggerId), payload: { source: "scheduled_wake" } });
    const own = enqueue(store, trigger);
    assert.deepEqual(local.listPending().map(r => r.inboxSeq), [own]);
    assert.equal(local.claimNext({ nowMs: 60000 })?.inboxSeq, own);
    assert.equal(local.claimNext({ nowMs: 60000 }), undefined);
    assert.equal(remote.claimNext({ nowMs: 60000 })?.inboxSeq, foreign);
    assert.equal(local.recoverProcessing(60001).requeued, 1);
    assert.equal(all.getBySeq(foreign)?.status, "processing");
    assert.equal(remote.recoverProcessing(60001).requeued, 1);
    assert.equal(local.claimNext({ nowMs: 60002 })?.inboxSeq, own);
    assert.deepEqual(all.listPending().map(r => r.inboxSeq), [1, 2, 3, foreign, own - 1]);
    // Keep the local run association but redirect its payload and lane to a foreign trigger.
    db.prepare("UPDATE ingress_inbox SET lane_key='schedule:other', " +
      "payload_json=json_set(payload_json,'$.wake.triggerId','other') WHERE inbox_seq=?").run(own);
    const { wakeConsumer } = createTriggerRuntime(store, setup().options.triggers);
    try {
      await wakeConsumer.start();
      await wakeConsumer.drain();
      assert.equal(all.getBySeq(own)?.status, "failed");
      assert.equal(all.getBySeq(foreign)?.status, "pending");
      assert.equal(db.prepare("SELECT 1 FROM routing_events").get(), undefined);
    } finally { await wakeConsumer.stop(); }
  }, { triggerAccess: access, now: () => 100 }));

test("HTTP triggers route reports and independent inspections, suppressing active duplicates", () =>
  fixture(async ({ store }) => {
    const f = setup();
    const runtime = await createControlPlaneRuntime({ store, ...f.options });
    try {
      const { request, latest } = api(runtime.url);
      const report = await request("", { ...config, policy: { mode: "report" } });
      f.advance(60000);
      await runtime.scheduler!.tick();
      assert.deepEqual(await latest(report), { kind: "wake_report", summary: "OK" });
      assert.equal(store.db.prepare("SELECT 1 FROM task_ledger").get(), undefined);
      const inspection = await request("", config);
      f.advance(120000);
      await runtime.scheduler!.tick();
      const outcome = await latest(inspection);
      assert.ok(outcome?.kind === "delivered");
      const bridge = new SqliteCardRoutingTxBridge({ db: store.db });
      const active = () => bridge.listActiveByTrigger(inspection.policy.scope, inspection.triggerId);
      assert.deepEqual(active().map(c => [c.kind, c.cardId]), [["inspection", outcome.cardId]]);
      f.advance(180000);
      await runtime.scheduler!.tick();
      assert.deepEqual(await latest(inspection), { kind: "wake_report",
        summary: "duplicate_suppressed: active inspection already running" });
      assert.equal(active().length, 1);
      assert.equal(store.db.prepare("SELECT count(*) AS n FROM card_inbox").get()!.n, 1);
      assert.equal(f.calls(), 0);
    } finally { await runtime.close(); }
    assert.equal(f.timers.size, 0);
  }));

for (const action of ["pause", "update", "revoke", "remove gate", "deny write", "deny inspection"]) {
  test("queued inspection rejected after " + action, () => fixture(async ({ store, url, headers }) => {
    const { request } = api(url, headers.Authorization);
    const trigger = await request("", config);
    const seq = enqueue(store, trigger);
    if (action === "pause" || action === "update")
      await request("/" + trigger.triggerId + "/" + action, { expectedRevision: 1,
        ...(action === "update" && { ...config, suggestedGoal: "Changed" }) });
    const f = setup();
    f.advance(60001);
    let inTx = false;
    if (action === "revoke") f.options.triggers.authorizeWake = () => { inTx = store.db.isTransaction; return false; };
    f.options.triggers.access = { ...access, hasGate: () => action !== "remove gate",
      authorize(actor, op, gate) {
        if (op === "read") return true;
        assert.deepEqual(actor, { actorId: "user", principalId: "user", scopes: [] });
        assert.equal(gate, "check");
        inTx = store.db.isTransaction;
        return action !== "deny write";
      },
      canCreateInspectionCard() { inTx = store.db.isTransaction; return action !== "deny inspection"; },
    };
    const runtime = await createControlPlaneRuntime({ store, ...f.options });
    try {
      assert.deepEqual(await api(runtime.url).latest(trigger), { kind: "rejected",
        code: action === "pause" ? "trigger_disabled" : "unauthorized" });
      if (action === "revoke" || action.startsWith("deny")) assert.ok(inTx);
      assert.equal(new SqliteIngressInboxStore(store.db).getBySeq(seq)?.status, "done");
      assert.equal(store.db.prepare("SELECT 1 FROM task_ledger").get(), undefined);
    } finally { await runtime.close(); }
  }, { triggerAccess: access, now: () => 100 }));
}

test("scheduler startup failure releases lock, close waits for gate and cancels timers", () =>
  fixture(async ({ store, file }) => {
    const f = setup();
    const { triggers } = f.options;
    await assert.rejects(createControlPlaneRuntime({ store, ...f.options, triggers: { ...triggers,
      clock: { now: () => 100, setTimeout() { throw new Error("timer failure"); } } } }), /timer failure/);
    assert.ok(store.db.isOpen);
    let started = false, settled = false;
    triggers.gate = { async check(_, signal) {
      started = true;
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      await new Promise<void>(resolve => setImmediate(resolve));
      settled = true;
      throw new Error("aborted");
    } };
    const runtime = await createControlPlaneRuntime({ dbFile: file, ...f.options });
    try {
      await api(runtime.url).request("", config);
      f.advance(60000);
      await runtime.scheduler!.tick();
      assert.ok(started);
      const closing = runtime.close();
      assert.equal(runtime.close(), closing);
      await closing;
      assert.ok(settled);
      assert.equal(runtime.store.db.isOpen, false);
      assert.equal(runtime.scheduler!.getState(), "stopped");
      await runtime.scheduler!.tick();
      assert.equal(f.timers.size, 0);
      assert.equal(store.db.prepare("SELECT 1 FROM ingress_inbox").get(), undefined);
    } finally { await runtime.close(); }
    const next = await createControlPlaneRuntime({ store, ...f.options, triggers: undefined });
    assert.equal(next.scheduler, undefined);
    await next.close();
    assert.ok(store.db.isOpen);
  }));

test("first wake claim fault rejects startup, closes owned store and releases lock before scheduling", () =>
  fixture(async ({ file }) => {
    const f = setup(), fault = new Error("wake claim failed");
    const { claimNext } = SqliteIngressInboxStore.prototype, { close } = HoltStateStore.prototype;
    let owned: HoltStateStore | undefined, scheduled = false;
    f.options.triggers.clock = { now: () => 100, setTimeout() { scheduled = true; return () => {}; } };
    try {
      SqliteIngressInboxStore.prototype.claimNext = function (options) {
        if (options.nowMs === 100) throw fault;
        return claimNext.call(this, options);
      };
      HoltStateStore.prototype.close = function () { owned = this; close.call(this); };
      await assert.rejects(createControlPlaneRuntime({ dbFile: file, ...f.options }), error => error === fault);
    } finally {
      SqliteIngressInboxStore.prototype.claimNext = claimNext;
      HoltStateStore.prototype.close = close;
    }
    assert.equal(scheduled, false);
    assert.equal(owned?.db.isOpen, false);
    const next = await createControlPlaneRuntime({ dbFile: file, ...setup().options });
    await next.close();
  }));

test("notifyPending ignores idle, stopping and stopped consumers", () => fixture(async ({ store }) => {
  let reads = 0;
  const { wakeConsumer } = createTriggerRuntime(store, { access, clock: {
    now: () => ++reads, setTimeout: () => () => {},
  } });
  wakeConsumer.notifyPending();
  await Promise.resolve();
  assert.equal(reads, 0);
  await wakeConsumer.start();
  const before = reads;
  const stopping = wakeConsumer.stop();
  assert.equal(wakeConsumer.getState(), "stopping");
  wakeConsumer.notifyPending();
  await stopping;
  wakeConsumer.notifyPending();
  await Promise.resolve();
  assert.equal(wakeConsumer.getState(), "stopped");
  assert.equal(reads, before);
}));
