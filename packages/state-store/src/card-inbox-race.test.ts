import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { initDataDir } from "@holt/bootstrap";
import { HoltStateStore } from "./index.js";

export function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "holt-ci-"));
  const file = initDataDir(root).paths.dbFile;
  const store = HoltStateStore.open(file);
  const { db, cardInbox: inbox } = store;
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
  for (const cardId of ["A", "B", "C", "D"]) {
    store.tasks.create({
      taskId: cardId, sessionId: cardId === "D" ? "other" : "session", nodeId: "local",
      engine: "pi", goal: "Report", constraints: [], workspaceRef: "repo", memoryHints: [], createdAt: 1,
    });
    store.cards.adoptLegacyTask(cardId, {
      taskKind: "report", expectedHorizon: "short", scopeSummary: "Inspect sources",
      paths: ["src/main.ts"], acceptanceCriteria: ["Report findings"],
      preferred: { engine: "pi", model: "m" }, fallbacks: [],
      prefix: { staticPrefixHash: "a".repeat(64), promptVersion: "1", toolsetVersion: "1", staticInputsRef: "ref" },
    }, 2);
    store.cards.createInitialAttempt({
      cardId, attemptId: "try-" + cardId, expectedRevision: 1, nodeId: "worker",
      engine: "codex", model: "m", worktreeRef: "tree-" + cardId, nowMs: 3,
    });
  }
  let event = 0;
  function seed(...ids: string[]) {
    const { record } = store.ingressInbox.enqueue({
      sourceEventId: "event-" + ++event, laneKey: "lane", priority: "normal",
      category: "prompt", payload: {}, createdAt: 5,
    });
    db.prepare("UPDATE ingress_inbox SET status = 'done', attempts = 1 WHERE inbox_seq = ?")
      .run(record.inboxSeq);
    for (const id of ids) {
      db.prepare(`INSERT INTO card_inbox (ingress_seq, card_id, mode, guidance, created_at, updated_at)
        VALUES (?, ?, ?, 'Check', 5, 5)`).run(record.inboxSeq, id, ids.length > 1 ? "explicit_broadcast" : "direct");
    }
    return inbox.listByIngress(record.inboxSeq)[0]!;
  }
  function invariants() {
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
  return { file, store, inbox, seed, invariants };
}

const worker = `
  import { DatabaseSync } from "node:sqlite";
  import { SqliteCardInboxStore } from ${JSON.stringify(new URL("./card-inbox-store.js", import.meta.url).href)};
  const [file, method, args] = JSON.parse(process.argv[1]);
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
  const inbox = new SqliteCardInboxStore(db);
  process.once("message", ({ type }) => {
    if (type !== "go") throw new Error("Unexpected barrier message");
    const result = inbox[method](...args);
    db.close();
    process.send({ type: "result", result }, () => process.disconnect());
  });
  process.send({ type: "ready" });
`;

type Action = ["claimNext", string, string, number, number] |
  ["withdraw", number, string, number] | ["reroute", number, string, string, number];

async function race(file: string, actions: Action[]) {
  const children = actions.map(([method, ...args]) => spawn(process.execPath,
    ["--input-type=module", "-e", worker, JSON.stringify([file, method, args])],
    { stdio: ["ignore", "pipe", "pipe", "ipc"] }));
  let ready = 0;
  try {
    return await Promise.all(children.map(child => new Promise<unknown>((resolve, reject) => {
      let stderr = "";
      let result: { result?: unknown } | undefined;
      const timer = setTimeout(() => reject(new Error("Race timeout " + stderr)), 15000);
      child.stderr!.on("data", chunk => { stderr += chunk; });
      child.on("error", reject);
      child.on("message", (message: { type: string; result?: unknown }) => {
        if (message.type === "ready" && ++ready === children.length) {
          for (const peer of children) peer.send({ type: "go" });
        }
        if (message.type === "result") result = message;
      });
      child.on("close", code => {
        clearTimeout(timer);
        if (code !== 0 || !result) reject(new Error("Race worker failed " + stderr));
        else resolve(result.result);
      });
    })));
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
  }
}

// The unit suite imports the same WAL fixture without registering the races twice.
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  for (const scenario of ["withdraw", "reroute", "broadcast"]) {
    test("child processes contend for " + scenario, async t => {
      for (let round = 0; round < 3; round++) {
        const { file, seed, inbox, invariants } = fixture(t);
        const ids = scenario === "broadcast" ? ["A", "B", "C"] : ["A"];
        const root = seed(...ids);
        const actions: Action[] = ids.map(id => ["claimNext", id, "try-" + id, 10, 50]);
        if (scenario === "withdraw") actions.push(["withdraw", root.cardSeq, "A", 10]);
        if (scenario === "reroute") actions.push(["reroute", root.cardSeq, "A", "B", 10]);
        const results = await race(file, actions);
        assert.equal(results.filter(Boolean).length, 1);
        const rows = inbox.listByIngress(root.ingressSeq);
        for (const [i, id] of ids.entries()) {
          const row = rows[i]!;
          assert.equal(row.cardId, id);
          if (results[i]) {
            assert.deepEqual(results[i], {
              cardSeq: row.cardSeq, cardId: id, attemptId: "try-" + id, claimEpoch: 1,
            });
            assert.equal(row.status, "claimed");
          } else {
            assert.equal(results[i], undefined);
            if (scenario === "reroute") assert.equal(row.status, "rerouted");
            else {
              assert.equal(row.status, "withdrawn");
              assert.equal(row.withdrawReason, scenario === "broadcast" ? "broadcast_lost" : "user");
            }
          }
        }
        if (scenario === "withdraw") assert.equal(results[1], !results[0]);
        if (scenario === "reroute") {
          const target = inbox.listByCard("B");
          assert.equal(target.length, results[0] ? 0 : 1);
          assert.deepEqual(results[1], target[0]);
          if (target.length) {
            assert.equal(target[0]?.status, "queued");
            assert.equal(target[0]?.parentSeq, root.cardSeq);
          }
        }
        invariants();
      }
    });
  }
}
