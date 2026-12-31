import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { initDataDir } from "@holt/bootstrap";
import type { ChoiceResult, PostedResult, TurnResult } from "@holt/contracts";
import {
  computeCommandRequestHash, ControlStreamClockError, HoltStateStore, IdempotencyConflictError, inImmediateTx,
} from "./index.js";

function fixture(run: (store: HoltStateStore, root: string, file: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "holt-control-"));
  try {
    const file = initDataDir(root).paths.dbFile;
    const store = HoltStateStore.open(file);
    try {
      store.db.exec(`INSERT INTO ingress_inbox(source_event_id,lane_key,priority,category,payload_json,created_at,updated_at)
        VALUES ('a','l','fast','command','{}',1,1), ('b','l','fast','command','{}',2,2), ('c','l','fast','command','{}',3,3)`);
      run(store, root, file);
    } finally {
      store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const choice: ChoiceResult = {
  kind: "choose", choiceId: "pick", expiresAt: 10, candidates: [{ cardId: "card", title: "First" }],
};
const posted: PostedResult = {
  kind: "posted", sessionId: "s", cardId: "card", messageId: "message" as PostedResult["messageId"], createdCard: false,
};
const failed = { kind: "failed", code: "busy", retryable: true } as const;
const quick = {
  kind: "quick", sessionId: "s", reply: {
    replyId: "r", channel: "cli", conversationKey: "c", mode: "instant_reply", summary: "done",
    artifactRefs: [], notifyLevel: "silent", createdAt: 2,
  },
} satisfies TurnResult;
const input = { inboxSeq: 1, claimNo: 2, result: choice, now: 3 };
const pick = { inboxSeq: 1, choiceId: "pick", selectedCardId: "card", nextResult: posted, now: 4 };
const request = { method: "POST", canonicalPath: "/cards", normalizedBody: { b: 2, a: { d: 4, c: 3 } } };
const command = { actorId: "actor", requestKey: "request", requestHash: computeCommandRequestHash(request), now: 5 };

for (const version of [1, 2, 3, 4, 5, 6, 7]) {
  test(`populated v${version} upgrades losslessly and v8 reinitializes without resetting state`, () => {
    fixture((store, root, file) => {
      const db = new DatabaseSync(file);
      try {
        db.exec("PRAGMA foreign_keys=OFF");
        const groups = [
          "nodes route_entries task_ledger mailbox_events eval_traces",
          "ingress_inbox",
          "task_cards task_attempts card_inbox",
          "card_route_anchors pending_disambiguations routing_events",
          "scheduler_limits task_attempt_schedules task_card_schedules task_command_results task_queue",
          "approval_requests task_approval_bindings",
          "worker_runs worker_receipts",
        ];
        const keep = groups.slice(0, version).join(" ").split(" ");
        for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
          if (typeof name === "string" && name !== "schema_migrations" && !keep.includes(name)) db.exec(`DROP TABLE ${name}`);
        }
        db.prepare("DELETE FROM schema_migrations WHERE version > ?").run(version);
        db.exec("UPDATE nodes SET label='Preserved' WHERE node_id='local'");
        const snapshot = () => keep.map(table => db.prepare(`SELECT * FROM ${table}`).all());
        const before = snapshot();
        initDataDir(root);
        assert.deepEqual(snapshot(), before);
        if (version === 1) db.exec(`INSERT INTO ingress_inbox(source_event_id,lane_key,priority,category,payload_json,created_at,updated_at)
          VALUES ('a','l','fast','command','{}',1,1)`);
        const record = store.controlResults.recordResult(input);
        store.controlCommands.execute({ ...command, apply: () => ({ ok: true }) });
        assert.equal(store.streamClock.allocateEpoch(), 1);
        const migrations = db.prepare("SELECT * FROM schema_migrations ORDER BY version").all();
        assert.equal(migrations[7]?.name, "control_plane_v1");
        initDataDir(root);
        assert.deepEqual(db.prepare("SELECT * FROM schema_migrations ORDER BY version").all(), migrations);
        assert.deepEqual(store.controlResults.getByInboxSeq(1), record);
        assert.equal(store.streamClock.currentEpoch(), 1);
        assert.equal(store.controlCommands.execute({ ...command, apply: () => assert.fail() }).replayed, true);
      } finally {
        db.close();
      }
    });
  });
}

test("v8 conflict precedes installation", () => fixture(({ db }, root) => {
  db.exec("DROP TABLE control_stream_clock; UPDATE schema_migrations SET name='other' WHERE version=8");
  assert.throws(() => initDataDir(root), /version 8/);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='control_stream_clock'").get(), undefined);
}));

test("validated terminal results are insert-only and require ingress", () => fixture(({ controlResults: results }) => {
  assert.throws(() => results.recordResult({ ...input, inboxSeq: 4 }), /FOREIGN KEY/);
  assert.throws(() => results.recordResultInTx(input), /active transaction/);
  for (const result of [
    null, { kind: "delta" }, { ...quick, delta: "x" }, { ...quick, reply: { ...quick.reply, createdAt: 0.5 } },
    { ...quick, reply: { ...quick.reply, delta: "x" } }, { ...posted, cardId: "../bad" }, { ...failed, code: "x\0" },
    { ...choice, choiceId: "" }, { ...choice, candidates: [] }, { ...choice, candidates: [...choice.candidates, ...choice.candidates] },
    { ...choice, expiresAt: 2 ** 53 }, { ...choice, candidates: [{ cardId: "/", title: "bad" }] },
  ]) assert.throws(() => results.recordResult({ ...input, result: result as TurnResult }));
  for (const [i, result] of [quick, posted, failed].entries()) {
    const inboxSeq = i + 1;
    const record = results.recordResult({ ...input, inboxSeq, result });
    assert.throws(() => results.recordResult({ ...input, inboxSeq }), /UNIQUE/);
    assert.deepEqual(results.resolveChoice({ ...pick, inboxSeq }), { resolved: false });
    assert.deepEqual(results.getByInboxSeq(inboxSeq), record);
  }
  assert.deepEqual(results.listRecent(2).map(r => r.inboxSeq), [3, 2]);
}));

test("only one connection can resolve an eligible choice", () => fixture(({ controlResults: results }, _, file) => {
  const record = results.recordResult(input);
  assert.throws(() => results.recordResult({ ...input, inboxSeq: 2 }), /UNIQUE/);
  assert.deepEqual(results.getByChoiceId("pick"), record);
  assert.deepEqual(results.listPendingChoices(9), [record]);
  assert.deepEqual(results.listPendingChoices(10), []);
  assert.throws(() => results.resolveChoice({ ...pick, now: 2 }), /CHECK/);
  assert.throws(() => results.resolveChoice({ ...pick, selectedCardId: "other" }));
  for (const changes of [{ now: 10 }, { now: 11 }, { choiceId: "other" }, { selectedCardId: "other", nextResult: failed }]) {
    assert.deepEqual(results.resolveChoice({ ...pick, ...changes }), { resolved: false });
  }
  const other = HoltStateStore.open(file);
  try {
    assert.deepEqual(other.controlResults.getByChoiceId("pick"), record);
    assert.deepEqual(results.resolveChoice(pick), {
      resolved: true, record: { ...record, result: posted, revision: 2, updatedAt: 4 },
    });
    assert.deepEqual(other.controlResults.resolveChoice({ ...pick, nextResult: failed }), { resolved: false });
    assert.equal(results.getByChoiceId("pick"), undefined);
    results.recordResult({ ...input, inboxSeq: 2 });
    assert.ok(results.resolveChoice({ ...pick, inboxSeq: 2, nextResult: failed }).resolved);
  } finally {
    other.close();
  }
}));

test("canonical request hash and actor-scoped command replay", () => fixture(({ controlCommands: commands }) => {
  assert.match(command.requestHash, /^[a-f0-9]{64}$/);
  assert.equal(computeCommandRequestHash({ ...request, normalizedBody: { a: { c: 3, d: 4 }, b: 2 } }), command.requestHash);
  let calls = 0;
  const apply = () => ({ count: ++calls });
  assert.deepEqual(commands.execute({ ...command, apply }), { replayed: false, response: { count: 1 } });
  assert.deepEqual(commands.execute({ ...command, apply }), { replayed: true, response: { count: 1 } });
  const requestHash = computeCommandRequestHash({ ...request, method: "DELETE" });
  assert.throws(() => commands.execute({ ...command, requestHash, apply }), (e: unknown) =>
    e instanceof IdempotencyConflictError && e.expectedHash === command.requestHash && e.actualHash === requestHash &&
    e.actorId === command.actorId && e.requestKey === command.requestKey);
  assert.equal(commands.execute({ ...command, actorId: "second", apply }).response.count, 2);
}));

test("command errors, invalid responses and outer rollback undo all effects", () => fixture(store => {
  const { db, controlResults, controlCommands, streamClock } = store;
  const apply = () => {
    controlResults.recordResultInTx(input);
    return { epoch: streamClock.allocateEpochInTx() };
  };
  assert.throws(() => inImmediateTx(db, () => {
    controlCommands.executeInTx({ ...command, apply });
    assert.ok(controlResults.resolveChoiceInTx(pick).resolved);
    throw new Error("abort");
  }), /abort/);
  assert.throws(() => controlCommands.execute({ ...command, apply: () => { apply(); throw new Error("abort"); } }), /abort/);
  assert.throws(() => controlCommands.execute({ ...command, apply: async () => apply() }), /synchronous/);
  for (const response of [{ then() {} }, Promise.resolve({}), [], new Date(), { nested: ["\0"] }, { n: NaN }, null]) {
    assert.throws(() => controlCommands.execute({ ...command, apply: () => { apply(); return response as object; } }));
  }
  assert.equal(streamClock.currentEpoch(), 0);
  assert.equal(controlResults.getByInboxSeq(1), undefined);
  assert.deepEqual(controlCommands.execute({ ...command, apply }), { replayed: false, response: { epoch: 1 } });
}));

test("epoch survives close and reopen and fails closed on missing or exhausted clock", () => fixture((_, _root, file) => {
  for (const expected of [1, 2]) {
    const store = HoltStateStore.open(file);
    try {
      assert.equal(store.streamClock.allocateEpoch(), expected);
    } finally {
      store.close();
    }
  }
  const store = HoltStateStore.open(file);
  try {
    store.db.exec("UPDATE control_stream_clock SET epoch=9007199254740991");
    assert.throws(() => store.streamClock.allocateEpoch(), ControlStreamClockError);
    store.db.exec("DELETE FROM control_stream_clock");
    assert.throws(() => store.streamClock.allocateEpoch(), ControlStreamClockError);
    assert.throws(() => store.streamClock.currentEpoch(), ControlStreamClockError);
  } finally {
    store.close();
  }
}));
