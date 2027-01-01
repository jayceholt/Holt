import { posix, join } from "node:path";
import { protectedPaths } from "./shared.mjs";

// origin/main allowlists, ordered as dependencies and devDependencies.
const matrix = new Map(Object.entries({
  contracts: [], bootstrap: ["contracts"], "ingress-adapter": ["contracts"],
  web: ["contracts"], "web-mvp": ["contracts"], "state-store": ["bootstrap contracts"],
  "approval-gate": ["contracts","bootstrap state-store"],
  "task-coordinator": ["contracts","bootstrap state-store"],
  "engine-gateway": ["contracts","approval-gate bootstrap state-store task-coordinator"],
  "mailbox-relay": ["contracts","approval-gate bootstrap engine-gateway state-store task-coordinator"],
  router: ["contracts ingress-adapter","task-coordinator bootstrap state-store"],
  "feishu-bot": ["contracts ingress-adapter state-store","bootstrap control-plane"],
  "control-plane": ["approval-gate contracts ingress-adapter router mailbox-relay state-store","bootstrap web-mvp"]
}));
const secrets = /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]+?-----END \1-----|(?<![A-Za-z0-9_-])(?:gh[po]_[A-Za-z0-9]{36}\b|sk-[\w-]{20,}|AKIA[A-Z0-9]{16}\b)/g;
const fixtures = new Set(["control-plane/src/fixture", "mailbox-relay/src/fixture", "router/src/routing-test-fixture"]
  .map(name => "packages/" + name + ".ts"));
// Existing production debt, one warning per exact statement. Remove entries as imports migrate.
const legacyImports = [
  ['packages/mailbox-relay/src/ports.ts', 'import type { SqliteWorkerReceiptStore, SettleReceiptInput } from "@holt/state-store";'],
  ['packages/mailbox-relay/src/relay.ts', 'import type { WorkerReceiptSinkPort } from "@holt/engine-gateway";'],
  ['packages/mailbox-relay/src/runtime.ts', 'import type { LocalAttemptOwner, LocalAttemptOwnerStore, NodeSupervisor } from "@holt/task-coordinator";'],
  ['packages/mailbox-relay/src/runtime.ts', 'import { WorkerReceiptConflictError, type SqliteWorkerRunStore } from "@holt/state-store";'],
  ['packages/mailbox-relay/src/runtime.ts', 'import type { ApprovalRecovery } from "@holt/approval-gate";'],
  ['packages/mailbox-relay/src/runtime.ts', 'import type { CoordinatorLifecycle } from "@holt/task-coordinator";'],
  ['packages/router/src/foreground-handler.ts', 'import { sqliteText, SqliteCardRoutingTxBridge, type HoltStateStore } from "@holt/state-store";'],
];
const owner = "packages/task-coordinator/src/node/owner-schema.ts";

