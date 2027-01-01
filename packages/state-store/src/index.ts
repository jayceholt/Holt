export { SqliteRouteTableStore } from "./route-table-store.js";
export { SqliteTaskLedgerStore } from "./task-ledger-store.js";
export { SqliteMailboxStore } from "./mailbox-store.js";
export { sqliteText } from "./sqlite.js";
export { SqliteIngressInboxStore, foregroundSourceSql } from "./ingress-inbox-store.js";
export { HoltStateStore } from "./state-store.js";
export { SqliteTaskCardStore, type CreateInitialAttemptInput, type SwitchAttemptInput } from "./task-card-store.js";
export { inImmediateTx, registerDbOwner, getDbOwner, markExternalPort } from "./transaction.js";
export { type FencedClaimResult, SqliteWorkerCheckpointStore, SqliteCardInboxStore, decodeCardInboxRow } from "./card-inbox-store.js";
export {
  SqliteIngressCardHandoff, CardHandoffError, type CardHandoffErrorCode,
  type HandoffFaultStage, type SqliteIngressCardHandoffOptions,
} from "./ingress-card-handoff.js";
export * from "./card-routing-store.js";
export * from "./card-routing-tx-bridge.js";
export { SqliteCoordinatorStore, immediate } from "./coordinator-store.js";
export * from "./attempt-store.js";
export * from "./scheduling-store.js";
export { SqliteApprovalStore } from "./approval-store.js";
export { ApprovalExecutionStorageError, DEFAULT_HOT_GRACE_MS, SqliteApprovalExecutionStore } from "./approval-execution.js";
export * from "./worker-run-store.js";
export * from "./worker-receipt-store.js";
export * from "./coordinator-lock.js";
export * from "./control-result-store.js";
export * from "./control-command-store.js";
export * from "./stream-clock.js";

import { computeCommandRequestHash as coordinatorHash } from "./attempt-store.js";
import { computeCommandRequestHash as controlHash } from "./control-command-store.js";

// Preserve the coordinator API and its existing persisted hash format.
export function computeCommandRequestHash(
  request: Parameters<typeof coordinatorHash>[0] | Parameters<typeof controlHash>[0],
): string {
  return "canonicalPath" in request ? controlHash(request) : coordinatorHash(request);
}
export * from "./ingress-completion-store.js";
export * from "./feishu-bindings.js";
export * from "./feishu-bot-store.js";
