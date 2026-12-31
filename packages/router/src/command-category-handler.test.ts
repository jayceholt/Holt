import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { initDataDir } from "@holt/bootstrap";
import type {
  CardCatalogPort, CardCommand, CardInboxTx, CardInput, CardLifecycleTx, CardRouteProjection,
  RoutingOutcome, RoutingScope,
} from "@holt/contracts";
import type { UnifiedCommandMessage } from "@holt/ingress-adapter";
import { HoltStateStore, markExternalPort, SqliteRoutingCommitter } from "@holt/state-store";
import { CommandCategoryHandler, type CommandCategoryHandlerOptions } from "./index.js";

const scope = { spaceId: "s", principalId: "p", channel: "web_client", conversationKey: "c" } as const;
const other = { ...scope, principalId: "stranger" };
const base = { cardId: "a", expectedRevision: 1 };
const target = { cardId: "b", revision: 1 };
const withdraw = { ...base, op: "withdraw_msg", originSeq: 10, expectedMessageRevision: 1 } as const;
const reroute = { ...withdraw, op: "reroute_msg", target } as const;
const merge = { ...base, op: "merge_cards", target } as const;
const stop = { ...base, op: "stop", expectedAttemptId: "current" } as const;
const attempt = { ...base, op: "new_attempt", reason: "retry", engine: "pi" } as const;
const assign = { ...base, op: "reassign", nodeId: "node", engine: "codex" } as const;
const archive = { ...base, op: "archive" } as const;
const status = { op: "status", cardId: "a" } as const;
const pick = { op: "pick_candidate", promptSeq: 1, cardId: "a" } as const;
const draft = { title: "Network retries", brief: "Retry requests" };

function message(command: CardCommand): UnifiedCommandMessage {
  return { category: "command", source: "command", channel: scope.channel, conversationKey: "c",
    correlationId: "cmd", senderId: "p", receivedAt: 1, command };
}

function card(cardId: string): CardRouteProjection {
  return { cardId, cardNo: "T-" + cardId, title: cardId, brief: "brief", revision: 1, updatedAt: 1,
    workspaceId: "repo", state: "open", kind: "interactive", filePaths: [], artifactNames: [], artifactRefs: [] };
}

