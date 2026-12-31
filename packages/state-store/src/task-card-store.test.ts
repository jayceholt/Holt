import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Worker } from "node:worker_threads";
import { initDataDir } from "@holt/bootstrap";
import { buildRouteKey, type TaskCardSpec, type WorkerReceipt } from "@holt/contracts";
import { HoltStateStore } from "./index.js";
import { inImmediateTx } from "./transaction.js";

const dispatch = {
  taskId: "task", sessionId: "session", nodeId: "local", engine: "pi", goal: "Report",
  constraints: ["Read only"], workspaceRef: "repo", memoryHints: [], createdAt: 1,
} satisfies import("@holt/contracts").TaskDispatch;

const spec: TaskCardSpec = {
  taskKind: "report", expectedHorizon: "short", scopeSummary: "Inspect sources",
  paths: ["src/main.ts"], acceptanceCriteria: ["Report findings"],
  preferred: { engine: "pi", model: "m" }, fallbacks: [{ engine: "agy", model: "n" }],
  prefix: { staticPrefixHash: "a".repeat(64), promptVersion: "1", toolsetVersion: "1", staticInputsRef: "ref" },
};
const initial = {
  cardId: "task", attemptId: "one", expectedRevision: 1, nodeId: "worker",
  engine: "codex", model: "m", worktreeRef: "tree", nowMs: 3,
} as const;
const change = {
  cardId: "task", oldAttemptId: "one", newAttemptId: "two", expectedRevision: 1,
  nodeId: "remote", engine: "agy", model: "n", worktreeRef: "next", nowMs: 8,
} as const;

function receipt(status: WorkerReceipt["status"]): WorkerReceipt {
  return { taskId: "task", nodeId: "worker", engine: "codex", status, summary: status,
    artifactRefs: ["artifact://worker/task/report"], finishedAt: 5 };
}

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "holt-cards-"));
  const file = initDataDir(root).paths.dbFile;
  const store = HoltStateStore.open(file);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  assert.equal(store.db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
  store.tasks.create(dispatch);
  return { store, file };
}

function running(t: TestContext) {
  const fixture = setup(t);
  const { cards } = fixture.store;
  cards.adoptLegacyTask("task", spec, 2);
  cards.createInitialAttempt(initial);
  cards.transitionManagedTask("task", "one", "running", 4);
  return fixture;
}

function enqueue(store: HoltStateStore, sourceEventId: string) {
  const event = store.ingressInbox.enqueue({
    sourceEventId, laneKey: "lane", priority: "normal", category: "prompt", payload: {}, createdAt: 5,
  });
  store.db.prepare(`
    INSERT INTO card_inbox (ingress_seq, card_id, mode, guidance, created_at, updated_at)
    VALUES (?, 'task', 'direct', 'Check', 5, 5)
  `).run(event.record.inboxSeq);
}

test("immediate transactions roll back throws and reject asynchronous results before commit", t => {
  const { store: { db, tasks } } = setup(t);
  const write = () => db.exec("UPDATE task_ledger SET summary = 'uncommitted'");
  const before = tasks.get("task");
  const unchanged = () => {
    assert.equal(db.isTransaction, false);
    assert.deepEqual(tasks.get("task"), before);
  };
  assert.throws(() => inImmediateTx(db, () => {
    write();
    throw new Error("aborted");
  }), /aborted/);
  unchanged();
  const error = { name: "TypeError", message: "inImmediateTx requires a synchronous callback" };
  // @ts-expect-error Async callbacks must also be rejected by the type checker.
  assert.throws(() => inImmediateTx(db, async () => write()), error);
  unchanged();
  assert.throws(() => inImmediateTx(db, () => {
    write();
    return { then() {} };
  }), error);
  unchanged();
});

test("an adopted task awaiting approval keeps its status until resumed", t => {
  const { store: { cards, tasks } } = setup(t);
  tasks.transition("task", "running", 2);
  tasks.transition("task", "waiting_approval", 3);
  cards.adoptLegacyTask("task", spec, 4);
  cards.createInitialAttempt({ ...initial, nowMs: 5 });
  cards.markAttemptReady("task", "one", 6);
  assert.equal(tasks.get("task")?.status, "waiting_approval");
  assert.throws(() => cards.switchAttempt(change), /conflict/);
  cards.transitionManagedTask("task", "one", "running", 9);
  assert.equal(tasks.get("task")?.status, "running");
});

