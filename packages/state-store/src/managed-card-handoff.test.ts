import { id, human } from "./testing/fixture.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Worker } from "node:worker_threads";
import { initDataDir } from "@holt/bootstrap";
import { workerReceiptId } from "@holt/contracts";
import { SqliteApprovalStore, SqliteCoordinatorCardInboxTx, HoltStateStore, SqliteCardRoutingTxBridge } from "./index.js";

const scope = { spaceId: "s", principalId: "p", channel: "cli", conversationKey: "c" } as const;
const plan = { baseOid: "b".repeat(40), model: "model", workspaceRef: "repo", prefixManifestRef: "manifest",
  prefix: { staticPrefixHash: "a".repeat(64), staticInputsRef: "inputs", promptVersion: "p2", toolsetVersion: "t2" } };
const draft = { title: "Title", brief: "Brief" };
const worker = { workerRuntime: true };

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "holt-managed-"));
  const file = initDataDir(root).paths.dbFile;
  const store = HoltStateStore.open(file);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const { db, coordinator, ingressInbox } = store;
  const { scheduling } = coordinator;
  scheduling.registerNode({ nodeId: "local", label: "Local", os: "linux", status: "online",
    lastHeartbeatAt: 10, engines: ["pi"], tags: [] });
  coordinator.setLimit({ scopeId: "local", maxSlots: 2, workspaceRefs: ["repo"] });
  const options = { db, defaultScope: scope, now: () => 10 };
  const bridge = new SqliteCardRoutingTxBridge({ ...options, managedPlan: plan });
  const legacy = new SqliteCardRoutingTxBridge(options);
  function ref(cardId: string) {
    const card = coordinator.getCard(cardId)!;
    assert.equal(card.status, coordinator.getCurrentAttempt(cardId)!.status);
    return { cardId, revision: card.revision };
  }
  function start() {
    const slot = scheduling.reserveNextSlot(10, {}, worker)!;
    const result = scheduling.confirmStarted(slot.fence, 10, 100);
    assert.ok(result.ok);
    assert.equal(result.gateFence, slot.gateFence);
    assert.deepEqual(scheduling.confirmStarted(slot.fence, 10, 100, worker), result);
    return { fence: slot.fence, turnNo: result.turnNo, approvalRunFence: slot.gateFence! };
  }
  function append(cardId: string, originSeq: number) {
    const sourceEventId = "event-" + originSeq;
    ingressInbox.enqueue({ sourceEventId, laneKey: "lane", priority: "normal",
      category: "prompt", payload: {}, createdAt: 10 });
    bridge.append(ref(cardId), { kind: "inspection", originSeq, sourceEventId,
      wake: { wakeId: "w", triggerId: "tr", eventSummary: "guide", suggestedGoal: "goal", createdAt: 10 } });
  }
  return { file, store, db, coordinator, scheduling, bridge, legacy, ref, start, append };
}

test("M5-I06 managed inspection retains routing metadata and takeover preserves UUID history", t => {
  const { db, bridge, legacy, coordinator } = fixture(t);
  bridge.createCardWithPaths(scope, { ...draft, cardId: "A", cardNo: "N", kind: "inspection",
    triggerId: "tick", paths: ["src/a.ts"] });
  const a = coordinator.getCurrentAttempt("A")!;
  assert.match(a.attemptId, /^[0-9a-f]{32}$/);
  assert.equal(a.baseOid, plan.baseOid);
  assert.equal(coordinator.getCard("A")!.queuePosition, 1);
  const row = db.prepare("SELECT * FROM task_cards JOIN task_attempts USING(card_id)").get()!;
  assert.equal(row.worktree_ref, "a-" + a.attemptId);
  assert.equal(JSON.parse(String(row.scope_summary)).$holtMeta, "holt.m2.card.v1");
  assert.equal(row.paths_json, '["src/a.ts"]');
  assert.equal(row.static_inputs_ref, "wake:tick");
  assert.equal(bridge.listActiveByTrigger(scope, "tick")[0]?.cardNo, "N");
  legacy.create("B", draft, "interactive", 2);
  assert.throws(() => bridge.takeoverUnmanagedCard("B", { ...plan, baseOid: "bad" }));
  const adopted = bridge.takeoverUnmanagedCard("B", plan);
  assert.match(adopted.attemptId, /^[0-9a-f]{32}$/);
  assert.throws(() => bridge.takeoverUnmanagedCard("B", plan));
  assert.match(String(db.prepare("SELECT attempt_id FROM task_attempts WHERE card_id='B' AND phase='superseded'")
    .get()?.attempt_id), /^[a-f0-9-]{36}$/);
});

