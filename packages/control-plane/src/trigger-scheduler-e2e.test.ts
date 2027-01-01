import assert from "node:assert/strict";
import { createHook } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { initDataDir } from "@holt/bootstrap";
import type { ControlPlaneError, TriggerClaim, TriggerRecord, TriggerRunView } from "@holt/contracts";
import { ScheduledWakeAdapter } from "@holt/ingress-adapter";
import { deriveIngressRoutingMeta } from "@holt/router";
import { HoltStateStore, SqliteCardRoutingTxBridge, SqliteIngressInboxStore } from "@holt/state-store";
import { createRegistryScriptGate, systemSchedulerClock, type ScriptGatePort } from "@holt/trigger-scheduler";
import { ControlPlaneV1HttpClient } from "@holt/web-mvp/dist/api-client.js";
import { createControlPlaneRuntime, localBearer, type RuntimeTriggerOptions } from "./index.js";
import { createTriggerRuntime } from "./trigger-runtime.js";

const token = "scheduler-e2e";
const auth = localBearer(token, { actorId: "user", principalId: "user", scopes: ["workspace"] });
const access = { spaceId: "local", hasGate: (id: string) => id === "check",
  authorize: () => true, canCreateInspectionCard: () => true };
const web = { spaceId: "local", channel: "web_client", principalId: "user", conversationKey: "room" } as const;
const report = { mode: "report" };
const inspection = { mode: "inspection", suppressActiveDuplicate: true };
const config = { scriptGateCommand: "check", enabled: true, misfire: "fire_once", suggestedGoal: "Inspect" };
const recurring = { ...config, cron: "* * * * *", policy: inspection };
const output = 'console.log(JSON.stringify({shouldWake:true,summary:process.env.HOLT_WAKE_ID}))';

function gate(root: string, script = output) {
  return createRegistryScriptGate(new Map([["check", { file: process.execPath, cwd: root, args: ["-e", script] }]]));
}

function manualClock() {
  const timers = new Set<() => void>();
  return {
    time: 100, timers,
    now() { return this.time; },
    setTimeout(callback: () => void) {
      timers.add(callback);
      return () => { timers.delete(callback); };
    },
  };
}

async function until(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 8000;
  do {
    if (await check()) return;
    await delay(15);
  } while (Date.now() < deadline);
  assert.fail("Timed out waiting for " + check);
}

function api(url: string) {
  async function send(path: string, body: unknown, key: string) {
    const response = await fetch(url + "/v1/triggers" + path, {
      method: body === undefined ? "GET" : "POST", body: JSON.stringify(body),
      headers: { Origin: url, Authorization: "Bearer " + token, "Content-Type": "application/json",
        "Idempotency-Key": key },
    });
    return { status: response.status, result: await response.json(), key };
  }
  async function request<T = TriggerRecord>(path: string, body?: unknown, key: string = randomUUID(), status = 200) {
    const response = await send(path, body, key);
    const { result } = response;
    assert.equal(response.status, status, JSON.stringify(result));
    return result as T;
  }
  async function history({ triggerId }: TriggerRecord) {
    return (await request<{ runs: TriggerRunView[] }>("/" + triggerId + "/runs")).runs;
  }
  async function completed(trigger: TriggerRecord, count = 1) {
    let runs: TriggerRunView[] = [];
    await until(async () => {
      runs = await history(trigger);
      return runs.length >= count && runs[0]?.ingressStatus === "done";
    });
    assert.equal(runs.length, count);
    assert.equal(runs[0]!.status, "enqueued");
    return runs[0]!;
  }
  return { send, request, history, completed };
}

