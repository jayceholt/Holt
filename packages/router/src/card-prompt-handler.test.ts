import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { initDataDir } from "@holt/bootstrap";
import type { CardCatalogPort, CardDraft, CardInput, CardRef, CardRouteProjection, PreparedRoute } from "@holt/contracts";
import type { UnifiedPromptMessage } from "@holt/ingress-adapter";
import { HoltStateStore, markExternalPort, SqliteRoutingCommitter } from "@holt/state-store";
import { CardPromptCategoryHandler } from "./index.js";

const scope = { spaceId: "s", principalId: "p", channel: "web_client", conversationKey: "c" } as const;
const unused = (): never => assert.fail("unexpected port call");
const spawn = { kind: "spawn_card", draft: { title: "Retries", brief: "Retry network" } };
const chat = { kind: "quick_chat", reply: "Hi" };
const scores = (...values: number[]) => ({ kind: "deliver_to_card",
  scores: values.map((score, i) => ({ cardId: String.fromCharCode(97 + i), score })) });
function card(cardId: string, n: number): CardRouteProjection {
  return { cardId, cardNo: "T-" + n, title: cardId, brief: "brief", revision: 1, updatedAt: 1, workspaceId: "repo",
    state: "open", kind: "interactive", filePaths: [], artifactNames: [], artifactRefs: [] };
}

function fixture(t: TestContext, ids = "ab") {
  const root = mkdtempSync(join(tmpdir(), "holt-v2-"));
  const store = HoltStateStore.open(initDataDir(root).paths.dbFile);
  const { db, cardRouting, ingressInbox } = store;
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
  const cards = Array.from(ids, (id, i) => card(id, i + 1));
  const deliveries: CardInput[] = [];
  const catalog: CardCatalogPort = markExternalPort({
    listActive: () => cards.filter(c => c.state !== "archived"),
    listRecentHistory: () => cards.filter(c => c.state === "archived"),
    getVisible: (_: unknown, id: string) => cards.find(c => c.cardId === id),
  });
  const committer = new SqliteRoutingCommitter({ db, cardRouting, ingressInbox, catalog,
    cards: markExternalPort({ apply: unused, reopen: unused, create(id: string, draft: CardDraft) {
      assert.ok(db.isTransaction);
      const created = { ...card(id, cards.length + 1), ...draft };
      cards.push(created);
      return created;
    } }),
    cardInbox: markExternalPort({ withdrawQueued: unused, rerouteQueued: unused, moveQueuedForMerge: unused,
      append(target: CardRef, input: CardInput) {
        assert.ok(db.isTransaction);
        deliveries.push(input);
        return { cardId: target.cardId, originSeq: input.originSeq, messageRevision: 1 };
      } }),
  });
  let calls = 0;
  let next = 0;
  let seq = 0;
  const provider = { answer: (): unknown => unused() };
  const handler = new CardPromptCategoryHandler({ catalog, anchors: cardRouting, resolveScope: () => scope,
    allocateCardId: () => "new-" + ++next, llm: { async decide() {
      assert.equal(db.isTransaction, false);
      calls++;
      return provider.answer();
    } } });
  function prepare(text = "help", anchor: UnifiedPromptMessage["envelope"]["anchor"] = {}) {
    return handler.handle({ category: "prompt", source: "web_prompt", correlationId: "id", receivedAt: 1,
      envelope: { messageId: "m", receivedAt: 1, channel: "web_client", conversationKey: "c", senderId: "p",
        text, anchor, attachments: [] } });
  }
  function commit(route: PreparedRoute) {
    ingressInbox.enqueue({ category: "prompt", payload: { text: "help" }, sourceEventId: "e-" + ++seq,
      laneKey: "lane", priority: "normal", createdAt: 1 });
    const claim = ingressInbox.claimNext({ nowMs: 2 })!;
    const result = committer.commit(claim, scope, route, 3);
    assert.equal(result.kind, "committed");
    assert.deepEqual(cardRouting.getByInboxSeq(claim.inboxSeq)?.payload, result.outcome);
    return result.outcome;
  }
  async function run(answer: unknown) {
    provider.answer = () => answer;
    return commit(await prepare());
  }
  return { cards, deliveries, provider, prepare, commit, run, cardRouting, get calls() { return calls; } };
}

