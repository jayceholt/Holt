import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setImmediate as flush, setTimeout as delay } from "node:timers/promises";
import type { ScheduledWake, TriggerClaim, TriggerRecord, TriggerSettlement, TriggerStorePort } from "@holt/contracts";
import {
  createRegistryScriptGate, ScriptGateError, TriggerScheduler, type SchedulerClock,
  type ScriptGatePort, type TriggerSchedulerOptions,
} from "./index.js";
class Clock implements SchedulerClock {
  time = 100;
  timers = new Map<() => void, number>();
  now = () => this.time;
  setTimeout(callback: () => void, ms: number) {
    this.timers.set(callback, this.time + ms);
    return () => this.timers.delete(callback);
  }
  async advance(ms: number) {
    this.time += ms;
    for (const [callback, at] of this.timers) {
      if (at <= this.time && this.timers.delete(callback)) callback();
    }
    await flush();
  }
}
function record(triggerId: string): TriggerRecord {
  return {
    triggerId, enabled: true, runAt: 90, nextFireAt: 90, misfire: "skip", catchUpLimit: 3,
    scriptGateCommand: "check", suggestedGoal: "report", revision: 1, createdAt: 0, updatedAt: 0,
    policy: { mode: "report", scope: {
      spaceId: "space", principalId: "owner", channel: "cli", conversationKey: "daily",
    } },
  };
}
function claim(trigger: TriggerRecord, leaseUntil = 0, attempts = 1): TriggerClaim {
  return { trigger, leaseUntil, attempts, scheduledAt: 90, wakeId: "tw-" + trigger.triggerId + "-90" };
}
function fixture(check: ScriptGatePort["check"], ids = ["a"]) {
  const clock = new Clock();
  const due = ids.map(record);
  const ready: TriggerClaim[] = [];
  const running = new Set<TriggerClaim>();
  const settlements: TriggerSettlement[] = [];
  const wakes: ScheduledWake[] = [];
  const errors: unknown[] = [];
  let notified = 0;
  const store: TriggerStorePort = {
    get: () => undefined, list: () => due, listRuns: () => [],
    getRunByWakeId: wakeId => ({ wakeId, triggerId: "a", scheduledAt: 90, triggerRevision: 1,
      status: "enqueued", attempts: 1, retryAt: 0, leaseUntil: null, inboxSeq: 1,
      errorCode: null, createdAt: 90, updatedAt: 100 }),
    getEnabledPolicy: () => undefined, createInTx: () => assert.fail(), replaceInTx: () => false,
    recoverExpired(_, now) {
      let count = 0;
      for (const run of running) if (run.leaseUntil <= now) {
        running.delete(run);
        ready.push(run);
        count++;
      }
      return count;
    },
    listDue: (_, now, limit) => due.filter(t => t.nextFireAt! <= now).slice(0, limit),
    materialize(trigger, times, next) {
      assert.equal(next, null);
      due.splice(due.indexOf(trigger), 1);
      for (const time of times) {
        assert.equal(time, 90);
        ready.push(claim(trigger, 0, 0));
      }
      return true;
    },
    claimNext(_, now, lease) {
      const run = ready.shift();
      if (!run) return;
      const next = claim(run.trigger, now + lease, run.attempts + 1);
      running.add(next);
      return next;
    },
    settle(run, result) {
      if (!running.delete(run)) return false;
      settlements.push(result);
      return true;
    },
  };
  const options: TriggerSchedulerOptions = {
    store, clock, spaceId: "space", gate: { check }, maxConcurrency: 2,
    encodeWake(wake) {
      wakes.push(wake);
      return { sourceEventId: wake.wakeId, laneKey: wake.triggerId, createdAt: wake.createdAt,
        priority: "normal", category: "scheduled_wake", payload: { ...wake } };
    },
    onEnqueued: () => { notified++; }, onError: error => { errors.push(error); },
  };
  return { options, scheduler: new TriggerScheduler(options), clock, ready, running, settlements,
    wakes, errors, notifications: () => notified };
}
const yes = { shouldWake: true, triggerId: "ignored", checkedAt: 1 };

