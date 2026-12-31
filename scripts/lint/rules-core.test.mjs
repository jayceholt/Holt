import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { applyIgnoreRatchet, buildContext } from "./shared.mjs";
import { run } from "./rules-core.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const cli = join(repo, "scripts/lint-holt.mjs");
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "holt-lint-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function write(path, source) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  }
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  return { root, write, git, scan: () => run(buildContext({ root })) };
}
function lint(root, mode, status) {
  const result = spawnSync(process.execPath, [cli, mode, "--root", root, "--json"], { encoding: "utf8" });
  assert.equal(result.status, status, result.stderr + result.stdout);
  return JSON.parse(result.stdout);
}
function errors(rows, rule) {
  return rows.filter(r => r.level === "error" && r.rule === rule);
}

test("real repository --all has no errors", () => {
  assert.deepEqual(lint(repo, "--all", 0).filter(r => r.level === "error"), []);
});

test("--staged reads both safe and unsafe sources from the index", t => {
  const { root, write, git } = fixture(t);
  git("init", "-q");
  const bad = "ctx['mock']()", good = "ctx.log()";
  write("bad.test.ts", bad);
  write("good.test.ts", good);
  git("add", ".");
  write("bad.test.ts", good);
  write("good.test.ts", bad);
  assert.deepEqual(errors(lint(root, "--staged", 1), "HOLT003").map(r => r.path), ["bad.test.ts"]);
});

test("protected rename and deletion, dependency aliases and unknown packages", async t => {
  const { root, write, git } = fixture(t);
  // Reuse HEAD objects in a disposable index without checking out either protected file.
  git("clone", "--shared", "--no-checkout", "-q", repo, ".");
  const memory = "packages/contracts/src/memory.ts";
  const oid = git("rev-parse", "HEAD:" + memory);
  git("update-index", "--add", "--cacheinfo", "100644," + oid + ",moved.txt");
  write("packages/router/package.json", JSON.stringify({
    name: "@holt/router", dependencies: { "@holt/contracts": "npm:elsewhere@1" },
    devDependencies: { "@holt/unknown": "*" }, optionalDependencies: { ext: "*" },
    peerDependencies: { "@holt/bootstrap": "npm:other" }, bundledDependencies: ["extra"],
    bundleDependencies: ["another"]
  }));
  git("add", "packages/router/package.json");
  const ctx = buildContext({ root, mode: "staged" });
  assert.ok(ctx.changes.some(c => c.status === "R" && c.old === memory));
  assert.ok(ctx.changes.some(c => c.status === "D" && c.path === "package-lock.json"));
  const rows = await run(ctx);
  assert.deepEqual(errors(rows, "HOLT001").map(r => r.path).sort(), ["package-lock.json", memory]);
  assert.equal(errors(rows, "HOLT002").length, 6);
  // Frozen matrix rejects direction inversion (contracts -> control-plane) and root -> @holt/router
  write("packages/contracts/package.json", JSON.stringify({ name: "@holt/contracts", dependencies: { "@holt/control-plane": "*" } }));
  write("package.json", JSON.stringify({ dependencies: { "@holt/router": "*" }, scripts: { test: 'node --test "packages/*/dist/**/*.test.js"' } }));
  git("add", "packages/contracts/package.json", "package.json");
  assert.ok(errors(await run(buildContext({ root, mode: "staged" })), "HOLT002").length >= 8);
});

test("production dependencies, test bridges and exact SQLite boundary", async t => {
  const { write, scan } = fixture(t);
  const dir = "packages/task-coordinator/";
  write(dir + "package.json", JSON.stringify({
    name: "@holt/task-coordinator", devDependencies: { "@holt/bootstrap": "*" }
  }));
  write(dir + "src/helper.test.ts", 'export * from "@holt/bootstrap";');
  write(dir + "src/node/other.ts", [
    'import "@holt/bootstrap";', 'import "../helper.test.js";', 'import "node:sqlite";',
    'import "typescript";', 'import s = require("node:sqlite");', 'type X = import("@holt/bootstrap").Foo;'
  ].join("\n"));
  write(dir + "src/node/owner-schema.ts", [
    'import { DatabaseSync as DB } from "node:sqlite";',
    'export { DB as Public };', 'export * from "node:sqlite";', 'export const Leak = DB;',
    'const alias = DB;', 'export default alias as typeof DB;'
  ].join("\n"));
  write("packages/bootstrap/src/db.ts", 'import "node:sqlite";');
  write("packages/state-store/src/db.ts", 'import "node:sqlite";');
  const rows = errors(await scan(), "HOLT004");
  rows.sort((a,b) => a.path.localeCompare(b.path) || a.line - b.line);
  assert.deepEqual(rows.map(r => [r.path.split("/").pop(), r.line]), [
    ...[1,2,3,4,5,6].map(n => ["other.ts", n]), ...[2,3,4,6].map(n => ["owner-schema.ts", n])
  ]);
});

