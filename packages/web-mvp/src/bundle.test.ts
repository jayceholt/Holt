import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Script } from "node:vm";

test("published HTML authorizes the exact script bytes and bundles every runtime dependency", async () => {
  await import(new URL("../build.mjs", import.meta.url).href);
  const html = await readFile(new URL("./index.html", import.meta.url), "utf8");
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
  assert.equal(scripts.length, 1);
  const script = scripts[0]![1]!;
  assert.doesNotMatch(script, /\r/);
  const hash = createHash("sha256").update(script).digest("base64");
  const policy = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/i)?.[1];
  assert.equal(policy?.match(/script-src [^;]+/)?.[0], "script-src 'sha256-" + hash + "'");
  new Script(script);
  assert.doesNotMatch(script, /\bnode:|\bimport\s*[({"']|\bprocess\.|\bBuffer\./);
  const modules = new Set([...script.matchAll(/"([^"]+)": function\(require, module, exports\)/g)].map(m => m[1]));
  assert.ok(modules.has("./main.js"));
  for (const [, id] of script.matchAll(/\brequire\("([^"]+)"\)/g)) {
    assert.ok(modules.has(id), "Missing module " + id);
  }
});
