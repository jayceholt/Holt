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
  test(`populated v${version} upgrades losslessly and v9 reinitializes without resetting state`, () => {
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

test("populated v8 upgrades to v9 without changing data, sequences or migration times", () => fixture((store, root, file) => {
  const { db } = store;
  db.exec("DROP TABLE trigger_runs; DROP TABLE triggers; DELETE FROM schema_migrations WHERE version=9");
  store.controlResults.recordResult(input);
  store.controlCommands.execute({ ...command, apply: () => ({ ok: true }) });
  store.streamClock.allocateEpoch();
  db.exec("DELETE FROM ingress_inbox WHERE inbox_seq=3; UPDATE schema_migrations SET applied_at=version");
  const snapshot = () => [db.prepare("SELECT * FROM schema_migrations WHERE version<=8 ORDER BY version").all(),
    ...["ingress_inbox", "control_turn_results", "control_command_replays", "control_stream_clock", "sqlite_sequence"]
      .map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()),
  ];
  const before = snapshot();
  assert.throws(() => HoltStateStore.open(file), /version 9/);
  initDataDir(root);
  assert.deepEqual(snapshot(), before);
  const upgraded = HoltStateStore.open(file);
  try {
    assert.equal(upgraded.db.prepare("SELECT name FROM schema_migrations WHERE version=9").get()?.name, "trigger_scheduler_v1");
    upgraded.db.exec(`INSERT INTO triggers VALUES ('t','s','p',NULL,2,'gate','goal',1,'report',NULL,'skip',1,1,2,1,1)`);
    const migrations = db.prepare("SELECT * FROM schema_migrations ORDER BY version").all();
    initDataDir(root);
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(db.prepare("SELECT * FROM schema_migrations ORDER BY version").all(), migrations);
    assert.equal(db.prepare("SELECT run_at FROM triggers WHERE trigger_id='t'").get()?.run_at, 2);
  } finally {
    upgraded.close();
  }
}));

test("v9 conflicts precede installation and incompatible DDL rolls back installation", () => fixture(({ db }, root) => {
  db.exec("DROP TABLE trigger_runs; DROP TABLE triggers");
  for (const name of ["'other'", "'trigger_scheduler_v1'||char(0)||'other'"]) {
    db.exec(`UPDATE schema_migrations SET name=${name} WHERE version=9`);
    assert.throws(() => initDataDir(root), /version 9/);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name IN ('triggers','trigger_runs')").get(), undefined);
  }
  db.exec("DELETE FROM schema_migrations WHERE version=9; CREATE INDEX idx_trigger_running ON ingress_inbox(created_at)");
  assert.throws(() => initDataDir(root), /idx_trigger_running/);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name IN ('triggers','trigger_runs')").get(), undefined);
  assert.equal(db.prepare("SELECT 1 FROM schema_migrations WHERE version=9").get(), undefined);
}));

test("v9 rejects invalid policies, schedules and run states", () => fixture(({ db }) => {
  db.exec(`INSERT INTO triggers VALUES ('t','s','p',NULL,2,'gate','goal',1,'report',NULL,'skip',1,1,2,1,1)`);
  for (const change of [
    "trigger_id=''", "trigger_id='a/b'", "trigger_id='a.'", "trigger_id='CoM1.txt'", "trigger_id='NUL'",
    "trigger_id='x'||char(0)", "space_id=''", "principal_id='p'||char(0)", "cron='* * * * *'", "run_at=NULL",
    "space_id=' '", "principal_id=char(9)", "run_at=NULL, cron=char(10)", "script_gate_command=char(32,13)", "suggested_goal=char(12288)",
    "run_at=NULL, cron=''", "run_at=NULL, cron='x'||char(0)", "run_at=NULL, cron=printf('%257s','x')",
    "run_at=-1, next_fire_at=NULL", "run_at=8640000000000001, next_fire_at=NULL", "next_fire_at=3",
    "script_gate_command=printf('%65s','x')", "suggested_goal=printf('%1025s','x')", "suggested_goal='x'||char(0)",
    "enabled=0", "enabled=2", "run_at=NULL, cron='* * * * *', next_fire_at=NULL",
    "mode='inspection'", "suppress_active_duplicate=0", "mode='inspection', suppress_active_duplicate=2",
    "misfire='other'", "catch_up_limit=2", "misfire='catch_up', catch_up_limit=11", "catch_up_limit=0",
    "revision=0", "revision=9007199254740992", "created_at=-1", "updated_at=0", "updated_at=9007199254740992",
  ]) assert.throws(() => db.exec(`UPDATE triggers SET ${change}`), /CHECK constraint/, change);
  db.exec(`UPDATE triggers SET next_fire_at=NULL;
    INSERT INTO triggers VALUES ('ok_1.a-b','s','p','* * * * *',NULL,'gate','goal',1,'inspection',0,'catch_up',10,1,8640000000000000,0,0);
    INSERT INTO trigger_runs VALUES ('tw-t-2','t',2,1,'ready',0,0,NULL,NULL,NULL,1,1)`);
  for (const change of [
    "wake_id='wrong'", "scheduled_at=-1, wake_id='tw-t--1'", "scheduled_at=8640000000000001, wake_id='tw-t-8640000000000001'",
    "trigger_revision=0", "trigger_revision=9007199254740992", "status='other'", "attempts=-1", "attempts=3",
    "status='cancelled', attempts=4", "retry_at=-1", "retry_at=9007199254740992", "lease_until=2",
    "status='running', attempts=1", "status='running', lease_until=2", "status='running', attempts=1, lease_until=1",
    "status='running', attempts=1, lease_until=9007199254740992", "status='enqueued', attempts=1", "inbox_seq=1",
    "status='enqueued', inbox_seq=1", "status='suppressed'", "status='failed', error_code='gate_failed'",
    "status='failed', attempts=1", "status='failed', attempts=1, error_code='raw stderr'", "error_code='gate_failed'", "updated_at=0",
  ]) assert.throws(() => db.exec(`UPDATE trigger_runs SET ${change}`), /CHECK constraint/, change);
  db.exec(`UPDATE trigger_runs SET status='cancelled', attempts=0;
    UPDATE trigger_runs SET status='running', attempts=1, lease_until=2;
    INSERT INTO trigger_runs VALUES ('tw-t-3','t',3,1,'ready',0,0,NULL,NULL,NULL,1,1)`);
  assert.throws(() => db.exec("UPDATE trigger_runs SET status='running', attempts=1, lease_until=3 WHERE scheduled_at=3"),
    /UNIQUE constraint failed: trigger_runs.trigger_id/);
  const fail = db.prepare("UPDATE trigger_runs SET status='failed', lease_until=NULL, error_code=? WHERE scheduled_at=2");
  for (const code of ["gate_failed", "gate_timeout", "gate_invalid_output", "gate_unavailable", "lease_expired",
    "source_conflict", "max_attempts"]) assert.equal(fail.run(code).changes, 1);
  assert.throws(() => db.exec("DELETE FROM triggers WHERE trigger_id='t'"), /FOREIGN KEY/);
  db.exec("UPDATE trigger_runs SET status='enqueued', attempts=1, inbox_seq=1 WHERE scheduled_at=3");
  assert.throws(() => db.exec("DELETE FROM ingress_inbox WHERE inbox_seq=1"), /FOREIGN KEY/);
  assert.throws(() => db.exec("UPDATE trigger_runs SET status='enqueued', error_code=NULL, inbox_seq=1 WHERE scheduled_at=2"),
    /UNIQUE constraint failed: trigger_runs.inbox_seq/);
}));
