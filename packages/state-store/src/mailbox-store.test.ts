import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { initDataDir } from "@holt/bootstrap";
import { buildRouteKey, type MailboxDirection } from "@holt/contracts";
import { HoltStateStore } from "./index.js";

function storeTest(name: string, check: (store: HoltStateStore, file: string) => void) {
  test(name, () => {
    const root = mkdtempSync(join(tmpdir(), "holt-mailbox-"));
    let store: HoltStateStore | undefined;
    try {
      const file = initDataDir(root).paths.dbFile;
      store = HoltStateStore.open(file);
      check(store, file);
    } finally {
      if (store?.db.isOpen) store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

function event(eventId: string, direction: MailboxDirection = "inbound", createdAt = 10) {
  return { eventId, direction, taskId: "task", nodeId: "local", payload: { items: [1] }, createdAt };
}

storeTest("enqueue validates input and round-trips independent payloads", ({ mailbox }) => {
  assert.equal(mailbox.get("missing"), undefined);
  for (const direction of ["inbound", "outbound"] as const) {
    const input = event(direction, direction);
    const saved = mailbox.enqueue(input);
    assert.deepEqual(saved, { ...input, consumed: false });
    input.payload.items.push(2);
    assert.deepEqual(saved.payload, { items: [1] });
    assert.deepEqual(mailbox.get(input.eventId), saved);
    assert.throws(() => mailbox.enqueue(input), /UNIQUE/);
  }
  assert.throws(() => mailbox.enqueue(event("")), /Invalid MailboxEnqueueInput/);
});

storeTest("pending events survive reopening in timestamp and ID order until ack", (store, file) => {
  const b = store.mailbox.enqueue(event("b"));
  const a = store.mailbox.enqueue(event("a"));
  const c = store.mailbox.enqueue(event("c", "outbound", 5));
  assert.deepEqual(store.mailbox.listPending(), [c, a, b]);
  assert.equal(store.mailbox.get("c")?.consumed, false);
  store.close();

  const reopened = HoltStateStore.open(file);
  try {
    const { mailbox } = reopened;
    assert.deepEqual(mailbox.listPending(), [c, a, b]);
    assert.equal(mailbox.ack("c"), true);
    assert.equal(mailbox.get("c")?.consumed, true);
    assert.deepEqual(mailbox.listPending(), [a, b]);
    assert.equal(mailbox.ack("c"), false);
    assert.equal(mailbox.ack("missing"), false);
  } finally {
    reopened.close();
  }
});

storeTest("listPending filters before limiting and rejects invalid arguments", ({ mailbox }) => {
  const a = mailbox.enqueue(event("a", "outbound"));
  const b = mailbox.enqueue(event("b"));
  mailbox.enqueue(event("c"));
  assert.deepEqual(mailbox.listPending("outbound"), [a]);
  assert.deepEqual(mailbox.listPending("inbound", 1), [b]);
  assert.deepEqual(mailbox.listPending(undefined, 2), [a, b]);
  assert.throws(() => mailbox.listPending("bad" as MailboxDirection), RangeError);
  for (const limit of [0, -1, 1.5, NaN]) {
    assert.throws(() => mailbox.listPending(undefined, limit), RangeError);
  }
});

test("open rejects an uninitialized database", () => {
  const root = mkdtempSync(join(tmpdir(), "holt-empty-"));
  try {
    const file = join(root, "empty.sqlite");
    new DatabaseSync(file).close();
    assert.throws(() => HoltStateStore.open(file), {
      message: "Holt database missing required tables: route_entries, task_ledger, mailbox_events. Run initDataDir first.",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

storeTest("open configures SQLite and connects routes, tasks and mailbox", (store) => {
  const { db, routes, tasks, mailbox } = store;
  assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
  assert.equal(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys, 1);
  assert.equal(db.prepare("PRAGMA busy_timeout").get()?.timeout, 5000);

  const task = tasks.create({
    taskId: "task", sessionId: "session", nodeId: "local", engine: "pi",
    goal: "Write a report", constraints: [], workspaceRef: "workspace", memoryHints: [], createdAt: 10,
  });
  const routeKey = buildRouteKey("web_client", "client_session", "client");
  routes.upsert({
    routeKey, bindingType: "permanent_session", channel: "web_client",
    sessionId: task.sessionId, targetKind: "worker_task", activeTaskId: task.taskId,
    nodeId: task.nodeId, engine: task.engine, updatedAt: 10,
  });
  mailbox.enqueue({ ...event("dispatch"), taskId: task.taskId, nodeId: task.nodeId });
  const [pending] = mailbox.listPending();
  assert.ok(pending);
  assert.equal(routes.findByActiveTaskId(pending.taskId, 10)?.routeKey, routeKey);
  assert.equal(tasks.get(pending.taskId)?.nodeId, pending.nodeId);
  assert.equal(mailbox.ack(pending.eventId), true);
});
