import type {
  ChannelKind,
  NodeId,
  SessionId,
  TaskId,
  TimestampMs,
} from "./primitives.js";
import type { InboundEnvelope } from "./channel.js";
import type { WorkerEngine } from "./node.js";
import { isValidSegmentId } from "./primitives.js";
import { validateRouteEntry } from "./validators.js";

/** Target runtime kind for a bound route entry. */
export type RouteTargetKind = "router_session" | "worker_task";

/** Persistence lifetime semantics of a route table binding. */
export type RouteBindingType =
  | "permanent_session"
  | "permanent_thread"
  | "sticky_dm";

/** Anchor dimension encoded in a composite route key. */
export type RouteAnchorKind = "client_session" | "thread" | "reply" | "dm";

/** Routing resolution path taken by the router. */
export type RouteMode = "fast_table" | "llm_slow";

/** Action selected after route resolution. */
export type RouteAction =
  | "new_session"
  | "resume_session"
  | "steer_worker"
  | "quick_chat";

/** Persistent mapping from a channel anchor key to a session/task target. */
export interface RouteEntry {
  routeKey: string;
  bindingType: RouteBindingType;
  channel: ChannelKind;
  sessionId: SessionId;
  targetKind: RouteTargetKind;
  nodeId: NodeId;
  engine: WorkerEngine;
  activeTaskId?: TaskId;
  stickyUntil?: TimestampMs;
  updatedAt: TimestampMs;
}

/** Result produced by fast-path or slow-path routing. */
export interface RouteDecision {
  mode: RouteMode;
  action: RouteAction;
  sessionId?: SessionId;
  targetNodeId: NodeId;
  engine: WorkerEngine;
  activeTaskId?: TaskId;
  matchedRouteKey?: string;
  reason: string;
}

/** Storage contract for reading and maintaining deterministic route bindings. */
export interface RouteTableStore {
  getByKey(routeKey: string): RouteEntry | undefined;
  upsert(entry: RouteEntry): void;
  deleteByKey(routeKey: string): boolean;
  listBySession(sessionId: SessionId): RouteEntry[];
  /** Search across channels, excluding expired rows before selecting a match. */
  findByActiveTaskId?(taskId: TaskId, nowMs: TimestampMs): RouteEntry | undefined;
  pruneExpired(nowMs: TimestampMs): number;
}