test("managed lifecycle retains terminal schedules and drains a live attempt", t => {
  const { bridge, ref, coordinator, start, store } = fixture(t);
  const { cardId } = bridge.create("A", draft, "interactive", 1);
  const revision = () => ref(cardId).revision;
  const { fence } = start();
  store.db.prepare(`INSERT INTO task_approval_bindings
    (approval_id,attempt_id,action_ref,requested_turn,state,decision_json,created_at)
    VALUES('approval',?,'action',1,'executing','{}',10)`).run(fence.attemptId);
  const blocked = bridge.apply({ op: "stop", cardId, expectedRevision: revision(), expectedAttemptId: fence.attemptId }, 2);
  assert.ok("code" in blocked && blocked.code === "card_busy");
  store.db.exec("UPDATE task_approval_bindings SET state='ready'");
  bridge.apply({ op: "stop", cardId, expectedRevision: revision(), expectedAttemptId: fence.attemptId }, 2);
  assert.equal(store.db.prepare("SELECT state FROM task_approval_bindings").get()?.state, "void");
  assert.equal(coordinator.getAttempt(fence.attemptId)?.slotPhase, "draining");
  assert.ok(store.mailbox.listPending().some(e => e.payload.kind === "attempt.stop"));
  bridge.reopen(ref(cardId), 3);
  assert.equal(coordinator.getAttempt(fence.attemptId)?.status, "cancelled");
  bridge.apply({ op: "new_attempt", cardId, expectedRevision: revision(), reason: "retry" }, 4);
  bridge.apply({ op: "reassign", cardId, expectedRevision: revision(), engine: "agy", nodeId: "other" }, 5);
  assert.equal(coordinator.getCurrentAttempt(cardId)?.attemptNo, 4);
  bridge.apply({ op: "archive", cardId, expectedRevision: revision() }, 6);
  assert.equal(bridge.getVisible(scope, cardId)?.closedAt, 10);
  bridge.reopen(ref(cardId), 7);
  assert.deepEqual(coordinator.listAttempts(cardId).map(a => a.status),
    ["cancelled", "superseded", "superseded", "cancelled", "queued"]);
});

test("append, reroute and merge durably wake the held destination", t => {
  const { bridge, ref, start, append, store } = fixture(t);
  bridge.create("A", draft, "interactive", 1);
  start();
  bridge.create("B", draft, "interactive", 2);
  append("A", 1);
  append("B", 2);
  append("B", 3);
  const target = ref("A");
  const expectedRevision = ref("B").revision;
  bridge.rerouteQueued({ op: "reroute_msg", cardId: "B", expectedRevision, target,
    originSeq: 2, expectedMessageRevision: 1 });
  assert.equal(bridge.moveQueuedForMerge(ref("B"), target), 1);
  bridge.apply({ op: "merge_cards", cardId: "B", expectedRevision, target }, 4);
  assert.equal(bridge.getVisible(scope, ref("B").cardId)?.mergedInto, "A");
  assert.equal(store.mailbox.listPending().filter(e => e.payload.reason === "card_inbox").length, 3);
});

test("M5-I07 WAL consumers race one head and expired or replaced fences cannot apply", async t => {
  const { bridge, start, append, file, store, scheduling } = fixture(t);
  bridge.create("A", draft, "interactive", 1);
  const binding = start();
  append("A", 1);
  const code = `
    import { parentPort, workerData } from "node:worker_threads";
    import { HoltStateStore } from "${new URL("./index.js", import.meta.url)}";
    const store = HoltStateStore.open(workerData.file);
    parentPort.once("message", () => {
      const claim = store.cardInbox.claimNextFenced(workerData.binding, "pi", 11, 5);
      store.close();
      parentPort.postMessage(claim);
    });
    parentPort.postMessage("ready");`;
  const workers = [1, 2].map(() => new Worker(code, { eval: true, workerData: { file, binding } }));
  await Promise.all(workers.map(w => once(w, "message")));
  const claims = await Promise.all(workers.map(w => {
    const result = once(w, "message");
    w.postMessage("start");
    return result.then(([claim]) => claim);
  }));
  assert.deepEqual(claims.map(c => c.kind).sort(), ["blocked_head", "claimed"]);
  const { token } = claims.find(c => c.kind === "claimed");
  const inbox = store.cardInbox;
  assert.equal(inbox.beginApplyFenced(binding, "pi", token, 16), false);
  assert.equal(inbox.reclaimExpired(token, 16, 10), undefined);
  assert.equal(inbox.beginApplyFenced(binding, "pi", token, 17), false);
  scheduling.markDrainingForSessionLost(binding.fence, 18);
  scheduling.confirmStopped(binding.fence, 19);
  const next = scheduling.reserveNextSlot(20, {}, worker)!;
  assert.ok(scheduling.confirmStarted(next.fence, 21, 100, worker).ok);
  assert.equal(inbox.claimNextFenced(binding, "pi", 22, 10).kind, "stale_fence");
  assert.equal(inbox.beginApplyFenced(binding, "pi", token, 22), false);
});

