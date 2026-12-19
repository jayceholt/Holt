import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { initDataDir } from "@holt/bootstrap";
import { buildRouteKey, resolveFastPathRoute, type RouteEntry } from "@holt/contracts";
import { SqliteRouteTableStore } from "./index.js";

function storeTest(name: string, check: (store: SqliteRouteTableStore, db: DatabaseSync) => void): void {
  test(name, () => {
    const root = mkdtempSync(join(tmpdir(), "holt-routes-"));
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(initDataDir(root).paths.dbFile);
      check(new SqliteRouteTableStore(db), db);
    } finally {
      db?.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

const session: RouteEntry = {
  routeKey: buildRouteKey("web_client", "client_session", "client"),
  bindingType: "permanent_session",
  channel: "web_client",
  sessionId: "session",
  targetKind: "router_session",
  nodeId: "local",
  engine: "pi",
  updatedAt: 10,
};

const worker: RouteEntry = {
  ...session,
  targetKind: "worker_task",
  activeTaskId: "task",
  engine: "codex",
};

const sticky: RouteEntry = {
  ...worker,
  routeKey: buildRouteKey("feishu", "dm", "chat"),
  bindingType: "sticky_dm",
  channel: "feishu",
  stickyUntil: 30,
  updatedAt: 20,
};

storeTest("round-trips optional fields, replaces a binding and deletes once", (store) => {
  store.upsert(session);
  store.upsert(sticky);
  assert.deepEqual(store.getByKey(session.routeKey), session);
  assert.deepEqual(store.getByKey(sticky.routeKey), sticky);
  store.upsert(worker);
  assert.deepEqual(store.getByKey(session.routeKey), worker);
  store.upsert(session);
  assert.deepEqual(store.getByKey(session.routeKey), session);
  assert.equal(store.deleteByKey(session.routeKey), true);
  assert.equal(store.getByKey(session.routeKey), undefined);
  assert.equal(store.deleteByKey(session.routeKey), false);
});

storeTest("lists only the requested session by newest update then ascending key", (store) => {
  const first = { ...session, routeKey: buildRouteKey("web_client", "client_session", "a") };
  store.upsert(session);
  store.upsert(first);
  store.upsert(sticky);
  store.upsert({ ...sticky, routeKey: buildRouteKey("feishu", "dm", "other"), sessionId: "other" });
  assert.deepEqual(store.listBySession("session"), [sticky, first, session]);
});

storeTest("selects the newest task across channels and breaks ties by key", (store) => {
  const newer = { ...worker, updatedAt: 21 };
  store.upsert(newer);
  store.upsert(sticky);
  assert.deepEqual(store.findByActiveTaskId("task", 25), newer);
  store.upsert({ ...worker, updatedAt: 20 });
  assert.deepEqual(store.findByActiveTaskId("task", 25), sticky);
  assert.equal(store.findByActiveTaskId("other", 25), undefined);
});

storeTest("includes the expiry instant and falls back after expiry", (store) => {
  store.upsert(worker);
  store.upsert(sticky);
  assert.deepEqual(store.findByActiveTaskId("task", 30), sticky);
  assert.deepEqual(store.findByActiveTaskId("task", 31), worker);
});

storeTest("prunes only expired DMs and returns the deleted count", (store) => {
  const expired = { ...sticky, routeKey: buildRouteKey("feishu", "dm", "old"), stickyUntil: 29 };
  store.upsert(session);
  store.upsert(sticky);
  store.upsert(expired);
  assert.equal(store.pruneExpired(30), 1);
  assert.deepEqual(store.listBySession("session"), [sticky, session]);
  assert.equal(store.pruneExpired(30), 0);
});

storeTest("rejects invalid timestamps for lookup and pruning", (store) => {
  for (const now of [NaN, -1, Infinity]) {
    assert.throws(() => store.findByActiveTaskId("task", now), RangeError);
    assert.throws(() => store.pruneExpired(now), RangeError);
  }
});

storeTest("rejects invalid entries before replacing a stored route", (store) => {
  store.upsert(sticky);
  assert.throws(() => store.upsert({ ...sticky, stickyUntil: 1 }), /Invalid RouteEntry/);
  assert.throws(() => store.upsert({ ...sticky, sessionId: "session\0x" }), RangeError);
  assert.throws(() => store.upsert({ ...sticky, stickyUntil: 2 ** 53 }), RangeError);
  assert.deepEqual(store.getByKey(sticky.routeKey), sticky);
});

storeTest("all route reads reject invalid stored bindings", (store, db) => {
  store.upsert(sticky);
  db.exec("DROP TRIGGER validate_route_entries_UPDATE; UPDATE route_entries SET channel = 'cli'");
  assert.throws(() => store.getByKey(sticky.routeKey), /Invalid route_entries row/);
  assert.throws(() => store.listBySession("session"), /Invalid route_entries row/);
  assert.throws(() => store.findByActiveTaskId("task", 25), /Invalid route_entries row/);
});

storeTest("fast-path routing steers a worker via a cross-channel SQLite lookup", (store) => {
  store.upsert(sticky);
  const decision = resolveFastPathRoute({
    messageId: "message",
    channel: "web_client",
    senderId: "sender",
    conversationKey: "web",
    text: "continue",
    attachments: [],
    anchor: { explicitTaskId: "task" },
    receivedAt: 25,
  }, store, 25);
  assert.equal(decision?.mode, "fast_table");
  assert.equal(decision?.action, "steer_worker");
  assert.equal(decision?.matchedRouteKey, sticky.routeKey);
  assert.equal(decision?.activeTaskId, "task");
});
