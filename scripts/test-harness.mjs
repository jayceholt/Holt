import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join, sep } from "node:path";

const files = [];
for (const dir of ["scripts", "docs/architecture"]) {
  if (!existsSync(dir)) continue;
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".test.mjs"))
      files.push(join(entry.parentPath, entry.name).split(sep).join("/"));
  }
}
if (!files.length) {
  console.error("No harness tests found");
  process.exit(1);
}
files.sort();
const result = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit", shell: false });
process.exitCode = result.status ?? 1;