test("M5-I08 explicit broadcast has one winner across two held cards", t => {
  const { bridge, start, db, store } = fixture(t);
  bridge.create("A", draft, "interactive", 1);
  bridge.create("B", draft, "interactive", 2);
  const a = start(), b = start();
  store.ingressInbox.enqueue({ sourceEventId: "broadcast", laneKey: "lane", priority: "normal",
    category: "prompt", payload: {}, createdAt: 10 });
  db.exec(`INSERT INTO card_inbox(ingress_seq,card_id,mode,guidance,status,created_at,updated_at)
    SELECT 1,card_id,'explicit_broadcast','both','queued',10,10 FROM task_cards`);
  const result = store.cardInbox.claimNextFenced(a, "pi", 11, 5);
  assert.equal(result.kind, "claimed");
  assert.equal(result.guidance, "both");
  assert.equal(store.cardInbox.claimNextFenced(b, "pi", 11, 5).kind, "empty");
  assert.equal(store.cardInbox.listByCard("B")[0]?.withdrawReason, "broadcast_lost");
});

test("old run cannot mark a reused claim token acted or settle the next epoch", t => {
  const { store, scheduling, bridge, start, append } = fixture(t);
  bridge.create("A", draft, "interactive", 1);
  const first = start();
  append("A", 1);
  const { cardInbox, workerReceipts, coordinator, db } = store;
  assert.equal(cardInbox.claimNext("A", first.fence.attemptId, 11, 30), undefined);
  const claimed = cardInbox.claimNextFenced(first, "pi", 11, 30);
  assert.equal(claimed.kind, "claimed");
  const { token } = claimed;
  assert.equal(cardInbox.abandonUnstarted(token, 11), false);
  assert.equal(cardInbox.beginApply(token, 11), false);
  const tx = new SqliteCoordinatorCardInboxTx(db);
  const key = { taskId: "A", attemptId: first.fence.attemptId, approvalId: id(1) };
  assert.equal(new SqliteApprovalStore(db, { hotGraceMs: 1 }).createRequest({ ...key, binding: first, now: () => 12, runFence: first.approvalRunFence, nowMs: 12,
    toolCallId: "call", toolName: "write", riskLevel: "L2_EXTERNAL_WRITE", timeoutPolicy: "auto_cancel",
    proposalHash: "a".repeat(64), proposal: { args: {}, rewritten: false, toolRevision: "1",
      policyRevision: "1", effectScope: "repo", proposedAction: "write", impactSummary: "change" } }).kind, "created");
  assert.ok(store.approvalExecution.releaseHotGrace({ ...key, expectedFence: first.approvalRunFence,
    now: () => 13 }));
  assert.ok(scheduling.confirmStopped(first.fence, 13, { cardInbox: tx }).ok);
  assert.equal(store.approvals.resolve(human(key.approvalId, 13)).kind, "applied");
  assert.equal(store.approvalExecution.enqueueColdResume({ ...key, now: () => 14 }).kind, "queued");
  const { fence, gateFence } = scheduling.reserveNextSlot(14)!;
  assert.equal(fence.attemptId, first.fence.attemptId);
  assert.equal(fence.runEpoch, 2);
  assert.ok(gateFence);
  assert.equal(db.prepare("SELECT gate_fence FROM worker_runs WHERE attempt_id=? AND run_epoch=?")
    .get(fence.attemptId, fence.runEpoch)?.gate_fence, gateFence);
  const result = scheduling.confirmStarted(fence, 15, 100, worker);
  assert.ok(result.ok);
  assert.ok(store.approvalExecution.claimApprovedExecution({ ...key, path: "cold",
    binding: { fence, approvalRunFence: gateFence, turnNo: result.turnNo },
    nextFence: gateFence, now: () => 15 }).ok);
  assert.ok(store.approvalExecution.completeApprovedExecution({ ...key, runFence: gateFence,
    result: { ok: true }, now: () => 15 }));
  const second = { fence, turnNo: result.turnNo, approvalRunFence: gateFence };
  const current = cardInbox.claimNextFenced(second, "pi", () => {
    assert.ok(db.isTransaction);
    return 16;
  }, 30)!;
  assert.equal(current.kind, "claimed");
  assert.deepEqual(current.token, token);
  assert.equal(cardInbox.beginApplyFenced(first, "pi", token, 17), false);
  assert.ok(cardInbox.beginApplyFenced(second, "pi", current.token, 17));
  const eventId = workerReceiptId(first.fence, first.turnNo);
  assert.equal(cardInbox.markActed(token, eventId, 18), false);
  workerReceipts.persistReceipt({ version: 1, kind: "worker.receipt", receiptId: eventId, fence: first.fence,
    turnNo: first.turnNo, engine: "pi", phase: "done", appliedClaim: token, summary: "late", artifactRefs: [],
    tokenUsage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0 }, finishedAt: 18 }, 18);
  assert.equal(workerReceipts.settleReceipt({ eventId, attempts: coordinator.attempts, now: 19,
    cardInbox: tx, artifactStatus: "verified" }).kind, "stale");
  assert.equal(cardInbox.get(token.cardSeq)?.status, "claimed");
  assert.equal(coordinator.getCard("A")?.status, "running");
});

