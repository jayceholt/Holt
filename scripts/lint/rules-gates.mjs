import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

function size(changes, report) {
  let files = 0, prod = 0, tests = 0, docs = 0, net = 0, binary = 0;
  for (const { path: file, add, del } of changes) {
    if (file === "package-lock.json") continue;
    const lines = (add ?? 0) + (del ?? 0);
    net += (add ?? 0) - (del ?? 0);
    if (add === null || del === null) binary++;
    if (/\.test\.(ts|mjs|js)$/.test(file)) tests += lines;
    else if (/^docs\/|\.md$/.test(file)) docs += lines;
    else {
      files++;
      prod += lines;
    }
  }
  const summary = `生产 ${files} 文件 ${prod} 行，测试 ${tests} 行，文档 ${docs} 行，净增 ${net}，二进制 ${binary} 文件`;
  const emit = (level, why, fix) => report("HOLT006", level, ".", why + "。 " + summary, fix);
  if (files > 8 || prod > 250) {
    emit(files > 15 || prod > 450 ? "error" : "warn", "生产变更过大",
      "按五层拆 PR：1 契约、2 核心逻辑、3 适配接入、4 测试、5 文档。");
  }
  if (prod > 200 && tests > 300) emit("error", "生产与测试混合超限", "拆为 feat/... + test/... 两个 PR。");
  if (!files && !docs && tests > 800) emit("warn", "纯测试超过 800 行", "按测试场景拆分 PR。");
  if (!files && !tests && docs > 800) emit("warn", "纯文档超过 800 行", "按文档主题拆分 PR。");
}

function real(file) {
  try {
    return realpathSync(file).replace(/^[A-Z]:/, drive => drive.toLowerCase());
  } catch {
    return undefined;
  }
}

function links(root, report) {
  const modules = path.join(root, "node_modules");
  const stat = lstatSync(modules, { throwIfNoEntry: false });
  if (!stat) return;
  const fail = (file, why) => report("HOLT007", "error", file, why,
    "运行 scripts/harness/new-worktree.mjs 重建当前 worktree 的分层依赖链接。");
  if (stat.isSymbolicLink()) {
    const target = real(modules);
    const rel = target && path.relative(real(root), target);
    if (!target || path.isAbsolute(rel) || rel.split(path.sep)[0] === "..") {
      fail("node_modules", "整层 node_modules 链接指向当前 worktree 之外或已断开。");
    }
  }
  const packages = path.join(root, "packages");
  const realPackages = real(packages);
  if (!realPackages) return;
  for (const dir of readdirSync(packages)) {
    const pkg = path.join(packages, dir);
    const manifest = path.join(pkg, "package.json");
    if (!lstatSync(manifest, { throwIfNoEntry: false })) continue;
    const { name } = JSON.parse(readFileSync(manifest, "utf8"));
    if (!/^@holt\/[^/]+$/.test(name)) continue;
    const pkgReal = real(pkg);
    const pkgRel = pkgReal && path.relative(realPackages, pkgReal);
    const inside = pkgReal && pkgRel !== "" && !path.isAbsolute(pkgRel) && pkgRel.split(path.sep)[0] !== "..";
    const target = real(path.join(modules, name));
    if (!inside || !target || target !== pkgReal) {
      fail("node_modules/" + name, `链接缺失、断开或越界指向 worktree 之外，应指向本 worktree 的 packages/${dir}。`);
    }
  }
}

function own(node) {
  if (!ts.isCallExpression(node)) return false;
  const fn = node.expression;
  if (ts.isIdentifier(fn)) return fn.text === "hasOwnProperty";
  if (!ts.isPropertyAccessExpression(fn)) return false;
  return fn.name.text === "hasOwnProperty" ||
    (fn.name.text === "hasOwn" && fn.expression.text === "Object") ||
    (fn.name.text === "call" && fn.expression.name?.text === "hasOwnProperty");
}

function contains(node, predicate) {
  return predicate(node) || ts.forEachChild(node, child =>
    !ts.isFunctionLike(child) && contains(child, predicate));
}

