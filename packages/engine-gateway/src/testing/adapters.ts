import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { computeStaticPrefixHash, type DriverLaunch, type DriverToolPort, type WorkerEngine } from "@holt/contracts";
import { posixTree, windowsTree, type CliOptions, type PiHostPort } from "../adapters/index.js";

export function options(): CliOptions {
  const exe = { file: process.execPath, prefixArgs: [fileURLToPath(new URL("./cli-fixture.js", import.meta.url))] };
  return {
    // This fixture never spawns descendants. launchProcess independently requires parent exit.
    tree: { ...uncertain, async confirmedGone() { return true; } },
    config: { platform: process.platform, pathEntries: [], codex: exe, agy: exe },
    verifyTextIsolation: (_, candidate) => candidate.file === exe.file && candidate.prefixArgs[0] === exe.prefixArgs[0],
  };
}
export const uncertain = { ...(process.platform === "win32" ? windowsTree : posixTree), async confirmedGone() { return false; } };
export const tools: DriverToolPort = { async invoke() { throw new Error("Unexpected tool"); } };
export function launch(engine: WorkerEngine, model = "fixture"): DriverLaunch {
  const staticPrefixHash = computeStaticPrefixHash(["base"]);
  return {
    worktreeDir: process.cwd(), branch: "test", systemStatic: ["base"], model,
    prefix: { staticPrefixHash, promptVersion: "1", toolsetVersion: "1", staticInputsRef: "base" },
    start: {
      baseOid: "a".repeat(40),
      dispatch: { engine, taskId: "task", nodeId: "node", sessionId: "session", createdAt: 1,
        goal: "实现搜索", constraints: ["保持兼容", "只读"], memoryHints: ["design"], workspaceRef: "repo" },
      spec: { staticPrefixHash, taskKind: "code", acceptanceCriteria: ["测试通过"],
        expectedHorizon: "short", prefixManifestRef: "base" },
      fence: { taskId: "task", nodeId: "node", attemptId: "a".repeat(32), runEpoch: 1 },
    },
  };
}
export const host: PiHostPort = {
  async probe() { return { version: "1", allToolsBrokered: true }; },
  async open() {
    return {
      async step(input) {
        return { phase: "done", summary: JSON.stringify(input), guidanceApplied: !!input.guidance, artifactRefs: [],
          tokenUsage: { inputTokens: null, outputTokens: null, cacheReadTokens: null } };
      },
      async stop() { return "stopped"; },
    };
  },
};

export function trackedOptions() {
  const config = options();
  const events = { terminated: 0, confirmed: 0 };
  const tree = {
    async terminate(pid: number) { events.terminated++; await config.tree!.terminate(pid); },
    async confirmedGone() { events.confirmed++; return true; },
  };
  return { config: { ...config, tree }, events };
}

export function worktreeSnapshot(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "worktree-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "existing"), "unchanged");
  const snapshot = () => readdirSync(dir, { withFileTypes: true, recursive: true }).map(file => {
    const path = join(file.parentPath, file.name);
    return [path, file.isFile() ? readFileSync(path) : null];
  });
  return { dir, snapshot };
}
