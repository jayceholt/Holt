import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { initDataDir } from "@holt/bootstrap";
import { HoltStateStore, SqliteFeishuBotStore } from "@holt/state-store";
import { computeFeishuScope, ControlPlaneClient, FeishuClient, runJobWorker } from "./index.js";

const binding = { openId: "u", principalId: "p", actorId: "a", bearerEnv: "ONE", bearerToken: randomUUID() };
const config = { appId: "app", tenantKey: "tenant", bindings: [binding] };
const scope = computeFeishuScope({ ...config, ...binding });
const idempotencyKey = randomUUID(), openMessageId = "out";
const prompt = { type: "ingress_prompt", request: { chatId: "chat", messageId: "m", text: "hi" } };
const card = { scope, refId: "ref", revision: 1, updatedAt: 0, originMessageId: "m", actionsJson: "{}" };
function fixture(t: TestContext, respond: () => Response | Promise<Response>, patchFails = false) {
  const root = mkdtempSync(join(tmpdir(), "holt-delivery-"));
  const state = HoltStateStore.open(initDataDir(root).paths.dbFile);
  const store = new SqliteFeishuBotStore(state.db);
  const { inboxSeq } = state.ingressInbox.enqueue({ sourceEventId: "m", laneKey: "chat",
    priority: "normal", category: "prompt", payload: {}, createdAt: 0 }).record;
  store.bindTurnInTx({ scope, messageId: "m", rootMessageId: "m", chatId: "chat", conversationKey: "key",
    inboxSeq, turnId: "turn", now: 0 });
  let time = 1;
  const keys: (string | null)[] = [], revisions: number[] = [], messages: string[] = [], uuids: string[] = [];
  const controlClient = new ControlPlaneClient({ cpBaseUrl: "http://localhost", cpOrigin: "http://localhost",
    fetch: async (_, init) => {
      keys.push(new Headers(init?.headers).get("Idempotency-Key"));
      revisions.push(JSON.parse(String(init?.body)).expectedRevision);
      return respond();
    } });
  const feishuClient = new FeishuClient({ tokenProvider: { getToken: async () => randomUUID(), invalidate() {} },
    fetch: async (url, init) => {
      if (init?.method === "PATCH") {
        assert.ok(String(url).endsWith("/messages/out"));
        messages.push(JSON.parse(String(init.body)).content);
        if (patchFails && messages.length === 1) return Response.json({}, { status: 503 });
      } else if (uuids.push(JSON.parse(String(init?.body)).uuid) === 1) throw new Error("timeout");
      return Response.json({ code: 0, data: { message_id: openMessageId } });
    } });
  const worker = runJobWorker({ config, store, controlClient, feishuClient, now: () => time, random: () => 0 });
  t.after(async () => { await worker.close(); state.close(); rmSync(root, { recursive: true, force: true }); });
  function enqueue(payload: { type: string } & Record<string, unknown>) {
    store.acceptEvent({ scope, eventKey: randomUUID(), kind: payload.type === "outbound_card" ? "outbound" : "webhook",
      now: time, bodyHash: "a".repeat(64), payloadJson: JSON.stringify({ scope, openId: "u", idempotencyKey, ...payload }) });
  }
  const row = () => state.db.prepare("SELECT state, attempts, ready_at FROM feishu_dedup_events ORDER BY seq").get()!;
  return { worker, enqueue, keys, revisions, messages, uuids, store, row, advance(ms: number) { time += ms; } };
}

test("prompt retries with original key and completed rows are pruned", async t => {
  let attempts = 0;
  const f = fixture(t, () => Response.json({}, { status: attempts++ ? 202 : 503 }));
  f.enqueue(prompt);
  await f.worker.step();
  assert.equal(f.row().ready_at, 1001);
  assert.equal(await f.worker.step(), 0);
  f.advance(1000);
  await f.worker.step();
  assert.equal(f.row().state, "done");
  assert.deepEqual(f.keys, [idempotencyKey, idempotencyKey]);
  f.advance(8 * 86_400_000);
  await f.worker.step();
  assert.equal(f.row(), undefined);
});

test("eighth transient failure dead letters", async t => {
  const f = fixture(t, () => Response.json({}, { status: 503 }));
  f.enqueue(prompt);
  for (let i = 0; i < 9; i++) { await f.worker.step(); f.advance(61_000); }
  assert.equal(f.row().state, "dead");
  assert.equal(f.row().attempts, 8);
  assert.equal(f.keys.length, 8);
});