for (const [column, value] of [["node_id", "remote"], ["engine", "agy"]] as const) {
  test(`managed transitions and receipts reject ledger ${column} drift`, t => {
    const { store: { db, cards, tasks } } = running(t);
    db.prepare(`UPDATE task_ledger SET ${column} = ? WHERE task_id = 'task'`).run(value);
    const snapshot = () => [tasks.get("task"), cards.get("task"), cards.listAttempts("task")];
    const before = snapshot();
    assert.throws(() => cards.transitionManagedTask("task", "one", "failed", 6), /Ledger .* mismatch/);
    assert.deepEqual(snapshot(), before);
    assert.throws(() => cards.recordAttemptReceipt("task", {
      attemptId: "one", receipt: receipt("failed"),
    }, 6), /Ledger .* mismatch/);
    assert.deepEqual(snapshot(), before);
  });
}

test("active digests reject invalid stored paths just like full cards", t => {
  const { store: { db, cards } } = running(t);
  db.exec("SAVEPOINT corrupt_paths");
  try {
    db.exec(`DROP TRIGGER validate_task_cards_UPDATE;
      UPDATE task_cards SET paths_json = '["../file"]' WHERE card_id = 'task'`);
    assert.throws(() => cards.get("task"));
    assert.throws(() => cards.listActiveBySession("session"));
  } finally {
    db.exec("ROLLBACK TO corrupt_paths; RELEASE corrupt_paths");
  }
});

test("legacy transition works until adoption, which requires an active unmanaged task", t => {
  const { store: { cards, tasks } } = setup(t);
  assert.equal(cards.get("task"), undefined);
  assert.throws(() => cards.adoptLegacyTask("missing", spec, 2), /not found/);
  tasks.create({ ...dispatch, taskId: "legacy" });
  tasks.transition("legacy", "running", 2);
  assert.equal(tasks.get("legacy")?.status, "running");
  tasks.transition("legacy", "done", 3);
  assert.throws(() => cards.adoptLegacyTask("legacy", spec, 4), /terminal/);
  const card = cards.adoptLegacyTask("task", spec, 2);
  assert.deepEqual(card, { ...spec, cardId: "task", revision: 1, sessionId: "session",
    status: "queued", goal: "Report", constraints: ["Read only"], workspaceRef: "repo",
    artifactRefs: [], createdAt: 1, updatedAt: 1 });
  assert.deepEqual(cards.listAttempts("task"), []);
  assert.throws(() => cards.adoptLegacyTask("task", spec, 3), /already managed/);
  assert.throws(() => tasks.transition("task", "running", 3), /SqliteTaskCardStore with Attempt fencing/);
  assert.equal(tasks.get("task")?.status, "queued");
});

test("session lists order managed cards and expose frozen active digests", t => {
  const { store: { cards, tasks } } = running(t);
  for (const taskId of ["b", "a", "legacy"]) {
    tasks.create({ ...dispatch, taskId });
    if (taskId !== "legacy") cards.adoptLegacyTask(taskId, spec, 2);
  }
  assert.deepEqual(cards.listActiveBySession("session").map(c => c.cardId), ["task", "a", "b"]);
  cards.transitionManagedTask("task", "one", "done", 6);
  assert.deepEqual(cards.listBySession("session").map(c => c.cardId), ["task", "a", "b"]);
  const active = cards.listActiveBySession("session");
  assert.deepEqual(active, ["a", "b"].map(cardId => ({ cardId, sessionId: "session",
    status: "queued", scopeSummary: spec.scopeSummary, paths: spec.paths })));
  assert.ok(active.every(c => Object.isFrozen(c) && Object.isFrozen(c.paths)));
  assert.deepEqual(cards.listBySession("other"), []);
});

