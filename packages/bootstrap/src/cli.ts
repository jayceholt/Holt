import { initDataDir } from "./init-data.js";

function parseDataDirArg(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg === "--data-dir") {
      const value = argv[i + 1];
      if (!value?.trim() || value.trimStart().startsWith("--")) {
        throw new Error("Missing value for --data-dir");
      }
      return value;
    }
    if (arg.startsWith("--data-dir=")) {
      const value = arg.slice("--data-dir=".length);
      if (value.trim().length === 0) {
        throw new Error("Missing value for --data-dir=");
      }
      return value;
    }
  }
  return undefined;
}

const overrideDir = parseDataDirArg(process.argv.slice(2));
const result = initDataDir(overrideDir);
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