function fixture(t: TestContext, options: CommandCategoryHandlerOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), "holt-commands-"));
  const store = HoltStateStore.open(initDataDir(root).paths.dbFile);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const { db, cardRouting, ingressInbox } = store;
  assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
  db.exec(`CREATE TABLE queue(origin INTEGER PRIMARY KEY, card TEXT, rev INTEGER, state TEXT);
    INSERT INTO queue VALUES (10,'a',1,'queued'), (11,'a',1,'consumed')`);
  const row = (origin = 10) => db.prepare("SELECT * FROM queue WHERE origin=?").get(origin);
  const cards = new Map(["a", "b"].map(id => [id, card(id)]));
  function update(id: string, patch: Partial<CardRouteProjection>) {
    const next = { ...cards.get(id)!, ...patch };
    cards.set(id, next);
    return next;
  }
  const catalog = markExternalPort<CardCatalogPort>({
    getVisible: (s, id) => s.principalId === "p" ? cards.get(id) : undefined,
    listActive: () => [...cards.values()].filter(c => c.state !== "archived"),
    listRecentHistory: () => [],
  });
  const inputs: CardInput[] = [];
  function error(command: Extract<CardCommand, { op: "withdraw_msg" | "reroute_msg" }>) {
    const current = row(command.originSeq);
    if (!current) return "not_found";
    if (current.card !== command.cardId || current.rev !== command.expectedMessageRevision) return "stale_message_revision";
    if (current.state === "withdrawn") return "already_withdrawn";
    if (current.state !== "queued") return "too_late";
  }
  const cardInbox = markExternalPort<CardInboxTx>({
    append(ref, input) {
      assert.equal(ref.revision, cards.get(ref.cardId)?.revision);
      if (control.failure === "append") throw new Error("delivery failed");
      inputs.push(input);
      return { cardId: ref.cardId, originSeq: input.originSeq, messageRevision: 1 };
    },
    withdrawQueued(command) {
      const code = error(command);
      if (code) return { ok: false, code };
      db.prepare("UPDATE queue SET state='withdrawn' WHERE origin=?").run(command.originSeq);
      return { ok: true };
    },
    rerouteQueued(command) {
      const code = error(command);
      if (code) return { ok: false, code };
      const { originSeq, target } = command;
      db.prepare("UPDATE queue SET card=?, rev=rev+1 WHERE origin=?").run(target.cardId, originSeq);
      return { ok: true, delivery: { cardId: target.cardId, originSeq, messageRevision: Number(row(originSeq)!.rev) } };
    },
    moveQueuedForMerge(from, to) {
      return Number(db.prepare("UPDATE queue SET card=?, rev=rev+1 WHERE card=? AND state='queued'")
        .run(to.cardId, from.cardId).changes);
    },
  });
  const control = { failure: "", assignment: "", stopped: false, calls: 0 };
  const lifecycle = markExternalPort<CardLifecycleTx>({
    create(id, draft, kind, seq) {
      assert.equal(seq, 2);
      cards.set(id, card(id));
      return update(id, { ...draft, kind });
    },
    reopen(ref, seq) {
      assert.equal(seq, 2);
      return update(ref.cardId, { state: "open", revision: ref.revision + 1 });
    },
    apply(command) {
      assert.ok(db.isTransaction);
      control.calls++;
      const { op, cardId, expectedRevision: revision } = command;
      if (control.failure === "throw") throw new Error("apply failed");
      if (control.failure) return { ok: false, code: control.failure, message: "busy" };
      if (op === "stop") {
        if (command.expectedAttemptId !== "current") return { ok: false, code: "stale_attempt", message: "stale" };
        control.stopped = true;
      }
      if (op === "reassign") {
        const key = command.nodeId + "/" + command.engine;
        if (control.assignment === key) return { state: "applied", revision };
        control.assignment = key;
      }
      if (op === "archive") update(cardId, { state: "archived" });
      else if (op === "merge_cards") {
        update(cardId, { mergedInto: command.target.cardId });
        if (command.reopenTarget) update(command.target.cardId, { state: "open" });
      } else return { state: "accepted", revision };
      return { state: "applied", revision: revision + 1 };
    },
  });
  const committer = new SqliteRoutingCommitter({ db, cardRouting, ingressInbox, cards: lifecycle, catalog, cardInbox });
  const handler = new CommandCategoryHandler(options);
  let seq = 0;
  function enqueue(category: "command" | "prompt", payload: Record<string, unknown>, sourceEventId?: string) {
    ingressInbox.enqueue({ category, payload, sourceEventId: sourceEventId ?? "event-" + ++seq, laneKey: "lane",
      priority: "normal", createdAt: 1 });
    return ingressInbox.claimNext({ nowMs: 2 })!;
  }
  function pending(kind: "deliver" | "reopen" = "deliver", conversationKey = "c", senderId = "p") {
    const promptPayload = { category: "prompt", source: "web_prompt", correlationId: "original",
      receivedAt: 1, envelope: { messageId: "m", senderId, text: "original", anchor: {}, attachments: [],
        channel: scope.channel, conversationKey, receivedAt: 1 } };
    const claim = enqueue("prompt", promptPayload, "prompt:web_client:m");
    const choices = [{ kind, cardId: "a", title: "a", cardNo: "T-a", revision: 1 },
      { kind: "create", cardId: "new", draft }] as const;
    committer.commit(claim, scope, tx => {
      tx.pending.create({ scope, promptSeq: 1, choices, reason: "possible_duplicate", createdAt: 3, expiresAt: 10 });
      return { kind: "pending_disambiguation", promptSeq: 1, choices, expiresAt: 10 };
    }, 3);
  }
  async function run(command: CardCommand, owner: RoutingScope = scope, now = 4) {
    const input = message(command);
    const route = await handler.handle(input);
    const claim = enqueue("command", { ...input });
    const result = committer.commit(claim, owner, route, now);
    assert.equal(result.kind, "committed");
    assert.deepEqual(cardRouting.getByInboxSeq(claim.inboxSeq)?.payload, result.outcome);
    assert.equal(committer.commit(claim, owner, route, now).kind, "lost_claim");
    return result.outcome;
  }
  return { run, pending, cards, update, inputs, control, db, row, cardRouting };
}

