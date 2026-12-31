import { SqliteCoordinatorCardInboxTx } from "@holt/state-store";
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { ControlPlaneHttpError, ControlPlaneV1HttpClient } from "@holt/web-mvp/dist/api-client.js";
import { cards, fixture } from "./fixture.js";

const prompt = { conversationKey: "room", text: "original" };
const pre = { expectedRevision: 1, expectedAttemptId: "try-A" };
function error(status: number, code?: string, revision?: number) {
  return (e: unknown) => e instanceof ControlPlaneHttpError && e.status === status &&
    (!code || e.envelope.error.code === code) && (!revision || e.envelope.error.currentRevision === revision);
}

test("durable acceptance before response, stalled drain, replay, hash conflict and rollback", { timeout: 10000 }, async () => {
  let drains = 0;
  await fixture(async ({ client, store, file }) => {
    const accepted = await client.chat(prompt, "one");
    assert.equal(accepted.turnId, "ing:1");
    const observer = new DatabaseSync(file);
    try {
      const row = observer.prepare("SELECT payload_json FROM ingress_inbox WHERE inbox_seq=?").get(accepted.inboxSeq)!;
      const { envelope } = JSON.parse(String(row.payload_json));
      assert.equal(envelope.senderId, "user");
      assert.equal(envelope.channel, "web_client");
    } finally { observer.close(); }
    assert.deepEqual(await client.chat({ text: prompt.text, conversationKey: "room" }, "one"), accepted);
    await assert.rejects(client.chat({ ...prompt, text: "different" }, "one"), error(409, "IDEMPOTENCY_CONFLICT"));
    assert.equal(drains, 1);
    store.db.exec("CREATE TRIGGER fault BEFORE INSERT ON ingress_inbox BEGIN SELECT RAISE(ABORT,'failure'); END");
    await assert.rejects(client.chat(prompt, "two"), error(500));
    store.db.exec("DROP TRIGGER fault");
    assert.equal((await client.chat(prompt, "two")).inboxSeq, 2);
  }, { scheduleDrain() { drains++; return new Promise<void>(() => {}); } });
});

test("HTTP guardrails, strict DTOs and oversized chunked request before EOF", { timeout: 10000 }, () =>
  fixture(async ({ url, headers }) => {
    async function post(status: number, body: unknown, extra = {}, path = "chat") {
      const res = await fetch(url + "/v1/" + path, { method: "POST", headers: { ...headers, ...extra },
        body: typeof body === "string" ? body : JSON.stringify(body) });
      assert.equal(res.status, status);
      const result = await res.json() as { error: { code: string }; requestId: string };
      assert.ok(result.requestId && result.error.code);
    }
    await post(401, prompt, { Authorization: "Bearer incorrect" });
    await post(403, prompt, { Origin: "https://invalid.example" });
    await post(400, { expectedRevision: 2, cardId: "A" }, {}, "disambiguations/x/pick");
    await post(415, prompt, { "Content-Type": "text/plain" });
    await post(400, prompt, { "Idempotency-Key": "" });
    await post(400, prompt, { "Idempotency-Key": "a".repeat(129) });
    await post(400, "{");
    await post(400, { ...prompt, senderId: "fake" });
    await post(400, { ...prompt, attachments: Array(17).fill({ kind: "file", uri: "a" }) });
    await post(413, { ...prompt, text: "你".repeat(22000) });
    await post(400, { ...pre, expectedAttemptId: null }, {}, "cards/A/stop");
    await post(400, { expectedRevision: 1, decision: "approve", editedArgs: {} }, {}, "approvals/a/decide");
    for (const id of ["%20","%xx","%252F","%2F",""]) await post(400, pre, {}, "cards/" + id + "/stop");
    for (const host of ["bad.example", new URL(url).host]) {
      const status = await new Promise<number>((resolve, reject) => {
        const req = request(url + "/v1/chat", { method: "POST", headers: { ...headers, Host: host } }, res => {
          res.resume();
          resolve(res.statusCode!);
          req.destroy();
        });
        req.on("error", reject);
        req.write(Buffer.alloc(262144));
        req.write("x");
      });
      assert.equal(status, host === "bad.example" ? 403 : 413);
    }
    assert.equal((await fetch(url + "/v1/chat", { headers })).status, 405);
    assert.equal((await fetch(url + "/v1/events", { headers })).status, 503);
  }));

