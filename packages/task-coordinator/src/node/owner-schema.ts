import { DatabaseSync } from "node:sqlite";
import { isAttemptIdHex, type AttemptId, type TimestampMs } from "@holt/contracts";

export type LocalOwnerState =
  | "starting"
  | "starting_stopping"
  | "live"
  | "stopping"
  | "stopped"
  | "archiving"
  | "archived";

export interface LocalAttemptOwner {
  readonly attemptId: AttemptId;
  readonly runEpoch: number;
  readonly state: LocalOwnerState;
  readonly repoRoot: string | null;
  readonly worktreePath: string;
  readonly ownerToken: string;
  readonly updatedAt: TimestampMs;
}

export const LOCAL_ATTEMPT_OWNERS_DDL = `
CREATE TABLE IF NOT EXISTS local_attempt_owners (
  attempt_id TEXT PRIMARY KEY NOT NULL
    CHECK(length(attempt_id) = 32 AND instr(attempt_id, char(0)) = 0 AND attempt_id NOT GLOB '*[^0-9a-f]*'),
  run_epoch INTEGER NOT NULL CHECK(run_epoch BETWEEN 1 AND 9007199254740991),
  state TEXT NOT NULL CHECK(state IN ('starting','starting_stopping','live','stopping','stopped','archiving','archived')),
  repo_root TEXT CHECK(repo_root IS NULL OR (length(trim(repo_root)) > 0 AND instr(repo_root, char(0)) = 0)),
  worktree_path TEXT NOT NULL UNIQUE CHECK(length(trim(worktree_path)) > 0 AND instr(worktree_path, char(0)) = 0),
  owner_token TEXT NOT NULL CHECK(length(trim(owner_token)) > 0 AND instr(owner_token, char(0)) = 0),
  updated_at INTEGER NOT NULL CHECK(updated_at BETWEEN 0 AND 9007199254740991),
  CHECK(state = 'stopped' OR repo_root IS NOT NULL)
) STRICT`;

export type AcquireStartResult =
  | { readonly kind: "acquired"; readonly ownerToken: string }
  | { readonly kind: "already_active"; readonly state: "starting" | "live"; readonly ownerToken: string }
  | { readonly kind: "rejected_stale"; readonly existingEpoch: number; readonly existingState: LocalOwnerState }
  | { readonly kind: "blocked_by_active_owner"; readonly existingEpoch: number; readonly existingState: LocalOwnerState };

type Request = Pick<LocalAttemptOwner, "attemptId" | "runEpoch" | "repoRoot" | "worktreePath"> & {
  readonly nowMs: TimestampMs;
};

type BoundRequest = Request & { readonly repoRoot: string };

function validateId(attemptId: AttemptId) {
  if (!isAttemptIdHex(attemptId)) throw new Error("Invalid attemptId");
}

function validateTime(attemptId: AttemptId, nowMs: TimestampMs) {
  validateId(attemptId);
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new Error("Invalid timestamp");
}

function validateEpoch(attemptId: AttemptId, runEpoch: number, nowMs: TimestampMs) {
  validateTime(attemptId, nowMs);
  if (!Number.isSafeInteger(runEpoch) || runEpoch < 1) throw new Error("Invalid run epoch");
}

function validateText(value: unknown) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
    throw new Error("Invalid local ownership request");
  }
}

function validate(input: Request, nullable = false) {
  validateEpoch(input.attemptId, input.runEpoch, input.nowMs);
  validateText(input.worktreePath);
  if (!nullable || input.repoRoot !== null) validateText(input.repoRoot);
}

function blocked(owner: Pick<LocalAttemptOwner, "runEpoch" | "state">) {
  return { kind: "blocked_by_active_owner", existingEpoch: owner.runEpoch, existingState: owner.state } as const;
}

const selectOwners = `SELECT attempt_id AS attemptId, run_epoch AS runEpoch, state,
  repo_root AS repoRoot, worktree_path AS worktreePath, owner_token AS ownerToken,
  updated_at AS updatedAt FROM local_attempt_owners`;