function check(result: RoutingOutcome, expected: string) {
  assert.equal(result.kind, "rejected");
  assert.equal(result.code, expected);
}

test("command boundary rejects legacy, accessor, proxy and non-plain inputs without invoking hooks", async () => {
  const handler = new CommandCategoryHandler();
  const fail = (): never => assert.fail("unexpected getter");
  for (const command of [new Proxy(status, { get: fail }), { op: "status", get cardId() { return fail(); } },
    { action: "stop", taskId: "x" }, new Date(), { ...merge, target: new Proxy(target, { get: fail }) }]) {
    await assert.rejects(handler.handle(message(command as CardCommand)), { code: "INVALID_MESSAGE" });
  }
  assert.throws(() => new CommandCategoryHandler({ nodeCapabilities: { get supports(): never { return fail(); } } }),
    { code: "INVALID_CONFIG" });
});

test("status works without model or worker ports and enforces visibility and trusted scope", async t => {
  const f = fixture(t);
  assert.deepEqual({ ...await f.run(status) }, { kind: "command_result", op: "status", cardId: "a",
    state: "reported", summary: "T-a [open] rev=1: a" });
  check(await f.run(status, other), "unauthorized_or_not_found");
  check(await fixture(t, { resolveScope: () => other }).run(status), "unauthorized");
  assert.equal(f.control.calls, 0);
});

for (const command of [withdraw, reroute, stop, attempt, assign, archive, merge]) {
  test(command.op + " fences visibility and revision before mutation", async t => {
    const f = fixture(t);
    check(await f.run(command, other), "unauthorized_or_not_found");
    check(await f.run({ ...command, expectedRevision: 2 }), "revision_conflict");
    if ("target" in command) {
      check(await f.run({ ...command, target: { ...target, revision: 2 } }), "revision_conflict");
      f.cards.delete("b");
      check(await f.run(command), "unauthorized_or_not_found");
    }
    assert.equal(f.control.calls, 0);
    assert.equal(f.row()?.state, "queued");
    assert.equal(f.row()?.card, "a");
  });
}

test("two competing picks deliver once and keep prompt and command receipts separate", async t => {
  const f = fixture(t);
  f.pending();
  const [first, second] = await Promise.all([f.run(pick), f.run(pick)]);
  assert.deepEqual(structuredClone(first), { kind: "delivered", via: "user_pick", cardNo: "T-a",
    delivery: { cardId: "a", originSeq: 1, messageRevision: 1 } });
  check(second, "already_picked");
  assert.equal(f.inputs.length, 1);
  const input = f.inputs[0]!;
  assert.equal(input.kind, "prompt");
  assert.equal(input.envelope.text, "original");
  assert.equal(input.sourceEventId, "prompt:web_client:m");
  assert.equal(f.cardRouting.get(1)?.pickedSeq, 2);
  const receipt = f.cardRouting.getByInboxSeq(1);
  assert.equal(receipt?.eventKind, "result");
  assert.equal(receipt.payload.kind, "pending_disambiguation");
});

test("delivery exceptions restore the pending prompt and abort the command receipt", async t => {
  const f = fixture(t);
  f.pending();
  f.control.failure = "append";
  await assert.rejects(f.run(pick), /delivery failed/);
  assert.equal(f.cardRouting.get(1)?.state, "open");
  assert.equal(f.cardRouting.getByInboxSeq(2), undefined);
});

