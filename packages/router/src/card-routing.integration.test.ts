import assert from "node:assert/strict";
import { test } from "node:test";
import { SqliteRoutingCommitter } from "@holt/state-store";
import { command, fixture, gate, prompt, scope, wake } from "./routing-test-fixture.js";

test("1. explicit card, global number and unique basename deliver directly", async t => {
  const f = fixture(t);
  f.seed();
  const c = f.consumer();
  await c.start();
  for (const input of [prompt("1", "go", { cardId: "a" }), prompt("2", "#T-42"), prompt("3", "fix retry.ts")]) {
    await c.enqueue(input);
  }
  await c.drain();
  assert.deepEqual(f.errors, []);
  assert.equal(f.calls.llm, 0);
  assert.equal(f.db.prepare("SELECT * FROM card_inbox WHERE card_id='a'").all().length, 3);
  assert.equal(f.cardRouting.listByScopeAfter(scope, 0).length, 3);
  assert.equal(f.db.prepare("SELECT phase FROM task_attempts").get()?.phase, "preparing");
});

test("2. two WAL clients race to pick the same original prompt", async t => {
  const f = fixture(t);
  const other = f.connect();
  f.seed();
  f.seed("b", "T-43");
  const clients = new Set<string>();
  const first = f.consumer({ maxFastConcurrency: 1, onCommitted: record => {
    if (record.category === "command") clients.add("first");
  } });
  const second = other.consumer({ maxFastConcurrency: 1, recoveryOlderThanMs: 60000,
    onCommitted: () => { clients.add("second"); } });
  await first.start();
  const { inboxSeq: promptSeq } = await first.enqueue(prompt("p", "fix retry.ts"));
  await first.drain();
  assert.equal(f.cardRouting.get(promptSeq)?.state, "open");
  await second.start();
  const pick = (cardId: string) => command(cardId, { op: "pick_candidate", promptSeq, cardId });
  await Promise.all([first.enqueue(pick("a")), second.enqueue(pick("b"))]);
  await Promise.all([first.drain(), second.drain()]);
  assert.deepEqual([...f.errors, ...other.errors], []);
  assert.equal(clients.size, 2);
  const pending = f.cardRouting.get(promptSeq);
  assert.equal(pending?.state, "picked");
  const rows = f.db.prepare("SELECT * FROM card_inbox WHERE status='queued'").all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.ingress_seq, promptSeq);
  assert.equal(rows[0]?.card_id, pending?.pickedCardId);
  const results = f.cardRouting.listByScopeAfter(scope, 0).map(e => e.payload);
  assert.equal(results.filter(p => "kind" in p && p.kind === "rejected").length, 1);
});

test("3. delayed LLM cannot commit after a second client recovers its claim", async t => {
  const f = fixture(t);
  f.seed();
  const other = f.connect();
  const waiting = gate(), resume = gate();
  const answer = { kind: "deliver_to_card", scores: [{ cardId: "a", score: 99 }] };
  const lost: number[] = [];
  const a = f.consumer({ onLostClaim: row => { lost.push(row.attempts); } }, async () => {
    waiting.release();
    await resume.ready;
    return answer;
  });
  const b = other.consumer({}, async () => answer);
  await a.start();
  const { inboxSeq } = await a.enqueue(prompt("p", "please continue"));
  await waiting.ready;
  try {
    assert.equal(f.ingressInbox.getBySeq(inboxSeq)?.attempts, 1);
    assert.equal((await b.start()).recovered.requeued, 1);
    await b.drain();
  } finally { resume.release(); }
  await a.drain();
  assert.deepEqual(lost, [1]);
  assert.equal(f.ingressInbox.getBySeq(inboxSeq)?.attempts, 2);
  assert.equal(f.db.prepare("SELECT * FROM card_inbox").all().length, 1);
  assert.equal(f.cardRouting.listByScopeAfter(scope, 0).length, 1);
});