test("invalid model output commits rejection without touching any inbox", async t => {
  const f = fixture(t);
  let reads = 0;
  const a = { cardId: "a", score: 90 };
  for (const raw of [scores(90), scores(90, 10, 0), scores(90.5, 0), scores(101, 0), scores(90, -1),
    new Proxy(scores(90, 0), {}), { kind: "deliver_to_card", get scores() { reads++; return []; } },
    { kind: "deliver_to_card", scores: [a, a] }, { kind: "deliver_to_card", scores: [a, { cardId: "x", score: 0 }] }]) {
    const result = await f.run(raw);
    assert.equal(result.kind, "rejected");
    assert.equal(result.code, "invalid_llm_decision");
  }
  assert.equal(reads, 0);
  assert.equal(f.deliveries.length, 0);
});

test("one high score delivers with a receipt and no anchor", async t => {
  const f = fixture(t);
  const result = await f.run(scores(90, 64));
  assert.equal(result.kind, "delivered");
  assert.equal(result.via, "llm");
  assert.equal(result.score, 90);
  assert.equal(result.delivery.cardId, "a");
  assert.deepEqual(f.cardRouting.listByCard("a"), []);
  assert.equal(f.deliveries.length, 1);
});

test("full sorted choices persist, expire once and never broadcast", async t => {
  const f = fixture(t, "abcd");
  const result = await f.run(scores(65, 90, 90, 99));
  assert.equal(result.kind, "pending_disambiguation");
  const pending = f.cardRouting.get(result.promptSeq)!;
  assert.equal(pending.reason, "llm_ambiguous");
  assert.deepEqual(pending.choices.map(c => c.cardId), ["d", "b", "c", "a"]);
  assert.deepEqual(f.cardRouting.expireBatch(result.expiresAt).map(e => e.eventKind), ["expired"]);
  assert.equal(f.cardRouting.get(result.promptSeq)?.state, "expired");
  assert.equal(f.cardRouting.getByInboxSeq(result.promptSeq, "expired")?.eventKind, "expired");
  assert.deepEqual(f.cardRouting.expireBatch(result.expiresAt), []);
  assert.equal(f.deliveries.length, 0);
});

test("low confidence, explicit candidates and chat cannot dispatch", async t => {
  const f = fixture(t);
  const low = await f.run(scores(89, 0));
  assert.equal(low.kind, "pending_disambiguation");
  assert.equal(f.cardRouting.get(low.promptSeq)?.reason, "low_confidence");
  assert.deepEqual(low.choices.map(c => c.kind), ["deliver", "create"]);
  const none = await f.run(scores(64, 0));
  assert.equal(none.kind, "rejected");
  assert.equal(none.code, "low_confidence");
  assert.equal((await f.run({ kind: "disambiguate", candidates: ["a", "b"] })).kind, "pending_disambiguation");
  assert.equal((await f.run(chat)).kind, "quick_chat");
  assert.equal(f.deliveries.length, 0);
});

test("two prepared spawns recheck duplicates in the committing transaction", async t => {
  const f = fixture(t, "");
  f.provider.answer = () => spawn;
  const [one, two] = await Promise.all([f.prepare(), f.prepare()]);
  const first = f.commit(one);
  assert.equal(first.kind, "delivered");
  assert.equal(first.via, "spawn");
  const second = f.commit(two);
  assert.equal(second.kind, "pending_disambiguation");
  assert.equal(f.cardRouting.get(second.promptSeq)?.reason, "possible_duplicate");
  assert.deepEqual(second.choices.map(c => c.kind), ["deliver", "create"]);
  assert.equal(f.cards.length, 1);
  assert.equal(f.deliveries.length, 1);
  f.cards[0] = { ...f.cards[0]!, state: "archived", closedAt: 2 };
  const third = await f.run(spawn);
  assert.equal(third.kind, "pending_disambiguation");
  assert.deepEqual(third.choices.map(c => c.kind), ["reopen", "create"]);
});