test("switch preserves history, fences late writes and projects the new worker", t => {
  const { store: { cards, tasks, routes } } = setup(t);
  const routeKey = buildRouteKey("web_client", "client_session", "client");
  routes.upsert({ routeKey, bindingType: "permanent_session", channel: "web_client",
    sessionId: "session", targetKind: "worker_task", activeTaskId: "task",
    nodeId: "local", engine: "pi", updatedAt: 1 });
  cards.adoptLegacyTask("task", spec, 2);
  assert.equal(cards.createInitialAttempt(initial).phase, "preparing");
  assert.equal(routes.getByKey(routeKey)?.nodeId, "worker");
  assert.throws(() => cards.createInitialAttempt(initial), /already exists/);
  assert.equal(cards.markAttemptReady("task", "one", 2).updatedAt, 3);
  assert.throws(() => cards.markAttemptReady("task", "one", 5));
  cards.transitionManagedTask("task", "one", "running", 4, { artifactRefs: receipt("blocked").artifactRefs });
  assert.throws(() => cards.switchAttempt({ ...change, oldAttemptId: "wrong" }), /conflict/);
  assert.throws(() => cards.switchAttempt({ ...change, updatedSpec: { paths: ["../bad"] } }));
  assert.equal(cards.get("task")?.revision, 1);
  assert.equal(cards.getAttempt("one")?.phase, "ready");
  const prefix = { ...spec.prefix, staticPrefixHash: "b".repeat(64) };
  const { card, attempt } = cards.switchAttempt({ ...change, updatedSpec: { prefix, scopeSummary: "New" } });
  assert.equal(card.status, "running");
  assert.equal(card.scopeSummary, "New");
  assert.equal(card.activeAttemptId, "two");
  assert.equal(attempt.cardRevision, 2);
  assert.equal(attempt.phase, "preparing");
  assert.deepEqual(attempt.prefix, prefix);
  assert.equal(routes.getByKey(routeKey)?.engine, "agy");
  assert.equal(tasks.get("task")?.nodeId, "remote");
  assert.deepEqual(tasks.get("task")?.artifactRefs, []);
  const history = cards.listAttempts("task");
  assert.deepEqual(history.map(a => a.phase), ["superseded", "preparing"]);
  assert.deepEqual(history[0]?.prefix, spec.prefix);
  assert.deepEqual(history[0]?.artifactRefs, receipt("blocked").artifactRefs);
  assert.throws(() => cards.switchAttempt(change), /conflict/);
  const ledger = tasks.get("task");
  const route = routes.getByKey(routeKey);
  assert.throws(() => cards.switchAttempt({
    ...change, oldAttemptId: "two", newAttemptId: "three", expectedRevision: 1,
    nodeId: "worker", engine: "codex", nowMs: 9,
  }), /conflict/);
  assert.equal(cards.get("task")?.revision, 2);
  assert.equal(cards.getCurrentAttempt("task")?.attemptId, "two");
  assert.equal(cards.getAttempt("three"), undefined);
  assert.deepEqual(cards.listAttempts("task"), history);
  assert.deepEqual(tasks.get("task"), ledger);
  assert.deepEqual(routes.getByKey(routeKey), route);
  const updated = cards.transitionManagedTask("task", "two", "waiting_approval", 9,
    { artifactRefs: ["artifact://remote/task/new"] });
  assert.throws(() => cards.recordAttemptReceipt("task", { attemptId: "one", receipt: receipt("failed") }, 10),
    /superseded/);
  assert.throws(() => cards.transitionManagedTask("task", "one", "failed", 10));
  assert.deepEqual(cards.get("task"), updated);
  assert.deepEqual(tasks.get("task")?.artifactRefs, updated.artifactRefs);
});

test("two WAL connections racing the same revision commit exactly one switch", async t => {
  const { store, file } = running(t);
  const source = `
    import { parentPort, workerData } from "node:worker_threads";
    import { HoltStateStore } from "${new URL("./index.js", import.meta.url)}";
    const store = HoltStateStore.open(workerData.file);
    parentPort.once("message", () => {
      try {
        store.cards.switchAttempt(workerData.input);
        parentPort.postMessage("won");
      } catch (error) {
        if (!/Switch conflict/.test(error.message)) throw error;
        parentPort.postMessage("lost");
      } finally { store.close(); }
    });
    parentPort.postMessage("ready");
  `;
  const workers = ["two", "three"].map(newAttemptId => new Worker(
    new URL("data:text/javascript," + encodeURIComponent(source)),
    { workerData: { file, input: { ...change, newAttemptId, worktreeRef: newAttemptId } } },
  ));
  try {
    await Promise.all(workers.map(w => once(w, "message")));
    const results = workers.map(w => once(w, "message"));
    workers.forEach(w => w.postMessage("go"));
    assert.deepEqual((await Promise.all(results)).flat().sort(), ["lost", "won"]);
    assert.equal(store.cards.get("task")?.revision, 2);
    assert.equal(store.cards.listAttempts("task").length, 2);
  } finally {
    await Promise.all(workers.map(w => w.terminate()));
  }
});

