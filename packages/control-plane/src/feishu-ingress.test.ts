import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDataDir } from "@holt/bootstrap";
import { execute } from "./handlers.js";
import { domainVisible, turnVisible } from "./workspace.js";
import type { IngressAccepted, ControlPlaneError } from "@holt/contracts";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { HoltStateStore, SqliteFeishuBotStore } from "@holt/state-store";
import { cards, fixture } from "./fixture.js";
import { createControlPlaneRuntime, EventDispatcher, workspace, type ControlPlaneOptions, createFeishuAuth } from "./index.js";

const path = "/v1/ingress/feishu";
const body = { messageId: "first", chatId: "group", threadId: "thread", text: "hello" };
const bearer = randomUUID();
const feishuAuth = createFeishuAuth({ appId: "app", tenantKey: "tenant", bindings: [
  { bearer, actorId: "actor-f", principalId: "user-f", openId: "open", allowedChatIds: ["group"] },
] });
const Authorization = "Bearer " + bearer;

test("Feishu ingress enforces route, origin, chat and request boundaries", async () => {
  await fixture(async ({ url, headers }) => {
    async function post(status: number, data: object, endpoint = path, overrides = {}) {
      const response = await fetch(url + endpoint, { method: "POST", headers: { ...headers, Authorization, ...overrides },
        body: JSON.stringify(data) });
      assert.equal(response.status, status);
      if (status === 403) assert.equal((await response.json() as ControlPlaneError).error.code, "FORBIDDEN");
    }
    await post(403, body, path, headers);
    await post(403, body, path, { Origin: "https://example.org" });
    await post(403, body, path, { "Sec-Fetch-Site": "cross-site" });
    await post(403, { ...body, chatId: "elsewhere" });
    for (const endpoint of ["/v1/chat", "/v1/cards/A/messages", "/v1/mailbox/A/ack"]) await post(403, body, endpoint);
    for (const field of ["senderId", "auth", "principalId", "actorId", "scopes", "receivedAt", "anchor", "explicitCardId",
      "conversationKey", "unknown"]) await post(400, { ...body, [field]: "spoof" });
    await post(400, { ...body, mentions: [{ key: "hello" }] });
    await post(400, { ...body, mentions: [{ key: "hello", senderId: "spoof" }] });
    await post(413, { ...body, text: "中".repeat(21846) });
    assert.equal((await fetch(url + "/v1/workspace", { headers: { Authorization } })).status, 200);
  }, { feishuAuth });
});

test("Feishu persists the authenticated turn atomically and replays without another drain", async () => {
  let drains = 0;
  await fixture(async ({ url, headers, store }) => {
    function post(data: object, key: string): Promise<IngressAccepted>;
    function post(data: object, key: string, status: number): Promise<ControlPlaneError>;
    async function post(data: object, key: string, status = 202) {
      const response = await fetch(url + path, { method: "POST",
        headers: { ...headers, Authorization, "Idempotency-Key": key }, body: JSON.stringify(data) });
      assert.equal(response.status, status);
      return response.json() as Promise<IngressAccepted | ControlPlaneError>;
    }
    const bot = new SqliteFeishuBotStore(store.db);
    const { scope } = (await feishuAuth(Authorization))!.feishu;
    store.db.exec(`CREATE TEMP TRIGGER reject_binding BEFORE INSERT ON feishu_thread_bindings
      BEGIN SELECT RAISE(ABORT, 'binding failed'); END`);
    await post(body, "first", 500);
    assert.equal(store.db.prepare("SELECT 1 FROM ingress_inbox").get(), undefined);
    store.db.exec("DROP TRIGGER reject_binding");
    const accepted = await post(body, "first");
    assert.equal(accepted.accepted, true);
    const binding = bot.findMessage(scope, body.messageId)!;
    assert.equal(binding.turnId, accepted.turnId);
    assert.equal(binding.inboxSeq, accepted.inboxSeq);
    assert.equal(binding.conversationKey, "fs-" + createHash("sha256")
      .update(JSON.stringify(["app", "tenant", "group", "thread"])).digest("hex"));
    const { payload } = store.ingressInbox.getBySeq(accepted.inboxSeq)!;
    assert.equal((payload.envelope as { senderId: string }).senderId, "user-f");
    assert.deepEqual({ ...payload.auth as object }, { principalId: "user-f", actorId: "actor-f", scopes: ["read", "write"] });
    assert.deepEqual(await post(body, "first"), accepted);
    assert.equal((await post({ ...body, text: "changed" }, "first", 409)).error.code, "IDEMPOTENCY_CONFLICT");
    assert.equal((await post(body, "another", 409)).error.code, "IDEMPOTENCY_CONFLICT");
    assert.equal(drains, 1);
    for (const extra of [{ replyToMessageId: "first" }, { rootMessageId: "first" }, { threadId: "thread" }]) {
      const messageId = randomUUID();
      await post({ ...body, messageId, threadId: undefined, ...extra }, messageId);
      const reply = bot.findMessage(scope, messageId)!;
      assert.equal(reply.conversationKey, binding.conversationKey);
      assert.equal(reply.rootMessageId, "first");
      assert.equal(reply.threadId, "thread");
    }
  }, { feishuAuth, scheduleDrain() { drains++; } });
});