test("child_process aliases, namespace, require and safe methods", async t => {
  const { write, scan } = fixture(t);
  write("process.ts", [
    'import {exec as e} from "node:child_process";',
    'import * as cp from "child_process";',
    'const {execSync: run} = require("child_process");',
    'e("cmd");', 'cp.spawn("tool", [], {shell: true});',
    'cp.execFile("git", ["worktree", "remove", "--force", "tmp"]);',
    'run("cmd");', 'require("node:child_process").exec("cmd");',
    'const opts = {shell: true}; cp.spawn("tool", [], opts);',
    'const args = ["worktree", "remove", "--force", "tmp"]; cp.execFileSync("git", args);',
    'async function f(){ const {exec} = await import("node:child_process"); exec("cmd"); }',
    'db.exec("sql"); regex.exec("str"); cp.spawn("tool", [], {shell: false});'
  ].join("\n"));
  assert.deepEqual(errors(await scan(), "HOLT005").map(r => r.line), [4,5,6,7,8,9,10,11]);
});

test("mock syntax ignores strings, synthetic credentials are redacted", t => {
  const { root, write } = fixture(t);
  write("case.test.ts", [
    "const { mock: m } = ctx;", "ctx['mock']();", "ctx.mock();", "let a; ({ mock: a } = ctx);", '"ctx.mock()";'
  ].join("\n"));
  const tokens = ["sk-" + "a".repeat(24), "ghp_" + "b".repeat(36),
    "gho_" + "c".repeat(36), "AKIA" + "D".repeat(16)];
  const pem = kind => "-----" + kind + " RSA PRIVATE KEY-----";
  const block = [pem("BEGIN"), "syntheticBody", pem("END")].join("\n");
  write("positive.pem", [...tokens, block].join("\n"));
  write("negative.txt", [...tokens.map(k => "prefix-" + k), pem("BEGIN"), block.replace("END RSA", "END EC")].join("\n"));
  const rows = lint(root, "--all", 1);
  assert.deepEqual(errors(rows, "HOLT003").map(r => r.line), [1,2,3,4]);
  const hits = errors(rows, "HOLT005");
  assert.deepEqual(hits.map(r => r.line), [1,2,3,4,5]);
  assert.ok(hits.every(r => r.path === "positive.pem" && r.why.includes("[REDACTED]")));
  for (const secret of [...tokens, "syntheticBody"]) assert.ok(!JSON.stringify(rows).includes(secret));
});

test("test script needs a double-quoted glob and a nested test", async t => {
  const { write, scan } = fixture(t);
  const glob = "packages/*/dist/**/*.test.js";
  const script = arg => write("package.json", JSON.stringify({ scripts: { test: "node --test " + arg } }));
  script(JSON.stringify(glob));
  assert.equal(errors(await scan(), "HOLT008").length, 1);
  write("packages/router/src/sub/example.test.ts", "");
  assert.equal(errors(await scan(), "HOLT008").length, 0);
  for (const arg of [glob, "'" + glob + "'"]) {
    script(arg);
    assert.equal(errors(await scan(), "HOLT008").length, 1);
  }
  write("package.json", JSON.stringify({ scripts: { test: 'echo "packages/*/dist/**/*.test.js"' } }));
  assert.equal(errors(await scan(), "HOLT008").length, 1);
});

test("ignore ratchet matches moved lines once and rejects invalid directives", () => {
  const path = "case.ts", line = "// holt-ignore HOLT005 migration\nrun();";
  function check(base, head, rule = "HOLT005", hit = true) {
    const ctx = { files: [path], changes: [{ path, status: "M" }],
      read: (_, side) => side === "base" ? base : head };
    return applyIgnoreRatchet(ctx, hit ? [{ path, rule, line: head.split("\n").length }] : []);
  }
  assert.deepEqual(check(line, "\n\n" + line), []);
  assert.equal(check("", line).at(-1).why, "New ignore");
  assert.equal(check(line, line, "HOLT005", false)[0].why, "Unused ignore");
  assert.equal(check("", line.replace("migration", " ")).at(-1).why, "Missing reason");
  for (const rule of ["HOLT001", "HOLT002", "HOLT003"]) {
    const blocked = line.replace("HOLT005", rule);
    const rows = check(blocked, blocked, rule);
    assert.equal(rows.length, 2);
    assert.equal(rows[1].why, "Rule cannot be ignored");
  }
});