function hasNonEmptyText(value: string | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Builds a deterministic, channel-scoped route key for a given anchor kind and raw ID.
 */
export function buildRouteKey(
  channel: ChannelKind,
  anchorKind: RouteAnchorKind,
  rawId: string,
): string {
  if (!hasNonEmptyText(rawId)) {
    throw new Error("Route key rawId must be a non-empty string");
  }
  return `${channel}:${anchorKind}:${rawId}`;
}

function isEntryActive(entry: RouteEntry, nowMs: TimestampMs): boolean {
  return validateRouteEntry(entry).ok &&
    (entry.bindingType !== "sticky_dm" ||
      (entry.stickyUntil !== undefined && nowMs <= entry.stickyUntil));
}

function decisionFromEntry(entry: RouteEntry, reason: string): RouteDecision {
  if (entry.targetKind === "worker_task" && entry.activeTaskId) {
    return {
      mode: "fast_table",
      action: "steer_worker",
      sessionId: entry.sessionId,
      targetNodeId: entry.nodeId,
      engine: entry.engine,
      activeTaskId: entry.activeTaskId,
      matchedRouteKey: entry.routeKey,
      reason,
    };
  }
  return {
    mode: "fast_table",
    action: "resume_session",
    sessionId: entry.sessionId,
    targetNodeId: entry.nodeId,
    engine: entry.engine,
    matchedRouteKey: entry.routeKey,
    reason,
  };
}

function lookupActiveAnchor(
  channel: ChannelKind,
  kind: RouteAnchorKind,
  rawId: string | undefined,
  store: RouteTableStore,
  nowMs: TimestampMs,
): RouteEntry | undefined {
  if (!hasNonEmptyText(rawId)) {
    return undefined;
  }
  const key = buildRouteKey(channel, kind, rawId);
  const entry = store.getByKey(key);
  if (!entry || entry.routeKey !== key || !isEntryActive(entry, nowMs)) {
    return undefined;
  }
  return entry;
}

/**
 * Pure deterministic fast-path router. Evaluates explicit commands, explicit task
 * targets, and ordered channel anchors without mutating the route store.
 * Returns `null` when slow-path LLM routing is required.
 * @deprecated V2 card routing uses CardRouteResolver (DefaultCardRouteResolver).
 */
export function resolveFastPathRoute(
  envelope: InboundEnvelope,
  store: RouteTableStore,
  nowMs: TimestampMs,
  defaultNodeId: NodeId = "local",
  defaultEngine: WorkerEngine = "pi",
): RouteDecision | null {
  const { anchor, channel, conversationKey } = envelope;
  if (anchor.explicitBroadcast !== undefined) return null;
  if (!Number.isFinite(nowMs) || nowMs < 0) {
    throw new RangeError("nowMs must be a finite non-negative timestamp");
  }

  // 1. Explicit /new always starts a fresh session regardless of existing bindings.
  if (anchor.explicitCommand === "new") {
    return {
      mode: "fast_table",
      action: "new_session",
      targetNodeId: defaultNodeId,
      engine: anchor.explicitEngine ?? defaultEngine,
      reason: "Explicit /new command starts a fresh session",
    };
  }

  // 2. Explicit task reference across active candidate bindings or explicit steer.
  if (anchor.explicitTaskId !== undefined) {
    const explicitTaskId = anchor.explicitTaskId;
    if (!isValidSegmentId(explicitTaskId)) return null;
    const candidates: RouteEntry[] = [];

    const anchorPairs: Array<[RouteAnchorKind, string | undefined]> = [
      ["client_session", anchor.clientSessionId],
      ["thread", anchor.feishuThreadId],
      ["reply", anchor.replyToMessageId],
      ["dm", conversationKey],
    ];
    for (const [kind, rawId] of anchorPairs) {
      const candidate = lookupActiveAnchor(channel, kind, rawId, store, nowMs);
      if (candidate) {
        candidates.push(candidate);
      }
    }

    if (hasNonEmptyText(anchor.clientSessionId)) {
      for (const sessionEntry of store.listBySession(anchor.clientSessionId)) {
        if (isEntryActive(sessionEntry, nowMs)) {
          candidates.push(sessionEntry);
        }
      }
    }

    if (store.findByActiveTaskId) {
      const directTaskEntry = store.findByActiveTaskId(explicitTaskId, nowMs);
      if (directTaskEntry && isEntryActive(directTaskEntry, nowMs)) {
        candidates.push(directTaskEntry);
      }
    }

    const matchedEntry = candidates.find(
      (entry) => entry.activeTaskId === explicitTaskId,
    );

    if (anchor.explicitCommand === "steer") {
      return {
        mode: "fast_table",
        action: "steer_worker",
        ...(matchedEntry
          ? {
              sessionId: matchedEntry.sessionId,
              matchedRouteKey: matchedEntry.routeKey,
            }
          : hasNonEmptyText(anchor.clientSessionId)
            ? { sessionId: anchor.clientSessionId }
            : {}),
        targetNodeId: matchedEntry?.nodeId ?? defaultNodeId,
        engine: matchedEntry?.engine ?? anchor.explicitEngine ?? defaultEngine,
        activeTaskId: explicitTaskId,
        reason: `Explicit steer command for task ${explicitTaskId}`,
      };
    }

    // A task reference cannot fall through to an unrelated thread or sticky DM.
    if (!matchedEntry) return null;
    return decisionFromEntry(
      matchedEntry,
      `Matched explicit task ${explicitTaskId}`,
    );
  }

  // 3-6. Strict anchor precedence: client_session > thread > reply > dm.
  const orderedAnchors: Array<[RouteAnchorKind, string | undefined, string]> = [
    [
      "client_session",
      anchor.clientSessionId,
      "Matched client_session anchor",
    ],
    ["thread", anchor.feishuThreadId, "Matched thread anchor"],
    ["reply", anchor.replyToMessageId, "Matched reply anchor"],
    ["dm", conversationKey, "Matched sticky DM anchor"],
  ];

  for (const [kind, rawId, reason] of orderedAnchors) {
    const entry = lookupActiveAnchor(channel, kind, rawId, store, nowMs);
    if (entry) {
      return decisionFromEntry(entry, reason);
    }
  }

  // 7. No fast-path match.
  return null;
}