test("first tick recovers leases before materializing and respects available slots", async () => {
  const releases: (() => void)[] = [];
  const f = fixture(() => new Promise(resolve => releases.push(() => resolve({ ...yes, shouldWake: false }))),
    ["a", "b", "c"]);
  f.running.add(claim(record("old")));
  await f.scheduler.start();
  await f.scheduler.start();
  await f.scheduler.tick();
  assert.equal(releases.length, 2);
  assert.deepEqual([...f.running].map(r => [r.trigger.triggerId, r.attempts, r.leaseUntil]),
    [["old", 2, 30100], ["a", 1, 30100]]);
  assert.equal(f.ready.length, 2);
  releases.splice(0).forEach(release => release());
  await flush();
  await f.clock.advance(1000);
  assert.equal(f.ready.length, 0);
  assert.equal(releases.length, 2);
  releases.forEach(release => release());
  await flush();
  assert.deepEqual(f.settlements, Array(4).fill({ kind: "suppressed" }));
  assert.equal(f.notifications(), 0);
  assert.equal(f.clock.timers.size, 1);
  await f.scheduler.stop();
});

test("wake uses host identity, trimmed summary or goal and only signals committed enqueue", async () => {
  const f = fixture(async run => ({ ...yes, summary: run.trigger.triggerId === "a" ? "  ok " : "\n" }), ["a", "b"]);
  const settle = f.options.store.settle;
  f.options.store.settle = (run, result, now) => run.trigger.triggerId === "a" && settle(run, result, now);
  await f.scheduler.start();
  await flush();
  assert.deepEqual(f.wakes[0], { wakeId: "tw-a-90", triggerId: "a", eventSummary: "ok",
    suggestedGoal: "report", createdAt: 100 });
  assert.equal(f.wakes[1]?.eventSummary, "report");
  assert.equal(f.settlements[0]?.kind, "enqueue");
  assert.equal(f.notifications(), 1);
  await f.scheduler.stop();
});
const blocked: ScriptGatePort["check"] = (_, signal) => new Promise((_, reject) =>
  signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
test("timeout retries, stop interrupts without settling the outstanding lease", async () => {
  const f = fixture(blocked, ["a", "b", "c"]);
  await f.scheduler.start();
  await f.clock.advance(5000);
  assert.deepEqual(f.settlements, Array(2).fill({ kind: "failed", code: "gate_timeout", retryable: true }));
  await f.scheduler.tick();
  assert.equal(f.running.size, 1);
  await Promise.all([f.scheduler.stop(), f.scheduler.stop()]);
  await f.scheduler.start();
  assert.equal(f.scheduler.getState(), "stopped");
  assert.equal(f.settlements.length, 2);
  assert.equal(f.running.size, 1);
  assert.equal(f.clock.timers.size, 0);
});

test("preserves gate codes and sanitizes unknown failures", async () => {
  const f = fixture(async run => {
    if (run.trigger.triggerId === "a") throw new ScriptGateError("gate_unavailable", false);
    throw new Error("private");
  }, ["a", "b"]);
  await f.scheduler.start();
  await flush();
  assert.deepEqual(f.settlements, [
    { kind: "failed", code: "gate_unavailable", retryable: false },
    { kind: "failed", code: "gate_failed", retryable: true },
  ]);
  await f.scheduler.stop();
});

test("storage failures fault the pump without a second settlement", async () => {
  for (const key of ["listDue", "timer", "settle"] as const) {
    const f = fixture(async () => yes);
    let calls = 0;
    const fail = () => { calls++; throw new Error("storage"); };
    if (key === "timer") { f.options.store.listDue = () => []; f.clock.setTimeout = fail; }
    else f.options.store[key] = fail;
    if (key === "settle") await f.scheduler.start();
    else await assert.rejects(f.scheduler.start(), /storage/);
    await flush();
    assert.equal(f.scheduler.getState(), "faulted");
    assert.equal(calls, 1);
    assert.equal(f.errors.length, 1);
    assert.equal(f.clock.timers.size, 0);
  }
});

test("rejects invalid limits and leases shorter than or equal to gate timeout", () => {
  const { options } = fixture(blocked);
  for (const spaceId of ["", "  ", "x\0", "a\n", "\ud800"])
    assert.throws(() => new TriggerScheduler({ ...options, spaceId }), RangeError);
  for (const maxBuffer of [0, 1.5, 65537])
    assert.throws(() => createRegistryScriptGate(new Map(), { maxBuffer }), RangeError);
  for (const limits of [{ leaseMs: 5000 }, { gateTimeoutMs: 30001 }, { dueBatchLimit: 0 },
    { maxConcurrency: 1.5 }, { tickIntervalMs: NaN }, { misfireGraceMs: -1 }])
    assert.throws(() => new TriggerScheduler({ ...options, ...limits }), RangeError);
});
const run = claim(record("daily"));
function execute(code: string, timeoutMs = 5000, signal = new AbortController().signal) {
  const program = { file: process.execPath, cwd: process.cwd(), args: ["-e", code, "fixed"] };
  return createRegistryScriptGate(new Map([["check", program]]), { now: () => 123, timeoutMs }).check(run, signal);
}
test("registry fixes arguments, restricts environment and adds host fields", async () => {
  const result = await execute(`console.log(JSON.stringify({shouldWake:true,
    summary:JSON.stringify([process.argv[1],process.env])}))`);
  assert.deepEqual(JSON.parse(result.summary!), ["fixed", { PATH: "/usr/bin:/bin",
    HOLT_TRIGGER_ID: "daily", HOLT_WAKE_ID: "tw-daily-90", HOLT_SCHEDULED_AT: "90" }]);
  assert.deepEqual(result, { shouldWake: true, summary: result.summary, triggerId: "daily", checkedAt: 123 });
});

test("rejects malformed JSON, unsafe fields and bad summaries", async () => {
  for (const output of ["oops", "null", "[]", "{}", '{"shouldWake":0}', '{"shouldWake":true,"__proto__":{}}',
    ...[" ", "\n", "\ud800", 1].map(summary => JSON.stringify({ shouldWake: true, summary }))]) {
    await assert.rejects(execute("console.log(" + JSON.stringify(output) + ")"),
      { code: "gate_invalid_output", retryable: false });
  }
});

test("registry distinguishes missing, failed, overflowing, timed out and aborted programs", async () => {
  const controller = new AbortController();
  await assert.rejects(createRegistryScriptGate(new Map()).check(run, controller.signal),
    { code: "gate_unavailable", retryable: false });
  await assert.rejects(execute("console.error('private');process.exit(2)"),
    { code: "gate_failed", retryable: true, message: "gate_failed" });
  await assert.rejects(execute("console.log('x'.repeat(65537))"), { code: "gate_failed" });
  controller.abort();
  await assert.rejects(execute("", 5000, controller.signal), { name: "AbortError" });
});

test("abort and timeout reap a child ignoring SIGTERM before rejection", async t => {
  for (const abort of [true, false]) {
    const path = join(tmpdir(), randomUUID());
    t.after(() => rmSync(path, { force: true }));
    const controller = new AbortController();
    const task = execute(`process.on("SIGTERM",()=>{}); setInterval(()=>{},1000);
      require("node:fs").writeFileSync(${JSON.stringify(path)},String(process.pid))`, abort ? 5000 : 1000, controller.signal);
    const rejected = assert.rejects(task, abort ? { name: "AbortError" } : { code: "gate_timeout", retryable: true });
    if (abort) {
      for (let i = 0; i < 200 && !existsSync(path); i++) await delay(10);
      controller.abort();
    }
    await rejected;
    const pid = Number(readFileSync(path, "utf8"));
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  }
});

test("encoding failure is terminal even when reporting throws", async () => {
  let calls = 0;
  const f = fixture(async () => { calls++; return yes; });
  f.options.encodeWake = () => { throw new Error("encode"); };
  f.options.onError = error => { f.errors.push(error); throw error; };
  await f.scheduler.start();
  await f.clock.advance(31000);
  assert.deepEqual(f.settlements, [{ kind: "failed", code: "gate_invalid_output", retryable: false }]);
  assert.equal(f.errors.length, 1);
  assert.equal(calls, 1);
  await f.scheduler.stop();
});

test("stop drains async notifications and handles both callback rejections", async () => {
  const f = fixture(async () => yes, ["a", "b"]);
  const lookup = f.options.store.getRunByWakeId;
  f.options.store.getRunByWakeId = id => id === "tw-a-90" ? lookup(id)
    : { ...lookup(id)!, status: "failed", errorCode: "source_conflict" };
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  f.options.onEnqueued = async () => { await pending; throw new Error("notify"); };
  f.options.onError = async error => { f.errors.push(error); throw error; };
  await f.scheduler.start();
  await flush();
  const stopped = f.scheduler.stop();
  await flush();
  assert.equal(f.scheduler.getState(), "stopping");
  release();
  await stopped;
  await flush();
  assert.equal(f.errors.length, 1);
  assert.equal(f.scheduler.getState(), "stopped");
});