export class LocalAttemptOwnerStore {
  static open(dbPath: string) {
    const db = new DatabaseSync(dbPath);
    try {
      return new LocalAttemptOwnerStore(db);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  constructor(private readonly db: DatabaseSync) {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    db.exec(LOCAL_ATTEMPT_OWNERS_DDL);
  }

  close(): void {
    this.db.close();
  }

  private immediate<T>(body: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = body();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  get(attemptId: AttemptId): LocalAttemptOwner | undefined {
    validateId(attemptId);
    return this.db.prepare(selectOwners + " WHERE attempt_id = ?").get(attemptId) as unknown as LocalAttemptOwner | undefined;
  }

  listAll(): readonly LocalAttemptOwner[] {
    return this.db.prepare(selectOwners + " ORDER BY attempt_id").all() as unknown as LocalAttemptOwner[];
  }

  // Only called under the write lock after checking the previous epoch.
  private writeEpoch(input: Request, state: "starting" | "stopped", token: string) {
    this.db.prepare(`INSERT INTO local_attempt_owners
      (attempt_id, run_epoch, state, repo_root, worktree_path, owner_token, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(attempt_id) DO UPDATE SET
      run_epoch = excluded.run_epoch, state = excluded.state,
      repo_root = COALESCE(repo_root, excluded.repo_root), owner_token = excluded.owner_token,
      updated_at = max(updated_at, excluded.updated_at)`)
      .run(input.attemptId, input.runEpoch, state, input.repoRoot, input.worktreePath, token, input.nowMs);
  }

  private pathConflict(input: Request) {
    const row = this.db.prepare(selectOwners + " WHERE worktree_path = ? AND attempt_id <> ?")
      .get(input.worktreePath, input.attemptId) as unknown as LocalAttemptOwner | undefined;
    return row && blocked(row);
  }

  acquireForStart(input: BoundRequest & { readonly ownerToken: string }): AcquireStartResult {
    const { attemptId, runEpoch, ownerToken } = input;
    validate(input);
    validateText(ownerToken);
    return this.immediate<AcquireStartResult>(() => {
      const old = this.get(attemptId);
      if (old) {
        const sameWorktree = old.worktreePath === input.worktreePath;
        const repoMatches = old.repoRoot === input.repoRoot;
        if (old.runEpoch === runEpoch && repoMatches && sameWorktree &&
          (old.state === "starting" || old.state === "live")) {
          return { kind: "already_active", state: old.state, ownerToken: old.ownerToken };
        }
        if (old.runEpoch >= runEpoch) {
          return { kind: "rejected_stale", existingEpoch: old.runEpoch, existingState: old.state };
        }
        if (old.state !== "stopped" || !sameWorktree || (old.repoRoot !== null && !repoMatches)) return blocked(old);
      }
      const conflict = this.pathConflict(input);
      if (conflict) return conflict;
      this.writeEpoch(input, "starting", ownerToken);
      return { kind: "acquired", ownerToken };
    });
  }

  recordStopRequested(input: Request) {
    validate(input, true);
    return this.immediate(() => {
      const old = this.get(input.attemptId);
      if (!old || (old.runEpoch < input.runEpoch && old.state === "stopped")) {
        if (old && (old.worktreePath !== input.worktreePath ||
          (old.repoRoot !== null && input.repoRoot !== null && old.repoRoot !== input.repoRoot))) return blocked(old);
        const conflict = this.pathConflict(input);
        if (conflict) return conflict;
        this.writeEpoch(input, "stopped", "tombstone:" + input.runEpoch);
        return { kind: "tombstoned" } as const;
      }
      const existingState = old.state;
      if (old.runEpoch > input.runEpoch) return { kind: "ignored_stale", existingState } as const;
      if (old.runEpoch < input.runEpoch) return blocked(old);
      if (existingState === "stopped" || existingState === "archiving" || existingState === "archived") {
        return { kind: "already_stopped", existingState } as const;
      }
      const nextState = existingState === "starting" || existingState === "starting_stopping"
        ? "starting_stopping" : "stopping";
      this.db.prepare(`UPDATE local_attempt_owners SET state=?, updated_at=max(updated_at, ?)
        WHERE attempt_id=? AND run_epoch=?`).run(nextState, input.nowMs, input.attemptId, input.runEpoch);
      return { kind: "stopping", existingState } as const;
    });
  }

  isStartingOwner(attemptId: AttemptId, runEpoch: number, ownerToken: string): boolean {
    validateId(attemptId);
    if (!Number.isSafeInteger(runEpoch) || runEpoch < 1) throw new Error("Invalid run epoch");
    validateText(ownerToken);
    const row = this.get(attemptId);
    return row?.state === "starting" && row.runEpoch === runEpoch && row.ownerToken === ownerToken;
  }

  markLive(attemptId: AttemptId, runEpoch: number, ownerToken: string, nowMs: TimestampMs): boolean {
    validateEpoch(attemptId, runEpoch, nowMs);
    validateText(ownerToken);
    return this.db.prepare(`UPDATE local_attempt_owners SET state='live', updated_at=max(updated_at, ?)
      WHERE attempt_id=? AND run_epoch=? AND owner_token=? AND state='starting'`)
      .run(nowMs, attemptId, runEpoch, ownerToken).changes === 1;
  }

  markStopped(attemptId: AttemptId, runEpoch: number, nowMs: TimestampMs, ownerToken?: string): boolean {
    return this.transitionStopped(attemptId, runEpoch, nowMs, ownerToken, true);
  }

  private transitionStopped(attemptId: AttemptId, runEpoch: number, nowMs: TimestampMs,
    ownerToken: string | undefined, allowStarting: boolean): boolean {
    validateEpoch(attemptId, runEpoch, nowMs);
    if (ownerToken !== undefined) validateText(ownerToken);
    return this.db.prepare(`UPDATE local_attempt_owners SET state='stopped', updated_at=max(updated_at, ?)
      WHERE attempt_id=? AND run_epoch=? AND (state IN ('live','stopping') OR (? AND state IN ('starting','starting_stopping')))
      AND (? IS NULL OR owner_token=?)`)
      .run(nowMs, attemptId, runEpoch, Number(allowStarting), ownerToken ?? null, ownerToken ?? null).changes === 1;
  }

  confirmExternalStop(input: {
    attemptId: AttemptId; runEpoch: number; ownerToken?: string; allowStarting?: boolean; nowMs: TimestampMs;
  }): boolean {
    return this.immediate(() => {
      const { attemptId, runEpoch, nowMs, ownerToken, allowStarting } = input;
      if (allowStarting === true && ownerToken === undefined) throw new Error("allowStarting requires ownerToken");
      return this.transitionStopped(attemptId, runEpoch, nowMs, ownerToken, allowStarting === true);
    });
  }

  beginArchive(input: BoundRequest & { readonly archiveToken: string }):
    | { readonly kind: "reserved"; readonly archiveToken: string }
    | { readonly kind: "not_stopped"; readonly state?: LocalOwnerState }
    | { readonly kind: "identity_mismatch" } {
    validate(input);
    validateText(input.archiveToken);
    return this.immediate(() => {
      const old = this.get(input.attemptId);
      if (!old) return { kind: "not_stopped" } as const;
      if (old.state !== "stopped") return { kind: "not_stopped", state: old.state } as const;
      if (old.runEpoch !== input.runEpoch || old.repoRoot !== input.repoRoot || old.worktreePath !== input.worktreePath) {
        return { kind: "identity_mismatch" } as const;
      }
      this.db.prepare(`UPDATE local_attempt_owners SET state='archiving', owner_token=?, updated_at=max(updated_at, ?)
        WHERE attempt_id=? AND run_epoch=? AND state='stopped'`)
        .run(input.archiveToken, input.nowMs, input.attemptId, input.runEpoch);
      return { kind: "reserved", archiveToken: input.archiveToken } as const;
    });
  }

  finishArchive(attemptId: AttemptId, runEpoch: number, archiveToken: string, nowMs: TimestampMs): boolean {
    validateEpoch(attemptId, runEpoch, nowMs);
    validateText(archiveToken);
    return this.db.prepare(`UPDATE local_attempt_owners SET state='archived', updated_at=max(updated_at, ?)
      WHERE attempt_id=? AND run_epoch=? AND owner_token=? AND state='archiving'`)
      .run(nowMs, attemptId, runEpoch, archiveToken).changes === 1;
  }

  abortArchive(attemptId: AttemptId, runEpoch: number, archiveToken: string, nowMs: TimestampMs): boolean {
    validateEpoch(attemptId, runEpoch, nowMs);
    validateText(archiveToken);
    return this.db.prepare(`UPDATE local_attempt_owners SET state='stopped', updated_at=max(updated_at, ?)
      WHERE attempt_id=? AND run_epoch=? AND owner_token=? AND state='archiving'`)
      .run(nowMs, attemptId, runEpoch, archiveToken).changes === 1;
  }

  recoverInterruptedArchive(attemptId: AttemptId, runEpoch: number, archiveToken: string, nowMs: TimestampMs): boolean {
    return this.abortArchive(attemptId, runEpoch, archiveToken, nowMs);
  }

  markArchived(attemptId: AttemptId, nowMs: TimestampMs): boolean {
    validateTime(attemptId, nowMs);
    return this.db.prepare(`UPDATE local_attempt_owners SET state='archived', updated_at=max(updated_at, ?)
      WHERE attempt_id=? AND state IN ('stopped','archiving') AND repo_root IS NOT NULL`).run(nowMs, attemptId).changes === 1;
  }
}