test("worker confirmation without a persisted run leaves the starting slot untouched", t => {
  const { bridge, scheduling, coordinator } = fixture(t);
  bridge.create("A", draft, "interactive", 1);
  const { fence } = scheduling.reserveNextSlot(10, {}, { workerRuntime: false })!;
  const before = coordinator.getCurrentAttempt("A");
  assert.deepEqual(scheduling.confirmStarted(fence, 11, 100, worker), { ok: false, reason: "stale_or_expired" });
  assert.deepEqual(coordinator.getCurrentAttempt("A"), before);
});

test("takeover requires a queued card and same-target managed reassignment preserves the attempt", t => {
  const { legacy, bridge, coordinator, db } = fixture(t);
  legacy.create("A", draft, "interactive", 1);
  for (const status of ["running", "waiting_approval", "done"]) {
    db.prepare("UPDATE task_ledger SET status=? WHERE task_id='A'").run(status);
    assert.throws(() => bridge.takeoverUnmanagedCard("A", plan), /unavailable/);
  }
  db.exec("UPDATE task_ledger SET status='queued' WHERE task_id='A'");
  const { revision, attemptId } = bridge.takeoverUnmanagedCard("A", plan);
  assert.deepEqual(bridge.apply({ op: "reassign", cardId: "A", expectedRevision: revision,
    engine: "pi", nodeId: "local" }, 2), { state: "applied", revision });
  assert.equal(coordinator.getCurrentAttempt("A")?.attemptId, attemptId);
  assert.equal(coordinator.listAttempts("A").length, 1);
});

test("fenced claims reclaim only expired unstarted heads", t => {
  const { store: { cardInbox }, bridge, start, append } = fixture(t);
  bridge.create("A", draft, "interactive", 1);
  const binding = start();
  append("A", 1);
  append("A", 2);
  const claim = (now: number) => cardInbox.claimNextFenced(binding, "pi", now, 5);
  const first = claim(11);
  assert.equal(first.kind, "claimed");
  assert.equal(claim(15).kind, "blocked_head");
  const next = claim(16);
  assert.equal(next.kind, "claimed");
  assert.deepEqual(next.token, { ...first.token, claimEpoch: first.token.claimEpoch + 1 });
  assert.equal(next.guidance, first.guidance);
  assert.equal(cardInbox.beginApplyFenced(binding, "pi", first.token, 17), false);
  assert.ok(cardInbox.beginApplyFenced(binding, "pi", next.token, 17));
  assert.equal(claim(22).kind, "blocked_head");
});