test("4. reassign changes engine and worktree without rebinding Feishu thread", async t => {
  const f = fixture(t);
  f.seed();
  const binding = f.cardRouting.create(scope, "thread", "thread1", "a", 1);
  const c = f.consumer();
  await c.start();
  await c.enqueue(command("switch", { op: "reassign", cardId: "a", expectedRevision: 1, nodeId: "local", engine: "codex" }));
  await c.drain();
  await c.enqueue(prompt("thread", "continue", { feishuThreadId: "thread1" }));
  await c.drain();
  assert.deepEqual(f.errors, []);
  const attempts = f.db.prepare("SELECT * FROM task_attempts ORDER BY card_revision").all();
  assert.deepEqual(attempts.map(a => [a.engine, a.phase]), [["pi", "superseded"], ["codex", "preparing"]]);
  assert.notEqual(attempts[0]?.worktree_ref, attempts[1]?.worktree_ref);
  assert.deepEqual(f.cardRouting.get(scope, "thread", "thread1"), binding);
  assert.equal(f.db.prepare("SELECT card_id FROM card_inbox").get()?.card_id, "a");
  assert.equal(f.calls.llm, 0);
});

test("5. wake ignores working interactive card and legacy routes, restart replays receipt only", async t => {
  const f = fixture(t);
  f.seed();
  f.db.exec("UPDATE task_ledger SET status='running'");
  const sql: string[] = [];
  const prepare = f.db.prepare.bind(f.db);
  f.db.prepare = statement => { sql.push(statement); return prepare(statement); };
  const c = f.consumer();
  await c.start();
  const first = await c.enqueue(wake());
  await c.drain();
  assert.deepEqual(await c.enqueue(wake()), { ...first, deduplicated: true });
  await c.drain();
  await c.stop();
  assert.deepEqual(f.errors, []);
  assert.equal(f.calls.llm, 0);
  assert.equal(sql.some(q => /route_entries|card_route_anchors/i.test(q)), false);
  // Wake lookup must query inspection cards only (or single-card ID lookup), never scanning interactive cards.
  const cardReads = sql.filter(q => /FROM task_cards/i.test(q));
  assert.ok(cardReads.every(q => /task_kind='inspection'|(?:c\.)?card_id=\?/i.test(q)));
  const inspections = f.bridge.listActive(scope).filter(c => c.kind === "inspection");
  assert.equal(inspections.length, 1);
  const id = inspections[0]!.cardId;
  assert.equal(f.store.cards.get(id)?.taskKind, "inspection");
  assert.equal(f.store.cards.getCurrentAttempt(id)?.phase, "preparing");
  assert.deepEqual(f.db.prepare("SELECT card_id FROM card_inbox").all().map(r => r.card_id), [id]);
  // Restart with undelivered wake receipt: replays receipt ONLY without creating new cards or inbox rows.
  assert.equal(f.cardRouting.listUndelivered().length, 1);
  const replayed: number[] = [];
  const restarted = f.consumer({ onReceipt: ev => { replayed.push(ev.inboxSeq); } });
  const recovery = await restarted.start();
  await restarted.drain();
  assert.equal(recovery.replayed, 1);
  assert.deepEqual(replayed, [first.inboxSeq]);
  assert.equal(f.bridge.listActive(scope).filter(c => c.kind === "inspection").length, 1);
  assert.equal(f.db.prepare("SELECT * FROM card_inbox").all().length, 1);
});

