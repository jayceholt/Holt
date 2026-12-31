import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { initDataDir } from "@holt/bootstrap";
import { HoltStateStore } from "./index.js";

function open(file: string) {
  const store = HoltStateStore.open(file);
  assert.equal(store.db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
  assert.equal(store.db.prepare("PRAGMA foreign_keys").get()?.foreign_keys, 1);
  return store;
}

if (process.argv[2] === "race-worker") {
  const store = open(process.argv[3]!);
  process.once("message", () => {
    const result = store.coordinator.scheduling.reserveNextSlot(10);
    store.close();
    process.send!(result?.fence.taskId ?? "lost");
    process.disconnect();
  });
  process.send!("ready");
} else {
  test("two independent WAL writers compete for the last slot", { timeout: 30000 }, async t => {
    for (let round = 0; round < 5; round++) {
      const root = mkdtempSync(join(tmpdir(), "holt-race-"));
      const file = initDataDir(root).paths.dbFile;
      const store = open(file);
      const { coordinator, db } = store;
      t.after(() => {
        store.close();
        rmSync(root, { recursive: true, force: true });
      });
      coordinator.scheduling.registerNode({ nodeId: "local", label: "Local", os: "linux",
        status: "online", lastHeartbeatAt: 10, engines: ["pi"], tags: [] });
      coordinator.setLimit({ scopeId: "*", maxSlots: 1, workspaceRefs: [] });
      coordinator.setLimit({ scopeId: "local", maxSlots: 2, workspaceRefs: ["repo"] });
      for (const taskId of ["a", "b"]) {
        coordinator.dispatchCard({
          kind: "dispatch", sourceEventId: taskId, baseOid: "b".repeat(40),
          dispatch: { taskId, sessionId: "session", nodeId: "local", engine: "pi", goal: "Test",
            workspaceRef: "repo", constraints: [], memoryHints: [], createdAt: 1 },
          spec: { taskKind: "code", acceptanceCriteria: ["pass"], expectedHorizon: "short",
            prefixManifestRef: "manifest", staticPrefixHash: "a".repeat(64) },
        }, { attemptId: taskId.repeat(32), nowMs: 1 });
      }

      const winners = await new Promise<unknown[]>((resolve, reject) => {
        const children = [0, 1].map(() => fork(new URL(import.meta.url), ["race-worker", file], {
          execArgv: [], env: { ...process.env, NODE_TEST_CONTEXT: undefined },
        }));
        const results: unknown[] = [];
        let ready = 0;
        let exited = 0;
        for (const child of children) {
          t.after(() => { if (child.exitCode === null) child.kill(); });
          child.on("error", reject);
          child.on("message", message => {
            if (message === "ready") {
              if (++ready === children.length) for (const worker of children) worker.send("go");
            } else results.push(message);
          });
          child.on("close", code => {
            if (code !== 0) reject(new Error("Worker failed with code " + code));
            if (++exited === children.length) resolve(results);
          });
        }
      });
      assert.deepEqual(winners.sort(), ["a", "lost"]);
      assert.equal(db.prepare("SELECT count(*) n FROM task_attempt_schedules WHERE slot_phase <> 'free'").get()?.n, 1);
      assert.equal(coordinator.getCard("a")?.status, "running");
      assert.equal(coordinator.listAttempts("a")[0]?.runEpoch, 1);
      assert.equal(coordinator.listAttempts("a")[0]?.slotPhase, "starting");
      assert.equal(coordinator.getCard("b")?.status, "queued");
      assert.equal(coordinator.getCard("b")?.queuePosition, 1);
      assert.equal(db.prepare("SELECT count(*) n FROM task_queue").get()?.n, 1);
      assert.equal(store.mailbox.listPending("outbound").filter(e => e.payload.kind === "attempt.start").length, 1);
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
      assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    }
  });
}