test("stop intent is replayed before CAS, other runtime commands fail closed", () => {
  let db: DatabaseSync;
  let allowed = true;
  return fixture(async ({ store, client }) => {
    cards(store);
    db = store.db;
    db.exec("CREATE TABLE intents(attempt TEXT PRIMARY KEY)");
    const card = await client.stop("A", pre, "stop");
    assert.equal(card.revision, 2);
    assert.deepEqual(await client.stop("A", pre, "stop"), card);
    allowed = false;
    await assert.rejects(client.stop("A", pre, "stop"), error(403));
    allowed = true;
    await assert.rejects(client.stop("A", pre), error(409, "VERSION_CONFLICT", 2));
    assert.equal(store.tasks.get("A")?.status, "queued");
    const snapshot = await client.workspace();
    assert.equal(snapshot.attempts[0]?.stopRequested, true);
    assert.equal(snapshot.cards.length, 2);
    const current = { ...pre, expectedRevision: 2 };
    await assert.rejects(client.newAttempt("A", current), error(503));
    await assert.rejects(client.archive("A", current), error(503));
    await assert.rejects(client.reassign("A", { ...current, engine: "pi", nodeId: "local" }), error(503));
    await assert.rejects(client.decide("a", { expectedRevision: 1, decision: "edit_args", editedArgs: {} }), error(503));
    const msg = await client.cardMessage("A", { text: "hello" });
    assert.equal(store.ingressInbox.getBySeq(msg.inboxSeq)?.laneKey, "card:A");
  }, { domain: {
    canAccessCard: () => allowed,
    stop({ id }, input) {
      assert.ok(db.isTransaction);
      db.prepare("INSERT INTO intents VALUES (?)").run(input.expectedAttemptId);
      db.prepare("UPDATE task_cards SET revision=revision+1 WHERE card_id=?").run(id);
      return { cardId: id, sessionId: "session", state: "open", currentAttemptId: input.expectedAttemptId,
        title: "Report", revision: 2 };
    },
    stopRequested(id) { return !!db.prepare("SELECT 1 FROM intents WHERE attempt=?").get(id); },
  } });
});

test("only visible reports can be consumed, repeat ack survives a new key", () => fixture(async ({ client, store }) => {
  cards(store);
  for (const id of ["inbound","outbound","internal","task.updated","untyped"]) store.mailbox.enqueue({
    direction: id === "inbound" ? "inbound" : "outbound", eventId: id, taskId: "A", nodeId: "local",
    payload: { ...(id === "untyped" ? {} : { kind: id === "internal" ? "attempt.stop" : id === "task.updated" ? id : "report" }), attemptId: "try-A", status: "done",
      summary: "ok", artifactRefs: [] }, createdAt: 5,
  });
  assert.equal((await client.workspace()).reports.length, 1);
  for (const key of ["a","a","b"]) assert.deepEqual(await client.ack("outbound", {}, key),
    { mailboxId: "outbound", consumed: true });
  assert.equal((await client.workspace()).reports.length, 0);
  await assert.rejects(client.ack("missing", {}), error(404));
  for (const id of ["internal","inbound","task.updated","untyped"]) await assert.rejects(client.ack(id, {}), error(403));
}));

