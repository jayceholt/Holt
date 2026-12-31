import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDataDir } from "@holt/bootstrap";
import { HoltStateStore } from "@holt/state-store";
import { ControlPlaneV1HttpClient } from "@holt/web-mvp/dist/api-client.js";
import { createControlPlaneServer, localBearer, type ControlPlaneOptions } from "./index.js";

export async function fixture(run: (context: {
  store: HoltStateStore; client: ControlPlaneV1HttpClient; url: string; file: string; headers: Record<string,string>;
}) => Promise<void>, options: Partial<ControlPlaneOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), "holt-v1-"));
  try {
    const file = initDataDir(root).paths.dbFile;
    const store = HoltStateStore.open(file);
    const secret = randomUUID();
    const auth = localBearer(secret, { actorId: "actor", principalId: "user", scopes: ["workspace"] });
    const server = createControlPlaneServer({ store, auth, port: 0, ...options });
    try {
      await server.start();
      await run({ store, file, url: server.url, client: new ControlPlaneV1HttpClient(server.url, secret),
        headers: { Origin: server.url, Authorization: "Bearer " + secret, "Content-Type": "application/json", "Idempotency-Key": "test" } });
    } finally {
      await server.close();
      store.close();
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
}

export function cards(store: HoltStateStore, sessionId = "session") {
  for (const cardId of ["A", "B"]) {
    store.tasks.create({ taskId: cardId, sessionId, nodeId: "local", engine: "pi", goal: "Report",
      constraints: [], workspaceRef: "repo", memoryHints: [], createdAt: 1 });
    store.cards.adoptLegacyTask(cardId, {
      taskKind: "report", expectedHorizon: "short", scopeSummary: "Inspect sources",
      paths: ["src/main.ts"], acceptanceCriteria: ["Report findings"],
      preferred: { engine: "pi", model: "m" }, fallbacks: [],
      prefix: { staticPrefixHash: "a".repeat(64), promptVersion: "1", toolsetVersion: "1", staticInputsRef: "ref" },
    }, 2);
    store.cards.createInitialAttempt({ cardId, attemptId: "try-" + cardId, expectedRevision: 1,
      nodeId: "worker", engine: "codex", model: "m", worktreeRef: "tree-" + cardId, nowMs: 3 });
  }
}
