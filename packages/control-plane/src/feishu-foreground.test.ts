import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { initDataDir } from "@holt/bootstrap";
import { BufferedRouterOrchestrator } from "@holt/router";
import { HoltStateStore, SqliteIngressInboxStore } from "@holt/state-store";
import { prepareForegroundInbox, repairExhaustedForegroundTurns } from "./runtime.js";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "holt-foreground-"));
  const store = HoltStateStore.open(initDataDir(root).paths.dbFile);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const q = store.ingressInbox;
  function prompt(id: string, channel = "feishu", principalId = "user",
    source = channel === "feishu" ? "feishu_prompt" : "web_prompt", category: "prompt" | "command" = "prompt",
    snapshot: object = { actorId: "user", scopes: [] }) {
    return q.enqueue({ sourceEventId: "prompt:" + channel + ":" + id, laneKey: "session:" + channel + ":" + id,
      category, priority: "normal", createdAt: 1, payload: { category, source, correlationId: id, receivedAt: 1,
        envelope: { channel, senderId: "user", messageId: id, conversationKey: id, anchor: {}, text: "hi" },
        ...(principalId && { auth: { principalId, ...snapshot } }) } }).record.inboxSeq;
  }
  const web = prompt("web", "web_client");
  const feishu = prompt("fs");
  const command = prompt("cmd", "feishu", "user", "feishu_prompt", "command");
  const mixed = prompt("mixed", "web_client", "user", "feishu_prompt");
  const status = (seq: number) => q.getBySeq(seq)?.status;
  return { store, q, web, feishu, command, mixed, status, prompt };
}

test("runtime foreground defaults to Web and checks Feishu identity before dispatch", async t => {
  const { store, q, web, feishu, command, mixed, status, prompt } = fixture(t);
  const seen: string[] = [];
  async function drain(allowFeishuForeground?: boolean) {
    const options = prepareForegroundInbox(store, 2, { allowFeishuForeground });
    const router = new BufferedRouterOrchestrator({ ...options, recoverOnStart: false,
      handlers: [{ category: "prompt", async handle(message) { seen.push(message.correlationId); } }] });
    try { await router.start(); await router.drain(); } finally { await router.stop(); }
  }
  await drain();
  assert.deepEqual(seen, ["web"]);
  assert.equal(status(web), "done");
  assert.equal(status(feishu), "pending");
  const forged = prompt("forged", "feishu", "someone");
  const absent = prompt("absent", "feishu", "");
  const invalid = [{ scopes: [] }, { actorId: " ", scopes: [] }, { actorId: "user", scopes: "read" },
    { actorId: "user", scopes: [" "] }, { actorId: "user", scopes: [1] }]
    .map((snapshot, i) => prompt("invalid" + i, "feishu", "user", "feishu_prompt", "prompt", snapshot));
  prompt("again", "web_client");
  await drain(true);
  assert.deepEqual(seen.sort(), ["again", "fs", "web"]);
  assert.equal(status(feishu), "done");
  assert.equal(status(forged), "failed");
  for (const seq of invalid) assert.equal(status(seq), "failed");
  assert.equal(status(absent), "failed");
  assert.deepEqual(q.listPending().map(r => r.inboxSeq), [command, mixed]);
});

test("recovery and exhausted result repair use the same exact source triples", t => {
  const { store, q, web, feishu, command, mixed, status } = fixture(t);
  const legacy = new SqliteIngressInboxStore(store.db, { webOnly: true });
  assert.equal(legacy.claimNext({ nowMs: 2 })?.inboxSeq, web);
  assert.equal(legacy.claimNext({ nowMs: 2 }), undefined);
  assert.equal(q.claimNext({ nowMs: 2, allowedSources: [] }), undefined);
  for (const id of [feishu, command, mixed]) assert.equal(q.claimNext({ nowMs: 2 })?.inboxSeq, id);
  prepareForegroundInbox(store, 3, { maxAttempts: 1 });
  assert.equal(status(web), "failed");
  assert.ok(store.controlResults.getByInboxSeq(web));
  assert.equal(status(feishu), "processing");
  const dual = prepareForegroundInbox(store, 4, { allowFeishuForeground: true, maxAttempts: 1 });
  assert.equal(status(feishu), "failed");
  assert.ok(store.controlResults.getByInboxSeq(feishu));
  for (const id of [command, mixed]) assert.equal(status(id), "processing");
  assert.equal(q.recoverProcessing(5, { maxAttempts: 1 }).failed, 2);
  assert.equal(repairExhaustedForegroundTurns(store, 6, dual.foregroundSources), 0);
  for (const id of [command, mixed]) assert.equal(store.controlResults.getByInboxSeq(id), undefined);
});