test("pick CAS, rollback, replay, original delivery, reroute and withdraw races", () =>
  fixture(async ({ client, store }) => {
    cards(store);
    async function choice(choiceId: string, expiresAt = Date.now() + 60000) {
      const { inboxSeq } = await client.chat(prompt);
      store.db.prepare("UPDATE ingress_inbox SET status='done',attempts=1 WHERE inbox_seq=?").run(inboxSeq);
      store.controlResults.recordResult({ inboxSeq, claimNo: 1, now: Date.now(),
        result: { kind: "choose", choiceId, expiresAt, candidates: [{ cardId: "A", title: "A" }] } });
      return inboxSeq;
    }
    const pick = { cardId: "A", expectedRevision: 1 } as const;
    await choice("old", Date.now());
    await assert.rejects(client.pick("old", pick), error(410));
    const seq = await choice("current");
    await assert.rejects(client.pick("current", { ...pick, cardId: "B" }), error(409));
    store.db.exec("CREATE TRIGGER fault BEFORE INSERT ON control_command_replays BEGIN SELECT RAISE(ABORT,'failure'); END");
    await assert.rejects(client.pick("current", pick, "failed"), error(500));
    assert.equal(store.cardInbox.listByIngress(seq).length, 0);
    assert.ok(store.controlResults.getByChoiceId("current"));
    assert.equal(store.db.prepare("SELECT 1 FROM control_command_replays WHERE request_key='failed'").get(), undefined);
    store.db.exec("DROP TRIGGER fault");
    const results = await Promise.allSettled(["first","second"].map(key => client.pick("current", pick, key)));
    const winner = results.findIndex(r => r.status === "fulfilled");
    const loser = results[1 - winner]!;
    assert.ok(loser.status === "rejected" && error(409)(loser.reason));
    const posted = await client.pick("current", pick, winner === 0 ? "first" : "second");
    assert.equal(store.cardInbox.listByIngress(seq)[0]?.guidance, prompt.text);
    assert.equal((await client.workspace()).turns.length, 2);
    const reroute = { expectedRevision: 1, targetCardId: "B" };
    const moved = await client.reroute(posted.messageId, reroute, "move");
    assert.equal(moved.previous.cardId, "A");
    assert.equal(moved.previous.replacedBy, moved.replacement.messageId);
    assert.deepEqual(await client.reroute(posted.messageId, reroute, "move"), moved);
    const id = moved.replacement.messageId;
    const race = await Promise.allSettled([client.withdraw(id, { expectedRevision: 1 }),
      client.reroute(id, { ...reroute, targetCardId: "A" })]);
    assert.equal(race.filter(r => r.status === "fulfilled").length, 1);
    assert.ok(race.some(r => r.status === "rejected" && error(409, "MESSAGE_NOT_PENDING")(r.reason)));
    await choice("claimed");
    const next = await client.pick("claimed", pick);
    const now = Date.now();
    while (store.cardInbox.get(Number(next.messageId))?.status === "queued") {
      const claim = store.cardInbox.claimNext("A", "try-A", now, 1000);
      assert.ok(claim);
      if (claim.cardSeq !== Number(next.messageId)) store.cardInbox.abandonUnstarted(claim, now);
    }
    await assert.rejects(client.withdraw(next.messageId, { expectedRevision: 1 }), error(409, "MESSAGE_NOT_PENDING"));
  }));

test("snapshot boundary and authenticated SSE resume", () => fixture(async ({ client }) => {
  assert.equal((await client.workspace()).cursor, "9");
  const events = [];
  for await (const event of client.events("9")) events.push(event);
  assert.equal(events[0]?.eventId, "10");
}, {
  snapshot: () => ({ cursor: "9", drafts: [] }),
  events(_req, res, _actor, last) {
    assert.equal(last, "9");
    const event = { eventId: "10", timestamp: 1, attention: "live", type: "chat.delta",
      data: { inboxSeq: 1, turnId: "ing:1", claimNo: 1, sessionId: "s", index: 0, delta: "text" } };
    res.end(`id: 10\nevent: chat.delta\ndata: ${JSON.stringify(event)}\n\n`);
  },
}));

test("routing choice rechecks visibility and closes the original pending record atomically", () => {
  let allowed = false;
  return fixture(async ({ store, client }) => {
    const scope = { spaceId: "s", principalId: "user", channel: "web_client", conversationKey: "room" } as const;
    cards(store, JSON.stringify(["s", "user", "web_client", "room"]));
    const { inboxSeq } = await client.chat(prompt);
    const now = Date.now();
    const expiresAt = now + 60000;
    const candidates = ["A","B"].map(cardId => ({ cardId, title: cardId }));
    store.cardRouting.create({ promptSeq: inboxSeq, scope, reason: "hard_conflict", createdAt: now, expiresAt,
      choices: candidates.map(c => ({ ...c, kind: "deliver", revision: 1, cardNo: "T-" + c.cardId })) });
    store.controlResults.recordResult({ inboxSeq, claimNo: 1, now,
      result: { kind: "choose", choiceId: "pick", candidates, expiresAt } });
    const body = { cardId: "A", expectedRevision: 1 } as const;
    await assert.rejects(client.pick("pick", body, "same"), error(403));
    assert.equal(store.cardRouting.get(inboxSeq)?.state, "open");
    allowed = true;
    assert.equal((await client.pick("pick", body, "same")).createdCard, false);
    assert.equal(store.cardRouting.get(inboxSeq)?.state, "picked");
    assert.equal(store.cardInbox.listByIngress(inboxSeq).length, 1);
    assert.equal((await client.workspace()).cardInbox.length, 1);
  }, { domain: { canAccessCard: () => allowed } });
});

