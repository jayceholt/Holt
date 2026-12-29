import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { test, type TestContext } from "node:test";
import type { ApprovalResumeIntent } from "@holt/contracts";
import { HoltStateStore } from "./index.js";
import { expiry, human, id, setup, timeout } from "./testing/fixture.js";

const key = { taskId: "task1", approvalId: id(1), attemptId: "attempt", now: () => 20 };
const hot = { ...key, path: "hot", nextFence: id(0) } as const;
const worker = `
  import { HoltStateStore } from "${new URL("./index.js", import.meta.url)}";
  const [file, role, fence] = process.argv.slice(1);
  const store = HoltStateStore.open(file);
  if (role === "lock") store.db.exec("BEGIN IMMEDIATE");
  process.once("message", () => {
    const approvalId = "${id(1)}";
    let result;
    if (role === "lock") {
      store.db.exec("ROLLBACK");
      result = "released";
    } else if (role === "claim") {
      result = store.approvalExecution.claimApprovedExecution({
        approvalId, taskId: "task1", attemptId: "attempt", path: "cold", nextFence: fence, now: () => 30
      });
    } else {
      const timeout = role === "timeout";
      result = store.approvals.resolve({
        approvalId, source: timeout ? "timeout" : "human",
        actorId: timeout ? "system:timeout" : "alice",
        decision: timeout ? "auto_cancel" : role === "reject" ? "reject" : "approve",
        now: () => timeout || role === "late" ? ${expiry} : ${expiry - 1}
      });
    }
    store.close();
    process.send(result, () => process.disconnect());
  });
  process.send("ready");
`;

async function race(t: TestContext, file: string, roles: string[], whileReady?: () => void) {
  const workers = roles.map((role, index) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", worker, file, role, id(10 + index)],
      { stdio: ["ignore", "ignore", "inherit", "ipc"], timeout: 15000 });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    const exit = once(child, "exit");
    const ready = Promise.race([once(child, "message"), exit]);
    return { child, exit, ready };
  });
  for (const w of workers) assert.equal((await w.ready)[0], "ready");
  whileReady?.();
  const results = workers.map(w => Promise.race([once(w.child, "message"), w.exit]));
  for (const w of workers) w.child.send("go");
  const replies = await Promise.all(results);
  for (const w of workers) assert.equal((await w.exit)[0], 0);
  return replies.map(([reply]) => reply);
}

function reopen(t: TestContext, file: string) {
  const peer = HoltStateStore.open(file);
  t.after(() => peer.close());
  return peer;
}

function queue(store: HoltStateStore) {
  const execution = store.approvalExecution;
  assert.equal(store.approvals.resolve(human()).kind, "applied");
  assert.ok(execution.releaseHotGrace({ ...key, expectedFence: id(0), sessionLost: true }));
  const result = execution.enqueueColdResume(key);
  assert.equal(result.kind, "queued");
  return result.intent;
}

test("INV-01 L2 and L3 unapproved and WAL-busy calls fail closed", async t => {
  const { store, seed, a, file, db } = setup(t);
  const execution = store.approvalExecution;
  let calls = 0;
  function execute(input: Parameters<typeof execution.claimApprovedExecution>[0]) {
    const claim = execution.claimApprovedExecution(input);
    if (claim.ok && claim.phase === "started") calls++;
    return claim.ok;
  }
  for (const n of [1, 2]) {
    const input = seed(n);
    a.createRequest({ ...input, riskLevel: n === 1 ? "L2_EXTERNAL_WRITE" : "L3_HIGH_SENSITIVE" });
    assert.equal(execute({ ...hot, ...input }), false);
  }
  queue(store);
  const next = seed(3);
  db.exec("PRAGMA busy_timeout=0");
  await race(t, file, ["lock"], () => {
    assert.throws(() => a.createRequest(next), /locked|busy/i);
    assert.throws(() => execute({ ...key, path: "cold", nextFence: id(9) }), { code: "STORAGE_BUSY" });
  });
  assert.equal(a.get(id(3)), undefined);
  assert.equal(a.get(id(1))?.phase, "ready");
  assert.equal(calls, 0);
});

