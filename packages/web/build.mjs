// Compile the already type-checked browser modules to a single local-file friendly page.
// No runtime dependencies, dynamic code generation or external requests in offline mode.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import ts from "typescript";

const root = new URL("./", import.meta.url);
const read = file => readFile(new URL(file, root), "utf8");
const registry = new Map();
async function include(id) {
  if (registry.has(id)) return;
  if (!/^\.\/[\w-]+\.js$/.test(id) || id.endsWith(".test.js")) throw new Error("Unexpected import " + id);
  const source = await read("dist/" + id.slice(2));
  const {outputText} = ts.transpileModule(source, {
    compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, removeComments: true}
  });
  registry.set(id, JSON.stringify(id) + ": (exports,require) => {\n" + outputText + "\n}");
  for (const ref of ts.preProcessFile(source, true, true).importedFiles) await include(ref.fileName);
}
await include("./main.js");
const script = `(() => {
  const modules = {${[...registry.values()].join(",\n")}};
  const cache = new Map();
  function load(id) {
    if (!cache.has(id)) {
      const exports = {};
      cache.set(id, exports);
      modules[id](exports,load);
    }
    return cache.get(id);
  }
  load("./main.js");
})();`.replace(/<\/script/gi,"<\\/script").replaceAll("\r\n","\n");
const digest = createHash("sha256").update(script).digest("base64");
const css = await read("style.css");
const html = (await read("index.html")).replace("__DIGEST__",digest)
  .replace("/* STYLES */", () => css)
  .replace("/* SCRIPT */", () => script);
async function output(path){ await writeFile(new URL(path,root), html); }
await output("dist/index.html");
if(process.argv.includes("--export")){
  await mkdir(new URL("../../docs/", root), {recursive:true});
  await output("../../docs/holt.html");
}