test("snapshot includes active turns plus latest 100 completed and in-process drafts", () =>
  fixture(async ({ store, client }) => {
    const first = await client.chat(prompt);
    const original = store.ingressInbox.getBySeq(first.inboxSeq)!;
    for (let i = 1; i <= 102; i++) {
      const { record } = store.ingressInbox.enqueue({ category: "prompt", laneKey: "done", priority: "normal",
        sourceEventId: "done-" + i, createdAt: i, payload: original.payload });
      store.db.prepare("UPDATE ingress_inbox SET status='done',attempts=1 WHERE inbox_seq=?").run(record.inboxSeq);
    }
    const now = Date.now();
    store.controlResults.recordResult({ inboxSeq: 2, claimNo: 1, now, result: {
      kind: "choose", choiceId: "old", candidates: [{ cardId: "A", title: "A" }], expiresAt: now + 60000,
    } });
    store.ingressInbox.claimNext({ nowMs: now });
    await client.chat(prompt);
    const { drafts, turns } = await client.workspace();
    assert.equal(turns.length, 103);
    assert.equal(turns[0]?.status, "processing");
    assert.equal(turns.at(-1)?.status, "pending");
    assert.equal(turns[1]?.result?.kind, "choose");
    assert.equal(turns[2]?.inboxSeq, 4);
    assert.equal(drafts[0]?.text, "partial");
  }, { snapshot: () => ({ cursor: "12", drafts: [
    { turnId: "ing:1", inboxSeq: 1, claimNo: 1, sessionId: "session", text: "partial", nextIndex: 1 },
  ] }) }));

test("same key is independent across actors and mismatched canonical paths conflict", () => {
  let actorId = "first";
  return fixture(async ({ client }) => {
    const first = await client.chat(prompt, "shared");
    await assert.rejects(client.cardMessage("A", { text: "original" }, "shared"), error(409, "IDEMPOTENCY_CONFLICT"));
    actorId = "second";
    const second = await client.chat(prompt, "shared");
    assert.notEqual(first.sourceEventId, second.sourceEventId);
    assert.deepEqual((await client.workspace()).turns.map(t => t.inboxSeq), [second.inboxSeq]);
  }, { auth: () => ({ principalId: actorId, actorId, scopes: [] }) });
});

test("client transport retry preserves generated UUID after the first response is lost", () =>
  fixture(async ({ store, url, headers }) => {
    const keys: string[] = [];
    const proxy = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const key = String(req.headers["idempotency-key"]);
      keys.push(key);
      const upstream = await fetch(url + "/v1/chat", { method: "POST", body: Buffer.concat(chunks),
        headers: { ...headers, "Idempotency-Key": key } });
      const body = await upstream.text();
      if (keys.length === 1) return res.destroy();
      res.writeHead(upstream.status, { "Content-Type": "application/json" });
      res.end(body);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        proxy.once("error", reject);
        proxy.listen(0, "127.0.0.1", resolve);
      });
      const address = proxy.address();
      assert.ok(address && typeof address === "object");
      const client = new ControlPlaneV1HttpClient("http://127.0.0.1:" + address.port, "fixture");
      await client.chat(prompt);
      assert.equal(keys.length, 2);
      assert.equal(keys[0], keys[1]);
      assert.match(keys[0]!, /^[0-9a-f-]{36}$/);
      assert.equal(store.ingressInbox.listPending().length, 1);
    } finally {
      await new Promise<void>(resolve => proxy.close(() => resolve()));
    }
  }));

