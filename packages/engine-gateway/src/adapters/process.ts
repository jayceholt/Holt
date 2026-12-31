import { execFile, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32, posix } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { absolute, bufferEnvironment, safeBinary, type CliExecutable } from "./executable.js";
import { Diagnostics, ProtocolFault } from "./ndjson.js";

/** Trusted host binds the worker from birth to a cgroup or Windows Job Object.
 * Confirmation covers all descendants even after leader exit or setsid. */
export interface ProcessTreePort {
  terminate(pid: number): Promise<void>;
  confirmedGone(pid: number): Promise<boolean>;
}

export async function bounded<T>(operation: Promise<T>, ms = 3500, signal?: AbortSignal): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  let cancel!: () => void;
  const timeout = new Promise<never>((_, reject) => {
    cancel = () => reject(new ProtocolFault());
    timer = setTimeout(cancel, ms);
    if (signal?.aborted) cancel();
    else signal?.addEventListener("abort", cancel, { once: true });
  });
  try { return await Promise.race([operation, timeout]); }
  finally { clearTimeout(timer); signal?.removeEventListener("abort", cancel); }
}

export const posixTree: ProcessTreePort = {
  async terminate(pid) {
    try { process.kill(-pid, "SIGKILL"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  },
  async confirmedGone() { return false; },
};

// A snapshot after parent exit cannot prove absence of orphaned descendants.
// A Windows host can supply a tracked Job Object for positive confirmation.
export const windowsTree: ProcessTreePort = {
  terminate(pid) {
    return new Promise(resolve => {
      execFile(join(process.env.SystemRoot!, "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"],
        { shell: false, windowsHide: true, timeout: 3000, env: {} }, () => resolve());
    });
  },
  async confirmedGone() { return false; },
};

interface BufferFiles {
  create(root: string): void;
  physical(root: string): string;
  temporary(prefix: string): string;
  remove(dir: string): void;
}

export function createRunBuffer(platform: NodeJS.Platform, worktree: string, bufferRoot: string, files: BufferFiles = {
  create(root) { mkdirSync(root, { recursive: true, mode: 0o700 }); },
  physical: realpathSync,
  temporary: mkdtempSync,
  remove(dir) { rmSync(dir, { recursive: true, force: true }); },
}) {
  const path = platform === "win32" ? win32 : posix;
  const root = path.join(bufferRoot, "holt-workers");
  bufferEnvironment(platform, worktree, root);
  files.create(root);
  const physical = files.physical(root);
  bufferEnvironment(platform, worktree, physical);
  const dir = files.temporary(path.join(physical, "run-"));
  return { env: bufferEnvironment(platform, worktree, dir), cleanup: () => files.remove(dir) };
}

export function launchProcess(exe: CliExecutable, args: readonly string[], cwd: string,
  bufferRoot = tmpdir(), tree = process.platform === "win32" ? windowsTree : posixTree) {
  if (!safeBinary(exe, process.platform) || !absolute(cwd, process.platform) || !absolute(bufferRoot, process.platform))
    throw new Error("Unsafe launch path");
  const worktree = realpathSync(cwd);
  const { env, cleanup } = createRunBuffer(process.platform, worktree, bufferRoot);
  const spawnWorker = () => spawn(exe.file, [...exe.prefixArgs, ...args], {
    cwd: worktree, shell: false, windowsHide: true, detached: process.platform !== "win32",
    env, stdio: "pipe",
  });
  let child: ReturnType<typeof spawnWorker>;
  try { child = spawnWorker(); } catch (error) { cleanup(); throw error; }
  const stoppedSignal = new AbortController();
  const diagnostics = new Diagnostics();
  let broken = false, exited = false, stopped = false;
  const fail = () => { broken = true; child.stdout.destroy(new ProtocolFault()); };
  child.stderr.on("data", chunk => diagnostics.append(chunk)).on("error", fail);
  child.stdin.on("error", fail);
  child.stdout.on("error", () => { broken = true; });
  const exit = new Promise<number | null>(resolve => {
    child.once("error", () => { fail(); resolve(null); });
    child.once("exit", code => { exited = true; resolve(code); });
  });
  const pid = child.pid;
  async function confirmStop(): Promise<"stopped" | "unconfirmed"> {
    if (stopped) return "stopped";
    broken = true;
    stoppedSignal.abort();
    child.stderr.destroy();
    child.stdin.destroy();
    child.stdout.destroy();
    try {
      if (pid) {
        // Never target a recycled Windows parent PID after observing its exit.
        if (!exited || (tree !== windowsTree && !(await bounded(tree.confirmedGone(pid))))) await bounded(tree.terminate(pid));
        for (let i = 0; !exited && i < 50; i++) await delay(10);
        if (!exited || !(await bounded(tree.confirmedGone(pid)))) return "unconfirmed";
      }
      cleanup();
      stopped = true;
      return "stopped";
    } catch { return "unconfirmed"; }
  }
  let stopping: ReturnType<typeof confirmStop> | undefined;
  return {
    signal: stoppedSignal.signal as AbortSignal, stdout: child.stdout, exit, diagnostics,
    stop() {
      return stopping ??= confirmStop().finally(() => { stopping = undefined; });
    },
    async write(text: string, end = false) {
      if (broken || exited || child.stdout.readableEnded || child.stdout.destroyed || !child.stdin.writable)
        throw new ProtocolFault();
      await new Promise<void>((resolve, reject) => {
        child.stdin.write(text, error => error ? reject(new ProtocolFault()) : resolve());
        if (end) child.stdin.end();
      });
    },
  };
}