function environment(root: string) {
  const dbFile = initDataDir(root).paths.dbFile;
  const clock = manualClock();
  const triggers = { access, gate: gate(root), clock };
  const calls: string[] = [];
  const llm = {
    async routeByCardSummaries() { calls.push("route"); return { kind: "quick" } as const; },
    async *streamQuickReply() { calls.push("reply"); yield "hello"; },
    async summarizeReceipt() { calls.push("summary"); return "ok"; },
  };
  async function start(options: RuntimeTriggerOptions = triggers) {
    const clientApi = (url: string) => ({ ...api(url), client: new ControlPlaneV1HttpClient(url, token) });
    const runtime = await createControlPlaneRuntime({ dbFile, port: 0, auth, llm, triggers: options });
    try { return { ...runtime, ...clientApi(runtime.url) }; }
    catch (error) { await runtime.close(); throw error; }
  }
  async function create(body: unknown = recurring) {
    const app = await start();
    try { return await app.request("", body); }
    finally { await app.close(); }
  }
  return { root, dbFile, clock, triggers, calls, start, create };
}

type Environment = ReturnType<typeof environment>;
async function scenario(run: (env: Environment) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "holt-m7-"));
  try {
    const env = environment(root);
    await run(env);
    assert.equal(env.clock.timers.size, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function count(store: HoltStateStore, table: string) {
  return store.db.prepare("SELECT count(*) AS n FROM " + table).get()!.n;
}

function seedWebCard(store: HoltStateStore) {
  const bridge = new SqliteCardRoutingTxBridge({ db: store.db });
  return bridge.createCardWithPaths(web, { cardId: "web-A", cardNo: "T-A", title: "Web", brief: "Work" });
}

test("system clock, Node gate, HTTP pause/resume and quiescent close", () => scenario(async env => {
  const resources = () => {
    const active = process.getActiveResourcesInfo();
    return ["Timeout", "ChildProcess", "ProcessWrap", "TCPSERVERWRAP"]
      .map(name => active.filter(type => type.toLowerCase() === name.toLowerCase()).length);
  };
  const baseline = resources();
  // Include unref'ed consumer intervals created during startup, before any fetch timers.
  const startup = new Set<number>();
  let starting = true;
  const hook = createHook({
    init(id, type) { if (starting && type === "Timeout") startup.add(id); },
    destroy(id) { startup.delete(id); },
  });
  const timers = new Set<symbol>();
  const clock = {
    now: systemSchedulerClock.now,
    setTimeout(callback: () => void, ms: number) {
      const id = Symbol();
      timers.add(id);
      const cancel = systemSchedulerClock.setTimeout(() => { timers.delete(id); callback(); }, ms);
      return () => { timers.delete(id); cancel(); };
    },
  };
  const errors: unknown[] = [];
  const capture = (reason: unknown) => { errors.push(reason); };
  const blocked = blockingGate(env.root);
  let blocking = false;
  const port: ScriptGatePort = {
    check: (claim, signal) => (blocking ? blocked.gate : env.triggers.gate).check(claim, signal),
  };
  const observer = HoltStateStore.open(env.dbFile);
  try {
    process.on("unhandledRejection", capture);
    hook.enable();
    let pid: number;
    const app = await env.start({ access, gate: port, clock, tickIntervalMs: 50 });
    try {
      starting = false;
      assert.ok(startup.size > timers.size);
      assert.ok(timers.size > 0);
      const first = await app.request("", { ...config, policy: report, runAt: Date.now() + 500 });
      const run = await app.completed(first);
      assert.equal(run.scheduledAt, first.runAt);
      assert.ok(observer.triggers.getRunByWakeId(run.wakeId)!.createdAt >= first.runAt!);
      assert.deepEqual(run.outcome, { kind: "wake_report", summary: run.wakeId });
      assert.equal(count(observer, "task_ledger"), 0);
      const second = await app.request("", { ...config, policy: inspection, runAt: Date.now() + 500 });
      const delivered = await app.completed(second);
      assert.equal(delivered.scheduledAt, second.runAt);
      assert.ok(observer.triggers.getRunByWakeId(delivered.wakeId)!.createdAt >= second.runAt!);
      assert.ok(delivered.outcome?.kind === "delivered");
      const bridge = new SqliteCardRoutingTxBridge({ db: observer.db });
      assert.deepEqual(bridge.listActiveByTrigger(second.policy.scope, second.triggerId)
        .map(c => [c.kind, c.cardId]), [["inspection", delivered.outcome.cardId]]);
      assert.equal(count(observer, "task_cards"), 1);
      const next = await app.request("", { ...config, policy: report, runAt: Date.now() + 700 });
      const path = "/" + next.triggerId;
      const paused = await app.request(path + "/pause", { expectedRevision: 1 });
      assert.equal(paused.nextFireAt, null);
      await delay(Math.max(600, next.runAt! - Date.now() + 120));
      assert.deepEqual(await app.history(next), []);
      // An expired one-shot cannot resume. Re-arm it while still disabled.
      const revised = await app.request(path + "/update", { ...config, enabled: false, policy: report,
        runAt: Date.now() + 700, expectedRevision: paused.revision });
      const resumed = await app.request(path + "/resume", { expectedRevision: revised.revision });
      assert.equal((await app.completed(next)).triggerRevision, resumed.revision);
      blocking = true;
      await app.request("", { ...config, policy: report, runAt: Date.now() + 500 });
      pid = await blocked.started();
      process.kill(pid, 0);
      assert.equal(observer.triggers.getRunByWakeId(blocked.claim().wakeId)?.status, "running");
      assert.ok(timers.size >= 2);
    } finally { await app.close(); }
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.equal(app.store.db.isOpen, false);
    assert.equal(app.scheduler!.getState(), "stopped");
    const version = () => observer.db.prepare("PRAGMA data_version").get()!.data_version;
    const closed = version();
    await delay(300);
    assert.equal(version(), closed);
    assert.equal(count(observer, "trigger_runs"), 4);
    assert.equal(count(observer, "ingress_inbox"), 3);
    assert.deepEqual(resources(), baseline);
    assert.equal(startup.size, 0);
    assert.equal(timers.size, 0);
    assert.deepEqual(errors, []);
    assert.deepEqual(env.calls, []);
  } finally {
    hook.disable();
    process.off("unhandledRejection", capture);
    observer.close();
  }
}));

test("populated v8 survives two initializations and runs a new M7 wake", () => scenario(async env => {
  const store = HoltStateStore.open(env.dbFile);
  const { db } = store;
  try {
    // Remove the entire additive v9 migration before populating the v8 schema.
    db.exec(`DROP TABLE trigger_runs; DROP TABLE triggers;
      DELETE FROM schema_migrations WHERE version=9;
      UPDATE schema_migrations SET applied_at=1000+version;
      UPDATE control_stream_clock SET epoch=37;`);
    seedWebCard(store);
    const inbox = new SqliteIngressInboxStore(db);
    inbox.enqueue({ category: "prompt", priority: "normal", laneKey: "room", sourceEventId: "old",
      createdAt: 10, payload: { source: "web_prompt", envelope: { channel: "web_client" } } });
    const claim = inbox.claimNext({ nowMs: 11 })!;
    store.ingressCompletion.commitProcessed(claim, { kind: "quick", sessionId: "room",
      reply: { replyId: "old", channel: "web_client", conversationKey: "room", mode: "instant_reply",
        summary: "existing", createdAt: 12, artifactRefs: [], notifyLevel: "silent" } });
    db.prepare("INSERT INTO control_command_replays VALUES (?,?,?,?,?)")
      .run("user", "old-key", "a".repeat(64), '{"ok":true}', 12);
    const tables = () => db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all().map(row => String(row.name));
    const old = tables();
    assert.equal(old.length, 25);
    const snapshot = () => Object.fromEntries([...old, "sqlite_sequence"].map(table => [table,
      db.prepare("SELECT * FROM " + table + (table === "schema_migrations" ? " WHERE version<=8" : "")).all()]));
    const before = snapshot();
    for (const table of ["task_cards", "control_turn_results", "control_command_replays", "sqlite_sequence"])
      assert.ok(before[table]!.length);
    assert.equal(before.control_stream_clock![0]!.epoch, 37);
    assert.equal(before.schema_migrations!.length, 8);
    let migrations;
    for (let pass = 0; pass < 2; pass++) {
      assert.equal(initDataDir(env.root).tables.length, 27);
      assert.equal(tables().length, 27);
      assert.deepEqual(snapshot(), before);
      const rows = db.prepare("SELECT * FROM schema_migrations ORDER BY version").all();
      assert.deepEqual(rows.map(r => r.version), [1,2,3,4,5,6,7,8,9]);
      if (migrations) assert.deepEqual(rows, migrations);
      migrations = rows;
    }
  } finally { store.close(); }
  const app = await env.start();
  try {
    const record = await app.request("", recurring);
    env.clock.time = 60000;
    await app.scheduler!.tick();
    const run = await app.completed(record);
    assert.equal(run.outcome?.kind, "delivered");
    assert.equal(run.inboxSeq, 2);
    assert.equal(count(app.store, "task_cards"), 2);
  } finally { await app.close(); }
}));

async function settlement(env: Environment, claim: TriggerClaim) {
  const result = await env.triggers.gate.check(claim, new AbortController().signal);
  assert.ok(result.shouldWake);
  const message = new ScheduledWakeAdapter().adapt({ source: "scheduled_wake", payload: {
    wakeId: claim.wakeId, triggerId: claim.trigger.triggerId, suggestedGoal: claim.trigger.suggestedGoal,
    eventSummary: result.summary!, createdAt: env.clock.time,
  } });
  return { kind: "enqueue", input: { ...deriveIngressRoutingMeta(message), category: message.category,
    createdAt: env.clock.time, payload: JSON.parse(JSON.stringify(message)) } } as const;
}

test("two WAL workers race real scheduler ticks at the same fire time", () => scenario(async env => {
  await env.create();
  const barrier = new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT);
  const source = `
    const { workerData, parentPort } = require("node:worker_threads");
    const { HoltStateStore } = require("@holt/state-store");
    const flags = new Int32Array(workerData.barrier);
    async function race() {
      const { createTriggerRuntime } = await import(workerData.runtime);
      const store = HoltStateStore.open(workerData.file);
      try {
        let now = 100;
        const { scheduler } = createTriggerRuntime(store, {
          access: { spaceId: "local" },
          clock: { now: () => now, setTimeout: () => () => {} },
          gate: { async check({ trigger }) {
            Atomics.add(flags, workerData.index + 1, 1);
            return { triggerId: trigger.triggerId, checkedAt: now, shouldWake: true };
          } },
        });
        try {
          await scheduler.start();
          now = 60000;
          if (Atomics.add(flags, 0, 1) === 1) Atomics.notify(flags, 0);
          else if (Atomics.wait(flags, 0, 1, 5000) === "timed-out") throw Error("worker timeout");
          await scheduler.tick();
          // Drain the immediate gate and settlement microtasks before shutdown.
          await new Promise(resolve => setImmediate(resolve));
          if (scheduler.getState() !== "running") throw Error("scheduler fault");
          parentPort.postMessage(store.db.prepare("PRAGMA journal_mode").get().journal_mode);
        } finally { await scheduler.stop(); }
      } finally { store.close(); }
    }
    race().catch(error => { throw error; });
  `;
  const runtime = new URL("./trigger-runtime.js", import.meta.url).href;
  const workers: Worker[] = [];
  try {
    await Promise.all([0, 1].map(async index => {
      const worker = new Worker(source, { eval: true, workerData: { file: env.dbFile, barrier, runtime, index } });
      workers.push(worker);
      const [[mode], [code]] = await Promise.all([once(worker, "message"), once(worker, "exit")]);
      assert.equal(code, 0);
      assert.equal(mode, "wal");
    }));
    const counts = new Int32Array(barrier);
    assert.equal(Atomics.load(counts, 1) + Atomics.load(counts, 2), 1);
    const store = HoltStateStore.open(env.dbFile);
    try {
      assert.equal(count(store, "trigger_runs"), 1);
      assert.equal(count(store, "ingress_inbox"), 1);
      assert.equal(store.db.prepare("SELECT inbox_seq FROM trigger_runs WHERE status='enqueued'").get()?.inbox_seq, 1);
    } finally { store.close(); }
  } finally { await Promise.all(workers.map(worker => worker.terminate())); }
}));

function blockingGate(root: string) {
  const gatePort = gate(root, `
    const fs = require("node:fs");
    fs.writeFileSync("pid", String(process.pid));
    fs.renameSync("pid", "started");
    const timer = setInterval(() => {
      if (!fs.existsSync("release")) return;
      clearInterval(timer);
      ${output};
    }, 10);
  `);
  let claim: TriggerClaim;
  let result: ReturnType<ScriptGatePort["check"]>;
  const port: ScriptGatePort = {
    check(current, signal) {
      claim = current;
      result = gatePort.check(current, signal);
      return result;
    },
  };
  return {
    gate: port, claim: () => claim, result: () => result,
    async started() {
      const path = join(root, "started");
      await until(() => existsSync(path));
      const pid = Number(readFileSync(path, "utf8"));
      assert.ok(Number.isSafeInteger(pid) && pid > 0);
      return pid;
    },
    release: () => writeFileSync(join(root, "release"), ""),
  };
}

async function withScheduler(store: HoltStateStore, options: RuntimeTriggerOptions,
  run: (scheduler: ReturnType<typeof createTriggerRuntime>["scheduler"]) => Promise<void>) {
  const { scheduler } = createTriggerRuntime(store, options);
  try { await scheduler.start(); await run(scheduler); }
  finally { await scheduler.stop(); }
}

test("interrupted gate leaves a lease, restart reclaims and fences attempt one", () => scenario(async env => {
  await env.create();
  env.clock.time = 60000;
  const blocked = blockingGate(env.root);
  const first = HoltStateStore.open(env.dbFile);
  try {
    await withScheduler(first, { ...env.triggers, gate: blocked.gate }, async () => {
      await blocked.started();
      assert.equal(first.triggers.getRunByWakeId(blocked.claim().wakeId)?.status, "running");
    });
    await assert.rejects(blocked.result(), { name: "AbortError" });
  } finally { first.close(); }
  const original = blocked.claim();
  assert.equal(original.attempts, 1);
  const store = HoltStateStore.open(env.dbFile);
  try {
    const q = store.triggers;
    const run = () => q.getRunByWakeId(original.wakeId)!;
    const leased = () => assert.deepEqual([run().status, run().attempts], ["running", 1]);
    leased();
    rmSync(join(env.root, "started"));
    const retry = blockingGate(env.root);
    await withScheduler(store, { ...env.triggers, gate: retry.gate }, async scheduler => {
      env.clock.time = original.leaseUntil - 1;
      await scheduler.tick();
      leased();
      assert.equal(count(store, "ingress_inbox"), 0);
      env.clock.time = original.leaseUntil;
      await scheduler.tick();
      await retry.started();
      assert.deepEqual([run().status, run().attempts], ["running", 2]);
      assert.equal(q.settle(original, { kind: "suppressed" }, env.clock.time), false);
      retry.release();
      assert.equal((await retry.result()).shouldWake, true);
      await until(() => run().status === "enqueued");
      assert.equal(run().attempts, 2);
      assert.equal(q.settle(original, { kind: "suppressed" }, env.clock.time), false);
      assert.equal(count(store, "ingress_inbox"), 1);
    });
  } finally { store.close(); }
}));

async function queueBeforeRouting(env: Environment, fault = false) {
  const trigger = await env.create();
  env.clock.time = 60000;
  const store = HoltStateStore.open(env.dbFile);
  const { db, triggers: q } = store;
  try {
    assert.ok(q.materialize(trigger, [60000], 120000, 60000));
    const claim = q.claimNext("local", 60000, 30000)!;
    const value = await settlement(env, claim);
    if (fault) {
      const before = q.getRunByWakeId(claim.wakeId);
      db.exec(`CREATE TEMP TRIGGER fail_commit AFTER UPDATE ON trigger_runs
        WHEN NEW.status='enqueued' AND EXISTS(SELECT 1 FROM ingress_inbox WHERE inbox_seq=NEW.inbox_seq)
        BEGIN SELECT RAISE(ABORT,'injected settlement failure'); END`);
      assert.throws(() => q.settle(claim, value, 60000), /injected settlement failure/);
      assert.deepEqual(q.getRunByWakeId(claim.wakeId), before);
      assert.equal(count(store, "ingress_inbox"), 0);
      db.exec("DROP TRIGGER fail_commit");
    }
    assert.ok(q.settle(claim, value, 60000));
    const seq = q.getRunByWakeId(claim.wakeId)!.inboxSeq!;
    assert.equal(store.ingressInbox.getBySeq(seq)?.status, "pending");
    assert.equal(count(store, "routing_events"), 0);
    return { trigger, seq, wakeId: claim.wakeId };
  } finally { store.close(); }
}

test("rollback both writes, retry, then restart twice across the enqueue / M2 boundary", () => scenario(async env => {
  const { trigger, seq, wakeId } = await queueBeforeRouting(env, true);
  let original;
  for (let boot = 0; boot < 2; boot++) {
    const app = await env.start();
    try {
      const run = await app.completed(trigger);
      assert.deepEqual([run.wakeId, run.inboxSeq, run.attempts], [wakeId, seq, 1]);
      assert.equal(run.outcome?.kind, "delivered");
      if (original) assert.deepEqual(run, original);
      original = run;
      for (const name of ["trigger_runs", "ingress_inbox", "task_cards", "card_inbox", "routing_events"])
        assert.equal(count(app.store, name), 1, name);
    } finally { await app.close(); }
  }
}));

test("revocation after enqueue rejects inside M2 commit", () => scenario(async env => {
  const { trigger, seq } = await queueBeforeRouting(env);
  const store = HoltStateStore.open(env.dbFile);
  let inTransaction = false;
  try {
    const app = await createControlPlaneRuntime({ store, auth, port: 0, llm: {
      async *streamQuickReply() { assert.fail(); }, routeByCardSummaries: async () => assert.fail(),
      summarizeReceipt: async () => assert.fail(),
    }, triggers: { ...env.triggers, authorizeWake() { inTransaction = store.db.isTransaction; return false; } } });
    try {
      const run = await api(app.url).completed(trigger);
      assert.ok(inTransaction);
      assert.equal(run.inboxSeq, seq);
      assert.deepEqual(run.outcome, { kind: "rejected", code: "unauthorized" });
      assert.equal(count(store, "task_cards"), 0);
      assert.equal(count(store, "card_inbox"), 0);
    } finally { await app.close(); }
  } finally { store.close(); }
}));

for (const action of ["pause", "update"]) {
  test("HTTP " + action + " fences a running child and preserves replay and CAS", () => scenario(async env => {
    const blocked = blockingGate(env.root);
    const app = await env.start({ ...env.triggers, gate: blocked.gate });
    try {
      const trigger = await app.request("", recurring, "create");
      env.clock.time = 60000;
      await app.scheduler!.tick();
      await blocked.started();
      assert.equal((await app.history(trigger))[0]?.status, "running");
      const path = "/" + trigger.triggerId + "/" + action;
      const body = { expectedRevision: 1, ...(action === "update" && { ...recurring, suggestedGoal: "Changed" }) };
      const edits = await Promise.all(["edit-a", "edit-b"].map(key => app.send(path, body, key)));
      assert.deepEqual(edits.map(edit => edit.status).sort(), [200, 409]);
      const winner = edits.find(edit => edit.status === 200)!;
      const changed = winner.result as TriggerRecord;
      const conflict = edits.find(edit => edit.status === 409)!.result as ControlPlaneError;
      assert.equal(conflict.error.code, "VERSION_CONFLICT");
      assert.equal(conflict.error.currentRevision, 2);
      assert.equal(changed.revision, 2);
      assert.deepEqual(await app.request(path, body, winner.key), changed);
      assert.deepEqual(await app.request("", recurring, "create"), trigger);
      assert.equal(app.store.triggers.get(trigger.triggerId)?.revision, trigger.revision + 1);
      assert.equal(count(app.store, "triggers"), 1);
      assert.equal(count(app.store, "control_command_replays"), 2);
      blocked.release();
      assert.equal((await blocked.result()).shouldWake, true);
      // Only the next pump timer remains when the in-flight gate has returned.
      await until(() => env.clock.timers.size === 1);
      assert.equal(app.scheduler!.getState(), "running");
      const runs = await app.history(trigger);
      assert.deepEqual(runs.map(r => [r.status, r.inboxSeq]), [["cancelled", null]]);
      assert.equal(count(app.store, "ingress_inbox"), 0);
    } finally { await app.close(); }
  }));
}

test("mixed backlog isolates Web, command and unlinked wake; inspection dedup uses the whole ID", () =>
  scenario(async env => {
    const trigger = await env.create();
    let webSeq: number;
    let card: ReturnType<typeof seedWebCard>;
    const first = await env.start();
    try {
      const bridge = new SqliteCardRoutingTxBridge({ db: first.store.db });
      card = seedWebCard(first.store);
      await first.orchestrator.stop();
      const inbox = new SqliteIngressInboxStore(first.store.db);
      inbox.enqueue({ category: "command", sourceEventId: "external", laneKey: "external", priority: "normal",
        createdAt: 100, payload: { source: "command" } });
      inbox.enqueue({ category: "scheduled_wake", sourceEventId: "wake:forged", priority: "normal",
        laneKey: "schedule:" + trigger.triggerId, createdAt: 100,
        payload: { source: "scheduled_wake", wake: { wakeId: "forged", triggerId: trigger.triggerId } } });
      webSeq = (await first.client.chat({ text: "Hello", conversationKey: web.conversationKey })).inboxSeq;
      assert.equal(inbox.getBySeq(webSeq)?.status, "pending");
      assert.deepEqual(bridge.getVisible(web, card.cardId), card);
    } finally { await first.close(); }
    env.clock.time = 60000;
    const store = HoltStateStore.open(env.dbFile);
    try {
      await withScheduler(store, env.triggers, async () => {
        await until(() => count(store, "trigger_runs") === 1 && count(store, "ingress_inbox") === 4);
        assert.equal(new SqliteIngressInboxStore(store.db).listPending().length, 4);
      });
    } finally { store.close(); }
    const app = await env.start();
    try {
      const inbox = new SqliteIngressInboxStore(app.store.db);
      const cards = new SqliteCardRoutingTxBridge({ db: app.store.db });
      const active = (id: string) => cards.listActiveByTrigger(trigger.policy.scope, id);
      const run = await app.completed(trigger);
      assert.ok(run.outcome?.kind === "delivered");
      assert.deepEqual(active(trigger.triggerId).map(c => c.cardId), [run.outcome.cardId]);
      assert.deepEqual(active(trigger.triggerId.slice(0, -1)), []);
      assert.deepEqual(active(trigger.triggerId + "x"), []);
      await until(() => inbox.getBySeq(webSeq)?.status === "done");
      assert.equal(app.store.db.prepare("SELECT json_extract(result_json,'$.kind') AS kind FROM control_turn_results WHERE inbox_seq=?")
        .get(webSeq)?.kind, "quick");
      const calls = [...env.calls];
      assert.ok(calls.includes("reply"));
      env.clock.time = 120000;
      await app.scheduler!.tick();
      const repeat = await app.completed(trigger, 2);
      assert.deepEqual(repeat.outcome, { kind: "wake_report",
        summary: "duplicate_suppressed: active inspection already running" });
      assert.deepEqual(env.calls, calls);
      assert.equal(active(trigger.triggerId).length, 1);
      assert.equal(count(app.store, "card_inbox"), 1);
      assert.deepEqual(cards.getVisible(web, card.cardId), card);
      assert.deepEqual(inbox.listPending().map(r => r.sourceEventId), ["external", "wake:forged"]);
    } finally { await app.close(); }
  }));
