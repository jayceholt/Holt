import type { NodeId, TimestampMs } from "./primitives.js";

/** Supported worker execution engines hosted on nodes. */
export type WorkerEngine = "pi" | "codex" | "agy";

/** Operational availability state of a node. */
export type NodeStatus = "online" | "degraded" | "offline";

/** Descriptor capturing a registered worker node's capabilities and health. */
export interface NodeDescriptor {
  nodeId: NodeId;
  label: string;
  os: "windows" | "macos" | "linux";
  status: NodeStatus;
  engines: WorkerEngine[];
  tags: string[];
  lastHeartbeatAt: TimestampMs;
}

/** Registry interface for tracking worker nodes and selecting available ones. */
export interface NodeRegistry {
  register(node: NodeDescriptor): void;
  heartbeat(nodeId: NodeId, nowMs: TimestampMs): boolean;
  get(nodeId: NodeId): NodeDescriptor | undefined;
  listAvailable(engine?: WorkerEngine): NodeDescriptor[];
}