for (const [kind, status, body, expected, label] of [
  ["approval", 200, { outcome: "decided", decision: "approve" }, "resolved", "已批准"],
  ["approval", 200, { outcome: "expired" }, "expired", "审批已过期"],
  ["approval", 200, { outcome: "superseded" }, "stale", "审批已失效"],
  ["approval", 409, { error: { code: "VERSION_CONFLICT" } }, "stale", "状态已变化，按钮已失效"],
  ["choice", 409, { error: { code: "CARD_ARCHIVED" } }, "stale", "目标任务已归档，按钮已失效"],
  ["choice", 410, { error: { code: "CHOICE_EXPIRED" } }, "expired", "选择已过期，请重新发送消息"],
  ["choice", 200, { kind: "posted" }, "resolved", "已选择任务"],
] as const) test(label, async t => {
  const competing = label === "已批准";
  let calls = 0;
  const f = fixture(t, () => calls++ ? Response.json({ error: { code: "VERSION_CONFLICT" } }, { status: 409 })
    : Response.json(body, { status }), true);
  f.store.saveCard({ ...card, kind, openMessageId, state: "active" });
  const action = kind === "approval" ? { kind, approvalId: "ref", decision: "approve" } : { kind, choiceId: "ref", cardId: "task" };
  const click = { type: "card_action", cardKind: kind, refId: "ref", openMessageId };
  f.enqueue({ ...click, action: { ...action, expectedRevision: 1 } });
  if (competing) f.enqueue({ ...click, action: { ...action, expectedRevision: 1, decision: "reject" }, idempotencyKey: randomUUID() });
  await f.worker.step();
  assert.equal(f.store.findCard(scope, kind, "ref")?.revision, 2);
  assert.equal(f.row().state, "done");
  assert.equal(await f.worker.step(), 1);
  f.advance(1000);
  assert.equal(await f.worker.step(), 1);
  assert.deepEqual(f.revisions, competing ? [1, 1] : [1]);
  assert.equal(f.keys[0], idempotencyKey);
  assert.equal(f.messages.length, 2);
  assert.equal(f.messages[0], f.messages[1]);
  assert.deepEqual(JSON.parse(f.messages.at(-1)!), { elements: [{ tag: "markdown", content: label }] });
  assert.equal(f.store.findCard(scope, kind, "ref")?.state, expected);
  assert.equal(f.store.findTurn(scope, "turn")?.cardId, label === "已选择任务" ? "task" : undefined);
});

for (const mode of ["send", "reply"]) test(mode + " activates sending card", async t => {
  const f = fixture(t, () => Response.json({}));
  f.store.saveCard({ ...card, kind: "approval", state: "sending" });
  const send = { type: "outbound_card", mode, cardKind: "approval", refId: "ref", chatId: "c", targetMessageId: "m", card: {} };
  f.enqueue(send);
  await f.worker.step();
  f.advance(1000);
  await f.worker.step();
  assert.equal(f.store.findCallback(scope, openMessageId)?.state, "active");
  f.enqueue(send);
  f.store.claimBatch(1001, 1, 1);
  f.advance(2);
  assert.equal(await f.worker.step(), 1);
  assert.match(f.uuids[0]!, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-8[a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.deepEqual(f.uuids, [f.uuids[0], f.uuids[0]]);
});
test("ninth claim after eight crashes skips CP", async t => {
  const f = fixture(t, () => Response.json({}));
  f.enqueue(prompt);
  for (let i = 1; i <= 8; i++) assert.equal(f.store.claimBatch(i, 1, 1)[0]?.claimNo, i);
  f.advance(8);
  await f.worker.step();
  assert.equal(f.row().state, "dead");
  assert.equal(f.keys.length, 0);
});

test("close drains an in-flight request and stops claiming", async t => {
  let ready!: () => void, finish!: (response: Response) => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  const f = fixture(t, () => { ready(); return pending; });
  f.enqueue(prompt);
  f.worker.start();
  f.worker.wake();
  await started;
  const closing = f.worker.close();
  f.enqueue(prompt);
  finish(Response.json({ accepted: true }));
  await closing;
  assert.equal(f.row().state, "done");
  assert.equal(await f.worker.step(), 0);
  assert.equal(f.keys.length, 1);
});
