import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { run } from "./rules-gates.mjs";

const repo = resolve(import.meta.dirname, "../..");
const read = file => readFileSync(join(repo, file), "utf8");
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
function temp(t) {
  const root = mkdtempSync(join(tmpdir(), "holt gates "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function check(root, extra = {}) {
  return run({ root, mode: "all", files: [], changes: [], ...extra });
}
const change = (add, path = "scripts/a.mjs", del = 0) => ({ path, add, del, status: "M" });
const size = (root, ...changes) => check(root, { changes, mode: "staged" });

test("HOLT006 strict line limits and mixed changes", async t => {
  const root = temp(t);
  for (const [lines, expected] of [[250, []], [251, ["warn"]], [450, ["warn"]], [451, ["error"]]]) {
    const results = await size(root, change(lines));
    assert.deepEqual(results.map(r => r.level), expected);
    for (const r of results) assert.equal(r.rule, "HOLT006");
  }
  for (const [prod, tests] of [[200, 300], [201, 300], [200, 301], [201, 301]]) {
    const results = await size(root, change(prod), change(tests, "a.test.ts"));
    assert.deepEqual(results.map(r => r.level), prod === 201 && tests === 301 ? ["error"] : []);
  }
  assert.deepEqual(await check(root, { changes: [change(999)] }), []);
});

test("HOLT006 counts churn, binary files and each rename once", async t => {
  const root = temp(t);
  const renamed = { ...change(150, "new name.ts", 150), old: "old name.ts", status: "R100" };
  const [result] = await size(root, renamed, change(null, "x.bin", null));
  assert.equal(result.level, "warn");
  assert.match(result.why, /2 文件 300 行.*净增 0.*二进制 1/);
  for (const [count, levels] of [[8, []], [9, ["warn"]], [15, ["warn"]], [16, ["error"]]]) {
    const changes = Array.from({ length: count - 1 }, (_, i) => change(1, String(i)));
    const results = await size(root, ...changes, { ...renamed, add: 0, del: 0 });
    assert.deepEqual(results.map(r => r.level), levels);
  }
});

test("HOLT006 docs, tests, lock and HTML buckets", async t => {
  const root = temp(t);
  for (const file of ["docs/map.html", "AGENTS.md", "CLAUDE.md", "a.test.js", "a.test.mjs"]) {
    assert.deepEqual(await size(root, change(800, file), change(999, "package-lock.json")), []);
    assert.equal((await size(root, change(801, file)))[0].level, "warn");
  }
  assert.equal((await size(root, change(451, "web/map.html")))[0].level, "error");
});

const link = (target, file) => symlinkSync(target, file, process.platform === "win32" ? "junction" : "dir");
function linkError(results, path) {
  assert.equal(results.length, 1);
  const [r] = results;
  assert.deepEqual([r.rule, r.level, r.path], ["HOLT007", "error", path]);
  assert.match(r.fix, /new-worktree\.mjs/);
}
test("HOLT007 rejects shared node_modules outside worktree", async t => {
  const root = temp(t);
  link(temp(t), join(root, "node_modules"));
  linkError(await check(root), "node_modules");
});

test("HOLT007 missing, wrong, dangling and correct workspace junctions", async t => {
  const root = temp(t);
  const pkg = join(root, "packages", "local-dir");
  const scope = join(root, "node_modules", "@holt");
  const file = join(scope, "example");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@holt/example" }));
  assert.deepEqual(await check(root), []);
  mkdirSync(scope, { recursive: true });
  const fail = async () => linkError(await check(root), "node_modules/@holt/example");
  await fail();
  const other = temp(t);
  link(other, file);
  await fail();
  rmSync(other, { recursive: true });
  await fail();
  unlinkSync(file);
  link(pkg, file);
  assert.deepEqual(await check(root), []);
  // Double-junction escape: both packages/ext and node_modules/@holt/ext point outside root
  const extDir = temp(t);
  writeFileSync(join(extDir, "package.json"), JSON.stringify({ name: "@holt/ext" }));
  link(extDir, join(root, "packages", "ext"));
  link(extDir, join(scope, "ext"));
  linkError(await check(root), "node_modules/@holt/ext");
});

test("setup checks real LF hooks, rejects CRLF and installs in isolated git repo", t => {
  const root = temp(t);
  git(root, "init", "-q");
  mkdirSync(join(root, ".githooks"));
  for (const hook of ["pre-commit", "pre-push"]) {
    const file = ".githooks/" + hook;
    const script = read(file);
    assert.match(script, /^#!\/usr\/bin\/env sh\nset -eu\n/);
    assert.doesNotMatch(script, /\r/);
    writeFileSync(join(root, file), script);
  }
  const setup = () => spawnSync(process.execPath, [join(repo, "scripts/setup-hooks.mjs")],
    { cwd: root, env, encoding: "utf8" });
  const hook = ".githooks/pre-push";
  writeFileSync(join(root, hook), read(hook).replaceAll("\n", "\r\n"));
  const bad = setup();
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /pre-push contains CRLF/);
  writeFileSync(join(root, hook), read(hook));
  const ok = setup();
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(git(root, "config", "--local", "core.hooksPath"), ".githooks");
});

test("pre-push skips deletions and checks each remaining ref against its own base", t => {
  const root = temp(t);
  const shell = process.platform === "win32"
    ? resolve(git(root, "--exec-path"), "../../../bin/sh.exe") : "sh";
  const zero = "0".repeat(40), old = "1".repeat(40), tip1 = "2".repeat(40), tip2 = "3".repeat(40);
  const deletion = `(delete) ${zero} refs/heads/gone ${old}\n`;
  const push = input => execFileSync(shell, ["-c", [
    'node() { echo node "$@"; }',
    'npm() { echo npm "$@"; }',
    '. .githooks/pre-push',
  ].join("\n")], { cwd: repo, encoding: "utf8", input }).trim();
  assert.equal(push(deletion), "");
  assert.equal(push(deletion + `refs/heads/a ${tip1} refs/heads/a ${zero}\n` +
    `refs/heads/b ${tip2} refs/heads/b ${old}\n`), [
    "node scripts/lint-holt.mjs --all --require-gates",
    `node scripts/lint-holt.mjs --diff origin/main --head ${tip1} --require-gates`,
    `node scripts/lint-holt.mjs --diff ${old} --head ${tip2} --require-gates`,
    "npm run typecheck",
  ].join("\n"));
});

test("depth-one checkout loses merge-base even with both tips available", t => {
  assert.match(read(".github/workflows/ci.yml"), /fetch-depth:\s*0\b/);
  const root = temp(t);
  const shallow = join(root, "shallow");
  const base = git(repo, "rev-parse", "HEAD^");
  const url = pathToFileURL(repo).href;
  git(root, "clone", "--quiet", "--depth=1", "--no-checkout", url, shallow);
  git(shallow, "fetch", "--quiet", "--depth=1", url, base);
  assert.equal(git(shallow, "rev-parse", "--is-shallow-repository"), "true");
  git(shallow, "cat-file", "-e", base);
  const options = { cwd: shallow, env: { ...env, HOLT_SKIP_GH: "1" }, encoding: "utf8" };
  assert.equal(spawnSync("git", ["merge-base", base, "HEAD"], options).status, 1);
  const diff = spawnSync("git", ["diff", base + "...HEAD"], options);
  assert.ok(diff.status > 0);
  assert.match(diff.stderr, /merge base/i);
  const cli = join(repo, "scripts/lint-holt.mjs");
  if (existsSync(cli)) {
    const result = spawnSync(process.execPath, [cli, "--diff", base, "--require-gates"], options);
    assert.ok(result.status > 0);
    assert.match(result.stderr + result.stdout, /merge.base|shallow|基点|浅克隆|共同祖先/i);
  }
});

test("HOLT009 only warns on unguarded input boundaries", async t => {
  const root = temp(t);
  const scan = (text, file = "packages/control-plane/src/input.ts") =>
    check(root, { files: [file], read: () => text });
  const loop = "for (const k in input) consume(input[k]);";
  const [r] = await scan("\n  " + loop);
  assert.deepEqual([r.rule, r.level, r.line, r.col], ["HOLT009", "warn", 2, 3]);
  assert.deepEqual(await scan(loop, "packages/core/src/internal.ts"), []);
  assert.deepEqual(await scan(loop, "docs/adapter.ts"), []);
  assert.deepEqual(await scan(loop, "adapter.test.ts"), []);
  for (const guard of ["Object.hasOwn(input,k)", "Object.prototype.hasOwnProperty.call(input,k)"]) {
    assert.deepEqual(await scan(`for (const k in input) if (${guard}) out[k] = input[k];`), []);
  }
  assert.deepEqual(await scan("for (const item of items) consume(item); obj['x']=1; arr[0]=2;"), []);
  assert.deepEqual(await scan("if (k !== '__proto__') obj[k] = 1;"), []);
  for (const file of ["parser.ts", "myValidator.ts", "packages/mailbox-relay/src/http.ts"]) {
    const results = await scan("function safe(){new Map()} function parse(){obj[key]=1}", file);
    assert.deepEqual(results.map(r => r.level), ["warn"]);
  }
});

test("HOLT010 follows open PRs, stops on cycles and reports UNKNOWN offline", async t => {
  const root = temp(t);
  const keys = ["HOLT_CURRENT_BRANCH", "HOLT_SKIP_GH", "HOLT_PR_STACK_JSON"];
  for (const key of keys) {
    const old = process.env[key];
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
  }
  process.env.HOLT_CURRENT_BRANCH = "A";
  process.env.HOLT_SKIP_GH = "1";
  const scan = () => check(root, { mode: "diff" });
  const set = (...edges) => {
    process.env.HOLT_PR_STACK_JSON = JSON.stringify(edges.map(([headRefName, baseRefName], i) =>
      ({ number: i + 1, headRefName, baseRefName })));
  };
  const expect = async pattern => {
    const results = await scan();
    assert.deepEqual(results.map(r => [r.rule, r.level]), [["HOLT010", "warn"]]);
    assert.match(results[0].why, pattern);
  };
  set(["A", "main"]);
  assert.deepEqual(await scan(), []);
  set(["A", "B"], ["B", "main"]);
  await expect(/深度 2/);
  set(["A", "B"], ["B", "A"]);
  await expect(/环路.*A.*B.*A/);
  delete process.env.HOLT_PR_STACK_JSON;
  await expect(/UNKNOWN.*不推断.*不阻塞/);
  assert.deepEqual(await check(root, { mode: "staged" }), []);
});
