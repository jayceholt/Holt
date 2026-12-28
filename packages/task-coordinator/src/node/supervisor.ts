import * as path from "node:path";
import { randomBytes } from "node:crypto";
import {
  isAttemptIdHex, isGitOid, validateRunFence, type AttemptId, type AttemptRuntimePort, type AttemptStart,
  type AttemptWakeReason, type NodeId, type RunFence,
} from "@holt/contracts";
import type { CoordinatorClock } from "../ports.js";
import type { LocalAttemptOwnerStore } from "./owner-schema.js";
import { worktreeLocation, type GitWorktreeManager } from "./worktree.js";

export interface ManagedSessionHandle {
  wake(reason: AttemptWakeReason): Promise<"accepted" | "session_lost">;
  stop(): Promise<"stopped" | "unconfirmed">;
}

export interface SessionFactory {
  createSession(input: {
    readonly start: AttemptStart;
    readonly worktreeDir: string;
    readonly branch: string;
  }): Promise<ManagedSessionHandle>;
}

export class SupervisorError extends Error {
  constructor(readonly code: "node_mismatch" | "stale_epoch" | "active_owner_conflict" | "invalid_input",
    message: string) {
    super(message);
  }
}

interface Options {
  nodeId: NodeId;
  ownerStore: LocalAttemptOwnerStore;
  worktrees: GitWorktreeManager;
  resolveRepoRoot: (workspaceRef: string) => string;
  sessionFactory: SessionFactory;
  now?: CoordinatorClock;
}

interface Session {
  runEpoch: number;
  ownerToken: string;
  handle: ManagedSessionHandle;
  worktreeDir: string;
  branch: string;
}

export class NodeSupervisor implements AttemptRuntimePort {
  private readonly queues = new Map<AttemptId, Promise<void>>();
  private readonly sessions = new Map<AttemptId, Session>();
  private readonly now: CoordinatorClock;

  constructor(private readonly options: Options) {
    this.now = options.now ?? Date.now;
  }

  private serialize<T>(id: AttemptId, operation: () => Promise<T>): Promise<T> {
    const result = (this.queues.get(id) ?? Promise.resolve()).then(operation);
    const release = () => {
      if (this.queues.get(id) === tail) this.queues.delete(id);
    };
    const tail = result.then(release, release);
    this.queues.set(id, tail);
    return result;
  }

  private check(fence: RunFence) {
    if (!validateRunFence(fence).ok) throw new SupervisorError("invalid_input", "Invalid run fence");
    if (fence.nodeId !== this.options.nodeId) throw new SupervisorError("node_mismatch", "Wrong node");
  }

  async start(input: AttemptStart): Promise<void> {
    this.check(input.fence);
    if (!isGitOid(input.baseOid)) throw new SupervisorError("invalid_input", "Invalid base OID");
    const { attemptId, runEpoch } = input.fence;
    return this.serialize(attemptId, async () => {
      const { ownerStore, worktrees, resolveRepoRoot, sessionFactory } = this.options;
      const repoRoot = path.resolve(resolveRepoRoot(input.dispatch.workspaceRef));
      const worktreePath = worktreeLocation(worktrees.root, attemptId).directory;
      const ownerToken = randomBytes(16).toString("hex");
      const claim = ownerStore.acquireForStart({
        attemptId, runEpoch, ownerToken, repoRoot, worktreePath, nowMs: this.now(),
      });
      if (claim.kind === "rejected_stale") throw new SupervisorError("stale_epoch", "Stale start");
      if (claim.kind !== "acquired") {
        const active = this.sessions.get(attemptId);
        if (claim.kind === "already_active" && claim.state === "live" && active?.runEpoch === runEpoch
          && active.ownerToken === claim.ownerToken) return;
        throw new SupervisorError("active_owner_conflict", "Previous owner requires reconciliation");
      }

      let session: Session | undefined;
      try {
        const { directory: worktreeDir, branch } = await worktrees.ensureWorktree({
          repoRoot, attemptId, baseOid: input.baseOid,
        });
        if (!ownerStore.isStartingOwner(attemptId, runEpoch, ownerToken)) {
          throw new SupervisorError("stale_epoch", "Owner cancelled before session launch");
        }
        const handle = await sessionFactory.createSession({ start: input, worktreeDir, branch });
        session = { runEpoch, ownerToken, handle, worktreeDir, branch };
        if (!ownerStore.markLive(attemptId, runEpoch, ownerToken, this.now())) {
          throw new SupervisorError("stale_epoch", "Owner lost before live");
        }
        this.sessions.set(attemptId, session);
      } catch (error) {
        // A failed promotion can still leave a running process. Preserve its fence until exit.
        if (session && await session.handle.stop().catch(() => "unconfirmed") !== "stopped") {
          this.sessions.set(attemptId, session);
          ownerStore.recordStopRequested({ attemptId, runEpoch, repoRoot, worktreePath, nowMs: this.now() });
        } else {
          ownerStore.markStopped(attemptId, runEpoch, this.now(), ownerToken);
        }
        throw error;
      }
    });
  }