for (const op of ["new_attempt", "reassign", "reopen"] as const) {
  test("managed " + op + " refreshes the full plan", t => {
    const { bridge, db, ref, coordinator } = fixture(t);
    const cardId = "A";
    if (op === "reopen") {
      bridge.createCardWithPaths(scope, { ...draft, cardId, cardNo: "N", kind: "inspection", triggerId: "tick", paths: [] });
      bridge.apply({ op: "archive", cardId, expectedRevision: ref(cardId).revision }, 2);
    } else {
      bridge.create(cardId, draft, "interactive", 1);
    }
    const updated = { model: "next", workspaceRef: "other", baseOid: "c".repeat(40), prefixManifestRef: "new-manifest",
      prefix: { staticPrefixHash: "d".repeat(64), promptVersion: "p3", toolsetVersion: "t3", staticInputsRef: "new" } };
    const routing = new SqliteCardRoutingTxBridge({ db, defaultScope: scope, now: () => 11, managedPlan: updated });
    const expectedRevision = ref(cardId).revision;
    if (op === "reopen") routing.reopen(ref(cardId), 3);
    else if (op === "reassign") routing.apply({ op, cardId, expectedRevision, engine: "agy", nodeId: "other" }, 3);
    else routing.apply({ op, cardId, expectedRevision, reason: "retry" }, 3);
    const current = coordinator.getCurrentAttempt(cardId)!;
    assert.equal(current.attemptNo, 2);
    assert.equal(current.baseOid, updated.baseOid);
    const row = db.prepare(`SELECT l.workspace_ref, s.workspace_ref AS workspace, c.preferred_model,
      a.model, a.prefix_json, cs.prefix_manifest_ref FROM task_card_schedules cs
      JOIN task_ledger l ON l.task_id=cs.task_id JOIN task_cards c ON c.card_id=l.task_id
      JOIN task_attempts a ON a.attempt_id=cs.current_attempt_id
      JOIN task_attempt_schedules s ON s.attempt_id=a.attempt_id WHERE a.attempt_id=?`).get(current.attemptId)!;
    assert.equal(row.workspace_ref, updated.workspaceRef);
    assert.equal(row.workspace, updated.workspaceRef);
    assert.equal(row.preferred_model, updated.model);
    assert.equal(row.model, updated.model);
    assert.equal(row.prefix_manifest_ref, updated.prefixManifestRef);
    assert.deepEqual(JSON.parse(String(row.prefix_json)), { ...updated.prefix,
      staticInputsRef: op === "reopen" ? "wake:tick" : updated.prefix.staticInputsRef });
  });
}

test("managed reopen restores overflowing legacy JSON verbatim", t => {
  const { db, bridge, ref } = fixture(t);
  bridge.create("A", draft, "interactive", 1);
  const raw = JSON.stringify({ notes: "x".repeat(490) });
  db.prepare("UPDATE task_cards SET scope_summary=? WHERE card_id='A'").run(raw);
  bridge.apply({ op: "archive", cardId: "A", expectedRevision: ref("A").revision }, 2);
  assert.equal(db.prepare("SELECT summary FROM task_ledger WHERE task_id='A'").get()?.summary, raw);
  bridge.reopen(ref("A"), 3);
  assert.equal(db.prepare("SELECT scope_summary FROM task_cards WHERE card_id='A'").get()?.scope_summary, raw);
  assert.equal(bridge.getVisible(scope, "A")?.closedAt, undefined);
});

test("unmanaged merged source rejects attempt switches at its current revision", t => {
  const { legacy, db } = fixture(t);
  const source = legacy.create("A", draft, "interactive", 1);
  const target = legacy.create("B", draft, "interactive", 2);
  legacy.apply({ op: "merge_cards", cardId: "A", expectedRevision: source.revision, target }, 3);
  const card = legacy.getVisible(scope, "A")!;
  assert.equal(card.mergedInto, "B");
  const snapshot = () => [legacy.getVisible(scope, "A"), db.prepare("SELECT * FROM task_ledger WHERE task_id='A'").get(),
    db.prepare("SELECT * FROM task_attempts WHERE card_id='A'").all()];
  const before = snapshot();
  for (const command of [{ op: "new_attempt", reason: "retry" }, { op: "reassign", engine: "agy", nodeId: "other" }] as const) {
    const result = legacy.apply({ ...command, cardId: "A", expectedRevision: card.revision }, 4);
    assert.ok("code" in result && result.code === "card_busy");
    assert.deepEqual(snapshot(), before);
  }
});