test("INV-02 dual WAL retries share one call key", t => {
  const { a, seed, file } = setup(t);
  const peer = reopen(t, file);
  const input = seed();
  assert.equal(a.createRequest(input).kind, "created");
  assert.equal(peer.approvals.createRequest({ ...input, approvalId: id(2) }).kind, "existing");
  assert.equal(a.listByTask(input.taskId).length, 1);
});

test("INV-03 dual WAL connections reject a second blocker in pending, ready and started", t => {
  const { a, seed, file, store } = setup(t);
  const peer = reopen(t, file);
  const input = seed();
  a.createRequest(input);
  for (const phase of ["pending", "ready", "started"]) {
    if (phase === "ready") a.resolve(human());
    if (phase === "started") assert.ok(store.approvalExecution.claimApprovedExecution(hot).ok);
    assert.equal(a.get(id(1))?.phase, phase);
    assert.equal(peer.approvals.createRequest({ ...input, approvalId: id(2), toolCallId: "second" }).kind, "conflict");
    assert.equal(a.listByTask(input.taskId).length, 1);
  }
});

for (const roles of [["approve", "reject"], ["approve", "timeout"], ["late", "timeout"]]) {
  test("INV-04 INV-06 competing WAL resolutions " + roles.join(" vs "), async t => {
    const { a, seed, events, file } = setup(t);
    a.createRequest(seed());
    const replies = await race(t, file, roles);
    const kinds = replies.map(r => r.kind);
    if (roles[0] === "late") {
      // At now === expiresAt, SQLite serializes the CAS in one of two lock orders.
      // Timeout first: timeout applies, human conflicts (["applied", "conflict"] in lock order).
      // Human first: SQLite atomically enforces expiry and returns expired. Timeout sees
      // the identical persisted timeout and replays it (["expired", "replayed"]).
      assert.deepEqual(kinds, kinds[0] === "expired" ? ["expired", "replayed"] : ["conflict", "applied"]);
    } else {
      // Includes the pre-expiry human (expiry - 1) racing timeout (expiry).
      assert.deepEqual(kinds.sort(), ["applied", "conflict"]);
    }
    assert.equal(a.listByTask("task1").filter(row => row.outcome !== null).length, 1);
    assert.deepEqual(replies[0].resolution, replies[1].resolution);
    const outcome = a.get(id(1))?.outcome;
    if (roles[0] === "late") assert.equal(outcome, "auto_cancel");
    assert.equal(outcome, replies[0].resolution.decision);
    const rows = events().filter(e => e.event_id === "approval:" + id(1) + ":resolved");
    assert.equal(rows.length, 1);
    assert.equal(JSON.parse(String(rows[0]!.payload_json)).decision, outcome);
  });
}

test("INV-05 four cold claimants persist only the winner's run fence", async t => {
  const { store, a, seed, file, task } = setup(t);
  a.createRequest(seed());
  queue(store);
  const results = await race(t, file, Array(4).fill("claim"));
  assert.equal(results.filter(r => r.ok === false).length, 3);
  const winners = results.filter(r => r.ok === true);
  assert.equal(winners.length, 1);
  assert.equal(task().run_fence, winners[0].runFence);
  assert.equal(a.get(id(1))?.phase, "started");
});

test("INV-07 no timeout policy authorizes original execution", t => {
  const { a, seed, store } = setup(t);
  for (const [i, policy] of (["auto_cancel", "downgrade", "keep_waiting"] as const).entries()) {
    const input = seed(i + 1, policy);
    a.createRequest(input);
    const approvalId = input.approvalId;
    if (policy === "keep_waiting") assert.equal(a.markOverdue(approvalId, timeout.now).kind, "marked");
    else assert.equal(a.resolve({ ...timeout, approvalId, decision: policy }).kind, "applied");
    const execution = store.approvalExecution;
    const request = { ...input, now: timeout.now };
    execution.releaseHotGrace({ ...request, expectedFence: id(0) });
    execution.enqueueColdResume(request);
    const claim = execution.claimApprovedExecution({ ...request, path: "cold", nextFence: id(5) });
    assert.equal(claim.ok, policy === "downgrade");
    if (claim.ok) {
      assert.equal(claim.phase, "done");
      assert.equal(claim.effectiveArgs, null);
    }
  }
});