test("approval port receives server identity and time, snapshot projects only public fields", () =>
  fixture(async ({ store, client }) => {
    cards(store);
    const approvalId = "1".repeat(36);
    const runFence = "2".repeat(36);
    store.db.prepare("UPDATE task_ledger SET status='running',active_attempt_id='try-A',run_fence=? WHERE task_id='A'")
      .run(runFence);
    const nowMs = Date.now();
    const created = store.approvals.createRequest({ taskId: "A", approvalId, attemptId: "try-A", runFence,
      toolCallId: "call", toolName: "write", riskLevel: "L2_EXTERNAL_WRITE", timeoutPolicy: "auto_cancel",
      nowMs, proposalHash: "a".repeat(64), proposal: { args: {}, rewritten: false, toolRevision: "1",
        policyRevision: "1", effectScope: "repo", proposedAction: "write file", impactSummary: "changes repo" } });
    assert.equal(created.kind, "created");
    const approval = (await client.workspace()).approvals[0]!;
    assert.equal(approval.approvalId, approvalId);
    assert.ok(!("proposal" in approval) && !("args" in approval));
    const result = await client.decide(approvalId, { expectedRevision: 1, decision: "reject" });
    assert.ok(result.outcome === "decided" && result.decidedBy === "actor" && result.resolvedAt >= nowMs);
  }, { domain: {
    decide({ store, id, now }, { decision, decidedBy, decidedAt }) {
      assert.ok(store.db.isTransaction);
      assert.equal(now, decidedAt);
      const approval = store.approvals.get(id)!;
      return { approvalId: id, attemptId: approval.attemptId, cardId: approval.taskId,
        outcome: "decided", revision: 2, decision, decidedBy, resolvedAt: decidedAt };
    },
  } }));

test("authenticated GET permits same-origin and non-browser reads while POST needs Origin", () =>
  fixture(async ({ url, headers: { Authorization } }) => {
    const headers = { Authorization: Authorization! };
    for (const path of ["/v1/workspace", "/v1/events"]) {
      for (const site of ["same-origin", "cross-site", ""]) {
        const res = await fetch(url + path, { headers: { ...headers, ...(site ? { "Sec-Fetch-Site": site } : {}) } });
        assert.equal(res.status, site === "cross-site" ? 403 : 200);
        await res.text();
      }
      assert.equal((await fetch(url + path, { headers: { ...headers, Origin: "https://other.example" } })).status, 403);
    }
    assert.equal((await fetch(url + "/v1/chat", { method: "POST", headers })).status, 403);
  }, { events(_req, res) { res.end(": ready\n\n"); } }));

test("SQLite writer contention is retryable", () => fixture(async ({ client, store, file }) => {
  store.db.exec("PRAGMA busy_timeout=0");
  const other = new DatabaseSync(file);
  try {
    other.exec("BEGIN IMMEDIATE");
    await assert.rejects(client.chat(prompt), error(503, "UNAVAILABLE"));
  } finally { other.close(); }
}));

for (const kind of ["create", "reopen"] as const) test("atomic scoped pick " + kind, () =>
  fixture(async ({ client, store }) => {
    const scope = { spaceId: "s", principalId: "user", channel: "web_client", conversationKey: "room" } as const;
    const sessionId = JSON.stringify(Object.values(scope));
    cards(store, sessionId);
    store.db.exec("UPDATE task_ledger SET status='done' WHERE task_id='A'");
    const { inboxSeq } = await client.chat(prompt);
    const now = Date.now(), expiresAt = now + 60000;
    const candidates = [{ cardId: "A", title: "Existing" }, { cardId: "C", title: "New" }];
    store.cardRouting.create({ promptSeq: inboxSeq, scope, reason: "possible_duplicate", createdAt: now, expiresAt,
      choices: [{ kind: "reopen", cardId: "A", title: "Existing", revision: 1, cardNo: "T-A" },
        { kind: "create", cardId: "C", draft: { title: "New", brief: "Inspect sources" } }] });
    store.controlResults.recordResult({ inboxSeq, claimNo: 1, now,
      result: { kind: "choose", choiceId: kind, candidates, expiresAt } });
    const cardId = kind === "create" ? "C" : "A";
    const body = { cardId, expectedRevision: 1 } as const;
    store.db.exec("CREATE TRIGGER fault BEFORE INSERT ON control_command_replays BEGIN SELECT RAISE(ABORT,'failure'); END");
    await assert.rejects(client.pick(kind, body, "retry"), error(500));
    assert.equal(store.tasks.get("C"), undefined);
    assert.equal(store.tasks.get("A")?.status, "done");
    assert.equal(store.cardRouting.get(inboxSeq)?.state, "open");
    assert.ok(store.controlResults.getByChoiceId(kind));
    assert.equal(store.cardInbox.listByIngress(inboxSeq).length, 0);
    store.db.exec("DROP TRIGGER fault");
    const posted = await client.pick(kind, body, "retry");
    assert.equal(posted.createdCard, kind === "create");
    assert.equal(posted.sessionId, sessionId);
    assert.equal(store.tasks.get(cardId)?.status, "queued");
    assert.equal(store.cardRouting.get(inboxSeq)?.state, "picked");
    assert.equal(store.controlResults.getByInboxSeq(inboxSeq)?.revision, 2);
    assert.equal(store.cardInbox.get(Number(posted.messageId))?.guidance, prompt.text);
    assert.deepEqual(await client.pick(kind, body, "retry"), posted);
  }));

