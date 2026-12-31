import type { LocalAttemptOwner, LocalAttemptOwnerStore, NodeSupervisor } from "@holt/task-coordinator";
import { WorkerReceiptConflictError, type SqliteWorkerRunStore } from "@holt/state-store";
import type { RunFence } from "@holt/contracts";
import type { ApprovalRecovery } from "@holt/approval-gate";
import type { CoordinatorLifecycle } from "@holt/task-coordinator";
import type { MailboxRelay } from "./relay.js";
import type { ReportPump } from "./report-pump.js";

export interface RunObservation {
  fence: RunFence;
  process: "live" | "gone" | "unknown";
  state: "active" | "approval_park" | "terminal" | "session_lost";
}
export interface RuntimePorts {
  verifySchema(version: 7): void;
  acquireOwnership(): Promise<boolean>;
  pauseSchedulingAndTools(): Promise<void>;
  reconcileOwnersAndRuns(): Promise<readonly RunObservation[]>;
  relay: Pick<MailboxRelay, "recoverReceived" | "alarm">;
  approval: Pick<ApprovalRecovery, "recoverOnStartup">;
  lifecycle: Pick<CoordinatorLifecycle, "markLost" | "confirmStopped" | "repairQueuesAndClaims" |
    "sweepTimeouts" | "replayOutboundMailbox">;
  reports: Pick<ReportPump, "start">;
  startSchedulingHeartbeatsAndDeadlines(): Promise<void>;
  shutdown(): Promise<void>;
}

export async function startMailboxRuntime(p: RuntimePorts) {
  try {
    p.verifySchema(7);
    if (await p.acquireOwnership() !== true) throw new Error("Coordinator ownership unavailable");
    await p.pauseSchedulingAndTools();
    const runs = await p.reconcileOwnersAndRuns();
    await p.relay.recoverReceived();
    const lost = (task: string, attempt: string) => {
      const matches = runs.filter(r => r.fence.attemptId === attempt && r.fence.taskId === task);
      return matches.length > 0 && matches.every(r => r.process === "gone");
    };
    const recover = async (stage: "started" | "remaining") => {
      const result = await p.approval.recoverOnStartup(stage, lost);
      if (!result.ownershipVerified) throw new Error("Coordinator ownership lost");
    };
    await recover("started");
    const lifecycle = p.lifecycle;
    const protectedRuns: RunFence[] = [];
    for (const { fence, state, process } of runs) {
      if (process !== "gone") protectedRuns.push(fence);
      if (!lost(fence.taskId, fence.attemptId)) continue;
      // Settlement may have transitioned an observed active run to terminal.
      // Both operations compare the generation and slot phase in SQLite.
      try {
        if (state === "active" || state === "session_lost") lifecycle.markLost(fence);
      } catch (error) {
        if (!(error instanceof WorkerReceiptConflictError)) throw error;
        p.relay.alarm(error, error.message);
        protectedRuns.push(fence);
        continue;
      }
      lifecycle.confirmStopped(fence);
    }
    lifecycle.sweepTimeouts();
    lifecycle.repairQueuesAndClaims();
    await recover("remaining");
    await lifecycle.replayOutboundMailbox(protectedRuns);
    await p.startSchedulingHeartbeatsAndDeadlines();
    const reports = p.reports.start();
    let stopping: Promise<void> | undefined;
    return { stop: () => stopping ??= reports.stop().finally(() => p.shutdown()) };
  } catch (error) {
    await p.shutdown();
    throw error;
  }
}

// The host must prove process-tree absence for this exact owner token. A
// missing process handle (or a stale owner file) is not sufficient evidence.
export async function reconcileNode(input: {
  nodeId: string;
  owners: Pick<LocalAttemptOwnerStore, "get" | "listAll">;
  runs: Pick<SqliteWorkerRunStore, "listOccupiedRuns">;
  supervisor: Pick<NodeSupervisor, "confirmExternalStop">;
  inspect(owner: LocalAttemptOwner): Promise<RunObservation["process"]>;
}): Promise<RunObservation[]> {
  const { owners, runs, nodeId, supervisor } = input;
  const occupied = runs.listOccupiedRuns(nodeId);
  const observations: RunObservation[] = [];
  for (const owner of owners.listAll()) {
    if (["archived", "archiving", "stopped"].includes(owner.state)) continue;
    if (!occupied.some(({ fence }) => fence.attemptId === owner.attemptId && fence.runEpoch === owner.runEpoch))
      throw new Error("Unreconciled node owner");
  }
  for (const { fence, reason } of occupied) {
    const owner = owners.get(fence.attemptId);
    const state = reason === "approval_park" ? reason :
      reason === "terminal" || reason === "cancelled" || reason === "superseded" ? "terminal" :
      reason === null ? "active" : "session_lost";
    let process: RunObservation["process"] = "unknown";
    if (owner?.runEpoch === fence.runEpoch) {
      if (owner.state === "stopped") process = "gone";
      else {
        process = await input.inspect(owner);
        if (process === "gone" && !(await supervisor.confirmExternalStop(fence.attemptId, fence.runEpoch,
          { ownerToken: owner.ownerToken, allowStarting: owner.state === "starting" || owner.state === "starting_stopping" }))) process = "unknown";
      }
    }
    observations.push({ fence, process, state });
  }
  return observations;
}
