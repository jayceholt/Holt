import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { initDataDir } from "@holt/bootstrap";
import { computeStaticPrefixHash, workerReceiptId, type WorkerReceiptEnvelope, type ReceiptReadyEvent } from "@holt/contracts";
import { HoltStateStore, SqliteCardRoutingTxBridge, SqliteCoordinatorCardInboxTx } from "@holt/state-store";
import { TaskScheduler } from "@holt/task-coordinator";
import { createReceiptHandler, MailboxRelay, ReceiptEvents, ReportPump, type IntakePorts } from "./index.js";

export function fixture(t: TestContext, baseOid?: string) {
  const root = mkdtempSync(join(tmpdir(), "relay-"));
  const file = initDataDir(root).paths.dbFile;
  const state = HoltStateStore.open(file);
  t.after(() => { state.close(); rmSync(root, { recursive: true, force: true }); });
  const { db, coordinator: store, workerReceipts: receipts } = state;
  const clock = { time: 12 };
  const now = () => clock.time;
  const cardInbox = new SqliteCoordinatorCardInboxTx(db);
  store.scheduling.registerNode({ nodeId: "local", label: "Local", os: "linux", status: "online",
    lastHeartbeatAt: 10, engines: ["codex"], tags: [] });
  store.setLimit({ scopeId: "local", maxSlots: 1, workspaceRefs: ["repo"] });
  const prefix = { staticPrefixHash: computeStaticPrefixHash(["system"]), promptVersion: "p",
    toolsetVersion: "t", staticInputsRef: "inputs" };
  const bridge = new SqliteCardRoutingTxBridge({ db, now, defaultEngine: "codex", managedPlan: {
    baseOid: baseOid ?? "b".repeat(40), workspaceRef: "repo", model: "fixture", prefix, prefixManifestRef: "manifest" } });
  bridge.create("task", { title: "Title", brief: "Goal" }, "interactive", 1);
  const sessionId = String(db.prepare("SELECT session_id FROM task_ledger").get()!.session_id);
  const options = { store, cardInbox, now, workerRuntime: true };
  const scheduler = new TaskScheduler(options);
  const slot = scheduler.reserveNext()!;
  const { fence } = slot;
  if (!baseOid) assert.ok(scheduler.confirmStarted(fence).ok);
  const eventId = workerReceiptId(fence, 1);
  const envelope: WorkerReceiptEnvelope = { version: 1, kind: "worker.receipt", receiptId: eventId,
    fence, turnNo: 1, engine: "codex", phase: "done", summary: "Built", artifactRefs: [],
    tokenUsage: { inputTokens: 3, outputTokens: null, cacheReadTokens: 0 }, appliedClaim: null, finishedAt: 12 };
  const errors: unknown[] = [];
  const ports: IntakePorts = { store: receipts, now, attempts: store.attempts, cardInbox,
    authorize: e => e.fence.attemptId === fence.attemptId, alarm: error => { errors.push(error); },
    artifacts: { async verify() { return { kind: "unavailable" }; } } };
  const relay = new MailboxRelay(ports);
  const events = new ReceiptEvents();
  const delivered: ReceiptReadyEvent[] = [];
  events.subscribe(event => { delivered.push(event); });
  const reportPorts = { ...ports, deliver: events.deliver, redact: (text: string) => text,
    llm: { async summarizeReceipt() { return { text: "Report" }; } } };
  const reports = new ReportPump(reportPorts);
  const stop = () => store.scheduling.confirmStopped(fence, now, { cardInbox });
  async function serve() {
    const server = createServer(createReceiptHandler({ reports, store: receipts, now, subscribe: events.subscribe,
      async workspace() { return { tasks: [], messages: [], approvals: [] }; },
      async authenticate(req) {
        if (req.headers.authorization === "Bearer valid") return { sessionId, actorId: "human" };
        if (req.headers.authorization === "Bearer other") return { sessionId: "other", actorId: "stranger" };
      } }));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.close(); server.closeAllConnections(); });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return (path: string, token = "valid", method = "GET") => fetch("http://127.0.0.1:" + address.port + path,
      { method, headers: { authorization: "Bearer " + token, "x-session-id": sessionId, "x-actor-id": "fake" } });
  }
  return { bridge, root, file, state, db, clock, now, options, scheduler, slot, fence, eventId, sessionId, receipts,
    envelope, errors, ports, relay, reportPorts, reports, delivered, stop, serve };
}