function guard(node) {
  return own(node) || (ts.isStringLiteralLike(node) && ["__proto__", "constructor"].includes(node.text)) ||
    (ts.isNewExpression(node) && node.expression.text === "Map");
}

function boundary(ctx, file, report) {
  if (!file.endsWith(".ts") || /\.(test|d)\.ts$/.test(file) || /^docs\//.test(file)) return;
  if (!/^packages\/((ingress-adapter|control-plane)\/src\/|mailbox-relay\/src\/http\.ts$)/.test(file)
    && !/adapter|validator|parser/i.test(path.basename(file))) return;
  let source = ctx.program?.getSourceFile(path.resolve(ctx.root, file)) ?? ctx.program?.getSourceFile(file);
  if (!source) {
    const text = ctx.read(file);
    if (text === undefined) return;
    source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  }
  function warn(node, why, fix) {
    const pos = source.getLineAndCharacterOfPosition(node.getStart(source));
    report("HOLT009", "warn", file, why, fix, pos.line + 1, pos.character + 1);
  }
  function visit(node, protectedKey = false) {
    if (ts.isSourceFile(node) || ts.isFunctionLike(node)) {
      protectedKey ||= contains(node, guard);
    }
    if (ts.isForInStatement(node) && !contains(node.statement, own)) {
      warn(node, "for..in 可能遍历继承属性。", "在循环体用 Object.hasOwn(obj, key) 过滤，或改用 Object.keys。");
    }
    if (!protectedKey && ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isElementAccessExpression(node.left)) {
      const key = node.left.argumentExpression;
      const checker = ctx.program?.getTypeChecker();
      if (!ts.isLiteralExpression(key) && !(checker?.getTypeAtLocation(key).flags & ts.TypeFlags.NumberLike)
        && !ts.isArrayLiteralExpression(node.left.expression)) {
        warn(node, "外部动态键写入可能污染原型。", "校验键并拒绝 __proto__、constructor，或使用 Map。");
      }
    }
    ts.forEachChild(node, child => visit(child, protectedKey));
  }
  visit(source);
}

function stack(root, report) {
  const warn = (why, fix) => report("HOLT010", "warn", ".", why, fix);
  const command = (cmd, args) => execFileSync(cmd, args, {
    cwd: root, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  try {
    const env = process.env;
    const data = env.HOLT_PR_STACK_JSON ?? (env.HOLT_SKIP_GH === "1" ? "" :
      command("gh", ["pr", "list", "--state", "open", "--json", "number,baseRefName,headRefName"]));
    const prs = JSON.parse(data);
    let branch = env.HOLT_CURRENT_BRANCH || command("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (!branch || branch === "HEAD" || !Array.isArray(prs)) throw new Error();
    const bases = new Map();
    for (const { headRefName, baseRefName } of prs) {
      if (!headRefName || !baseRefName || typeof headRefName !== "string" || typeof baseRefName !== "string") throw new Error();
      bases.set(headRefName, baseRefName);
    }
    const seen = new Set();
    while (bases.has(branch)) {
      if (seen.has(branch)) {
        return warn(`PR 堆叠环路：${[...seen, branch].join(" → ")}`, "修改环路中 PR 的目标分支，解除循环。");
      }
      seen.add(branch);
      branch = bases.get(branch);
    }
    if (seen.size > 1) warn(`未合并 PR 堆叠深度 ${seen.size}。`, "请先合并基底 PR，再更新当前分支。");
  } catch {
    warn("UNKNOWN：PR 元数据或分支不可用，不推断深度，不阻塞退出码。", "提供 HOLT_PR_STACK_JSON 和 HOLT_CURRENT_BRANCH，或检查 gh 登录。");
  }
}

export async function run(ctx) {
  const findings = [];
  function report(rule, level, path, why, fix, line = 1, col = 1) {
    findings.push({ rule, level, path, line, col, why, fix });
  }
  if (ctx.mode === "staged" || ctx.mode === "diff") size(ctx.changes, report);
  links(ctx.root, report);
  for (const file of ctx.files) boundary(ctx, file, report);
  if (ctx.mode === "diff") stack(ctx.root, report);
  return findings;
}