test("bridge ownership, revision chains, merge, archive and reopen use M1 rows", async t => {
  const f = fixture(t);
  assert.throws(() => new SqliteRoutingCommitter({ ...f.ports, cards: f.connect().bridge }));
  f.seed();
  f.seed("b", "T-43");
  assert.equal(f.bridge.getVisible({ ...scope, principalId: "other" }, "a"), undefined);
  const c = f.consumer();
  await c.start();
  async function run(input: Parameters<typeof c.enqueue>[0]) {
    const receipt = await c.enqueue(input);
    await c.drain();
    assert.deepEqual(f.errors, []);
    return receipt.inboxSeq;
  }
  const originSeq = await run(prompt("1", "one", { cardId: "a" }));
  const base = { cardId: "a", expectedRevision: 1, originSeq, expectedMessageRevision: 1 };
  const target = { cardId: "b", revision: 1 };
  await run(command("move", { ...base, op: "reroute_msg", target }));
  assert.deepEqual(f.bridge.withdrawQueued({ ...base, op: "withdraw_msg" }), { ok: false, code: "stale_message_revision" });
  const withdraw = { ...base, op: "withdraw_msg", cardId: "b", expectedMessageRevision: 2 } as const;
  await run(command("withdraw", withdraw));
  assert.deepEqual(f.bridge.withdrawQueued(withdraw), { ok: false, code: "already_withdrawn" });
  await run(prompt("2", "two", { cardId: "a" }));
  await run(command("merge", { op: "merge_cards", cardId: "a", expectedRevision: 1, target }));
  assert.equal(f.bridge.getVisible(scope, "a")?.mergedInto, "b");
  assert.equal(f.store.cards.getCurrentAttempt("b")?.cardRevision, 2);
  assert.equal(f.db.prepare("SELECT card_id FROM card_inbox WHERE status='queued'").get()?.card_id, "b");
  await run(command("archive", { op: "archive", cardId: "b", expectedRevision: 2 }));
  assert.equal(f.bridge.listRecentHistory(scope, 0).length, 2);
  assert.equal(f.bridge.reopen({ cardId: "b", revision: 3 }, 20).revision, 4);
  assert.equal(f.bridge.getVisible(scope, "b")?.state, "open");
  assert.equal(f.store.cards.getCurrentAttempt("b")?.cardRevision, 4);
  assert.throws(() => f.bridge.reopen({ cardId: "b", revision: 4 }, 21), /not archived/);
});

