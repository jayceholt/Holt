import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { test } from "node:test";
import { options } from "../testing/adapters.js";
import { bufferEnvironment, nodeProbe, resolveExecutable, type ExecutableProbePort } from "./executable.js";

const config = { platform: "win32", pathEntries: ["", ".", "C:relative", "D:\\bin"],
  desktopInstallRoot: "D:\\桌面 应用\\Codex 1.2.3" } as const;
test("Windows desktop candidates, explicit failures never fall back", async () => {
  const seen: string[] = [];
  const port: ExecutableProbePort = {
    ...nodeProbe,
    async probe(exe, args, timeout) {
      assert.ok(timeout > 0);
      seen.push(exe.file);
      return { exitCode: exe.file.includes("missing") ? 1 : 0, stdout: args.length === 1 ? "1" : "--json --sandbox resume" };
    },
  };
  assert.equal(port.candidates("codex", config).length, 3);
  assert.equal(port.candidates("codex", config)[0]!.file,
    config.desktopInstallRoot + "\\app\\resources\\codex.exe");
  seen.length = 0;
  for (const file of ["x", "D:x", "\\x", "D:\\x\0", "D:\\x.CMD", "D:\\x.bat", "D:\\missing.exe"]) {
    await assert.rejects(resolveExecutable("codex", { ...config, codex: { file, prefixArgs: [] } }, port));
  }
  assert.deepEqual(seen, []);
});
test("Windows temporary paths are separate from cwd", () => {
  const dir = "D:\\buffer\\holt";
  assert.deepEqual(Object.values(bufferEnvironment("win32", "D:\\work", dir)), [dir, dir, dir]);
  assert.throws(() => bufferEnvironment("win32", "D:\\work", "d:\\WORK\\tmp"));
});
test("native executable probe on " + process.platform, async () => {
  const exe = { file: process.execPath, prefixArgs: [] };
  assert.equal((await nodeProbe.probe(exe, ["--version"], 3000, options().tree)).exitCode, 0);
  assert.equal((await nodeProbe.probe(exe, ["-e", "setInterval(()=>{},1000)"], 100, options().tree)).exitCode, null);
});

if (process.platform === "win32") {
  test("Windows runs a native executable from an absolute path without cmd.exe", async () => {
    const exe = { file: process.execPath, prefixArgs: [] };
    const result = await nodeProbe.probe(exe, ["-e", "console.log(process.platform)"], 3000, options().tree);
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout.trim(), "win32");
  });
}

test("prefix rejects relative scripts, traversal and policy overrides before probing", async () => {
  const args = ["./cli.js", "/tmp/../cli.js", "/tmp/x\0.js", "--worktree", "-w", "--cwd", "-C", "--cd",
    "--last", "--yolo", "--full-auto", "--sandbox", "--approval-mode", "--dangerously-bypass-approvals-and-sandbox"];
  let calls = 0;
  for (const arg of args.flatMap(value => [value, value + "=x"])) {
    await assert.rejects(resolveExecutable("agy", { platform: process.platform, pathEntries: [],
      agy: { file: process.execPath, prefixArgs: [arg] } }, {
      ...nodeProbe, async probe() { calls++; throw Error(); },
    }));
  }
  assert.equal(calls, 0);
});

test("a replaced Node entry loses approval after discovery", async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "entry-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entry = join(dir, "entry.js");
  writeFileSync(entry, "original");
  const agy = { file: process.execPath, prefixArgs: [entry] };
  const found = await resolveExecutable("agy", { platform: process.platform, pathEntries: [], agy }, {
    ...nodeProbe, async probe() { return { exitCode: 0, stdout: "--input-format --output-format stream-json" }; },
  });
  found.verifyEntry();
  writeFileSync(entry, "replacement");
  assert.throws(found.verifyEntry, /entry changed/);
});

for (const mode of ["revoked", "replaced"]) test("native identity before help: " + mode, async t => {
  const dir = mkdtempSync(join(tmpdir(), "native-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "codex");
  writeFileSync(file, "original");
  let calls = 0;
  const port = { ...nodeProbe, async probe() {
    calls++;
    if (mode === "replaced") writeFileSync(file, "replacement");
    return { exitCode: 0, stdout: "1 --json --sandbox resume" };
  } };
  await assert.rejects(resolveExecutable("codex", { platform: process.platform, pathEntries: [],
    codex: { file, prefixArgs: [] } }, port, () => mode !== "revoked" || calls === 0));
  assert.equal(calls, 1);
});

if (process.platform === "linux") for (const timeout of [false, true]) {
  test("probe reaps a descendant holding stdout on " + (timeout ? "timeout" : "exit"), async t => {
    const dir = mkdtempSync(join(tmpdir(), "probe-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "pid");
    const script = `
      const child = require("node:child_process").spawn(process.execPath,
        ["-e", "setTimeout(()=>{},10000)"], { stdio: "inherit" });
      require("node:fs").writeFileSync(process.argv[1], String(child.pid));
      child.unref();
      console.log("version");
      if (${timeout}) setInterval(()=>{},1000);
    `;
    let terminated = 0, confirmed = 0;
    const tree = {
      async terminate(pid: number) {
        terminated = pid;
        await options().tree!.terminate(pid);
      },
      async confirmedGone(pid: number) {
        const descendant = readFileSync(path, "utf8");
        try {
          if (!readFileSync("/proc/" + descendant + "/stat", "utf8").includes(") Z ")) return false;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        confirmed = pid;
        return true;
      },
    };
    const result = await nodeProbe.probe({ file: process.execPath, prefixArgs: [] },
      ["-e", script, path], timeout ? 1000 : 3000, tree);
    assert.equal(result.exitCode, timeout ? null : 0);
    assert.equal(result.stdout.trim(), "version");
    assert.ok(terminated > 0);
    assert.equal(confirmed, terminated);
  });
}
