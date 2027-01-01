import assert from "node:assert/strict";
import test from "node:test";
import type { ControlPlaneError, TriggerRecord, TriggerRunView } from "@holt/contracts";
import { fixture } from "./fixture.js";
import type { TriggerAccess } from "./ports.js";

const config = { cron: "* * * * *", scriptGateCommand: "check", enabled: true,
  suggestedGoal: "检查", policy: { mode: "report" }, misfire: "fire_once" };
const { cron, ...base } = config;
const once = { ...base, runAt: 500 };
const access: TriggerAccess = { spaceId: "s", hasGate: id => id === "check", authorize: () => true };
const options = { triggerAccess: access, now: () => 100 };
type Page = { triggers: TriggerRecord[]; nextAfter: string | null };
type Runs = { runs: TriggerRunView[]; nextBefore: number | null };

function api({ url, headers }: { url: string; headers: Record<string, string> }) {
  let index = 0;
  async function request<T = TriggerRecord>(path: string, body?: unknown, key = "key-" + ++index,
    status = 200, code?: string) {
    const response = await fetch(url + "/v1/triggers" + path, {
      method: body === undefined ? "GET" : "POST", headers: { ...headers, "Idempotency-Key": key },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    if (code) assert.equal((result as ControlPlaneError).error.code, code);
    return result as T;
  }
  return request;
}

test("all seven endpoints require trigger access", () => fixture(async ctx => {
  const request = api(ctx);
  for (const path of ["", "/id", "/id/runs"]) await request(path, undefined, undefined, 503, "UNAVAILABLE");
  for (const path of ["", "/id/update", "/id/pause", "/id/resume"])
    await request(path, {}, undefined, 503, "UNAVAILABLE");
}));

test("server-owned identity, detail, list cursors and schedule defaults", () => fixture(async ctx => {
  const request = api(ctx);
  const a = await request("", config);
  assert.match(a.triggerId, /^trg-[0-9a-f-]{36}$/);
  assert.deepEqual(a.policy.scope, { spaceId: "s", principalId: "user", channel: "cli",
    conversationKey: "trigger:" + a.triggerId });
  assert.deepEqual([a.revision, a.nextFireAt, a.catchUpLimit], [1, 60000, 1]);
  assert.deepEqual(await request("/" + a.triggerId), a);
  const b = await request("", { ...once, enabled: false, misfire: "catch_up" });
  assert.deepEqual([b.nextFireAt, b.catchUpLimit], [null, 3]);
  const [first, last] = [a,b].sort((x,y) => x.triggerId < y.triggerId ? -1 : 1);
  assert.deepEqual(await request<Page>("?limit=1"), { triggers: [first], nextAfter: first!.triggerId });
  assert.deepEqual(await request<Page>("?limit=1&after=" + first!.triggerId), { triggers: [last], nextAfter: null });
  for (const query of ["?limit=0", "?limit=101", "?limit=1&limit=2", "?after=%00", "?owner=x",
    "/" + a.triggerId + "/runs?before=-1"]) await request(query, undefined, undefined, 400, "INVALID_REQUEST");
}, options));

test("runs use descending exclusive cursor and project persisted routing receipts", () => fixture(async ctx => {
  const request = api(ctx);
  const trigger = await request("", config);
  const { triggers, cardRouting } = ctx.store;
  const times = [60000, 120000, 180000, 240000];
  assert.ok(triggers.materialize(trigger, times, 300000, 240000));
  const outcomes = [
    { kind: "wake_report", summary: "ok", triggerId: trigger.triggerId },
    { kind: "rejected", code: "denied", message: "private" },
    { kind: "delivered", delivery: { cardId: "A", originSeq: 3, messageRevision: 1 }, cardNo: "1", via: "inspection" },
  ] as const;
  for (const result of outcomes) {
    const claim = triggers.claimNext("s", 240000, 100)!;
    const { wakeId } = claim;
    assert.ok(triggers.settle(claim, { kind: "enqueue", input: {
      sourceEventId: "wake:" + wakeId, laneKey: "schedule:a", priority: "normal",
      category: "scheduled_wake", payload: { wake: { wakeId } }, createdAt: 240000,
    } }, 240001));
    const seq = triggers.getRunByWakeId(wakeId)!.inboxSeq!;
    cardRouting.appendResult(seq, trigger.policy.scope, result, 240002);
  }
  const path = "/" + trigger.triggerId + "/runs?limit=2";
  const page = await request<Runs>(path);
  assert.equal(page.nextBefore, 180000);
  const end = await request<Runs>(path + "&before=" + page.nextBefore);
  assert.equal(end.nextBefore, null);
  const runs = [...page.runs, ...end.runs];
  assert.deepEqual(runs.map(r => r.scheduledAt), times.reverse());
  assert.deepEqual(runs.map(r => r.ingressStatus), [null, "pending", "pending", "pending"]);
  assert.deepEqual(runs.map(r => r.outcome), [null, { kind: "delivered", cardId: "A" },
    { kind: "rejected", code: "denied" }, { kind: "wake_report", summary: "ok" }]);
}, options));

test("CAS on every action, stale and expired replays, changed payload conflict", async () => {
  let now = 100;
  await fixture(async ctx => {
    const request = api(ctx);
    const original = await request("", once, "create");
    const path = "/" + original.triggerId;
    let revision = 1;
    for (const action of ["update", "pause", "resume"]) {
      const url = path + "/" + action;
      const body = action === "update" ? { ...once, runAt: 600 } : {};
      const conflict = await request<ControlPlaneError>(url, { ...body, expectedRevision: 99 },
        undefined, 409, "VERSION_CONFLICT");
      assert.equal(conflict.error.currentRevision, revision);
      const input = { ...body, expectedRevision: revision };
      const result = await request(url, input, action);
      assert.equal(result.revision, ++revision);
      assert.equal(result.enabled, action !== "pause");
      assert.equal(result.nextFireAt, action === "pause" ? null : 600);
      assert.deepEqual(await request(url, input, action), result);
    }
    now = 600;
    assert.deepEqual(await request("", once, "create"), original);
    assert.equal((await request(path + "/resume", { expectedRevision: 3 }, "resume")).revision, 4);
    await request("", { ...once, runAt: 700 }, "create", 409, "IDEMPOTENCY_CONFLICT");
    await request(path + "/pause", { expectedRevision: 4 });
    await request(path + "/resume", { expectedRevision: 5 }, undefined, 400, "INVALID_REQUEST");
  }, { ...options, now: () => now });
});

test("gate and inspection permissions, revocation, principal and space isolation", async () => {
  let principalId = "user", allowed = true, inspection = true;
  const acl = { ...access, authorize: () => allowed, canCreateInspectionCard: () => inspection };
  await fixture(async ctx => {
    const request = api(ctx);
    const body = { ...config, policy: { mode: "inspection", suppressActiveDuplicate: false } };
    const record = await request("", body, "create");
    const path = "/" + record.triggerId;
    const pause = { expectedRevision: 1 };
    await request(path + "/pause", pause, "pause");
    inspection = false;
    await request("", body, undefined, 403, "FORBIDDEN");
    await request("", body, "create", 403, "FORBIDDEN");
    inspection = true;
    allowed = false;
    await request("", config, undefined, 403, "FORBIDDEN");
    await request(path, undefined, undefined, 403, "FORBIDDEN");
    await request(path + "/pause", pause, "pause", 403, "FORBIDDEN");
    allowed = true;
    for (const other of ["principal", "space"]) {
      principalId = other === "principal" ? "another" : "user";
      acl.spaceId = other === "space" ? "other" : "s";
      assert.deepEqual((await request<Page>("")).triggers, []);
      await request(path, undefined, undefined, 404, "NOT_FOUND");
      await request(path + "/runs", undefined, undefined, 404, "NOT_FOUND");
      await request(path + "/resume", { expectedRevision: 2 }, undefined, 404, "NOT_FOUND");
      await request("", body, "create", 404, "NOT_FOUND");
    }
  }, { ...options, triggerAccess: acl, auth: () => ({ actorId: "actor", principalId, scopes: [] }) });
});

test("strict fields, policy, schedule and gate validation including disabled writes", () => fixture(async ctx => {
  const request = api(ctx);
  for (const key of ["scope","owner","principalId","spaceId","wakeId","revision","nextFireAt","__proto__","constructor"])
    await request("", { ...config, [key]: {} }, undefined, 400, "INVALID_REQUEST");
  for (const bad of [
    { policy: { mode: "inspection" } }, { policy: { mode: "report", scope: {} } },
    { policy: { mode: "report", ["__proto__"]: {} } }, { policy: { mode: "report", suppressActiveDuplicate: false } },
    { misfire: "bad" }, { catchUpLimit: 2 }, { misfire: "catch_up", catchUpLimit: 0 },
    { misfire: "catch_up", catchUpLimit: 11 }, { misfire: "catch_up", catchUpLimit: 1.1 },
    { scriptGateCommand: "missing" }, { enabled: 1 }, { suggestedGoal: " " }, { suggestedGoal: "a\nb" },
    { suggestedGoal: "x".repeat(1025) }, { cron: "bad", enabled: false }, { cron: "bad" }, { runAt: 500 },
  ]) await request("", { ...config, ...bad }, undefined, 400, "INVALID_REQUEST");
  for (const runAt of [undefined, null, 100, -1, 500.5, 8640000000000001])
    await request("", { ...base, enabled: false, runAt }, undefined, 400, "INVALID_REQUEST");
}, options));

test("gate is immutable and revoked read access blocks historical runs", async () => {
  let readable = true;
  const triggerAccess: TriggerAccess = { ...access, hasGate: () => true,
    authorize: (_, op, gate) => op === "write" || gate !== "check" || readable };
  await fixture(async ctx => {
    const request = api(ctx);
    const created = await request("", config);
    const path = "/" + created.triggerId;
    assert.ok(ctx.store.triggers.materialize(created, [60000], 120000, 60000));
    await request(path + "/update", { ...once, scriptGateCommand: "replacement", expectedRevision: 1 },
      undefined, 400, "INVALID_REQUEST");
    assert.equal((await request(path)).scriptGateCommand, "check");
    assert.equal((await request<Runs>(path + "/runs")).runs.length, 1);
    readable = false;
    await request(path + "/runs", undefined, undefined, 403, "FORBIDDEN");
  }, { ...options, triggerAccess });
});

test("write-only callers can perform and replay every action until write access is revoked", async () => {
  let writable = true;
  const triggerAccess: TriggerAccess = { ...access,
    authorize: (_, op, gate) => writable && op === "write" && gate === "check" };
  await fixture(async ctx => {
    const request = api(ctx);
    const created = await request("", config, "create");
    const path = "/" + created.triggerId;
    const update = { ...once, expectedRevision: 1 };
    const updated = await request(path + "/update", update, "update");
    assert.equal(updated.runAt, 500);
    assert.equal(updated.cron, undefined);
    for (const [action, expectedRevision] of [["pause", 2], ["resume", 3]] as const) {
      const url = path + "/" + action;
      const result = await request(url, { expectedRevision }, action);
      assert.deepEqual(await request(url, { expectedRevision }, action), result);
    }
    assert.deepEqual(await request("", config, "create"), created);
    assert.deepEqual(await request(path + "/update", update, "update"), updated);
    writable = false;
    await request("", config, "create", 403, "FORBIDDEN");
    await request(path + "/update", update, "update", 403, "FORBIDDEN");
  }, { ...options, triggerAccess });
});

test("inspection requires explicit permission, revisions and methods are strict", () => fixture(async ctx => {
  const request = api(ctx);
  const body = { ...config, policy: { mode: "inspection", suppressActiveDuplicate: false } };
  await request("", body, undefined, 403, "FORBIDDEN");
  const path = "/" + (await request("", config)).triggerId;
  await request(path + "/update", { ...body, expectedRevision: 1 }, undefined, 403, "FORBIDDEN");
  for (const action of ["update", "pause", "resume"]) {
    await request(path + "/" + action, undefined, undefined, 405, "INVALID_REQUEST");
    for (const expectedRevision of [undefined, 0, -1, 1.5, "1", Number.MAX_SAFE_INTEGER + 1])
      await request(path + "/" + action, { ...(action === "update" ? config : {}), expectedRevision },
        undefined, 400, "INVALID_REQUEST");
  }
  await request(path + "/runs", {}, undefined, 405, "INVALID_REQUEST");
  await request("?scope=other", config, undefined, 400, "INVALID_REQUEST");
  for (const action of ["enable", "disable"])
    await request(path + "/" + action, { expectedRevision: 2 }, undefined, 404, "NOT_FOUND");
}, options));

test("runs validate pagination before lookup and default to 50", () => fixture(async ctx => {
  const request = api(ctx);
  for (const query of ["before=-1", "limit=101", "limit=0"])
    await request("/missing/runs?" + query, undefined, undefined, 400, "INVALID_REQUEST");
  const trigger = await request("", config);
  const path = "/" + trigger.triggerId + "/runs";
  const times = Array.from({ length: 51 }, (_, i) => (i + 1) * 60000);
  assert.ok(ctx.store.triggers.materialize(trigger, times, 52 * 60000, 51 * 60000));
  const page = await request<Runs>(path);
  assert.equal(page.runs.length, 50);
  assert.equal(page.nextBefore, 120000);
  assert.equal((await request<Runs>(path + "?limit=100")).runs.length, 51);
  await request(path + "?limit=101", undefined, undefined, 400, "INVALID_REQUEST");
}, options));

test("trigger clock does not affect chat acceptance", () => fixture(async ({ client }) => {
  const start = Date.now();
  const { acceptedAt } = await client.chat({ conversationKey: "room", text: "hello" });
  assert.ok(acceptedAt >= start && acceptedAt <= Date.now());
}, options));
