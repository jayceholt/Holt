import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { initDataDir } from "@holt/bootstrap";
import { HoltStateStore, SqliteFeishuBotStore } from "./index.js";

test("Feishu thread routing is transactional, scoped and never guesses a target", t => {
  const root = mkdtempSync(join(tmpdir(), "holt-bind-"));
  const store = HoltStateStore.open(initDataDir(root).paths.dbFile);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const bot = new SqliteFeishuBotStore(store.db);
  function turn(id: string) {
    const { inboxSeq } = store.ingressInbox.enqueue({ sourceEventId: id, laneKey: "chat",
      priority: "normal", category: "prompt", payload: {}, createdAt: 1 }).record;
    return { scope: "s", messageId: id, chatId: "chat", rootMessageId: "root", conversationKey: "key",
      inboxSeq, turnId: "t-" + id, now: 2 };
  }
  const one = turn("one");
  store.db.exec("BEGIN");
  bot.bindTurnInTx(one);
  assert.equal(bot.findTurn("s", one.turnId)?.messageId, "one");
  store.db.exec("ROLLBACK");
  assert.equal(bot.findMessage("s", "one"), undefined);
  bot.bindTurnInTx(one);
  bot.bindTurnInTx({ ...one, threadId: null });
  assert.throws(() => bot.bindTurnInTx({ ...one, chatId: "other" }), /Conflicting/);
  assert.throws(() => bot.bindTurnInTx({ ...one, now: 2 ** 53 }));
  assert.throws(() => bot.bindTurnInTx({ ...one, rootMessageId: " " }));
  assert.equal(bot.bindCard("s", one.turnId, "c", 3), true);
  assert.equal(bot.bindCard("s", one.turnId, "other", 4), false);
  assert.equal(bot.findMessage("s", "one")?.cardId, "c");
  assert.equal(bot.findTurn("other", one.turnId), undefined);
  assert.equal(bot.resolveCardRoute("other", "c").status, "missing");
  bot.bindTurnInTx({ ...turn("two"), cardId: "c", now: 4 });
  const latest = bot.findThread("s", "chat");
  assert.equal(latest?.messageId, "two");
  assert.deepEqual(bot.resolveCardRoute("s", "c"), { status: "found", binding: latest });
  bot.bindTurnInTx({ ...turn("three"), threadId: "thread", cardId: "c", now: 5 });
  assert.equal(bot.findThread("s", "chat", null)?.messageId, "two");
  assert.equal(bot.findThread("s", "chat", "thread")?.messageId, "three");
  assert.equal(bot.resolveCardRoute("s", "c").status, "ambiguous");

  for (const state of ["resolved", "expired", "stale"] as const) {
    const key = { scope: "s", kind: "approval", refId: state } as const;
    const input = { ...key, originMessageId: "one", revision: 1, state: "sending", actionsJson: "[]", updatedAt: 5 } as const;
    assert.throws(() => bot.saveCard({ ...input, revision: 0 }));
    assert.throws(() => bot.saveCard({ ...input, actionsJson: "{" }));
    assert.equal(bot.saveCard(input), true);
    assert.equal(bot.saveCard({ ...input, expiresAt: 10 }), true);
    const active = { ...key, state: "active", revision: 2, openMessageId: state, updatedAt: 6,
      actionsJson: "[1]", expiresAt: 20 } as const;
    assert.equal(bot.transitionCard({ ...active, expectedRevision: 2 }), false);
    assert.equal(bot.transitionCard({ ...active, expectedState: "active" }), false);
    assert.equal(bot.transitionCard({ ...active, expectedState: "sending", expectedRevision: 1 }), true);
    assert.deepEqual(bot.findCallback("s", state), { ...input, ...active });
    assert.equal(bot.findCallback("other", state), undefined);
    assert.equal(bot.transitionCard({ ...active, state, scope: "other" }), false);
    assert.equal(bot.transitionCard({ ...key, state, updatedAt: 7 }), true);
    assert.equal(bot.transitionCard({ ...active, revision: 3 }), false);
    assert.equal(bot.transitionCard({ ...active, state: "expired" }), false);
    assert.equal(bot.saveCard({ ...input, revision: 4 }), false);
    assert.equal(bot.findCard("s", key.kind, state)?.state, state);
  }
});

test("same revision preserves active cards and their open message ID", t => {
  const root = mkdtempSync(join(tmpdir(), "holt-card-"));
  const store = HoltStateStore.open(initDataDir(root).paths.dbFile);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const bot = new SqliteFeishuBotStore(store.db);
  const { inboxSeq } = store.ingressInbox.enqueue({ sourceEventId: "one", laneKey: "chat",
    priority: "normal", category: "prompt", payload: {}, createdAt: 1 }).record;
  bot.bindTurnInTx({ scope: "s", messageId: "one", chatId: "chat", rootMessageId: "root", conversationKey: "key",
    inboxSeq, turnId: "t-one", now: 2 });
  const card = { scope: "s", kind: "approval", refId: "a", originMessageId: "one",
    revision: 1, state: "active", actionsJson: "[]", updatedAt: 8 } as const;
  assert.equal(bot.saveCard({ ...card, openMessageId: "open" }), true);
  for (const change of [{ state: "sending", updatedAt: 5 }, { state: "active", updatedAt: 5 },
    { state: "sending", updatedAt: 9 }] as const) {
    assert.equal(bot.saveCard({ ...card, ...change }), false);
    assert.equal(bot.transitionCard({ ...card, ...change }), false);
  }
  assert.equal(bot.findCard("s", "approval", "a")?.state, "active");
  assert.equal(bot.saveCard(card), true);
  assert.equal(bot.findCard("s", "approval", "a")?.openMessageId, "open");
});
