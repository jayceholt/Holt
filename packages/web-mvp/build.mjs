import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import ts from "typescript";

const dist = new URL("./dist/", import.meta.url);
const modules = new Map();

async function collect(id) {
  const primitives = id === "@holt/contracts";
  if (!primitives && (!/^\.\/[\w.-]+\.js$/.test(id) || id.endsWith(".test.js"))) {
    throw new Error(`Unsupported web module: ${id}`);
  }
  if (modules.has(id)) return;

  // Only the browser-safe URI helpers are needed from the contracts package.
  const source = await readFile(new URL(primitives ? "../../contracts/dist/primitives.js" : id, dist), "utf8");
  const file = ts.createSourceFile(id, source, ts.ScriptTarget.ES2022);
  const dependencies = new Set();
  function visit(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      dependencies.add(node.moduleSpecifier.text);
    }
    if (ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
         (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      const specifier = node.arguments[0];
      if (!specifier || !ts.isStringLiteral(specifier)) {
        throw new Error(`Expected a literal module path in ${id}`);
      }
      dependencies.add(specifier.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);

  const { outputText } = ts.transpileModule(source, {
    fileName: id,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  modules.set(id, `${JSON.stringify(id)}: function(require, module, exports) {\n${outputText}\n}`);
  for (const dependency of dependencies) await collect(dependency);
}

await collect("./main.js");
// Hash the exact text the HTML parser sees, including normalized line endings.
const script = `(() => {
  const factories = {
${[...modules.values()].join(",\n")}
  };
  const cache = new Map();
  function load(id) {
    if (cache.has(id)) return cache.get(id).exports;
    const module = { exports: {} };
    cache.set(id, module);
    factories[id](load, module, module.exports);
    return module.exports;
  }
  load("./main.js");
})();`.replace(/<\/script/gi, match => "<\\/" + match.slice(2)).replace(/\r\n?/g, "\n");

new Function(script);
const digest = createHash("sha256").update(script).digest("base64");
const template = await readFile(new URL("./index.html", import.meta.url), "utf8");
const styles = await readFile(new URL("./style.css", import.meta.url), "utf8");
const html = template
  .replace("__DIGEST__", digest)
  .replace("/* STYLES */", () => styles)
  .replace("/* SCRIPT */", () => script)
  .replace(/\r\n?/g, "\n");

await writeFile(new URL("index.html", dist), html);
if (process.argv.includes("--export")) {
  const docs = new URL("../../docs/", import.meta.url);
  await mkdir(docs, { recursive: true });
  await writeFile(new URL("holt-mvp.html", docs), html);
}
