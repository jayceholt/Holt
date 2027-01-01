import type { EventDispatcher } from "./event-dispatcher.js";
import type { SseOptions } from "./sse-writer.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { HoltStateStore } from "@holt/state-store";
import type { ApprovalResolutionV1, ArchiveCardRequest, CardView, DecideApprovalRequest,
  NewAttemptRequest, ReassignCardRequest, StopCardRequest, WorkspaceSnapshot } from "@holt/contracts";

export interface Principal {
  actorId: string;
  principalId: string;
  scopes: readonly string[];
}
export type AuthPort = (authorization?: string) => Principal | undefined | Promise<Principal | undefined>;
export interface CommandContext {
  store: HoltStateStore;
  principal: Principal;
  id: string;
  now: number;
}
type Command<T> = (ctx: CommandContext, request: T) => CardView;
/** All command callbacks must synchronously use the supplied transaction, without committing it. */
export interface ControlPlaneDomainPorts {
  /** Both the domain and dispatcher must allow access when configured. */
  canCreateCard?(principal: Principal, scope: import("@holt/contracts").RoutingScope): boolean;
  canAccessCard?(principal: Principal, cardId: string): boolean;
  isArchived?(cardId: string): boolean;
  stopRequested?(attemptId: string): boolean;
  /** Persist intent only. Execution receipts own terminal transitions. */
  stop?: Command<StopCardRequest>;
  archive?: Command<ArchiveCardRequest>;
  newAttempt?: Command<NewAttemptRequest>;
  reassign?: Command<ReassignCardRequest>;
  decide?(ctx: CommandContext, request: DecideApprovalRequest & { decidedBy: string; decidedAt: number }): ApprovalResolutionV1;
}
export interface TriggerAccess {
  readonly spaceId: string;
  authorize(actor: Principal, operation: "read" | "write", gateId?: string): boolean;
  hasGate(gateId: string): boolean;
  /** Inspection writes and replays are denied when this callback is absent. */
  canCreateInspectionCard?(actor: Principal): boolean;
}

export interface ControlPlaneOptions {
  triggerAccess?: TriggerAccess;
  /** Clock for trigger scheduling and trigger timestamps only. */
  now?: () => number;
  requireApprovalGate?: boolean;
  approvalGate?: import("@holt/approval-gate").ApprovalGateManager;
  store: HoltStateStore;
  auth: AuthPort;
  dispatcher?: EventDispatcher;
  sse?: SseOptions;
  host?: string;
  port?: number;
  allowedHosts?: readonly string[];
  allowedOrigins?: readonly string[];
  domain?: ControlPlaneDomainPorts;
  scheduleDrain?(): void | Promise<void>;
  snapshot?(principal: Principal): Pick<WorkspaceSnapshot, "cursor" | "drafts">;
  events?(req: IncomingMessage, res: ServerResponse, principal: Principal, lastEventId?: string): void | Promise<void>;
}