test("revision drift fences every non-spawn outcome and distinguishes unavailable and merged targets", async t => {
  const f = fixture(t);
  for (const answer of [chat, scores(90, 0), scores(80, 65), scores(0, 0)]) {
    f.provider.answer = () => answer;
    const route = await f.prepare();
    f.cards[0] = { ...f.cards[0]!, revision: f.cards[0]!.revision + 1 };
    const result = f.commit(route);
    assert.equal(result.kind, "rejected");
    assert.equal(result.code, "route_changed");
  }
  f.provider.answer = () => scores(90, 0);
  for (const code of ["target_unavailable", "target_merged"]) {
    f.cards[0] = card("a", 1);
    const route = await f.prepare();
    f.cards[0] = { ...f.cards[0]!, state: "archived", mergedInto: code === "target_merged" ? "b" : undefined };
    const result = f.commit(route);
    assert.equal(result.kind, "rejected");
    assert.equal(result.code, code);
  }
  assert.equal(f.deliveries.length, 0);
});

test("pre-commit retry is bounded and rechecks hard matches", async t => {
  const f = fixture(t);
  f.provider.answer = () => {
    f.cards[0] = { ...f.cards[0]!, revision: f.calls + 1 };
    return chat;
  };
  assert.equal(f.commit(await f.prepare()).kind, "rejected");
  assert.equal(f.calls, 2);
  f.provider.answer = () => { f.cards.push({ ...card("c", 3), artifactNames: ["log.csv"] }); return chat; };
  assert.equal(f.commit(await f.prepare("log.csv")).kind, "delivered");
  assert.equal(f.calls, 3);
});

test("explicit, unavailable, direct and conflicting hard evidence bypass the model", async t => {
  const f = fixture(t);
  const explicit = f.commit(await f.prepare("help", { cardId: "a" }));
  assert.equal(explicit.kind, "delivered");
  assert.equal(explicit.via, "explicit_card");
  assert.ok(!Object.hasOwn(explicit, "evidence"));
  assert.equal(f.commit(await f.prepare("help", { cardId: "missing" })).kind, "rejected");
  const direct = f.commit(await f.prepare("#T-1"));
  assert.equal(direct.kind, "delivered");
  assert.equal(direct.via, "hard_match");
  assert.equal(direct.evidence?.[0]?.kind, "card_no");
  const conflict = f.commit(await f.prepare("#T-1 #T-2"));
  assert.equal(conflict.kind, "pending_disambiguation");
  assert.equal(f.cardRouting.get(conflict.promptSeq)?.reason, "hard_conflict");
  assert.equal(f.calls, 0);
});

test("transaction evidence overrides chat and can widen or narrow a hard match", async t => {
  const f = fixture(t);
  f.provider.answer = () => chat;
  const prepare = () => f.prepare("log.csv");
  const chatRoute = await prepare();
  f.cards[0] = { ...f.cards[0]!, artifactNames: ["log.csv"] };
  const result = f.commit(chatRoute);
  assert.equal(result.kind, "delivered");
  assert.equal(result.via, "hard_match");
  const direct = await prepare();
  f.cards[1] = { ...f.cards[1]!, artifactNames: ["log.csv"] };
  assert.equal(f.commit(direct).kind, "pending_disambiguation");
  const ambiguous = await prepare();
  f.cards.pop();
  assert.equal(f.commit(ambiguous).kind, "delivered");
  assert.equal(f.calls, 1);
});

