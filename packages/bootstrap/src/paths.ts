import path from "node:path";

/** Resolved file and directory paths under the Holt data root. */
export interface HoltDataPaths {
  rootDir: string;
  soulFile: string;
  userFile: string;
  dbFile: string;
  worktreesDir: string;
  spillDir: string;
  sessionsDir: string;
  tracesDir: string;
  artifactsDir: string;
  skillsDir: string;
  personalSkillsDir: string;
}

function nonEmpty(value: string | undefined): string | undefined {
  return value && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * Resolves the Holt data directory layout.
 * Precedence: explicit overrideRoot > HOLT_DATA_DIR > `<cwd>/data`.
 */
export function resolveDataPaths(overrideRoot?: string, overrideWorktreesRoot?: string): HoltDataPaths {
  const selectedRoot =
    nonEmpty(overrideRoot) ??
    nonEmpty(process.env.HOLT_DATA_DIR) ??
    path.resolve(process.cwd(), "data");
  const rootDir = path.resolve(selectedRoot);

  const worktrees = nonEmpty(overrideWorktreesRoot) ?? nonEmpty(process.env.HOLT_WORKTREES_DIR);
  return {
    worktreesDir: worktrees ? path.resolve(worktrees) : path.join(rootDir, "worktrees"),
    rootDir,
    soulFile: path.join(rootDir, "SOUL.md"),
    userFile: path.join(rootDir, "USER.md"),
    dbFile: path.join(rootDir, "holt.sqlite"),
    spillDir: path.join(rootDir, "spill"),
    sessionsDir: path.join(rootDir, "sessions"),
    tracesDir: path.join(rootDir, "traces"),
    artifactsDir: path.join(rootDir, "artifacts"),
    skillsDir: path.join(rootDir, "skills"),
    personalSkillsDir: path.join(rootDir, "skills", "personal"),
  };
}