test("INV-08 hot grace releases the slot without resolving the approval", t => {
  const { a, seed, task, store } = setup(t);
  a.createRequest(seed());
  const release = (ms: number) => store.approvalExecution.releaseHotGrace({ ...key, expectedFence: id(0), now: () => ms });
  assert.equal(release(60_009), false);
  assert.equal(release(60_011), true);
  assert.equal(task().run_fence, null);
  assert.equal(task().status, "waiting_approval");
  assert.equal(a.get(id(1))?.phase, "pending");
});

test("INV-09 a stale attempt cannot resolve or authorize the replacement", t => {
  const { a, seed, db, store } = setup(t);
  a.createRequest(seed());
  db.exec("UPDATE task_ledger SET active_attempt_id='replacement'");
  assert.equal(a.resolve(human()).kind, "unavailable");
  assert.equal(store.approvalExecution.claimApprovedExecution({ ...hot, attemptId: "replacement" }).ok, false);
  assert.equal(a.get(id(1))?.phase, "pending");
});

test("INV-09 switching attempts after approval blocks both execution claims", t => {
  const { a, seed, db, store } = setup(t);
  a.createRequest(seed());
  assert.equal(a.resolve(human()).kind, "applied");
  assert.equal(a.get(id(1))?.phase, "ready");
  db.exec("UPDATE task_ledger SET active_attempt_id='replacement'");
  let toolCalls = 0;
  for (const attemptId of ["attempt", "replacement"]) {
    const claim = store.approvalExecution.claimApprovedExecution({ ...hot, attemptId });
    if (claim.ok && claim.phase === "started") toolCalls++;
    assert.equal(claim.ok, false, attemptId);
  }
  assert.equal(a.get(id(1))?.phase, "ready");
  assert.equal(toolCalls, 0);
});

test("INV-10 old fences cannot complete or rotate a replacement run", t => {
  const { a, seed, store, task } = setup(t);
  const execution = store.approvalExecution;
  a.createRequest(seed());
  a.resolve(human());
  assert.ok(execution.claimApprovedExecution(hot).ok);
  const old = { ...key, runFence: id(0) };
  assert.ok(execution.rotateRunFence(old, id(8), 30));
  assert.equal(execution.completeApprovedExecution({ ...old, result: { value: 1 } }), false);
  assert.equal(execution.rotateRunFence(old, null, 40), false);
  assert.equal(task().run_fence, id(8));
  assert.equal(a.get(id(1))?.phase, "started");
});

test("INV-11 pending and ready survive full WAL close and reopen", t => {
  const { a, seed, store, file } = setup(t);
  a.createRequest(seed());
  a.createRequest(seed(2));
  queue(store);
  store.close();
  const peer = reopen(t, file);
  assert.equal(peer.approvals.listPending()[0]?.approvalId, id(2));
  assert.equal(peer.approvals.listReady()[0]?.approvalId, id(1));
  assert.equal(peer.approvals.resolve(human(id(2))).kind, "applied");
  assert.ok(peer.approvalExecution.claimApprovedExecution({ ...key, path: "cold", nextFence: id(9) }).ok);
});

