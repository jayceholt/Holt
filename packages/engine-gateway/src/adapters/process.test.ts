import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { createRunBuffer, launchProcess } from "./process.js";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { options, uncertain } from "../testing/adapters.js";

const exe = { file: process.execPath, prefixArgs: [] };
test("literal argv, worktree cwd, private temp and conservative default stop", { timeout: 5000 }, async t => {
  const arg = "a b $HOME & echo";
  const worker = launchProcess(exe, ["-e",
    "console.log(JSON.stringify([process.cwd(), process.env.TMP, process.argv[1]]));setInterval(()=>{},1000)", arg,
  ], process.cwd());
  t.after(async () => { await worker.stop(); });
  const [data] = await once(worker.stdout, "data");
  const [cwd, temp, actual] = JSON.parse(data.toString());
  assert.equal(actual, arg);
  assert.equal(cwd, process.cwd());
  assert.ok(!temp.startsWith(cwd));
  assert.equal(await worker.stop(), "unconfirmed");
});
test("parent exit without tree evidence retains draining", async () => {
  const worker = launchProcess(exe, ["-e","process.exit(0)"], process.cwd(), undefined, uncertain);
  assert.equal(await worker.exit, 0);
  assert.equal(await worker.stop(), "unconfirmed");
});

test("unavailable process tree proof can be retried after parent exit", async () => {
  let recovered = false;
  const worker = launchProcess(exe, ["-e","process.exit(0)"], process.cwd(), undefined, {
    async terminate() {},
    async confirmedGone() {
      if (!recovered) throw new Error("probe unavailable");
      return true;
    },
  });
  assert.equal(await worker.exit, 0);
  assert.equal(await worker.stop(), "unconfirmed");
  recovered = true;
  assert.equal(await worker.stop(), "stopped");
});

if (process.platform === "linux") test("setsid descendant outlives group leader without proof", async t => {
  const worker = launchProcess(exe, ["-e", `
    const child = require("node:child_process").spawn(process.execPath,
      ["-e", "setTimeout(()=>{},15000)"], { detached: true, stdio: "ignore" });
    console.log(child.pid);
    child.unref();
  `], process.cwd());
  const [data] = await once(worker.stdout, "data");
  const pid = Number(data.toString());
  t.after(() => { process.kill(pid, "SIGKILL"); });
  assert.equal(await worker.exit, 0);
  assert.equal(await worker.stop(), "unconfirmed");
  assert.equal(process.kill(pid, 0), true);
});

test("host-confirmed stop removes only the independent per-run buffer", async t => {
  const root = mkdtempSync(join(tmpdir(), "external-buffer-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const worker = launchProcess(exe, ["-e",
    "console.log(JSON.stringify([process.env.TEMP, process.env.TMP, process.env.TMPDIR]));setInterval(()=>{},1000)",
  ], process.cwd(), root, options().tree);
  t.after(async () => { await worker.stop(); });
  const [data] = await once(worker.stdout, "data");
  const paths = JSON.parse(data.toString());
  const dir = paths[0];
  assert.deepEqual(paths, [dir, dir, dir]);
  assert.equal(dirname(dir), join(realpathSync(root), "holt-workers"));
  assert.ok(existsSync(dir));
  assert.equal(await worker.stop(), "stopped");
  assert.ok(!existsSync(dir));
  assert.ok(existsSync(root));
});

test("Windows buffer creation and cleanup use the independent drive", () => {
  const calls: string[] = [];
  const run = createRunBuffer("win32", "C:\\work", "D:\\buffer\\holt", {
    create(path) { calls.push(path); },
    physical: path => path,
    temporary(prefix) { calls.push(prefix); return prefix + "abc"; },
    remove(path) { calls.push(path); },
  });
  const root = "D:\\buffer\\holt\\holt-workers";
  const dir = root + "\\run-abc";
  assert.deepEqual(run.env, { TEMP: dir, TMP: dir, TMPDIR: dir });
  run.cleanup();
  assert.deepEqual(calls, [root, root + "\\run-", dir]);
});
