import assert from "node:assert/strict";
import { test } from "node:test";
import { validateWakePolicy, type IngressClaim, type RoutingTx, type WakePolicy } from "@holt/contracts";
import { ScheduledWakeCategoryHandler } from "./scheduled-wake-handler.js";
import { fixture, scope, wake } from "./routing-test-fixture.js";

const claim: IngressClaim = { inboxSeq: 1, attempts: 1, sourceEventId: "wake:wake", category: "scheduled_wake", payload: {} };
const inspection = { mode: "inspection", scope, suppressActiveDuplicate: true } as const;
const report = { mode: "report", scope } as const;

test("policy validation rejects getters, proxies, extra fields and missing booleans without traps", () => {
  let calls = 0;
  const trap = (): never => { calls++; throw new Error(); };
  for (const input of [new Proxy(report, { ownKeys: trap }), { ...report, scope: new Proxy(scope, { get: trap }) },
    { ...report, get mode() { return trap(); } }, { ...report, suppressActiveDuplicate: true },
    { ...inspection, extra: 1 }, { mode: "inspection", scope }, { ...inspection, suppressActiveDuplicate: 1 }]) {
    assert.equal(validateWakePolicy(input).ok, false);
  }
  assert.equal(calls, 0);
  assert.equal(validateWakePolicy(report).ok, true);
  assert.equal(validateWakePolicy(inspection).ok, true);
});

test("policy is read at commit and reports require no catalog, anchor or delivery port", async () => {
  let policy: WakePolicy | undefined = report;
  const handler = new ScheduledWakeCategoryHandler({ policyPort: { getEnabledPolicy: () => policy } });
  const input = wake();
  input.wake.eventSummary = "  summary  ";
  const prepared = await handler.handle(input);
  input.wake.eventSummary = "changed";
  const tx = new Proxy({ scope } as RoutingTx, { get(target, key) {
    assert.equal(key, "scope");
    return target.scope;
  } });
  policy = undefined;
  assert.deepEqual(prepared(tx, claim, 0), { kind: "rejected", code: "trigger_disabled",
    message: "Scheduled wake trigger is disabled or unknown." });
  policy = { ...report, scope: { ...scope, principalId: "other" } };
  assert.deepEqual(prepared(tx, claim, 1), { kind: "rejected", code: "unauthorized", message: "Wake scope mismatch." });
  policy = report;
  assert.deepEqual(prepared(tx, claim, 1), { kind: "wake_report", triggerId: "nightly", summary: "summary" });
  policy = { ...report, scope: { ...scope, spaceId: "" } };
  assert.throws(() => prepared(tx, claim, 1));
  assert.throws(() => prepared(tx, claim, -1));
  assert.throws(() => prepared(tx, { ...claim, category: "command" }, 1));
});

test("wake snapshots reject hostile messages and configuration without invoking accessors", async () => {
  let touched = 0;
  const trap = (): never => { touched++; throw new Error(); };
  const policyPort = { getEnabledPolicy: () => inspection };
  assert.throws(() => new ScheduledWakeCategoryHandler({ get policyPort() { return trap(); } }));
  const handler = new ScheduledWakeCategoryHandler({ policyPort });
  for (const value of [new Proxy(wake(), { get: trap }), { ...wake(), get wake() { return trap(); } },
    ...["wakeId", "triggerId", "eventSummary"].map(key => ({ ...wake(), wake: { ...wake().wake, [key]: "x\0" } }))]) {
    await assert.rejects(handler.handle(value));
  }
  assert.equal(touched, 0);
});

test("distinct triggers sharing their first 16 characters do not suppress each other and never enumerate interactive cards", async t => {
  const f = fixture(t);
  const title = "🛰".repeat(16);
  f.bridge.createCardWithPaths(scope, { cardId: "a", cardNo: "T-42", title, brief: "interactive" });
  f.bridge.createCardWithPaths(scope, { cardId: "b", cardNo: "T-43", title: "other", brief: "other", kind: "inspection", triggerId: "other-trigger" });
  const c = f.consumer();
  await c.start();
  for (const [id, suffix] of [["one", "-alpha"], ["two", "-alpha"], ["three", "-beta"]] as const) {
    const input = wake(id);
    input.wake.triggerId = title + suffix;
    input.wake.eventSummary = "🌏".repeat(34);
    await c.enqueue(input);
  }
  await c.drain();
  assert.deepEqual(f.errors, []);
  const inspections = f.bridge.listActive(scope).filter(c => c.kind === "inspection" && c.title === title);
  assert.equal(inspections.length, 2);
  assert.ok(inspections.every(c => c.brief === "🌏".repeat(32)));
  assert.equal(f.db.prepare("SELECT * FROM card_inbox").all().length, 2);
  const events = f.cardRouting.listByScopeAfter(scope, 0).map(e => e.payload);
  const suppressed = events.find(e => "kind" in e && e.kind === "wake_report");
  assert.deepEqual(suppressed ? { ...suppressed } : undefined, {
    kind: "wake_report", triggerId: title + "-alpha",
    summary: "duplicate_suppressed: active inspection already running",
  });
  assert.equal(f.calls.llm, 0);
});

test("suppressActiveDuplicate requires inspectionCards and never calls catalog.listActive", async t => {
  const f = fixture(t);
  const card = { ...f.seed(), kind: "inspection" as const };
  const forbidden = (): never => assert.fail("unexpected interactive catalog scan");
  const catalogStub = {
    getVisible: f.bridge.getVisible.bind(f.bridge),
    listActive: forbidden,
    listRecentHistory: forbidden,
  };
  const missingPort = new ScheduledWakeCategoryHandler({ policyPort: { getEnabledPolicy: () => inspection } });
  const preparedMissing = await missingPort.handle(wake());
  assert.throws(() => preparedMissing({ scope, catalog: catalogStub } as unknown as RoutingTx, claim, 1),
    { code: "INVALID_CONFIG" });

  let candidates = [card];
  const handler = new ScheduledWakeCategoryHandler({ policyPort: { getEnabledPolicy: () => inspection },
    allocateCardId: () => "a", inspectionCards: { listActiveByTrigger(s, id) {
      assert.equal(s, scope);
      assert.equal(id, "nightly");
      return candidates;
    } } });
  const prepared = await handler.handle(wake());
  const tx = { scope, catalog: catalogStub } as unknown as RoutingTx;
  assert.deepEqual(prepared(tx, claim, 1), { kind: "wake_report", triggerId: "nightly",
    summary: "duplicate_suppressed: active inspection already running" });
  candidates = [{ ...card, state: "archived" }, { ...card, mergedInto: "b" }];
  assert.throws(() => prepared(tx, claim, 1), /allocated card ID/);
});