test("reopen advances revision before delivery", async t => {
  const f = fixture(t);
  f.update("a", { state: "archived" });
  f.pending("reopen");
  assert.equal((await f.run(pick)).kind, "delivered");
  assert.equal(f.cards.get("a")?.state, "open");
  assert.equal(f.inputs[0]?.originSeq, 1);
});

test("create permits known matches but rolls back new duplicates and ID collisions", async t => {
  const f = fixture(t);
  f.update("a", draft);
  f.pending();
  const create = { ...pick, cardId: "new" };
  f.cards.set("new", card("new"));
  check(await f.run(create), "target_unavailable");
  f.cards.delete("new");
  f.update("b", draft);
  check(await f.run(create), "duplicate_appeared");
  assert.equal(f.cardRouting.get(1)?.state, "open");
  assert.equal(f.inputs.length, 0);
  const success = fixture(t);
  success.update("a", draft);
  success.pending();
  const result = await success.run(create);
  assert.equal(result.kind, "delivered");
  assert.equal(result.delivery.cardId, "new");
  assert.equal(result.delivery.originSeq, 1);
  assert.equal(success.cards.get("new")?.title, draft.title);
});

test("pick classifies ownership, unknown choice, revision, unavailable and expiry without losing prompt", async t => {
  const f = fixture(t);
  f.pending();
  check(await f.run({ ...pick, promptSeq: 99 }), "unauthorized_or_not_found");
  check(await f.run(pick, other), "unauthorized_or_not_found");
  check(await f.run({ ...pick, cardId: "b" }), "invalid_candidate");
  f.update("a", { revision: 2 });
  check(await f.run(pick), "revision_conflict");
  assert.equal(f.cardRouting.get(1)?.state, "open");
  f.update("a", { state: "archived" });
  check(await f.run(pick), "target_unavailable");
  check(await f.run(pick, scope, 10), "pending_expired");
  assert.equal(f.inputs.length, 0);
});

test("pick rolls back mismatched original prompt ownership with and without a resolver", async t => {
  for (const [resolver, conv, sender] of [
    [undefined, "different", "p"],
    [undefined, "c", "stranger"],
    [() => other, "c", "p"],
  ] as const) {
    const f = fixture(t, { resolvePromptScope: resolver });
    f.pending("deliver", conv, sender);
    check(await f.run(pick), "unauthorized");
    assert.equal(f.cardRouting.get(1)?.state, "open");
  }
});

test("withdraw only wins while queued", async t => {
  const f = fixture(t);
  check(await f.run({ ...withdraw, originSeq: 99 }), "not_found");
  for (const state of ["claimed", "consuming", "consumed", "queued"]) {
    f.db.prepare("UPDATE queue SET state=? WHERE origin=10").run(state);
    if (state !== "queued") check(await f.run(withdraw), "too_late");
  }
  assert.equal((await f.run(withdraw)).kind, "command_result");
  assert.equal(f.row()?.state, "withdrawn");
  check(await f.run(withdraw), "already_withdrawn");
});

test("reroute keeps one queued revision and fences both old operations", async t => {
  const f = fixture(t);
  f.update("b", { state: "archived" });
  check(await f.run(reroute), "target_unavailable");
  f.update("b", { state: "open" });
  assert.deepEqual({ ...await f.run(reroute) }, { kind: "command_result", op: "reroute_msg", cardId: "b",
    state: "applied", summary: "Rerouted message #10 (rev 2) to T-b" });
  assert.deepEqual({ ...f.row() }, { origin: 10, card: "b", rev: 2, state: "queued" });
  check(await f.run(withdraw), "stale_message_revision");
  check(await f.run(reroute), "stale_message_revision");
});

test("stale stop cannot stop the current attempt", async t => {
  const f = fixture(t);
  check(await f.run({ ...stop, expectedAttemptId: "old" }), "stale_attempt");
  assert.equal(f.control.stopped, false);
  const result = await f.run(stop);
  assert.equal(result.kind, "command_result");
  assert.equal(result.state, "accepted");
  assert.equal(f.control.stopped, true);
});

