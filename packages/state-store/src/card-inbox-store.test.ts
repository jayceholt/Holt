import { HoltStateStore } from "./index.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { decodeCardInboxRow } from "./card-inbox-store.js";
import { test } from "node:test";
import { fixture } from "./card-inbox-race.test.js";

test("FIFO blocks behind a claim through applying, and only queued rows allow withdrawal", t => {
  const { store, inbox, seed, invariants } = fixture(t);
  assert.equal("enqueue" in inbox, false);
  const first = seed("A");
  const second = seed("A");
  const last = seed("A");
  assert.deepEqual(inbox.listByCard("A", 2), [first, second]);
  assert.equal(inbox.withdraw(last.cardSeq, "B", 6), false);
  assert.equal(inbox.withdraw(last.cardSeq, "A", 4), true);
  assert.equal(inbox.get(last.cardSeq)?.updatedAt, 5);
  assert.equal(inbox.get(last.cardSeq)?.withdrawReason, "user");
  assert.equal(inbox.withdraw(last.cardSeq, "A", 7), false);
  store.cards.transitionManagedTask("A", "try-A", "running", 6);
  store.cards.markAttemptReady("A", "try-A", 7);
  const take = () => inbox.claimNext("A", "try-A", 10, 10);
  const token = take()!;
  assert.equal(token.cardSeq, first.cardSeq);
  assert.ok(Object.isFrozen(token));
  assert.equal(take(), undefined);
  assert.equal(inbox.withdraw(first.cardSeq, "A", 11), false);
  assert.equal(inbox.reroute(first.cardSeq, "A", "B", 11), undefined);
  assert.equal(inbox.beginApply(token, 12), true);
  assert.equal(take(), undefined);
  assert.equal(inbox.markActed(token, "receipt", 13), true);
  assert.equal(inbox.get(first.cardSeq)?.receiptId, "receipt");
  assert.equal(inbox.withdraw(first.cardSeq, "A", 14), false);
  assert.equal(take()?.cardSeq, second.cardSeq);
  invariants();
});

test("waiting approval accepts deliveries but blocks claiming until resumed", t => {
  const { store, inbox, seed, invariants } = fixture(t);
  store.cards.transitionManagedTask("A", "try-A", "running", 4);
  store.cards.transitionManagedTask("A", "try-A", "waiting_approval", 5);
  const row = seed("A");
  assert.equal(inbox.claimNext("A", "try-A", 6, 10), undefined);
  assert.deepEqual(inbox.get(row.cardSeq), row);
  store.cards.transitionManagedTask("A", "try-A", "running", 7);
  assert.equal(inbox.claimNext("A", "try-B", 8, 10), undefined);
  assert.equal(inbox.claimNext("A", "try-A", 8, 10)?.cardSeq, row.cardSeq);
  invariants();
});

test("reroute preserves the ingress, guidance and both directions of the chain", t => {
  const { inbox, seed, invariants } = fixture(t);
  const a = seed("A");
  const b = inbox.reroute(a.cardSeq, "A", "B", 6)!;
  assert.equal(inbox.withdraw(a.cardSeq, "A", 7), false);
  const c = inbox.reroute(b.cardSeq, "B", "C", 8)!;
  assert.deepEqual(inbox.listByIngress(a.ingressSeq), [
    { ...a, status: "rerouted", reroutedToCardId: "B", updatedAt: 6 },
    { ...b, status: "rerouted", reroutedToCardId: "C", updatedAt: 8 },
    c,
  ]);
  assert.equal(b.parentSeq, a.cardSeq);
  assert.equal(c.parentSeq, b.cardSeq);
  assert.equal(c.cardId, "C");
  assert.equal(c.status, "queued");
  invariants();
});

test("invalid reroutes and duplicate live targets leave the source unchanged", t => {
  const { store, inbox, seed, invariants } = fixture(t);
  store.cards.transitionManagedTask("C", "try-C", "cancelled", 5);
  const row = seed("A", "B");
  for (const to of ["A", "C", "D", "missing"]) {
    assert.equal(inbox.reroute(row.cardSeq, "A", to, 6), undefined);
    assert.deepEqual(inbox.get(row.cardSeq), row);
  }
  assert.throws(() => inbox.reroute(row.cardSeq, "A", "B", 7), /UNIQUE constraint failed/);
  assert.deepEqual(inbox.get(row.cardSeq), row);
  assert.equal(inbox.listByIngress(row.ingressSeq).length, 2);
  invariants();
});