test("recovery fences stale mutations and reroute commits its destination wake atomically", () =>
  fixture(async ({ client, store }) => {
    cards(store);
    for (const card of ["A", "B"]) {
      const id = card.toLowerCase().repeat(32);
      store.db.prepare("UPDATE task_attempts SET attempt_id=? WHERE card_id=?").run(id, card);
      store.db.prepare(`INSERT INTO task_attempt_schedules
        (attempt_id,task_id,attempt_no,engine,workspace_ref,base_oid,status,node_id,run_epoch,slot_phase,lease_until,created_at,updated_at)
        VALUES (?,?,1,'codex','repo',?,'running','local',1,'held',?,3,3)`).run(id, card, "a".repeat(40), Date.now()+60000);
      store.db.prepare("INSERT INTO task_card_schedules VALUES (?,?,'manifest')").run(card, id);
    }
    for (const action of ["withdraw", "reroute"]) {
      const { inboxSeq } = await client.chat(prompt);
      const now = Date.now();
      store.controlResults.recordResult({ inboxSeq, claimNo: 1, now, result: { kind: "choose", choiceId: action,
        candidates: [{ cardId: "A", title: "A" }], expiresAt: now + 60000 } });
      const { messageId } = await client.pick(action, { cardId: "A", expectedRevision: 1 });
      const attemptId = "a".repeat(32);
      assert.ok(store.cardInbox.claimNext("A", attemptId, now, 1000));
      new SqliteCoordinatorCardInboxTx(store.db).revokeAttemptClaims({ taskId: "A", attemptId });
      const message = (await client.workspace()).cardInbox.find(m => m.messageId === messageId)!;
      assert.equal(message.state, "pending");
      assert.equal(message.revision, 3);
      await assert.rejects(client.withdraw(messageId, { expectedRevision: 1 }), error(409, "VERSION_CONFLICT", 3));
      await assert.rejects(client.reroute(messageId, { expectedRevision: 1, targetCardId: "B" }), error(409, "VERSION_CONFLICT", 3));
      if (action === "withdraw") {
        assert.equal((await client.withdraw(messageId, { expectedRevision: 3 })).revision, 4);
        continue;
      }
      const wakes = () => store.mailbox.listPending("outbound").filter(e => e.taskId === "B" && e.payload.kind === "attempt.wake");
      const move = () => client.reroute(messageId, { expectedRevision: 3, targetCardId: "B" }, "move");
      store.db.exec("CREATE TRIGGER fault BEFORE INSERT ON control_command_replays BEGIN SELECT RAISE(ABORT,'failure'); END");
      await assert.rejects(move(), error(500));
      assert.equal(wakes().length, 0);
      assert.equal(store.cardInbox.listByIngress(inboxSeq).length, 1);
      store.db.exec("DROP TRIGGER fault");
      const moved = await move();
      assert.equal(moved.previous.revision, 4);
      assert.deepEqual(wakes().map(e => JSON.parse(e.eventId)),
        [["attempt.wake", "b".repeat(32), 1, "card_inbox", Number(moved.replacement.messageId)]]);
    }
  }));