test("attempt and engine changes are accepted, repeated assignment is applied, capability method is captured", async t => {
  const port = { supports: (node: string, engine: string) => node === "node" && engine === "codex" };
  const f = fixture(t, { nodeCapabilities: port });
  port.supports = () => false;
  check(await f.run({ ...assign, engine: "agy" }), "unsupported_node_capability");
  assert.equal(f.control.calls, 0);
  for (const [command, state] of [[attempt, "accepted"], [assign, "accepted"], [assign, "applied"]] as const) {
    const result = await f.run(command);
    assert.equal(result.kind, "command_result");
    assert.equal(result.state, state);
  }
});

test("archive deletes bindings only after idle lifecycle success", async t => {
  const f = fixture(t);
  f.cardRouting.create(scope, "thread", "x", "a", 1);
  f.update("a", { state: "working" });
  check(await f.run(archive), "card_busy");
  f.update("a", { state: "open" });
  f.control.failure = "card_busy";
  check(await f.run(archive), "card_busy");
  assert.equal(f.cardRouting.listByCard("a").length, 1);
  f.control.failure = "";
  assert.equal((await f.run(archive)).kind, "command_result");
  assert.equal(f.cardRouting.listByCard("a").length, 0);
  check(await f.run(archive), "already_archived");
});

test("merge checks roots, busy source and explicit reopen, migrates only queued work and rotates token", async t => {
  const f = fixture(t);
  const anchor = f.cardRouting.create(scope, "thread", "x", "a", 1)!;
  f.update("a", { state: "working" });
  check(await f.run(merge), "source_busy");
  f.update("a", { state: "open" });
  f.update("b", { mergedInto: "a" });
  check(await f.run(merge), "merge_cycle_or_non_root");
  f.update("b", { mergedInto: undefined, state: "archived" });
  check(await f.run(merge), "target_archived");
  assert.deepEqual(f.cardRouting.listByCard("a"), [anchor]);
  const result = await f.run({ ...merge, reopenTarget: true });
  assert.equal(result.kind, "command_result");
  assert.equal(result.summary, "Merged T-a into T-b (moved=1, anchors=1)");
  assert.equal(f.cards.get("a")?.mergedInto, "b");
  assert.equal(f.cards.get("b")?.state, "open");
  assert.equal(f.row()?.card, "b");
  assert.deepEqual({ ...f.row(11) }, { origin: 11, card: "a", rev: 1, state: "consumed" });
  assert.equal(f.cardRouting.listByCard("a").length, 0);
  assert.notEqual(f.cardRouting.listByCard("b")[0]!.bindingToken, anchor.bindingToken);
  check(await f.run(merge), "merge_cycle_or_non_root");
});

for (const failure of ["source_busy", "throw"]) {
  test("merge restores SQLite queue and original binding on " + failure, async t => {
    const f = fixture(t);
    const anchor = f.cardRouting.create(scope, "reply", "x", "a", 1)!;
    f.control.failure = failure;
    if (failure === "throw") {
      await assert.rejects(f.run(merge), /apply failed/);
      assert.equal(f.cardRouting.getByInboxSeq(1), undefined);
    } else check(await f.run(merge), failure);
    assert.deepEqual(f.cardRouting.listByCard("a"), [anchor]);
    assert.equal(f.cardRouting.listByCard("b").length, 0);
    assert.deepEqual({ ...f.row() }, { origin: 10, card: "a", rev: 1, state: "queued" });
  });
}