/** @param {import("./shared.mjs").RuleContext} ctx */
export async function run(ctx) {
  const { ts, program, files, root } = ctx, out = [], manifests = new Map();
  const checker = program.getTypeChecker();
  function report(rule,path,why,fix,line=1,col=1) {
    out.push({ rule, level:"error", path, line, col, why, fix });
  }
  for (const c of ctx.changes)
    for (const p of [c.path,c.old]) if (protectedPaths.includes(p))
      report("HOLT001",p,"Protected file changed","Restore the original path and contents");
  for (const p of files.filter(p => /^(packages\/[^/]+\/)?package\.json$/.test(p))) {
    const pkg = JSON.parse(ctx.read(p,"head")), top = p === "package.json";
    const name = p.split("/")[1], allowed = matrix.get(name);
    if (!top) manifests.set(name,pkg);
    const invalid = () => report("HOLT002",p,"Unapproved package or dependency","Restore the approved dependency field and version");
    if (!top && (!allowed || pkg.name !== "@holt/"+name)) invalid();
    for (const field of ["dependencies","devDependencies","optionalDependencies","peerDependencies","bundledDependencies","bundleDependencies"]) {
      const deps = pkg[field] ?? {}, slot = ["dependencies","devDependencies"].indexOf(field);
      if (typeof deps !== "object" || (Array.isArray(deps) && slot >= 0)) { invalid(); continue; }
      for (const [dep,version] of Object.entries(deps)) {
        const ok = top ? slot === 1 && ["typescript","@types/node"].includes(dep) && /^[~^]?\d+\.\d+\.\d+$/.test(version)
          : version === "*" && allowed?.[slot]?.split(" ").some(n => dep === "@holt/"+n);
        if (!ok) invalid();
      }
    }
    if (top) {
      const glob = "packages/*/dist/**/*.test.js";
      const nested = files.filter(f => /^packages\/[^/]+\/src\/.+\/.+\.test\.ts$/.test(f));
      const tested = pkg.scripts?.test?.split(/&&|\|\||[;&|\n]/).some(command => {
        const args = command.trim().split(/\s+/), flag = args.indexOf("--test");
        return args[0] === "node" && flag > 0 && args.slice(1,flag).every(a => a.startsWith("-") && a !== "--") &&
          args.indexOf('"'+glob+'"',flag+1) > flag;
      });
      if (!nested.length || !tested || nested.some(f =>
        !posix.matchesGlob(f.replace("/src/","/dist/").replace(/\.ts$/,".js"),glob)))
        report("HOLT008",p,"Test glob must cover nested tests","Double-quote "+glob);
    }
  }
  for (const p of files) {
    if (protectedPaths.includes(p) || /(^|\/)(node_modules|dist|\.git)\//.test(p)) continue;
    const sf = program.getSourceFile(join(root,p));
    if (!sf && !/\.(jsonc?|ya?ml|env|pem|key|crt|conf|ini|toml|md|cjs|cts|txt)$|(^|\/)\.env(\.|$)/i.test(p)) continue;
    const text = ctx.read(p);
    for (const match of text.matchAll(secrets)) {
      const before = text.slice(0,match.index);
      report("HOLT005",p,"Potential secret [REDACTED]","Remove and rotate the credential",
        before.split("\n").length, before.length-before.lastIndexOf("\n"));
    }
    if (!sf) continue;
    const pkg = /^packages\/([^/]+)\/src\/.*\.[cm]?[jt]sx?$/.exec(p)?.[1], manifest = manifests.get(pkg);
    const legacy = new Set(legacyImports.filter(([file]) => file === p).map(([,code]) => code));
    const testing = /\.test\.[cm]?[jt]sx?$/.test(p), bindings = new Map(), constants = new Map(), sql = new Set();
    function fail(rule,node,why,fix) {
      const {line,character} = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      report(rule,p,why,fix,line+1,character+1);
    }
    function boundary(node,id) {
      if (!pkg || !id) return;
      const target = id.startsWith(".") ? posix.normalize(posix.join(posix.dirname(p),id)) : id;
      const other = /^(?:packages\/|@holt\/)([^/]+)/.exec(target)?.[1];
      const dep = other ? "@holt/"+other : id.split("/").slice(0,id.startsWith("@") ? 2 : 1).join("/");
      const testOnly = testing || fixtures.has(p);
      const bridge = /\.test(?:\.|$)/.test(target) || fixtures.has(target.replace(/\.js$/, ".ts")) || fixtures.has(target+".ts");
      if (((other ? other !== pkg : !id.startsWith(".") && !id.startsWith("node:")) && !Object.hasOwn(manifest?.dependencies ?? {},dep) &&
            !(testOnly && manifest?.devDependencies?.[dep])) ||
          (!testing && bridge) ||
          (!testing && ["web","web-mvp"].includes(pkg) && id.startsWith("node:")) ||
          (!testing && id === "node:sqlite" && !["bootstrap","state-store"].includes(pkg) &&
            (p !== owner || ts.isExportDeclaration(node) || node.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)))) {
        fail("HOLT004",node,"Forbidden module boundary","Use a declared production dependency or move the import");
        if (manifest?.devDependencies?.[dep] && legacy.delete(node.getText(sf))) out.at(-1).level = "warn";
      }
    }
    const literal = n => n && ts.isStringLiteralLike(n) ? n.text : undefined;
    const key = n => n && (ts.isComputedPropertyName(n) ? literal(n.expression) : n.text);
    const member = n => ts.isPropertyAccessExpression(n) ? n.name.text :
      ts.isElementAccessExpression(n) ? literal(n.argumentExpression) : undefined;
    const required = n => n && ts.isCallExpression(n) && (n.expression.text === "require" || n.expression.kind === ts.SyntaxKind.ImportKeyword) && literal(n.arguments[0]);
    const child = id => id === "child_process" || id === "node:child_process";
    const symbol = n => checker.getSymbolAtLocation(n) || n;
    function unwrap(n) {
      while (n && (ts.isAsExpression(n) || ts.isParenthesizedExpression(n) || ts.isSatisfiesExpression(n) ||
        ts.isNonNullExpression(n) || ts.isTypeAssertionExpression(n) || ts.isAwaitExpression(n))) n = n.expression;
      return n;
    }
    function resolve(n, seen = new Set()) {
      n = unwrap(n);
      const id = n && ts.isIdentifier(n) && symbol(n);
      if (!constants.has(id) || seen.has(id)) return n;
      seen.add(id);
      return resolve(constants.get(id),seen);
    }
    function api(n) {
      n = unwrap(n);
      if (!n) return;
      if (child(required(n))) return "*";
      if (ts.isIdentifier(n)) return bindings.get(symbol(n));
      if (member(n) && api(n.expression) === "*") return member(n);
    }
    function bind(name,value) {
      if (ts.isIdentifier(name)) bindings.set(symbol(name),value);
      else if (ts.isObjectBindingPattern(name) && value === "*")
        for (const e of name.elements) bind(e.name,key(e.propertyName || e.name));
    }
    function sqliteBinding(n) {
      n = unwrap(n);
      if (!n) return false;
      if (ts.isIdentifier(n)) return sql.has(n.text);
      return member(n) ? sqliteBinding(n.expression) : required(n) === "node:sqlite";
    }
    function collect(n) {
      if (ts.isImportDeclaration(n)) {
        const id = literal(n.moduleSpecifier), clause = n.importClause, named = clause?.namedBindings;
        if (id === "node:sqlite" && clause?.name) sql.add(clause.name.text);
        if (child(id) && clause?.name) bind(clause.name,"*");
        for (const e of named?.elements || (named ? [named] : [])) {
          if (child(id)) bind(e.name,ts.isNamespaceImport(e) ? "*" : key(e.propertyName || e.name));
          if (id === "node:sqlite") sql.add(e.name.text);
        }
      }
      if (ts.isImportEqualsDeclaration(n)) {
        const id = literal(n.moduleReference.expression);
        boundary(n,id);
        if (child(id)) bind(n.name,"*");
        if (id === "node:sqlite") sql.add(n.name.text);
      }
      if (ts.isVariableDeclaration(n)) {
        const init = n.initializer;
        if (init && ts.isIdentifier(n.name) && n.parent.flags & ts.NodeFlags.Const) constants.set(symbol(n.name),init);
        if (p === owner && sqliteBinding(init)) {
          if (ts.isIdentifier(n.name)) sql.add(n.name.text);
          else for (const e of n.name.elements) if (e.name) sql.add(e.name.text);
          if (n.parent.parent.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword))
            fail("HOLT004",n,"SQLite re-export","Keep SQLite private to owner-schema");
        }
        const value = api(init);
        if (value) bind(n.name,value);
      }
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "then" &&
          api(n.expression.expression) === "*" && n.arguments[0] && ts.isFunctionLike(n.arguments[0]) && n.arguments[0].parameters[0]) {
        bind(n.arguments[0].parameters[0].name,"*");
      }
      ts.forEachChild(n,collect);
    }
    function dangerous(n) {
      const fn = api(n.expression);
      if (["exec","execSync"].includes(fn)) return true;
      if (!["spawn","spawnSync","execFile","execFileSync"].includes(fn)) return false;
      const [cmd,args] = n.arguments.map(a => resolve(a));
      const flags = args && ts.isArrayLiteralExpression(args) ? args.elements.map(e => literal(resolve(e))) : [];
      if (literal(cmd) === "git" && flags.includes("worktree") && flags.includes("remove") &&
          flags.some(s => s === "-f" || s === "--force")) return true;
      return n.arguments.map(a => resolve(a)).some(a => ts.isObjectLiteralExpression(a) && a.properties.some(prop =>
        key(prop.name) === "shell" && prop.initializer?.kind !== ts.SyntaxKind.FalseKeyword));
    }
    function visit(n) {
      if (ts.isImportTypeNode(n)) boundary(n,literal(n.argument.literal));
      const assignment = testing && ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && unwrap(n.left);
      if (assignment && ts.isObjectLiteralExpression(assignment) && assignment.properties.some(e => key(e.name) === "mock"))
        fail("HOLT003",assignment,"Mock destructuring in test","Use a real fixture");
      if (testing && (member(n) === "mock" || (ts.isBindingElement(n) && key(n.propertyName || n.name) === "mock")))
        fail("HOLT003",n,"Mock access in test","Use a real fixture");
      if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) boundary(n,literal(n.moduleSpecifier));
      if (p === owner && ((ts.isExportSpecifier(n) && [n.name,n.propertyName].some(k => sql.has(key(k)))) ||
          (ts.isExportAssignment(n) && sqliteBinding(n.expression))))
        fail("HOLT004",n,"SQLite re-export","Keep SQLite private to owner-schema");
      if (ts.isCallExpression(n)) {
        boundary(n,required(n));
        if (dangerous(n)) fail("HOLT005",n,"Unsafe child process","Use argument arrays, shell false and non-forced removal");
      }
      ts.forEachChild(n,visit);
    }
    collect(sf);
    visit(sf);
  }
  return out;
}
