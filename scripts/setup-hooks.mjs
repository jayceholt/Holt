import { execFileSync } from "node:child_process";
import { chmodSync, readFileSync } from "node:fs";

const hooks = [".githooks/pre-commit", ".githooks/pre-push"];
for (const hook of hooks) {
  if (readFileSync(hook, "utf8").includes("\r\n")) {
    throw new Error(`${hook} contains CRLF. Convert it to LF before installing.`);
  }
}
if (process.platform !== "win32") {
  for (const hook of hooks) chmodSync(hook, 0o755);
}
execFileSync("git", ["config", "core.hooksPath", ".githooks"], { shell: false });
console.log("Installed pre-commit and pre-push with LF endings (core.hooksPath=.githooks).");