test("malformed lifecycle and queue port results abort the transaction without corrupting state", async t => {
  const root = mkdtempSync(join(tmpdir(), "holt-cmd-hostile-"));
  const store = HoltStateStore.open(initDataDir(root).paths.dbFile);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const { db, cardRouting, ingressInbox } = store;
  const aCard = card("a");
  const bCard = card("b");
  const catalog = markExternalPort<CardCatalogPort>({
    getVisible: (_, id) => id === "a" ? aCard : id === "b" ? bCard : undefined,
    listActive: () => [aCard, bCard],
    listRecentHistory: () => [],
  });
  let badMode = "bad_apply";
  const cards = markExternalPort<CardLifecycleTx>({
    create: () => ({ cardId: "wrong", revision: 1, cardNo: "T-wrong" }),
    reopen: () => ({ cardId: "wrong", revision: 2, cardNo: "T-wrong" }),
    apply() {
      if (badMode === "bad_apply") return { ok: "yes", state: "applied", revision: 2 } as unknown as ReturnType<CardLifecycleTx["apply"]>;
      return { ok: false, code: "", message: "" };
    },
  });
  const cardInbox = markExternalPort<CardInboxTx>({
    append: () => ({ cardId: "a", originSeq: 999, messageRevision: 1 }),
    withdrawQueued: () => ({ ok: "yes" } as unknown as ReturnType<CardInboxTx["withdrawQueued"]>),
    rerouteQueued: () => ({ ok: true, delivery: { cardId: "b", originSeq: 10, messageRevision: 1 } }),
    moveQueuedForMerge: () => -1,
  });
  const committer = new SqliteRoutingCommitter({ db, cardRouting, ingressInbox, cards, catalog, cardInbox });
  const handler = new CommandCategoryHandler();
  let n = 0;
  async function exec(cmd: CardCommand) {
    const input = message(cmd);
    const route = await handler.handle(input);
    ingressInbox.enqueue({ category: "command", payload: { ...input }, sourceEventId: "h-" + ++n, laneKey: "l-" + n, priority: "fast", createdAt: 1 });
    const claim = ingressInbox.claimNext({ nowMs: 2 })!;
    return committer.commit(claim, scope, route, 3);
  }
  await assert.rejects(exec(stop), { code: "INVALID_MESSAGE" });
  badMode = "empty_err";
  await assert.rejects(exec(stop), { code: "INVALID_MESSAGE" });
  await assert.rejects(exec(withdraw), { code: "INVALID_MESSAGE" });
  await assert.rejects(exec(reroute), { code: "INVALID_MESSAGE" });
  await assert.rejects(exec(merge), { code: "INVALID_MESSAGE" });

  // Verify malformed create/append results abort pick and leave pending open.
  const promptPayload = { category: "prompt", source: "web_prompt", correlationId: "p1", receivedAt: 1,
    envelope: { messageId: "pm1", senderId: "p", text: "orig", anchor: {}, attachments: [],
      channel: scope.channel, conversationKey: "c", receivedAt: 1 } };
  ingressInbox.enqueue({ category: "prompt", payload: promptPayload, sourceEventId: "prompt:web_client:pm1", laneKey: "lp", priority: "normal", createdAt: 1 });
  const pClaim = ingressInbox.claimNext({ nowMs: 2 })!;
  const pSeq = pClaim.inboxSeq;
  const choices = [{ kind: "deliver" as const, cardId: "a", title: "a", cardNo: "T-a", revision: 1 },
    { kind: "create" as const, cardId: "new", draft }] as const;
  committer.commit(pClaim, scope, tx => {
    tx.pending.create({ scope, promptSeq: pSeq, choices, reason: "possible_duplicate", createdAt: 3, expiresAt: 10 });
    return { kind: "pending_disambiguation", promptSeq: pSeq, choices, expiresAt: 10 };
  }, 3);
  await assert.rejects(exec({ op: "pick_candidate", promptSeq: pSeq, cardId: "new" }), { code: "INVALID_MESSAGE" });
  assert.equal(cardRouting.get(pSeq)?.state, "open");
  await assert.rejects(exec({ op: "pick_candidate", promptSeq: pSeq, cardId: "a" }), { code: "INVALID_MESSAGE" });
  assert.equal(cardRouting.get(pSeq)?.state, "open");
});