test("decoder rejects inconsistent card inbox states", () => {
  const queued = {
    card_seq: 1, ingress_seq: 1, card_id: "A", parent_seq: null, mode: "direct",
    guidance: "Check", status: "queued", claim_epoch: 0, attempt_id: null,
    lease_until: null, applying_at: null, receipt_id: null, withdraw_reason: null,
    rerouted_to_card_id: null, created_at: 5, updated_at: 10,
  };
  const claimed = { ...queued, status: "claimed", claim_epoch: 1, attempt_id: "try-A", lease_until: 15 };
  const acted = { ...claimed, status: "acted", lease_until: null, applying_at: 10, receipt_id: "ok" };
  for (const row of [queued, claimed, acted]) assert.equal(decodeCardInboxRow(row).status, row.status);
  for (const row of [
    { ...queued, status: "rerouted" },
    { ...queued, status: "rerouted", rerouted_to_card_id: "A" },
    { ...queued, rerouted_to_card_id: "B" },
    { ...queued, status: "withdrawn" },
    { ...queued, withdraw_reason: "user" },
    { ...queued, receipt_id: "ok" },
    { ...queued, attempt_id: "try-A" },
    { ...queued, claim_epoch: 1, attempt_id: "try-A" },
    { ...queued, lease_until: 15 },
    { ...queued, applying_at: 10 },
    { ...claimed, attempt_id: null },
    { ...claimed, claim_epoch: 0, attempt_id: null },
    { ...claimed, applying_at: 10 },
    { ...claimed, lease_until: null },
    { ...acted, claim_epoch: 0, attempt_id: null },
    { ...acted, applying_at: null },
    { ...acted, receipt_id: null },
    { ...queued, status: "rerouted", rerouted_to_card_id: "B", claim_epoch: 1, attempt_id: "try-A" },
    { ...queued, status: "withdrawn", withdraw_reason: "user", claim_epoch: 1, attempt_id: "try-A" },
    { ...queued, status: "withdrawn", withdraw_reason: "broadcast_lost", claim_epoch: 1, attempt_id: "try-A" },
    { ...queued, status: "withdrawn", withdraw_reason: "abandoned" },
    { ...acted, lease_until: 15 },
  ]) assert.throws(() => decodeCardInboxRow(row), /Inconsistent card_inbox row/, JSON.stringify(row));
});

test("a broadcast winner withdraws direct siblings on the same ingress", t => {
  const { store, inbox, seed, invariants } = fixture(t);
  const a = seed("A", "B");
  store.db.prepare("UPDATE card_inbox SET mode = 'direct' WHERE card_seq = ?").run(a.cardSeq);
  assert.ok(inbox.claimNext("B", "try-B", 10, 5));
  assert.deepEqual(inbox.get(a.cardSeq), {
    ...a, mode: "direct", status: "withdrawn", withdrawReason: "broadcast_lost", updatedAt: 10,
  });
  // Reverse order: direct row wins before broadcast sibling.
  const a2 = seed("A", "C");
  const rows2 = inbox.listByIngress(a2.ingressSeq);
  store.db.prepare("UPDATE card_inbox SET mode = 'direct' WHERE card_seq = ?").run(a2.cardSeq);
  assert.ok(inbox.claimNext("A", "try-A", 11, 5));
  assert.equal(inbox.get(rows2[1]!.cardSeq)?.status, "withdrawn");
  assert.equal(inbox.get(rows2[1]!.cardSeq)?.withdrawReason, "broadcast_lost");
  invariants();
});

test("failed sibling withdrawal rolls back the broadcast claim", t => {
  const { store, inbox, seed, invariants } = fixture(t);
  const { ingressSeq } = seed("A", "B", "C");
  const before = inbox.listByIngress(ingressSeq);
  store.db.exec(`CREATE TEMP TRIGGER abort_withdrawal BEFORE UPDATE ON card_inbox
    WHEN NEW.withdraw_reason = 'broadcast_lost'
    BEGIN SELECT RAISE(ABORT, 'withdrawal failed'); END;`);
  assert.throws(() => inbox.claimNext("B", "try-B", 10, 5), /withdrawal failed/);
  assert.deepEqual(inbox.listByIngress(ingressSeq), before);
  invariants();
});