test("bridge enforces transaction scope, fixed arity, card revision on withdraw, durable stop, and untagged legacy JSON", t => {
  const f = fixture(t);
  f.seed();
  const foreignScope = { ...scope, principalId: "stranger" };
  // Hostile prepared route attempting to spoof 5th arg on cards.create or mutate foreign card fails closed.
  f.ingressInbox.enqueue({ category: "prompt", payload: { text: "x" }, sourceEventId: "spoof-1", laneKey: "l1", priority: "normal", createdAt: 1 });
  const claim = f.ingressInbox.claimNext({ nowMs: 2 })!;
  const res = f.routingCommit.commit(claim, foreignScope, tx => {
    const createFn = tx.cards.create as unknown as (...args: unknown[]) => unknown;
    createFn("spoof-card", { title: "Hi", brief: "Brief" }, "interactive", claim.inboxSeq, scope);
    const foreignApply = tx.cards.apply({ op: "archive", cardId: "a", expectedRevision: 1 }, claim.inboxSeq);
    assert.equal(foreignApply.ok, false);
    return { kind: "quick_chat", reply: "checked" };
  }, 3);
  assert.equal(res.kind, "committed");
  assert.equal(f.bridge.getVisible(scope, "spoof-card"), undefined);
  assert.ok(f.bridge.getVisible(foreignScope, "spoof-card"));
  assert.equal(f.bridge.getVisible(scope, "a")?.state, "open");

  // Untagged legacy JSON cannot impersonate routing metadata.
  f.db.exec(`UPDATE task_cards SET scope_summary='{"mergedInto":"evil","title":"spoof","brief":"x","cardNo":"X"}' WHERE card_id='a'`);
  assert.equal(f.bridge.getVisible(scope, "a")?.mergedInto, undefined);

  // Stale card revision cannot withdraw a queued message; durable stop closes active attempt.
  f.ingressInbox.enqueue({ category: "prompt", payload: { text: "m" }, sourceEventId: "w-1", laneKey: "l2", priority: "normal", createdAt: 1 });
  const msgSeq = f.ingressInbox.claimNext({ nowMs: 2 })!.inboxSeq;
  f.bridge.append({ cardId: "a", revision: 1 }, { kind: "prompt", originSeq: msgSeq, sourceEventId: "w-1", envelope: prompt("w", "m").envelope });
  assert.deepEqual(f.bridge.withdrawQueued({ op: "withdraw_msg", cardId: "a", expectedRevision: 99, originSeq: msgSeq, expectedMessageRevision: 1 }),
    { ok: false, code: "not_found" });
  const attemptId = f.store.cards.getCurrentAttempt("a")!.attemptId;
  const stopped = f.bridge.apply({ op: "stop", cardId: "a", expectedRevision: 1, expectedAttemptId: attemptId }, 10);
  assert.deepEqual(stopped, { state: "accepted", revision: 2 });
  assert.equal(f.store.cards.getCurrentAttempt("a")?.phase, "closed");
  assert.equal(f.bridge.apply({ op: "stop", cardId: "a", expectedRevision: 2, expectedAttemptId: attemptId }, 11).ok, false);

  // Cross-scope catalog access inside RoutingTx fails closed; 512-char legacy summary survives archive.
  const longLegacy = "L".repeat(512);
  f.db.prepare("UPDATE task_cards SET scope_summary=? WHERE card_id='a'").run(longLegacy);
  f.bridge.apply({ op: "archive", cardId: "a", expectedRevision: 2 }, 12);
  assert.equal(f.db.prepare("SELECT summary FROM task_ledger WHERE task_id='a'").get()?.summary, longLegacy);
  f.ingressInbox.enqueue({ category: "prompt", payload: { text: "x" }, sourceEventId: "cat-1", laneKey: "l3", priority: "normal", createdAt: 1 });
  const c3 = f.ingressInbox.claimNext({ nowMs: 2 })!;
  assert.throws(() => f.routingCommit.commit(c3, foreignScope, tx => {
    tx.catalog.getVisible(scope, "a");
    return { kind: "quick_chat", reply: "unreachable" };
  }, 3), /Cross-scope catalog access denied/);
});

test("legacy summaries and artifacts remain visible and attempt changes respect revision fencing", t => {
  const f = fixture(t);
  f.seed();
  f.db.exec(`UPDATE task_cards SET scope_summary='plain M1 summary';
    UPDATE task_attempts SET artifact_refs_json='["artifact://local/a/out/result.txt"]'`);
  const current = f.bridge.getVisible(scope, "a")!;
  assert.equal(current.title, "plain M1 summary");
  assert.equal(current.cardNo, "T-a");
  assert.deepEqual(current.artifactNames, ["result.txt"]);
  const base = { cardId: "a", expectedRevision: 1 };
  assert.deepEqual(f.bridge.apply({ ...base, op: "stop", expectedAttemptId: "wrong" }, 1),
    { ok: false, code: "stale_attempt", message: "Attempt mismatch" });
  assert.deepEqual(f.bridge.apply({ ...base, op: "reassign", engine: "pi", nodeId: "local" }, 2),
    { state: "applied", revision: 1 });
  assert.deepEqual(f.bridge.apply({ ...base, op: "new_attempt", reason: "retry" }, 3),
    { state: "accepted", revision: 2 });
  assert.equal(f.store.cards.listAttempts("a").length, 2);
  assert.equal(f.bridge.apply({ ...base, op: "archive" }, 4).ok, false);
  f.db.exec("UPDATE task_ledger SET status='running'");
  assert.equal(f.bridge.apply({ ...base, expectedRevision: 2, op: "archive" }, 5).ok, false);
  assert.equal(f.bridge.getVisible(scope, "a")?.state, "working");
});
