import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

/** @typedef {{rule:string, level:"error"|"warn", path:string, line:number, col:number, why:string, fix:string}} Finding */
/** @typedef {{root:string, mode:"all"|"diff"|"staged", base:string, head:string, files:string[], changes:{path:string,old?:string,status:string,add:number|null,del:number|null}[], read:(p:string,side?:"base"|"head")=>string, program:ts.Program, ts:typeof ts}} RuleContext */
export class ToolError extends Error {}
export const protectedPaths = ["packages/contracts/src/memory.ts", "package-lock.json"];
const excluded = /(^|\/)(node_modules|dist|\.git)(\/|$)/;
function walk(root, prefix = "") {
  return readdirSync(path.join(root, prefix), { withFileTypes: true }).flatMap(e => {
    const p = prefix + e.name;
    return excluded.test(p) ? [] : e.isDirectory() ? walk(root, p + "/") : e.isFile() ? [p] : [];
  });
}
/** @returns {RuleContext} */
export function buildContext({ root = ".", mode = "all", base = "origin/main", head = "HEAD" }) {
  root = path.resolve(root);
  function git(...args) {
    try { return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore","pipe","pipe"] }); }
    catch (e) { throw new ToolError(String(e.stderr || e.message)); }
  }
  const list = (...args) => git(...args).split("\0").slice(0, -1);
  const changes = [], staged = mode === "staged", cache = new Map();
  let files;
  if (mode === "all") files = walk(root);
  else {
    if (!staged) head = git("rev-parse","--verify",head+"^{commit}").trim();
    base = staged ? "HEAD" : git("merge-base", base, head).trim();
    const diff = flag => list("diff", "-M", flag, "-z", ...(staged ? ["--cached"] : [base + ".." + head]));
    const stats = diff("--numstat"), names = diff("--name-status");
    let i = 0, j = 0;
    while (i < names.length) {
      const status = names[i++][0], old = status === "R" ? names[i++] : undefined;
      const [a,d] = stats[j++].split("\t");
      if (old) j += 2;
      changes.push({ status, old, path: names[i++], add: a === "-" ? null : +a, del: d === "-" ? null : +d });
    }
    files = staged ? list("ls-files","--cached","-z") : list("ls-tree","-r","--name-only","-z",head);
  }
  const index = new Set(files.sort());
  function read(p, side = "head") {
    if (protectedPaths.includes(p)) throw new ToolError("Protected path " + p);
    const key = (side === "base" ? base : staged ? "" : head) + ":" + p;
    if (!cache.has(key)) cache.set(key, mode === "all" ? readFileSync(path.join(root,p),"utf8") : git("show",key));
    return cache.get(key);
  }
  const options = { allowJs:true, noEmit:true, target:ts.ScriptTarget.Latest, module:ts.ModuleKind.NodeNext, types:[] };
  const host = ts.createCompilerHost(options, true);
  host.getCurrentDirectory = () => root;
  const rel = f => {
    const p = path.relative(root,path.resolve(root,f)).split(path.sep).join("/")
      .replace(/^node_modules\/@holt(?=\/|$)/,"packages");
    if (!index.has(p) && /^packages\/[^/]+\/dist\/.+\.d\.ts$/.test(p)) {
      const src = p.replace("/dist/","/src/").replace(/\.d\.ts$/,".ts");
      if (index.has(src)) return src;
    }
    return p;
  };
  const dirs = new Set(["","node_modules"]);
  for (const file of files)
    for (let d = path.posix.dirname(file); d !== "." && !dirs.has(d); d = path.posix.dirname(d)) dirs.add(d);
  const library = f => /\/node_modules\/(?:typescript\/lib|@types\/node)(?:\/|$)/.test(path.resolve(root,f).split(path.sep).join("/"));
  for (const method of ["readFile","fileExists","directoryExists"]) {
    const disk = host[method];
    host[method] = f => {
      const p = rel(f);
      if (library(f)) return disk(f);
      if (method === "directoryExists") return dirs.has(p);
      const exists = index.has(p) && !protectedPaths.includes(p);
      return method === "fileExists" ? exists : exists ? read(p,"head") : undefined;
    };
  }
  host.realpath = f => path.resolve(root,rel(f));
  host.getSourceFile = (f,target) => {
    const source = host.readFile(f);
    return source === undefined ? undefined : ts.createSourceFile(f,source,target,true);
  };
  const roots = files.filter(p => !excluded.test(p) && !protectedPaths.includes(p) && /\.(tsx?|mts|m?js)$/.test(p));
  const program = ts.createProgram(roots.map(p => path.join(root,p)), options, host);
  return { root, mode, base, head, files, changes, read, program, ts };
}

function directives(text) {
  if (!text.includes("holt-ignore")) return [];
  const lines = text.split(/\r?\n/), source = ts.createSourceFile("input.ts",text,ts.ScriptTarget.Latest,true);
  return lines.flatMap((s,i) => {
    const m = /^(.*?)\/\/\s*holt-ignore\s+(\S+)(.*)$/.exec(s);
    if (!m) return [];
    const pos = source.getPositionOfLineAndCharacter(i,m[1].length);
    if (ts.isInComment(source,pos+2)?.pos !== pos) return [];
    const inline = !!m[1].trim(), target = inline ? m[1] : lines[i+1] || "";
    return [{ rule:m[2], reason:m[3].trim(), line:i+1, col:m[1].length+1,
      target:i+(inline ? 1 : 2), key:m[2]+" "+target.trim().replace(/\s+/g," ") }];
  });
}
export function applyIgnoreRatchet(ctx, findings) {
  const hidden = new Set(), errors = [], changes = new Map(ctx.changes.map(c => [c.path,c]));
  for (const p of ctx.files) {
    if (excluded.test(p) || protectedPaths.includes(p) || !/\.(?:[cm]?[jt]sx?|jsonc?)$/.test(p)) continue;
    const current = directives(ctx.read(p)), change = changes.get(p), counts = new Map();
    if (current.length && change && change.status !== "A" && !protectedPaths.includes(change.old))
      for (const {key} of directives(ctx.read(change.old || p,"base"))) counts.set(key,(counts.get(key)||0)+1);
    for (const {rule,reason,line,col,target,key} of current) {
      const hits = findings.filter(f => f.path === p && f.rule === rule && f.line === target);
      const count = counts.get(key) || 0;
      counts.set(key,count-1);
      const why = /^HOLT00[123]$/.test(rule) ? "Rule cannot be ignored" : !reason ? "Missing reason" :
        !hits.length ? "Unused ignore" : change && count <= 0 ? "New ignore" : "";
      if (why) errors.push({ rule:"HOLT-IGNORE", level:"error", path:p, line, col, why, fix:"Remove the directive and fix the violation" });
      else hits.forEach(f => hidden.add(f));
    }
  }
  return findings.filter(f => !hidden.has(f)).concat(errors);
}
export function formatFindings(findings, asJson) {
  const sorted = [...findings].sort((a,b) => a.path.localeCompare(b.path) || a.line-b.line || a.col-b.col || a.rule.localeCompare(b.rule));
  return asJson ? JSON.stringify(sorted) : sorted.map(f =>
    "["+f.level.toUpperCase()+"] "+f.rule+" "+f.path+":"+f.line+":"+f.col+"\n  WHY: "+f.why+"\n  FIX: "+f.fix).join("\n");
}