  async wake(fence: RunFence, reason: AttemptWakeReason): Promise<"accepted" | "session_lost"> {
    this.check(fence);
    const { attemptId, runEpoch } = fence;
    return this.serialize(attemptId, async () => {
      const active = this.sessions.get(attemptId);
      const owner = this.options.ownerStore.get(attemptId);
      if (active?.runEpoch !== runEpoch || owner?.state !== "live" || owner.runEpoch !== runEpoch
        || owner.ownerToken !== active.ownerToken) return "session_lost";
      const result = await active.handle.wake(reason);
      if (result === "session_lost") this.sessions.delete(attemptId);
      return result;
    });
  }

  async stop(fence: RunFence, workspaceRef?: string): Promise<"stopped" | "unconfirmed"> {
    this.check(fence);
    const { attemptId, runEpoch } = fence;
    return this.serialize(attemptId, async () => {
      const { ownerStore, resolveRepoRoot, worktrees } = this.options;
      const old = ownerStore.get(attemptId);
      if (old && old.runEpoch > runEpoch) return "stopped";
      const result = ownerStore.recordStopRequested({
        attemptId, runEpoch, nowMs: this.now(),
        repoRoot: old?.repoRoot ?? (workspaceRef ? path.resolve(resolveRepoRoot(workspaceRef)) : null),
        worktreePath: old?.worktreePath ?? worktreeLocation(worktrees.root, attemptId).directory,
      });
      if (result.kind === "blocked_by_active_owner") return "unconfirmed";
      if (result.kind !== "stopping") return "stopped";
      const active = this.sessions.get(attemptId);
      if (active?.runEpoch !== runEpoch || old?.runEpoch !== runEpoch || active.ownerToken !== old.ownerToken) {
        return "unconfirmed";
      }
      if (await active.handle.stop() !== "stopped") return "unconfirmed";
      this.sessions.delete(attemptId);
      ownerStore.markStopped(attemptId, runEpoch, this.now(), active.ownerToken);
      return "stopped";
    });
  }

  async confirmExternalStop(attemptId: AttemptId, runEpoch: number,
    options?: { readonly ownerToken?: string; readonly allowStarting?: boolean }): Promise<boolean> {
    if (!isAttemptIdHex(attemptId) || !Number.isSafeInteger(runEpoch) || runEpoch < 1) {
      throw new SupervisorError("invalid_input", "Invalid attempt or epoch");
    }
    return this.serialize(attemptId, async () => {
      if (this.sessions.get(attemptId)?.runEpoch === runEpoch) return false;
      return this.options.ownerStore.confirmExternalStop({
        attemptId, runEpoch, ownerToken: options?.ownerToken, allowStarting: options?.allowStarting, nowMs: this.now(),
      });
    });
  }

  async cleanupWorktree(attemptId: AttemptId, workspaceRef: string) {
    if (!isAttemptIdHex(attemptId)) throw new SupervisorError("invalid_input", "Invalid attemptId");
    return this.serialize(attemptId, async () => {
      const { ownerStore, worktrees, resolveRepoRoot } = this.options;
      const repoRoot = path.resolve(resolveRepoRoot(workspaceRef));
      const worktreePath = worktreeLocation(worktrees.root, attemptId).directory;
      const owner = ownerStore.get(attemptId);
      if (owner?.state === "archived") return { removed: false, reason: "missing" } as const;
      if (owner?.state !== "stopped") return { removed: false, reason: "not_stopped" } as const;
      const { runEpoch } = owner;
      const archiveToken = "archive:" + randomBytes(16).toString("hex");
      const res = ownerStore.beginArchive({ attemptId, runEpoch, repoRoot, worktreePath, archiveToken, nowMs: this.now() });
      if (res.kind === "identity_mismatch") {
        throw new SupervisorError("active_owner_conflict", "Worktree cleanup repository/path identity mismatch");
      }
      if (res.kind === "not_stopped") {
        return { removed: false, reason: res.state === "archived" ? "missing" : "not_stopped" } as const;
      }
      try {
        const result = await worktrees.safeCleanup({ attemptId, repoRoot, ownerState: "stopped" });
        if (result.removed) {
          if (!ownerStore.finishArchive(attemptId, runEpoch, archiveToken, this.now())) {
            throw new SupervisorError("active_owner_conflict", "Archive reservation lost before finalization");
          }
        } else {
          ownerStore.abortArchive(attemptId, runEpoch, archiveToken, this.now());
        }
        return result;
      } catch (error) {
        ownerStore.abortArchive(attemptId, runEpoch, archiveToken, this.now());
        throw error;
      }
    });
  }
}
