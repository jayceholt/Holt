import { existsSync } from "node:fs";
import { buildContext, ToolError, applyIgnoreRatchet, formatFindings } from "./lint/shared.mjs";
import { run } from "./lint/rules-core.mjs";

try {
  const args = process.argv.slice(2);
  let mode, root, base, head, json = false, required = false;
  const value = () => args.length && !args[0].startsWith("-") ? args.shift() : undefined;
  while (args.length) {
    const arg = args.shift();
    if (arg === "--json") json = true;
    else if (arg === "--require-gates") required = true;
    else if (arg === "--head") {
      head = value();
      if (!head) throw new ToolError("Missing head");
    } else if (arg === "--root") {
      root = value();
      if (!root) throw new ToolError("Missing root");
    } else if (!mode && ["--all","--staged","--diff"].includes(arg)) {
      mode = arg.slice(2);
      if (mode === "diff") base = value();
    } else throw new ToolError("Unexpected argument " + arg);
  }
  if (!mode) throw new ToolError("Specify --all, --staged or --diff");
  if (head && mode !== "diff") throw new ToolError("--head requires --diff");
  const ctx = buildContext({ root, mode, base, head });
  const findings = await run(ctx);
  const gates = new URL("./lint/rules-gates.mjs", import.meta.url);
  if (existsSync(gates)) findings.push(...await (await import(gates)).run(ctx));
  else if (required) throw new ToolError("Missing rules-gates.mjs");
  const result = applyIgnoreRatchet(ctx, findings);
  const output = formatFindings(result, json);
  if (output) console.log(output);
  process.exitCode = result.some(f => f.level === "error") ? 1 : 0;
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
