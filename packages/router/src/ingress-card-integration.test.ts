import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { initDataDir } from "@holt/bootstrap";
import {
  computeStaticPrefixHash, type CardDeliveryPlan, type CardHandoffResult,
  type IngressCardHandoffPort, type IngressFence, type IngressInboxStore, type RouteAnchor,
} from "@holt/contracts";
import type { UnifiedPromptMessage } from "@holt/ingress-adapter";
import { CardHandoffError, HoltStateStore, SqliteIngressCardHandoff } from "@holt/state-store";
import {
  BufferedRouterOrchestrator, PromptCategoryHandler, RouteResolver, IngressInboxDispatcher,
  buildDirectCardDeliveryPlan, buildExplicitBroadcastPlan, type CardDeliveryPlanOutcome,
  type CardPostedOutcome, type PromptChainResult, type RouterIntentDecision,
} from "./index.js";

function spyInbox(inner: IngressInboxStore) {
  let doneCalls = 0;
  let failedCalls = 0;
  const store: IngressInboxStore = {
    enqueue: input => inner.enqueue(input),
    getBySeq: seq => inner.getBySeq(seq),
    getBySourceEventId: id => inner.getBySourceEventId(id),
    claimNext: opts => inner.claimNext(opts),
    markDone(seq, expectedAttempts, nowMs) {
      doneCalls++;
      return inner.markDone(seq, expectedAttempts, nowMs);
    },
    markFailed(seq, expectedAttempts, lastError, nowMs) {
      failedCalls++;
      return inner.markFailed(seq, expectedAttempts, lastError, nowMs);
    },
    recoverProcessing: (nowMs, opts) => inner.recoverProcessing(nowMs, opts),
    listByLane: (laneKey, opts) => inner.listByLane(laneKey, opts),
    listPending: limit => inner.listPending(limit),
  };
  return { store, get doneCalls() { return doneCalls; }, get failedCalls() { return failedCalls; } };
}

