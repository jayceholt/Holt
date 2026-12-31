import { realpathSync, statSync } from "node:fs";
import { ProbeStopFault, runProbe } from "./probe.js";
import type { ProcessTreePort } from "./process.js";
import { posix, win32 } from "node:path";

export type CliEngine = "codex" | "agy";
export interface CliExecutable { readonly file: string; readonly prefixArgs: readonly string[] }
export interface CliRuntimeConfig {
  readonly platform: NodeJS.Platform;
  readonly codex?: CliExecutable;
  readonly agy?: CliExecutable;
  readonly desktopInstallRoot?: string;
  readonly bufferDir?: string;
  readonly pathEntries: readonly string[];
}
export interface ExecutableProbePort {
  candidates(engine: CliEngine, config: CliRuntimeConfig): readonly CliExecutable[];
  probe(executable: CliExecutable, args: readonly string[], timeoutMs: number, tree?: ProcessTreePort):
    Promise<{ exitCode: number | null; stdout: string }>;
}

const binary = (file?: string) => file === undefined ? undefined : { file, prefixArgs: [] };
export function runtimeConfig(env = process.env): CliRuntimeConfig {
  return {
    platform: process.platform, bufferDir: env.HOLT_BUFFER_DIR,
    codex: binary(env.HOLT_CODEX_BIN ?? env.CODEX_CLI_PATH), agy: binary(env.HOLT_AGY_BIN),
    pathEntries: env.PATH?.split(process.platform === "win32" ? ";" : ":") ?? [],
  };
}

export function absolute(file: string, platform: NodeJS.Platform) {
  return !file.includes("\0") && (platform === "win32"
    ? /^[a-z]:[\\/]/i.test(file) && !/[:<>"|?*]/.test(file.slice(2)) : posix.isAbsolute(file));
}
export function safeBinary(exe: CliExecutable, platform: NodeJS.Platform) {
  return absolute(exe.file, platform) && !/\.(cmd|bat)[ .]*$/i.test(exe.file)
    && (exe.prefixArgs.length === 0 || validEntry(exe, platform));
}

// Only a canonical Node entry point may precede adapter-owned arguments.
function validEntry(exe: CliExecutable, platform: NodeJS.Platform) {
  const [entry] = exe.prefixArgs;
  if (!entry || exe.prefixArgs.length !== 1 || !absolute(entry, platform) ||
      !/\.[cm]?js$/i.test(entry) || entry.includes("..") || !/(^|[\\/])node(?:\.exe)?$/i.test(exe.file)) return false;
  try { return realpathSync(entry) === entry && statSync(entry).isFile(); }
  catch { return false; }
}

function entryIdentity(exe: CliExecutable) {
  return [exe.file, ...exe.prefixArgs].map(file => {
    const stat = statSync(file, { bigint: true });
    if (!stat.isFile()) throw new Error("Invalid CLI file");
    return [realpathSync(file), stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join("\0");
  }).join("\0");
}

export function bufferEnvironment(platform: NodeJS.Platform, cwd: string, dir: string) {
  const path = platform === "win32" ? win32 : posix;
  const outside = (a: string, b: string) => {
    const rel = path.relative(a, b);
    return path.isAbsolute(rel) || rel === ".." || rel.startsWith(".." + path.sep);
  };
  if (!absolute(cwd, platform) || !absolute(dir, platform) || !outside(cwd, dir) || !outside(dir, cwd))
    throw new Error("Independent absolute buffer directory required");
  return { TEMP: dir, TMP: dir, TMPDIR: dir };
}

export const nodeProbe: ExecutableProbePort = {
  candidates(engine, config) {
    const windows = config.platform === "win32";
    const path = windows ? win32 : posix;
    const files: string[] = [];
    const root = config.desktopInstallRoot;
    if (windows && engine === "codex" && root && absolute(root, config.platform)) {
      for (const sub of ["app", ""]) files.push(path.join(root, sub, "resources", "codex.exe"));
    }
    for (const dir of config.pathEntries) {
      if (absolute(dir, config.platform)) files.push(path.join(dir, engine + (windows ? ".exe" : "")));
    }
    return files.map(file => ({ file, prefixArgs: [] }));
  },
  probe: runProbe,
};

export async function resolveExecutable(engine: CliEngine, config: CliRuntimeConfig, port = nodeProbe,
  approve: (exe: CliExecutable) => boolean = () => true, tree?: ProcessTreePort) {
  const explicit = config[engine];
  for (const candidate of explicit ? [explicit] : port.candidates(engine, config)) {
    const exe = Object.freeze({ file: candidate.file, prefixArgs: Object.freeze([...candidate.prefixArgs]) });
    if (!safeBinary(exe, config.platform)) continue;
    let original: string;
    try { original = entryIdentity(exe); } catch { continue; }
    const verifyEntry = () => {
      if (entryIdentity(exe) !== original) throw new Error("CLI entry changed");
    };
    let approved = false;
    const probe = (args: readonly string[]) => {
      verifyEntry();
      if (approve(exe) !== true) {
        if (approved) throw new Error("CLI approval revoked");
        return { exitCode: null, stdout: "" };
      }
      approved = true;
      verifyEntry();
      return port.probe(exe, args, 3000, tree);
    };
    try {
      const version = await probe(["--version"]);
      if (version.exitCode !== 0 || !version.stdout.trim()) continue;
      const help = await probe(engine === "codex" ? ["exec", "--help"] : ["--help"]);
      const flags = engine === "codex" ? ["--json", "--sandbox", "resume"]
        : ["--input-format", "--output-format", "stream-json"];
      if (help.exitCode !== 0 || !flags.every(flag => help.stdout.includes(flag))) continue;
      if (engine === "codex") {
        const resume = await probe(["exec", "--json", "--sandbox", "read-only", "resume", "--help"]);
        if (resume.exitCode !== 0 || !resume.stdout.includes("resume")) continue;
      }
      verifyEntry();
      return { exe, verifyEntry, version: version.stdout.trim().split("\n")[0]! };
    } catch (error) {
      if (error instanceof ProbeStopFault) throw error;
      throw new Error(engine + " unavailable", { cause: error });
    }
  }
  throw new Error(engine + " unavailable");
}