test("hard target merging after preparation is distinguished from explicit unavailability", async t => {
  const f = fixture(t);
  const hard = await f.prepare("#T-1");
  const explicit = await f.prepare("help", { cardId: "a" });
  f.cards[0] = { ...f.cards[0]!, mergedInto: "b", state: "archived" };
  const result = f.commit(hard);
  assert.equal(result.kind, "rejected");
  assert.equal(result.code, "target_merged");
  const missing = f.commit(explicit);
  assert.equal(missing.kind, "rejected");
  assert.equal(missing.code, "target_unavailable");
  assert.equal(f.calls, 0);
  assert.equal(f.deliveries.length, 0);
});

test("constructor captures provider methods and rejects getter and proxy configuration", async () => {
  let reads = 0;
  const catalog: CardCatalogPort = { listActive: () => [], listRecentHistory: unused, getVisible: unused };
  const llm = { decide: async () => chat };
  const options = { catalog, llm, anchors: { get: unused }, resolveScope: () => scope };
  assert.throws(() => new CardPromptCategoryHandler(new Proxy(options, {})));
  assert.throws(() => new CardPromptCategoryHandler({ ...options, get llm() { reads++; return llm; } }));
  assert.throws(() => new CardPromptCategoryHandler({ ...options, llm: { get decide() { reads++; return unused; } } }));
  const handler = new CardPromptCategoryHandler(options);
  llm.decide = unused;
  catalog.listActive = unused;
  const message: UnifiedPromptMessage = { category: "prompt", source: "web_prompt", correlationId: "id", receivedAt: 1,
    envelope: { messageId: "m", receivedAt: 1, channel: "web_client", conversationKey: "c", senderId: "p",
      text: "help", anchor: {}, attachments: [] } };
  assert.equal(typeof await handler.handle(message), "function");
  await assert.rejects(handler.handle({ ...message, get envelope() { reads++; return message.envelope; } }));
  assert.equal(reads, 0);
});

test("choice overflow rejects without truncating and unsafe timestamps fail closed", async t => {
  const f = fixture(t, "");
  for (let i = 1; i <= 65; i++) {
    f.cards.push({ ...card("c-" + i, i), filePaths: ["shared.ts"] });
  }
  const route = await f.prepare("shared.ts");
  const overflow = f.commit(route);
  assert.equal(overflow.kind, "rejected");
  assert.equal(overflow.code, "too_many_candidates");
  assert.equal(f.deliveries.length, 0);

  const two = fixture(t, "ab");
  two.cards[0] = { ...two.cards[0]!, filePaths: ["shared.ts"] };
  two.cards[1] = { ...two.cards[1]!, filePaths: ["shared.ts"] };
  const prepared = await two.prepare("shared.ts");
  assert.throws(() => prepared(
    { scope, cards: { apply: unused, reopen: unused, create: unused }, cardInbox: { append: unused, withdrawQueued: unused, rerouteQueued: unused, moveQueuedForMerge: unused },
      catalog: { listActive: () => two.cards, listRecentHistory: () => [], getVisible: (_, id) => two.cards.find(c => c.cardId === id) },
      anchors: two.cardRouting, pending: two.cardRouting, getOriginalInbox: unused, withSavepoint: fn => fn() },
    { inboxSeq: 1, sourceEventId: "e", attempts: 1, category: "prompt", payload: {} },
    Number.MAX_SAFE_INTEGER,
  ), { code: "INVALID_MESSAGE" });
});

test("transactional deterministic evidence overrides pre-commit unavailable and invalid model output", async t => {
  const f = fixture(t, "");
  const unavail = await f.prepare("#T-9");
  f.cards.push(card("c9", 9));
  const delivered = f.commit(unavail);
  assert.equal(delivered.kind, "delivered");
  assert.equal(delivered.via, "hard_match");
  assert.equal(delivered.delivery.cardId, "c9");

  f.provider.answer = () => ({ kind: "invalid" });
  const badLlm = await f.prepare("target.ts");
  f.cards.push({ ...card("c10", 10), filePaths: ["target.ts"] });
  const recovered = f.commit(badLlm);
  assert.equal(recovered.kind, "delivered");
  assert.equal(recovered.via, "hard_match");
  assert.equal(recovered.delivery.cardId, "c10");
});
