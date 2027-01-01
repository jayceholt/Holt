import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { initDataDir } from "@holt/bootstrap";
import { HoltStateStore, SqliteFeishuBotStore } from "@holt/state-store";
import { computeFeishuScope, createFeishuWebhookServer, handleWebhookRequest } from "./index.js";

const binding = { principalId: "p", actorId: "a", openId: "u", allowedChatIds: ["chat"],
  bearerEnv: "USER_ONE", bearerToken: randomUUID() };
const config = { appId: "app", tenantKey: "tenant", verificationToken: randomUUID(), encryptKey: randomUUID(),
  appSecret: randomUUID(), bindings: [binding], webhookHost: "127.0.0.1", webhookPort: 0,
  cpBaseUrl: "http://localhost", cpOrigin: "http://localhost", dbFile: "" };
const scope = computeFeishuScope({ ...config, ...binding });
const header = { app_id: "app", tenant_key: "tenant", token: config.verificationToken,
  event_id: "prompt", event_type: "im.message.receive_v1" };
const message = { message_id: "m", chat_id: "chat", message_type: "text", content: JSON.stringify({ text: "hello" }),
  thread_id: "thread", parent_id: "parent", root_id: "root", mentions: [{ key: "@u", name: "User", extra: true }] };
const sender = { sender_type: "user", sender_id: { open_id: "u" } };
const prompt = { schema: "2.0", header, event: { sender, message } };
const click = { schema: "2.0", header: { ...header, event_id: "action", event_type: "card.action.trigger" },
  event: { operator: { open_id: "u" }, context: { open_chat_id: "chat", open_message_id: "out" },
    action: { value: { actionId: "ok", decision: "reject", expectedRevision: 999 } } } };
const encryptedBodies = new Map<unknown, Buffer>();
function encryptBody(body: unknown) {
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-cbc", createHash("sha256").update(config.encryptKey).digest(), iv);
  const encrypt = Buffer.concat([iv, cipher.update(JSON.stringify(body)), cipher.final()]).toString("base64");
  return Buffer.from(JSON.stringify({ encrypt }));
}
function sign(body: unknown) {
  // Retries resend the original ciphertext with a fresh signature.
  const rawBody = encryptedBodies.get(body) ?? encryptBody(body);
  encryptedBodies.set(body, rawBody);
  const nonce = randomUUID();
  const signature = createHash("sha256").update("1" + nonce + config.encryptKey).update(rawBody).digest("hex");
  return { rawBody, headers: { "x-lark-request-timestamp": "1", "x-lark-request-nonce": nonce, "x-lark-signature": signature } };
}
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "holt-webhook-"));
  const state = HoltStateStore.open(initDataDir(root).paths.dbFile);
  t.after(() => { state.close(); rmSync(root, { recursive: true, force: true }); });
  const store = new SqliteFeishuBotStore(state.db);
  let count = 0;
  const options = { config, store, now: () => 1000, onAccepted: () => { count++; } };
  return { state, options, count: () => count, send: (body: unknown) => handleWebhookRequest(options, sign(body)) };
}
test("ACK follows persistence, retries deduplicate and conflicts fail", t => {
  const { options: { store }, send, count } = fixture(t);
  assert.equal(send({ ...prompt, event: { sender, message: { ...message, chat_id: "outside" } } }).status, 403);
  assert.equal(send({ ...prompt, event: { sender: { sender_type: "app" } } }).status, 200);
  assert.equal(count(), 0);
  for (let i = 0; i < 2; i++) assert.deepEqual(send(prompt), { status: 200, body: { code: 0 } });
  assert.equal(send({ ...prompt, extra: true }).status, 409);
  assert.equal(count(), 1);
  const jobs = store.claimBatch(1000, 10, 5000);
  assert.equal(jobs.length, 1);
  const payload = jobs[0]!.payloadJson;
  for (const secret of [config.verificationToken, config.encryptKey, binding.bearerToken]) assert.ok(!payload.includes(secret));
  const job = JSON.parse(payload);
  assert.equal(job.scope, scope);
  assert.equal(job.type, "ingress_prompt");
  assert.deepEqual(job.request, { messageId: "m", chatId: "chat", text: "hello", threadId: "thread",
    rootMessageId: "root", replyToMessageId: "parent", mentions: [{ key: "@u", name: "User" }] });
});
test("card toast uses stored decision and DB failures never ACK either path", t => {
  const { state, options: { store }, count, send } = fixture(t);
  assert.deepEqual(send(click).body, { toast: { type: "info", content: "无效操作" } });
  assert.equal(count(), 0);
  const { inboxSeq } = state.ingressInbox.enqueue({ sourceEventId: "e", laneKey: "chat",
    priority: "normal", category: "prompt", payload: {}, createdAt: 1 }).record;
  store.bindTurnInTx({ scope, inboxSeq, messageId: "m", rootMessageId: "m", chatId: "chat",
    conversationKey: "key", turnId: "turn", now: 1 });
  const action = { kind: "approval", approvalId: "ref", decision: "approve", expectedRevision: 1 };
  store.saveCard({ scope, kind: "approval", refId: "ref", openMessageId: "out", originMessageId: "m",
    revision: 1, state: "active", updatedAt: 2, actionsJson: JSON.stringify({ ok: action }) });
  for (let i = 0; i < 2; i++) assert.deepEqual(send(click).body, { toast: { type: "info", content: "处理中..." } });
  assert.equal(send({ ...click, extra: true }).status, 409);
  assert.deepEqual(JSON.parse(store.claimBatch(1000, 1, 1000)[0]!.payloadJson).action, action);
  state.db.exec("PRAGMA query_only = ON");
  assert.equal(send(prompt).status, 503);
  assert.equal(send(click).status, 503);
  assert.equal(count(), 1);
});
test("HTTP routing, bounded body and fixed request window", async t => {
  const { options } = fixture(t);
  const api = createFeishuWebhookServer({ ...options, maxBodyBytes: 1024, rateLimit: { windowMs: 1000, maxRequests: 2 } });
  await api.start();
  try {
    const url = api.url + "/feishu/webhook";
    assert.equal((await fetch(api.url)).status, 404);
    assert.equal((await fetch(url)).status, 405);
    const { headers, rawBody } = sign(prompt);
    assert.equal((await fetch(url, { method: "POST", headers, body: rawBody })).status, 200);
    assert.equal((await fetch(url, { method: "POST", body: "x".repeat(1025) })).status, 413);
    assert.equal((await fetch(url, { method: "POST" })).status, 429);
  } finally { await api.close(); }
});
