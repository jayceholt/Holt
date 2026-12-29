import type { IncomingMessage } from "node:http";
import type { ArtifactUri, ReceiptReadyEvent, RunFence, WorkerReceiptEnvelope } from "@holt/contracts";
import type { SqliteWorkerReceiptStore, SettleReceiptInput } from "@holt/state-store";

export type ReceiptStore = Pick<SqliteWorkerReceiptStore, "persistReceipt" | "readReceipt" | "settleReceipt" |
  "scanReceipts" | "claimReportGeneration" | "releaseReportLease" | "saveReport" | "ackReceipt">;
export type Settlement = Pick<SettleReceiptInput, "attempts" | "cardInbox">;
export type ArtifactStatus = "verified" | "invalid" | "unavailable";
export type Verification = { kind: "invalid"; code: string } | { kind: "unavailable" } |
  { kind: "verified"; recheck(): ArtifactStatus; read(index: number): Uint8Array };
export interface ArtifactOwnershipPort {
  verify(input: { fence: RunFence; refs: readonly ArtifactUri[] }): Promise<Verification>;
}
export interface RelayPorts {
  store: ReceiptStore;
  artifacts: ArtifactOwnershipPort;
  now(): number;
  alarm(error: unknown, eventId?: string): void;
}
export interface IntakePorts extends RelayPorts, Settlement {
  // Bound to a trusted gateway channel, never supplied by an HTTP client.
  authorize(envelope: WorkerReceiptEnvelope): boolean;
}
export interface Principal { sessionId: string; actorId: string }
export type Authenticate = (request: IncomingMessage) => Promise<Principal | undefined>;
export type Deliver = (event: ReceiptReadyEvent) => void | Promise<void>;