function spyHandoff(inner: IngressCardHandoffPort) {
  const calls: Array<{ fence: IngressFence; plan: CardDeliveryPlan; result?: CardHandoffResult; error?: unknown }> = [];
  const port: IngressCardHandoffPort = {
    commit(fence, plan, nowMs) {
      const entry: { fence: IngressFence; plan: CardDeliveryPlan; result?: CardHandoffResult; error?: unknown } = { fence, plan };
      calls.push(entry);
      try {
        entry.result = inner.commit(fence, plan, nowMs);
        return entry.result;
      } catch (error) {
        entry.error = error;
        throw error;
      }
    },
  };
  return { port, calls };
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "holt-handoff-"));
  const file = initDataDir(root).paths.dbFile;
  const store = HoltStateStore.open(file);
  t.after(() => {
    try {
      if (store.db.isOpen) {
        invariants(store);
        store.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  assert.equal(store.db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
  return { store, file };
}

function invariants({ db }: HoltStateStore) {
  for (const sql of [
    "SELECT card_id FROM task_attempts WHERE phase <> 'superseded' GROUP BY card_id HAVING count(*) > 1",
    "SELECT card_id FROM card_inbox WHERE status = 'claimed' GROUP BY card_id HAVING count(*) > 1",
    `SELECT ingress_seq FROM card_inbox WHERE status IN ('claimed','acted')
      GROUP BY ingress_seq HAVING count(*) > 1`,
    `SELECT ingress_seq, card_id FROM card_inbox WHERE status IN ('queued','claimed','acted')
      GROUP BY ingress_seq, card_id HAVING count(*) > 1`,
    `SELECT q.card_seq FROM card_inbox q JOIN card_inbox w USING (ingress_seq)
      WHERE q.status = 'queued' AND w.status IN ('claimed','acted')`,
    `SELECT p.card_seq FROM card_inbox p LEFT JOIN card_inbox c ON c.parent_seq = p.card_seq
      WHERE (p.status = 'rerouted') <> (c.card_seq IS NOT NULL) OR c.ingress_seq <> p.ingress_seq
        OR c.card_id <> p.rerouted_to_card_id OR c.mode <> p.mode OR c.guidance <> p.guidance`,
  ]) assert.deepEqual(db.prepare(sql).all(), [], sql);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
}

function prompt(messageId: string, anchor: RouteAnchor = {}): UnifiedPromptMessage {
  return { category: "prompt", source: "web_prompt", correlationId: messageId, receivedAt: 1,
    envelope: { channel: "web_client", conversationKey: "dm", senderId: "user", messageId,
      receivedAt: 1, attachments: [], text: messageId, anchor } };
}

test("WAL handoff creates, queues fast and slow guidance, and atomically broadcasts once", async t => {
  const { store } = fixture(t);
  const resolver = new RouteResolver({ routeTable: store.routes, taskLedger: store.tasks, cardCatalog: store.cards });
  const foreground = computeStaticPrefixHash(["router"]);
  const results: Exclude<PromptChainResult, CardDeliveryPlanOutcome>[] = [];
  const errors: unknown[] = [];
  const summaries: string[][] = [];
  let steerCalls = 0;
  let taskId = "A";
  const create = { kind: "dispatch_task", taskKind: "code", goal: "Fix bug", constraints: [],
    acceptanceCriteria: ["Tests pass"], expectedHorizon: "short" } as const;
  let decision: RouterIntentDecision = create;
  const handler = new PromptCategoryHandler({
    routeResolver: resolver, taskLedger: store.tasks, cardCatalog: store.cards,
    createTaskId: () => taskId, createSessionId: () => "session",
    workerSteer: { async steer() { steerCalls++; throw new Error("Unexpected worker call"); } },
    contextAssembler: { async assemble(req) {
      summaries.push([...(req.activeTaskSummaries ?? [])]);
      return { scope: "foreground_router", systemStatic: ["router"], staticPrefixHash: foreground, history: [],
        latestUserDynamic: { userInput: req.latestInput, activeTaskSummaries: [], recalledMemory: [], spilledFileRefs: [] } };
    } },
    intentLlm: { async decide(input) {
      assert.deepEqual(input.activeCards, input.route.activeCards);
      if (decision.kind === "steer_task") assert.equal(input.activeCards?.[0]?.cardId, "A");
      return decision;
    } },
  });
  const inboxSpy = spyInbox(store.ingressInbox);
  const handoffSpy = spyHandoff(store.cardHandoff);
  const router = new BufferedRouterOrchestrator<PromptChainResult>({
    store: inboxSpy.store, cardHandoff: handoffSpy.port, handlers: [handler],
    onProcessed(_, result) { results.push(result); },
    onError(_, code, cause) { errors.push(cause ?? code); },
  });
  await router.start();
  const send = async (id: string, anchor?: RouteAnchor) => {
    const receipt = await router.deliver(prompt(id, anchor));
    await router.drain();
    assert.deepEqual(errors, []);
    assert.equal(store.ingressInbox.getBySeq(receipt.inboxSeq)?.status, "done");
    return receipt;
  };
  try {
    await send("create");
    assert.equal(store.tasks.get("A")?.status, "queued");
    const card = store.cards.get("A")!;
    assert.equal(card.prefix.staticPrefixHash, computeStaticPrefixHash(["holt-worker-static-v1"]));
    assert.notEqual(card.prefix.staticPrefixHash, foreground);
    assert.equal(store.cardInbox.listByCard("A")[0]?.guidance, "create");
    resolver.bindSession({ routeKey: "web_client:dm:dm", bindingType: "sticky_dm", channel: "web_client",
      sessionId: "session", nodeId: "local", engine: "pi", stickyUntil: Date.now() + 60000 });
    decision = { kind: "steer_task", taskId: "A", guidance: "slow guidance" };
    await send("slow");
    assert.deepEqual(summaries.at(-1), ["[A] (queued): Fix bug"]);
    resolver.bindWorkerTask("web_client:dm:dm", "A");
    await send("offline");
    store.cards.createInitialAttempt({ cardId: "A", attemptId: "one", expectedRevision: card.revision,
      nodeId: "local", ...card.preferred, worktreeRef: "tree", nowMs: Date.now() });
    store.cards.transitionManagedTask("A", "one", "running", Date.now());
    store.cards.transitionManagedTask("A", "one", "waiting_approval", Date.now());
    await send("waiting", { explicitTaskId: "A" });
    assert.equal(store.tasks.get("A")?.status, "waiting_approval");
    decision = create;
    taskId = "B";
    await send("second", { explicitCommand: "new" });
    const anchor = { explicitBroadcast: { taskIds: ["A", "B"] } } as const;
    const first = await send("both", anchor);
    assert.equal(first.laneKey, "session:web_client:dm");
    assert.equal((await send("both", anchor)).deduplicated, true);
    const posted = results.at(-1)!;
    assert.equal(posted.kind, "card_posted");
    assert.equal(posted.ingressSeq, first.inboxSeq);
    assert.ok(Object.isFrozen(posted) && Object.isFrozen(posted.deliveries) && posted.deliveries.every(Object.isFrozen));
    assert.deepEqual(posted.deliveries.map(d => d.cardId).sort(), ["A", "B"]);
    for (const d of posted.deliveries) assert.equal(store.cardInbox.get(d.cardSeq)?.ingressSeq, first.inboxSeq);
    const messages = store.cardInbox.listByCard("A");
    assert.deepEqual(messages.map(m => m.guidance), ["create", "slow guidance", "offline", "waiting", "both"]);
    assert.ok(messages.every(m => m.status === "queued"));
    assert.deepEqual(handoffSpy.calls.map(c => c.plan.kind),
      ["create", "direct", "direct", "direct", "create", "explicit_broadcast"]);
    assert.equal(inboxSpy.doneCalls, 0);
    assert.equal(steerCalls, 0);
    await send("missing", { explicitTaskId: "missing" });
    assert.deepEqual(results.at(-1), { kind: "explicit_task_unavailable", taskId: "missing", reason: "not_found" });
    assert.equal(inboxSpy.doneCalls, 1);
    assert.equal(summaries.length, 3);
  } finally {
    await router.stop();
  }
});

for (const mode of ["missing", "target", "range", "stale", "storage"] as const) {
  test("WAL dispatcher settlement for " + mode, async t => {
    const { store } = fixture(t);
    const inboxSpy = spyInbox(store.ingressInbox);
    const handoff: IngressCardHandoffPort = { commit() {
      if (mode === "stale") return { kind: "stale_claim" };
      if (mode === "range") throw new RangeError();
      throw new Error("storage failure");
    } };
    const dispatcher = new IngressInboxDispatcher({
      store: inboxSpy.store,
      ...(mode === "missing" ? {} : { cardHandoff: mode === "target" ? store.cardHandoff : handoff }),
      async dispatch() { return { kind: "card_delivery_plan", plan: buildDirectCardDeliveryPlan("missing", "test") }; },
    });
    await dispatcher.start();
    dispatcher.enqueue(prompt(mode));
    const faults = mode === "storage" || mode === "range";
    if (faults) await assert.rejects(dispatcher.drain());
    else await dispatcher.drain();
    assert.equal(inboxSpy.doneCalls, 0);
    assert.equal(inboxSpy.failedCalls, faults || mode === "stale" ? 0 : 1);
    if (!faults) await dispatcher.stop();
  });
}

function seedCard(store: HoltStateStore, taskId: string, sessionId: string) {
  store.tasks.create({ taskId, sessionId, nodeId: "local", engine: "pi", workspaceRef: "ws",
    goal: "test", constraints: [], memoryHints: [], createdAt: 1 });
  store.db.prepare(`INSERT INTO task_cards (card_id, task_kind, expected_horizon, scope_summary,
    acceptance_json, preferred_engine, preferred_model, static_prefix_hash, prompt_version,
    toolset_version, static_inputs_ref) VALUES (?, 'code', 'short', 'test', '["pass"]',
    'pi', 'model', ?, 'v1', 'v1', 'ref')`).run(taskId, computeStaticPrefixHash(["test"]));
}

for (const expired of [true, false]) {
  test(expired ? "expired S1 binding rejects foreign S2 digest" : "resolver catalog alone permits queued slow steering", async t => {
    const { store } = fixture(t);
    seedCard(store, "A", "S1");
    seedCard(store, "B", "S2");
    let now = 10;
    const resolver = new RouteResolver({ routeTable: store.routes, taskLedger: store.tasks, now: () => now,
      cardCatalog: expired ? {
        get: id => store.cards.get(id),
        listActiveBySession: () => store.cards.listActiveBySession("S2"),
      } : store.cards });
    resolver.bindSession({ routeKey: "web_client:dm:dm", bindingType: "sticky_dm", channel: "web_client",
      sessionId: "S1", nodeId: "local", engine: "pi", stickyUntil: 20 });
    if (expired) now = 30;
    const message = prompt("slow");
    const route = resolver.resolvePrompt(message.envelope);
    assert.equal(route.kind, "needs_llm");
    if (expired) {
      assert.equal(route.mode, "unmatched");
      assert.equal(route.reason, "expired_sticky_dm");
      assert.equal(route.authorizedSessionId, "S1");
      assert.deepEqual(route.activeCards, []);
    }
    const handler = new PromptCategoryHandler({
      routeResolver: resolver, taskLedger: store.tasks,
      contextAssembler: { async assemble(req) {
        return { scope: "foreground_router", systemStatic: ["router"], staticPrefixHash: "hash", history: [],
          latestUserDynamic: { userInput: req.latestInput, activeTaskSummaries: [], recalledMemory: [], spilledFileRefs: [] } };
      } },
      intentLlm: { async decide() {
        return { kind: "steer_task", taskId: expired ? "B" : "A", guidance: "continue" };
      } },
    });
    const result = await handler.handle(message);
    if (expired) assert.equal(result.kind, "steer_rejected");
    else {
      assert.equal(result.kind, "card_delivery_plan");
      assert.equal(result.routeMode, "llm_slow");
      assert.deepEqual(result.plan, buildDirectCardDeliveryPlan("A", "continue"));
    }
  });
}

for (const mode of ["rollback", "reclaimed", "sqlite", "malformed"] as const) {
  test("real WAL handoff: " + mode, async t => {
    const { store } = fixture(t);
    seedCard(store, "A", "S1");
    seedCard(store, "B", "S1");
    const inbox = store.ingressInbox;
    const rows = () => store.db.prepare("SELECT card_id FROM card_inbox").all();
    let firstInserted = false;
    const handoff = mode === "rollback" ? new SqliteIngressCardHandoff(store.db, {
      faultInjector(stage) {
        if (stage === "before_broadcast_second_target") {
          firstInserted = rows().length === 1 && rows()[0]?.card_id === "A";
          throw new CardHandoffError("TARGET_TERMINAL", "B");
        }
      },
    }) : store.cardHandoff;
    if (mode === "sqlite") store.db.exec(`CREATE TEMP TRIGGER abort_delivery BEFORE INSERT ON card_inbox
      BEGIN SELECT RAISE(ABORT, 'delivery write failed'); END`);
    const inboxSpy = spyInbox(inbox);
    const handoffSpy = spyHandoff(handoff);
    const processed: CardPostedOutcome[] = [];
    const dispatcher = new IngressInboxDispatcher<CardDeliveryPlanOutcome>({
      store: inboxSpy.store, cardHandoff: handoffSpy.port,
      async dispatch() {
        if (mode === "reclaimed") {
          inbox.recoverProcessing(Date.now());
          inbox.claimNext({ nowMs: Date.now() });
        }
        return { kind: "card_delivery_plan", plan: mode === "rollback"
          ? buildExplicitBroadcastPlan(["A", "B"], "test")
          : { kind: "direct", cardId: "A", guidance: mode === "malformed" ? "\0" : "test" } };
      },
      onProcessed(_, posted) { processed.push(posted); },
    });
    await dispatcher.start();
    const { inboxSeq } = dispatcher.enqueue(prompt(mode));
    if (mode === "sqlite") {
      await assert.rejects(dispatcher.drain());
      assert.equal(dispatcher.getState(), "faulted");
      assert.match(String(handoffSpy.calls[0]?.error), /delivery write failed/);
    } else {
      await dispatcher.drain();
      await dispatcher.stop();
    }
    const record = inbox.getBySeq(inboxSeq)!;
    const businessFailure = mode === "rollback" || mode === "malformed";
    assert.equal(record.status, businessFailure ? "failed" : "processing");
    assert.equal(handoffSpy.calls.length, mode === "malformed" ? 0 : 1);
    if (mode === "rollback") assert.ok(firstInserted);
    if (mode === "reclaimed") {
      assert.equal(record.attempts, 2);
      assert.equal(handoffSpy.calls[0]?.fence.expectedAttempts, 1);
      assert.deepEqual(handoffSpy.calls[0]?.result, { kind: "stale_claim" });
    }
    assert.deepEqual(rows(), []);
    assert.equal(inboxSpy.doneCalls, 0);
    assert.equal(inboxSpy.failedCalls, businessFailure ? 1 : 0);
    assert.deepEqual(processed, []);
  });
}