test("broadcast narrowing survives a crash and reclaim never reopens siblings", async t => {
  const { file, seed, invariants } = fixture(t);
  const root = seed("A", "B", "C");
  const worker = `
    import { HoltStateStore } from ${JSON.stringify(new URL("./index.js", import.meta.url).href)};
    const store = HoltStateStore.open(process.argv[1]);
    process.on("message", () => {}); // Keep the IPC channel and database open until SIGKILL.
    process.send(store.cardInbox.claimNext("B", "try-B", 10, 5));
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", worker, file],
    { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(child, "exit");
  let token;
  try {
    [token] = await Promise.race([
      once(child, "message", { signal: AbortSignal.timeout(10000) }),
      exited.then(() => { throw new Error("Worker exited before sending the claim"); }),
    ]);
  } finally {
    child.kill("SIGKILL");
    await exited;
  }
  assert.deepEqual(await exited, [null, "SIGKILL"]);
  const reopened = HoltStateStore.open(file);
  t.after(() => reopened.close());
  const inbox = reopened.cardInbox;
  const rows = inbox.listByIngress(root.ingressSeq);
  assert.deepEqual(rows.map(r => [r.cardId, r.status, r.withdrawReason]), [
    ["A", "withdrawn", "broadcast_lost"], ["B", "claimed", undefined], ["C", "withdrawn", "broadcast_lost"],
  ]);
  assert.deepEqual(token, { cardSeq: rows[1]!.cardSeq, cardId: "B", attemptId: "try-B", claimEpoch: 1 });
  assert.equal(inbox.reclaimExpired(token, 14, 5), undefined);
  const next = inbox.reclaimExpired(token, 15, 5);
  assert.deepEqual(next, { ...token, claimEpoch: 2 });
  assert.ok(Object.isFrozen(next));
  assert.deepEqual(inbox.listByIngress(root.ingressSeq),
    [rows[0], { ...rows[1], claimEpoch: 2, leaseUntil: 20, updatedAt: 15 }, rows[2]]);
  invariants();
});

test("apply fences attempts and epochs, requires readiness and never replays in-flight work", t => {
  const { store, inbox, seed, invariants } = fixture(t);
  seed("A");
  const old = inbox.claimNext("A", "try-A", 10, 5)!;
  assert.equal(inbox.markActed(old, "early", 11), false);
  store.cards.transitionManagedTask("A", "try-A", "running", 11);
  assert.equal(inbox.beginApply(old, 11), false);
  store.cards.markAttemptReady("A", "try-A", 12);
  store.cards.transitionManagedTask("A", "try-A", "waiting_approval", 13);
  assert.equal(inbox.beginApply(old, 13), false);
  assert.equal(inbox.reclaimExpired(old, 15, 10), undefined);
  store.cards.transitionManagedTask("A", "try-A", "running", 15);
  assert.equal(inbox.beginApply(old, 15), false);
  const current = inbox.reclaimExpired(old, 15, 10)!;
  const wrong = { ...current, attemptId: "try-B" };
  for (const stale of [old, wrong]) {
    assert.equal(inbox.beginApply(stale, 16), false);
    assert.equal(inbox.abandonUnstarted(stale, 16), false);
    assert.equal(inbox.reclaimExpired(stale, 25, 10), undefined);
  }
  assert.equal(inbox.beginApply(current, 16), true);
  assert.equal(inbox.beginApply(current, 17), false);
  assert.equal(inbox.abandonUnstarted(current, 17), false);
  assert.equal(inbox.get(current.cardSeq)?.applyingAt, 16);
  assert.equal(inbox.get(current.cardSeq)?.leaseUntil, undefined);
  assert.deepEqual(inbox.listExpiredUnstarted(100), []);
  assert.equal(inbox.reclaimExpired(current, 100, 10), undefined);
  for (const stale of [old, wrong]) assert.equal(inbox.markActed(stale, "no", 100), false);
  assert.equal(inbox.markActed(current, "ok", 100), true);
  assert.equal(inbox.markActed(current, "again", 101), false);
  invariants();
});

test("expiry ordering, epoch exhaustion and abandonment of a live lease", t => {
  const { store, inbox, seed, invariants } = fixture(t);
  const tokens = ["A", "B", "C"].map(id => {
    seed(id);
    return inbox.claimNext(id, "try-" + id, 10, id === "A" ? 10 : 5)!;
  });
  assert.deepEqual(inbox.listExpiredUnstarted(20).map(r => r.cardId), ["B", "C", "A"]);
  assert.deepEqual(inbox.listExpiredUnstarted(15, 1).map(r => r.cardId), ["B"]);
  assert.equal(inbox.abandonUnstarted(tokens[1]!, 15), false);
  const a = tokens[0]!;
  assert.equal(inbox.abandonUnstarted(a, 16), true);
  assert.equal(inbox.get(a.cardSeq)?.withdrawReason, "abandoned");
  assert.equal(inbox.get(a.cardSeq)?.leaseUntil, undefined);
  assert.equal(inbox.reclaimExpired(a, 20, 1), undefined);
  store.db.exec("UPDATE card_inbox SET claim_epoch = 9007199254740991 WHERE card_id = 'B'");
  assert.equal(inbox.reclaimExpired({ ...tokens[1]!, claimEpoch: Number.MAX_SAFE_INTEGER }, 20, 5), undefined);
  invariants();
});

test("rejects malformed IDs, numbers, tokens, receipt text and unsafe lease arithmetic", t => {
  const { inbox, seed, invariants } = fixture(t);
  seed("A");
  const token = inbox.claimNext("A", "try-A", 10, 5)!;
  for (const invalid of [
    () => inbox.get(0), () => inbox.listByIngress(1.5), () => inbox.listByCard("", 1),
    () => inbox.listByCard("A", -1), () => inbox.listExpiredUnstarted(-1),
    () => inbox.claimNext("A", "", 1, 1), () => inbox.claimNext("A", "try-A", 0, 0),
    () => inbox.claimNext("A", "try-A", Number.MAX_SAFE_INTEGER, 1),
    () => inbox.reclaimExpired(token, 1, Number.MAX_SAFE_INTEGER),
    () => inbox.beginApply({ ...token, claimEpoch: 0 }, 12), () => inbox.abandonUnstarted(token, NaN),
    () => inbox.withdraw(1, "", 1), () => inbox.reroute(1, "A", "", 1),
    () => inbox.markActed(token, " ", 12), () => inbox.markActed(token, "a\0b", 12),
  ]) assert.throws(invalid, RangeError);
  invariants();
});