test("INV-12 started survives restart and becomes uncertain with no second claim", async t => {
  const { a, seed, store, file } = setup(t);
  a.createRequest(seed());
  a.resolve(human());
  store.close();
  // Exit immediately after COMMIT, without completing the tool or closing the WAL connection.
  await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import { HoltStateStore } from "${new URL("./index.js", import.meta.url)}";
    const store = HoltStateStore.open(process.argv[1]);
    const claim = store.approvalExecution.claimApprovedExecution({ ...${JSON.stringify(hot)}, now: () => 20 });
    process.exit(claim.ok && claim.phase === "started" ? 0 : 1);
  `, file], { timeout: 10000 });
  const peer = reopen(t, file);
  assert.equal(peer.approvals.listStarted()[0]?.approvalId, key.approvalId);
  assert.ok(peer.approvalExecution.markStartedUncertain(key));
  assert.equal(peer.approvals.get(id(1))?.phase, "uncertain");
  assert.equal(peer.approvalExecution.claimApprovedExecution(hot).ok, false);
});

test("INV-13 raw approval and mailbox columns exclude discarded secret arguments", t => {
  const { a, seed, events, db } = setup(t);
  const raw = seed();
  const sanitized = { ...raw.proposal, rewritten: true, args: { body: "safe" } };
  assert.equal(a.createRequest({ ...raw, proposal: sanitized }).kind, "created");
  assert.equal(a.resolve({ ...human(), editedArgs: raw.proposal.args }).kind, "invalid");
  assert.equal(a.resolve(human()).kind, "applied");
  const rows = db.prepare("SELECT * FROM approval_requests").all();
  assert.ok(!JSON.stringify([...rows, ...events()]).includes(String(raw.proposal.args.secret)));
});

test("INV-14 cold recovery reuses the original attempt, engine and worktree", t => {
  const { a, seed, store, db } = setup(t);
  const input = seed();
  const hash = "a".repeat(64);
  db.exec(`INSERT INTO task_cards VALUES ('task1',1,'code','short','scope','[]','["ok"]',
    'pi','m','[]','${hash}','p','t','i')`);
  db.prepare("INSERT INTO task_attempts VALUES ('attempt','task1',1,'local','pi','m','/repo/worktrees/attempt','ready',?,'[]',1,1)")
    .run(JSON.stringify({ staticPrefixHash: hash, promptVersion: "p", toolsetVersion: "t", staticInputsRef: "i" }));
  const attempts = () => db.prepare("SELECT * FROM task_attempts").all();
  const before = attempts();
  a.createRequest(input);
  type WorkerContext = { attemptId: string; engine: string; worktreeRef: string; runFence: string };
  const launches: WorkerContext[] = [];
  function resume(intent: ApprovalResumeIntent, launchResumedWorker: (ctx: WorkerContext) => void) {
    const claim = store.approvalExecution.claimApprovedExecution({
      ...intent, now: key.now, path: "cold", nextFence: id(9),
    });
    assert.ok(claim.ok && claim.phase === "started");
    const binding = store.approvalExecution.getRunBinding(intent.taskId);
    assert.ok(binding && binding.runFence === claim.runFence);
    assert.equal(binding.attemptId, intent.attemptId);
    const attempt = store.cards.getAttempt(binding.attemptId);
    assert.ok(attempt);
    const { attemptId, engine, worktreeRef } = attempt;
    launchResumedWorker({ attemptId, engine, worktreeRef, runFence: claim.runFence });
    return claim;
  }
  const claim = resume(queue(store), ctx => launches.push(ctx));
  assert.deepEqual(launches, [{
    attemptId: "attempt", engine: "pi", worktreeRef: "/repo/worktrees/attempt", runFence: claim.runFence,
  }]);
  assert.deepEqual(attempts(), before);
});

test("INV-15 v6 ingress FIFO, dedup and processing lease expiry survive restart alongside approvals", t => {
  const { a, seed, store, db, file } = setup(t);
  assert.equal(db.prepare("SELECT max(version) v FROM schema_migrations").get()?.v, 7);
  a.createRequest(seed());
  const q = store.ingressInbox;
  const input = { sourceEventId: "first", laneKey: "lane", category: "prompt" as const,
    priority: "normal" as const, payload: {}, createdAt: 1 };
  const first = q.enqueue(input).record.inboxSeq;
  assert.ok(q.enqueue(input).deduplicated);
  const second = q.enqueue({ ...input, sourceEventId: "second" }).record.inboxSeq;
  assert.equal(q.claimNext({ nowMs: 10 })?.inboxSeq, first);
  store.close();
  const peer = reopen(t, file);
  const inbox = peer.ingressInbox;
  assert.equal(inbox.recoverProcessing(19, { olderThanMs: 10 }).requeued, 0);
  assert.equal(inbox.claimNext({ nowMs: 19 }), undefined);
  assert.equal(inbox.recoverProcessing(20, { olderThanMs: 10 }).requeued, 1);
  assert.equal(inbox.claimNext({ nowMs: 21 })?.inboxSeq, first);
  assert.equal(inbox.markDone(first, 1, 22), false);
  assert.ok(inbox.markDone(first, 2, 22));
  assert.equal(inbox.claimNext({ nowMs: 23 })?.inboxSeq, second);
  assert.equal(peer.approvals.get(id(1))?.phase, "pending");
});
