import assert from "node:assert/strict";
import { createHook } from "node:async_hooks";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { ApprovalDeadlinePump, createManagerDeadlinePump } from "./index.js";
import { setup } from "./testing/fixture.test.js";

async function until(done: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!done()) {
    assert.ok(Date.now() < deadline, "pump timed out");
    await sleep(2);
  }
}

test("pump validates scheduling options and survives throwing sweep and reporter", async t => {
  for (const change of [{ batchLimit: 0 }, { idleMs: 1.5 }, { yieldMs: -1 }, { idleMs: 2 ** 53 }]) {
    assert.throws(() => new ApprovalDeadlinePump({ sweep: () => ({ count: 0 }), ...change }));
  }
  let errors = 0;
  const pump = new ApprovalDeadlinePump({ idleMs: 5, sweep() { throw Error(); },
    onError() { errors++; throw Error(); } });
  t.after(() => pump.stop());
  pump.start();
  await until(() => errors >= 2);
});

for (const referenced of [false, true]) {
  test(`real child ${referenced ? "ref keeps pump alive until unref" : "default unref permits immediate exit"}`, async () => {
    const url = new URL("./deadline-pump.js", import.meta.url);
    const script = `
      import { ApprovalDeadlinePump } from "${url}";
      const pump = new ApprovalDeadlinePump({ sweep() {
        console.log("tick");
        setTimeout(() => { console.log("release"); pump.unref(); }, 150).unref();
        return { count: 0 };
      } });
      if (${referenced}) pump.ref();
      pump.start();
      setTimeout(() => {}, 20);
    `;
    const start = Date.now();
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], { timeout: 2000 });
    assert.equal(stdout.trim(), referenced ? "tick\nrelease" : "tick");
    if (referenced) assert.ok(Date.now() - start >= 150);
    assert.ok(Date.now() - start < 2000);
  });
}

test("stop/start waits for the old generation and drain waits for the final sweep", async t => {
  const { store, manager } = setup(t);
  let release!: () => void;
  let calls = 0;
  const errors: unknown[] = [];
  const pump = new ApprovalDeadlinePump({ idleMs: 10_000, onError: e => errors.push(e), async sweep() {
    calls++;
    await new Promise<void>(resolve => { release = resolve; });
    return { count: (await manager.resolveDue()).processed, nextAt: 0 };
  } });
  t.after(() => pump.stop());
  pump.start();
  await until(() => calls === 1);
  pump.stop();
  pump.start();
  pump.start();
  await sleep(20);
  assert.equal(calls, 1);
  release();
  await until(() => calls === 2);
  pump.stop();
  let drainSettled = false;
  const drained = pump.drain().then(() => { drainSettled = true; });
  await sleep(15);
  assert.equal(drainSettled, false);
  release();
  await drained;
  assert.equal(drainSettled, true);
  store.close();
  await sleep(50);
  assert.equal(calls, 2);
  assert.deepEqual(errors, []);
  assert.equal(pump.isRunning(), false);
});

test("empty queue only reads next deadline and waits idleMs", async t => {
  const { approvals, manager } = setup(t);
  const next = approvals.nextDueExpiresAt.bind(approvals);
  const list = approvals.listDuePending.bind(approvals);
  let reads = 0, lists = 0;
  approvals.nextDueExpiresAt = () => { reads++; return next(); };
  approvals.listDuePending = (...args) => { lists++; return list(...args); };
  const pump = createManagerDeadlinePump(manager, { idleMs: 80 });
  t.after(() => pump.stop());
  pump.start();
  await until(() => reads > 0);
  await sleep(20);
  assert.equal(reads, 1);
  await until(() => reads >= 2);
  assert.equal(lists, 0);
});

test("10,000 WAL approvals use one timer and yield 5ms per full batch", async t => {
  const { db, pending, state, manager, approvals } = setup(t);
  state.now = (await pending()).expiresAt;
  db.exec(`BEGIN IMMEDIATE;
    CREATE TEMP TABLE ids AS WITH RECURSIVE seq(n) AS
      (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<9999) SELECT n FROM seq;
    INSERT INTO task_ledger(task_id,session_id,node_id,engine,status,goal,constraints_json,workspace_ref,
      memory_hints_json,artifact_refs_json,created_at,updated_at,active_attempt_id,run_fence)
    SELECT 'bulk'||n,'session','local','pi','waiting_approval','test','[]','repo','[]','[]',1,1,'attempt',run_fence
      FROM ids CROSS JOIN task_ledger WHERE task_id='task';
    INSERT INTO approval_requests(approval_id,task_id,attempt_id,tool_call_id,session_id,node_id,tool_name,
      risk_level,proposal_json,proposal_hash,requested_at,expires_at,timeout_policy)
    SELECT printf('%036d',n),'bulk'||n,attempt_id,tool_call_id,session_id,node_id,tool_name,
      risk_level,proposal_json,proposal_hash,requested_at+(n>=100),expires_at+(n>=100),timeout_policy
      FROM ids CROSS JOIN approval_requests WHERE task_id='task';
    COMMIT;`);
  const batches: number[] = [];
  const timers = new Set<number>();
  const delays: number[] = [];
  let peak = 0;
  const hook = createHook({
    init(id, type, _, resource) {
      if (type === "Timeout" && new Error().stack?.includes("ApprovalDeadlinePump.arm")) {
        timers.add(id);
        peak = Math.max(peak, timers.size);
        delays.push((resource as { _idleTimeout: number })._idleTimeout);
      }
    },
    before(id) { timers.delete(id); },
  }).enable();
  const pump = new ApprovalDeadlinePump({ clock: () => state.now, async sweep() {
    const summary = await manager.resolveDue();
    batches.push(summary.processed);
    return { count: summary.processed, nextAt: summary.nextAt };
  } });
  t.after(() => { hook.disable(); pump.stop(); });
  for (let i = 0; i < 20; i++) pump.start();
  await until(() => batches.length >= 4);
  pump.stop();
  assert.equal(peak, 1);
  assert.deepEqual(delays.slice(1, 4), [5, 5, 5]);
  assert.deepEqual(batches.slice(0, 4), [32, 32, 32, 4]);
  assert.equal(approvals.listDuePending(state.now).length, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM approval_requests WHERE phase='pending'").get()?.n, 9900);
});

test("keep_waiting emits one overdue event across repeated ticks", async t => {
  const { pending, manager, state, store } = setup(t);
  state.policy = "keep_waiting";
  state.now = (await pending()).expiresAt;
  let ticks = 0;
  const pump = new ApprovalDeadlinePump({ idleMs: 5, async sweep() {
    const summary = await manager.resolveDue();
    ticks++;
    return { count: summary.processed };
  } });
  t.after(() => pump.stop());
  pump.start();
  await until(() => ticks >= 3);
  assert.equal(store.mailbox.listPending().filter(e => e.payload.type === "approval.overdue").length, 1);
});