for (const status of ["failed", "done"] as const) {
  test(`blocked, approval, resume and ${status} project receipts and close the attempt`, t => {
    const { store: { cards, tasks } } = running(t);
    const record = (value: WorkerReceipt["status"]) =>
      cards.recordAttemptReceipt("task", { attemptId: "one", receipt: receipt(value) }, 6);
    assert.equal(record("blocked").card.status, "running");
    assert.equal(tasks.get("task")?.summary, "blocked");
    assert.equal(record("need_approval").card.status, "waiting_approval");
    assert.throws(() => record("blocked"), /running/);
    assert.throws(() => cards.switchAttempt(change), /conflict/);
    cards.transitionManagedTask("task", "one", "running", 7);
    const result = record(status);
    assert.equal(result.card.status, status);
    assert.equal(result.attempt.phase, "closed");
    assert.deepEqual(result.attempt.artifactRefs, receipt(status).artifactRefs);
    assert.equal(tasks.get("task")?.summary, status);
    assert.deepEqual(tasks.get("task")?.artifactRefs, result.attempt.artifactRefs);
    assert.throws(() => record(status), /closed/);
  });
}

test("open messages fence completion, claims fence switches and applying fences cancellation", t => {
  const { store } = running(t);
  const { cards, db } = store;
  enqueue(store, "first");
  const complete = () => cards.recordAttemptReceipt("task", { attemptId: "one", receipt: receipt("done") }, 7);
  assert.throws(complete, /open inbox/);
  db.exec("UPDATE card_inbox SET status='claimed', claim_epoch=1, attempt_id='one', lease_until=20");
  assert.throws(complete, /open inbox/);
  assert.throws(() => cards.transitionManagedTask("task", "one", "done", 7), /open inbox/);
  assert.throws(() => cards.switchAttempt(change), /claimed/);
  db.exec("UPDATE card_inbox SET applying_at=6, lease_until=NULL");
  enqueue(store, "second");
  assert.throws(() => cards.transitionManagedTask("task", "one", "cancelled", 8), /applying/);
  assert.equal(cards.get("task")?.status, "running");
  assert.equal(db.prepare("SELECT count(*) AS n FROM card_inbox WHERE status='queued'").get()?.n, 1);
  db.exec("UPDATE card_inbox SET status='acted', receipt_id='r' WHERE status='claimed'");
  cards.transitionManagedTask("task", "one", "cancelled", 9);
  assert.equal(cards.getCurrentAttempt("task")?.phase, "closed");
  assert.equal(db.prepare("SELECT withdraw_reason FROM card_inbox WHERE status='withdrawn'").get()?.withdraw_reason,
    "task_cancelled");
});

test("invalid specs, attempt inputs and foreign artifacts leave stored data unchanged", t => {
  const { store: { cards } } = setup(t);
  for (const patch of [{ paths: ["../file"] }, { fallbacks: [...spec.fallbacks, ...spec.fallbacks] },
    { prefix: { ...spec.prefix, staticPrefixHash: "xyz" } }]) {
    assert.throws(() => cards.adoptLegacyTask("task", { ...spec, ...patch }, 2));
  }
  cards.adoptLegacyTask("task", spec, 2);
  for (const patch of [{ model: " " }, { worktreeRef: "a\0b" }, { expectedRevision: 0 },
    { nodeId: "../node" }, { attemptId: "/" }, { nowMs: 1.5 }, { expectedRevision: 2 }]) {
    assert.throws(() => cards.createInitialAttempt({ ...initial, ...patch }));
  }
  cards.createInitialAttempt(initial);
  for (const uri of ["artifact://other/task/file", "artifact://worker/other/file"] as const) {
    assert.throws(() => cards.transitionManagedTask("task", "one", "running", 5, { artifactRefs: [uri] }));
  }
  assert.throws(() => cards.recordAttemptReceipt("task", { attemptId: "one",
    receipt: { ...receipt("failed"), engine: "pi" } }, 6), /mismatch/);
  assert.equal(cards.get("task")?.status, "queued");
});

test("initial assignment preserves same-node legacy refs while the attempt starts empty", t => {
  const { store: { cards, tasks } } = setup(t);
  tasks.transition("task", "running", 2, { artifactRefs: ["artifact://local/task/legacy"] });
  const card = cards.adoptLegacyTask("task", spec, 2);
  assert.deepEqual(card.artifactRefs, ["artifact://local/task/legacy"]);
  cards.createInitialAttempt({ ...initial, nodeId: "local" });
  assert.deepEqual(cards.get("task")?.artifactRefs, []);
  assert.deepEqual(tasks.get("task")?.artifactRefs, card.artifactRefs);
});