test("Feishu foreground cannot be explicitly disabled with authentication", async () => {
  const unused = (): never => assert.fail("unexpected LLM call");
  await assert.rejects(createControlPlaneRuntime({ feishuAuth, auth: () => undefined, allowFeishuForeground: false,
    llm: { streamQuickReply: unused, routeByCardSummaries: unused, summarizeReceipt: unused } }),
    /feishuAuth requires allowFeishuForeground/);
});

test("Feishu checks both references, inherits threads and rechecks chat access on replay and reads", async t => {
  const dir = mkdtempSync(join(tmpdir(), "holt-fs-"));
  const store = HoltStateStore.open(initDataDir(dir).paths.dbFile);
  const dispatcher = new EventDispatcher({ allocateEpoch: () => 1 });
  t.after(() => { dispatcher.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const options: ControlPlaneOptions = { store, dispatcher, auth: () => undefined, feishuAuth,
    domain: { decide({ id }, { decision, decidedBy, decidedAt }) {
      return { approvalId: id, attemptId: "try-A", cardId: "A", outcome: "decided", revision: 2,
        decision, decidedBy, resolvedAt: decidedAt };
    } } };
  const actor = (await feishuAuth(Authorization))!;
  const { scope } = actor.feishu;
  const both = { ...actor, feishu: { ...actor.feishu, allowedChatIds: ["group", "other"] } };
  const bot = new SqliteFeishuBotStore(store.db);
  const { threadId, ...unthreaded } = body;
  const send = (extra: Partial<import("@holt/ingress-adapter").FeishuIngressRequest>) =>
    execute(options, both, { id: "", canonicalPath: path }, randomUUID(), { op: "feishu", body: { ...unthreaded, ...extra } });
  await send({ threadId });
  await send({ messageId: "plain" });
  await send({ messageId: "foreign", chatId: "other", threadId });
  for (const refs of [{ replyToMessageId: "foreign" }, { rootMessageId: "foreign" },
    { replyToMessageId: "first", rootMessageId: "foreign" }, { replyToMessageId: "first", threadId: "conflict" },
    { replyToMessageId: "plain", threadId }])
    await assert.rejects(send({ messageId: "invalid", ...refs }), { code: "INVALID_REQUEST", status: 400 });
  assert.equal(bot.findMessage(scope, "invalid"), undefined);
  await assert.rejects(send({ threadId: "different-lane" }), { code: "IDEMPOTENCY_CONFLICT", status: 409 });
  await send({ messageId: "follow", replyToMessageId: "first" });
  assert.equal(bot.findMessage(scope, "follow")!.threadId, "thread");
  cards(store);
  const { turnId, inboxSeq } = bot.findMessage(scope, "foreign")!;
  store.db.prepare("UPDATE ingress_inbox SET status='done',attempts=1 WHERE inbox_seq=?").run(inboxSeq);
  store.controlResults.recordResult({ inboxSeq, claimNo: 1, now: Date.now(), result: { kind: "choose",
    choiceId: "choice", expiresAt: Date.now() + 60000, candidates: [{ cardId: "B", title: "B" }] } });
  const pick = (who: typeof actor) => execute(options, who, { id: "choice", canonicalPath: "/v1/disambiguations/choice/pick" },
    "pick", { op: "pick", body: { expectedRevision: 1, cardId: "B" } });
  const denied = { code: "FORBIDDEN", status: 403 };
  await assert.rejects(pick(actor), denied);
  await pick(both);
  await assert.rejects(pick(actor), denied);
  const approvalId = randomUUID(), runFence = randomUUID();
  store.db.prepare("UPDATE task_ledger SET status='running',active_attempt_id='try-A',run_fence=? WHERE task_id='A'")
    .run(runFence);
  store.approvals.createRequest({ taskId: "A", approvalId, attemptId: "try-A", runFence,
    toolCallId: "call", toolName: "write", riskLevel: "L2_EXTERNAL_WRITE", timeoutPolicy: "auto_cancel",
    nowMs: Date.now(), proposalHash: "a".repeat(64), proposal: { args: {}, rewritten: false, toolRevision: "1",
      policyRevision: "1", effectScope: "repo", proposedAction: "write file", impactSummary: "changes repo" } });
  assert.ok(bot.bindCard(scope, turnId, "A", Date.now()));
  const decide = (who: typeof actor) => execute(options, who, { id: approvalId,
    canonicalPath: "/v1/approvals/" + approvalId + "/decide" }, "decide",
    { op: "decide", body: { expectedRevision: 1, decision: "reject" } });
  await assert.rejects(decide(actor), denied);
  await decide(both);
  await assert.rejects(decide(actor), denied);
  const cursor = BigInt(dispatcher.head());
  dispatcher.publish({ principalId: actor.principalId, event: { type: "chat.delta",
    data: { turnId, inboxSeq, claimNo: 1, sessionId: "s", index: 0, delta: "secret" } } });
  store.mailbox.enqueue({ direction: "outbound", eventId: "report", taskId: "A", nodeId: "local",
    payload: { kind: "report", attemptId: "try-A", status: "done", summary: "ok", artifactRefs: [] }, createdAt: 5 });
  const foreignKey = bot.findMessage(scope, "foreign")!.conversationKey;
  store.tasks.create({ taskId: "U", sessionId: JSON.stringify(["local", actor.principalId, "feishu", foreignKey]),
    nodeId: "local", engine: "pi", goal: "Unbound", constraints: [], workspaceRef: "repo", memoryHints: [], createdAt: 6 });
  store.cards.adoptLegacyTask("U", { taskKind: "report", expectedHorizon: "short", scopeSummary: "Unbound",
    paths: ["src/a.ts"], acceptanceCriteria: ["ok"], preferred: { engine: "pi", model: "m" }, fallbacks: [],
    prefix: { staticPrefixHash: "a".repeat(64), promptVersion: "1", toolsetVersion: "1", staticInputsRef: "ref" } }, 7);
  const view = workspace(options, actor);
  assert.equal(view.reports.length, 0);
  assert.deepEqual(view.cards.map(c => c.cardId), ["B"]);
  assert.equal(view.turns.length, 3);
  assert.equal(view.approvals.length + view.drafts.length + view.cardInbox.length, 0);
  const full = workspace(options, both);
  assert.equal(full.reports.length, 1);
  assert.equal(full.approvals.length, 1);
  assert.equal(full.drafts.length, 1);
  assert.equal(full.turns.length, 4);
  assert.ok(full.cards.some(c => c.cardId === "U"));
  dispatcher.publish({ principalId: actor.principalId, event: { type: "card.updated",
    data: full.cards.find(c => c.cardId === "A")! } });
  for (const offset of [cursor, cursor + 1n]) {
    const read = (who: typeof actor) => dispatcher.readAfter(offset, who,
      (p, id) => domainVisible(options, p, id), (p, seq) => turnVisible(options, p, seq));
    assert.equal(read(actor)?.wire, undefined);
    assert.ok(read(both)?.wire);
  }
});
