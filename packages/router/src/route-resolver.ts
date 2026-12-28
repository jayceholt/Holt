import { types } from "node:util";
import {
  buildRouteKey, isExplicitBroadcastAnchor, isValidSegmentId, resolveFastPathRoute, validateRouteEntry,
  type InboundEnvelope, type NodeId, type RouteEntry, type RouteTableStore, type SessionId,
  type TaskId, type TaskLedgerStore, type TaskRecord, type WorkerEngine,
} from "@holt/contracts";
import { isNonEmptyText, isPlainRecord, readOwnDataProperty } from "@holt/ingress-adapter";
import { RouterDispatchError } from "./errors.js";
import type {
  RouterCardCatalogPort, ActiveTask, ExplicitTaskUnavailable, NeedsLlmOutcome, PromptRouteOutcome, PromptRouteResolver,
  RouteDiagnosticEvent, RouteDiagnosticHandler, RouterClock, SessionBinding,
} from "./ports.js";

export interface RouteResolverOptions {
  readonly routeTable: RouteTableStore;
  readonly taskLedger: TaskLedgerStore;
  readonly cardCatalog?: RouterCardCatalogPort;
  readonly now?: RouterClock;
  readonly defaultNodeId?: NodeId;
  readonly defaultEngine?: WorkerEngine;
  readonly onDiagnostic?: RouteDiagnosticHandler;
}

const OPTION_KEYS = new Set<PropertyKey>(["cardCatalog", "routeTable", "taskLedger", "now", "defaultNodeId", "defaultEngine", "onDiagnostic"]);
const BINDING_KEYS = new Set<PropertyKey>(["routeKey", "channel", "bindingType", "sessionId", "nodeId", "engine", "stickyUntil"]);
const STATUSES = ["queued", "running", "waiting_approval"] as const;
const SNAPSHOT_KEYS = ["routeKey", "bindingType", "sessionId", "targetKind", "activeTaskId", "updatedAt", "stickyUntil", "channel", "nodeId", "engine"] as const;
const EMPTY_TASKS = Object.freeze([]);
type Field = Extract<RouteDiagnosticEvent, { type: "route_ledger_mismatch" }>["fields"][number];
type ResumeReason = Extract<NeedsLlmOutcome, { mode: "resume_session" }>["reason"];

function nullOptions(options: { cause?: unknown }) {
  return Object.assign(Object.create(null), options);
}
function invalid(message: string): never {
  throw new RouterDispatchError("INVALID_CONFIG", message, nullOptions({}));
}
function isActiveTask(task: TaskRecord): task is ActiveTask;
function isActiveTask(task: Pick<TaskRecord, "status">): boolean;
function isActiveTask(task: Pick<TaskRecord, "status">) {
  return task.status === "queued" || task.status === "running" || task.status === "waiting_approval";
}
function isRouteEntryLive(entry: RouteEntry, at: number) {
  return validateRouteEntry(entry).ok && (entry.stickyUntil === undefined || entry.stickyUntil >= at);
}

function readOwnRecord(value: unknown, allowed: Set<PropertyKey>, message: string): Record<string, unknown> {
  if (types.isProxy(value) || !isPlainRecord(value)) invalid(message);
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowed.has(key)) invalid(message);
    const field = readOwnDataProperty(value, key);
    if (!field.present || field.accessor) invalid(message);
    out[key] = field.value;
  }
  return out;
}

function hasDataMethod(target: unknown, method: string, optional = false): boolean {
  if (!target || typeof target !== "object" || Array.isArray(target) || types.isProxy(target)) return false;
  let current: object | null = target;
  while (current !== null) {
    if (types.isProxy(current)) return false;
    const field = readOwnDataProperty(current, method);
    if (field.present) {
      if (field.accessor) return false;
      if (field.value === undefined && optional) return true;
      return typeof field.value === "function" && !types.isProxy(field.value);
    }
    current = Object.getPrototypeOf(current);
  }
  return optional;
}

/** @deprecated V2 card routing uses CardRouteResolver (DefaultCardRouteResolver). */
export class RouteResolver implements PromptRouteResolver {
  private readonly routeTable: RouteTableStore;
  private readonly taskLedger: TaskLedgerStore;
  private readonly cardCatalog: RouterCardCatalogPort | undefined;
  private readonly now: RouterClock;
  private readonly defaultNodeId: NodeId;
  private readonly defaultEngine: WorkerEngine;
  private readonly onDiagnostic: RouteDiagnosticHandler | undefined;

  constructor(options: RouteResolverOptions) {
    try {
      const o = readOwnRecord(options, OPTION_KEYS, "Invalid resolver options");
      const routeTable = o.routeTable as RouteTableStore | undefined;
      const taskLedger = o.taskLedger as TaskLedgerStore | undefined;
      const now = (o.now === undefined ? Date.now : o.now) as RouterClock;
      const defaultNodeId = (o.defaultNodeId === undefined ? "local" : o.defaultNodeId) as NodeId;
      const defaultEngine = (o.defaultEngine === undefined ? "pi" : o.defaultEngine) as WorkerEngine;
      const onDiagnostic = o.onDiagnostic as RouteDiagnosticHandler | undefined;
      this.cardCatalog = o.cardCatalog as RouterCardCatalogPort | undefined;
      if (this.cardCatalog !== undefined && (!hasDataMethod(this.cardCatalog, "get") ||
          !hasDataMethod(this.cardCatalog, "listActiveBySession"))) invalid("Invalid card catalog");
      if (!routeTable || (["getByKey", "upsert", "deleteByKey", "listBySession", "pruneExpired"] as const)
          .some(m => !hasDataMethod(routeTable, m)) ||
          !hasDataMethod(routeTable, "findByActiveTaskId", true) ||
          !taskLedger || (["get", "listBySession", "listByStatus"] as const).some(m => !hasDataMethod(taskLedger, m)) ||
          typeof now !== "function" || types.isProxy(now) ||
          !isValidSegmentId(defaultNodeId) || !["pi", "codex", "agy"].includes(defaultEngine) ||
          (onDiagnostic !== undefined && (typeof onDiagnostic !== "function" || types.isProxy(onDiagnostic)))) {
        invalid("Invalid resolver configuration");
      }
      this.routeTable = routeTable;
      this.taskLedger = taskLedger;
      this.now = now;
      this.defaultNodeId = defaultNodeId;
      this.defaultEngine = defaultEngine;
      this.onDiagnostic = onDiagnostic;
    } catch (cause) {
      throw new RouterDispatchError("INVALID_CONFIG", "Invalid route resolver options", nullOptions({ cause }));
    }
  }

  private captureNow() {
    const at = this.now();
    if (!Number.isFinite(at) || at < 0) throw new RangeError("Invalid router timestamp");
    return at;
  }

  private emitDiagnostic(event: RouteDiagnosticEvent) {
    try {
      const result = this.onDiagnostic?.(event);
      if (result != null) void Promise.resolve(result).catch(() => {});
    } catch { /* Diagnostics are best effort. */ }
  }

  private listActiveTasks(sessionId: SessionId) {
    const tasks = new Map<TaskId, ActiveTask>();
    for (const t of this.taskLedger.listBySession(sessionId)) {
      if (isActiveTask(t) && t.sessionId === sessionId && !tasks.has(t.taskId)) tasks.set(t.taskId, Object.freeze({ ...t }));
    }
    return Object.freeze([...tasks.values()].sort((a, b) =>
      b.updatedAt - a.updatedAt || (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0)));
  }

  resolvePrompt(envelope: InboundEnvelope): PromptRouteOutcome {
    const at = this.captureNow();
    const { explicitCommand, explicitTaskId: id } = envelope.anchor;
    const unavailable = (taskId: TaskId, reason: ExplicitTaskUnavailable["reason"]): ExplicitTaskUnavailable =>
      ({ kind: "explicit_task_unavailable", taskId, reason });
    const { explicitBroadcast, clientSessionId } = envelope.anchor;
    const catalog = this.cardCatalog;
    const cards = (session?: SessionId) => catalog
      ? { activeCards: session === undefined ? [] : catalog.listActiveBySession(session) } : {};
    const checkCard = (task: TaskRecord) => {
      if (!catalog) return;
      const card = catalog.get(task.taskId);
      if (!card) return unavailable(task.taskId, "unmanaged");
      if (card.cardId !== task.taskId || card.sessionId !== task.sessionId)
        return unavailable(task.taskId, "binding_mismatch");
      if (!isActiveTask(card)) return unavailable(task.taskId, "terminal");
    };
    if (explicitBroadcast !== undefined) {
      if (!isExplicitBroadcastAnchor(explicitBroadcast)) return unavailable(id ?? "invalid", "binding_mismatch");
      const taskIds: typeof explicitBroadcast.taskIds = [...explicitBroadcast.taskIds];
      if (id !== undefined || explicitCommand === "new" || explicitCommand === "steer")
        return unavailable(id ?? taskIds[0], "binding_mismatch");
      let sessionId = clientSessionId;
      for (const taskId of taskIds) {
        const target = this.taskLedger.get(taskId);
        if (!target) return unavailable(taskId, "not_found");
        if (!isActiveTask(target)) return unavailable(taskId, "terminal");
        sessionId ??= target.sessionId;
        if (target.taskId !== taskId || target.sessionId !== sessionId) return unavailable(taskId, "binding_mismatch");
        const error = checkCard(target);
        if (error) return error;
      }
      if (!sessionId) return unavailable(taskIds[0], "binding_mismatch");
      return { kind: "explicit_broadcast", sessionId, cardIds: taskIds };
    }
    if (explicitCommand === "new") return { kind: "needs_llm", mode: "new_session", reason: "explicit_new", activeTasks: EMPTY_TASKS, ...cards() };
    if (id !== undefined && !isValidSegmentId(id)) return unavailable(id, "not_found");
    const decision = resolveFastPathRoute(envelope, this.routeTable, at, this.defaultNodeId, this.defaultEngine);
    if (!decision && id === undefined) {
      if (isNonEmptyText(envelope.conversationKey)) {
        const key = buildRouteKey(envelope.channel, "dm", envelope.conversationKey);
        const dm = this.routeTable.getByKey(key);
        if (dm?.routeKey === key && validateRouteEntry(dm).ok && dm.bindingType === "sticky_dm" &&
            dm.stickyUntil !== undefined && at > dm.stickyUntil) {
          const activeTasks = this.listActiveTasks(dm.sessionId);
          if (activeTasks.length) return { kind: "needs_llm", mode: "unmatched", reason: "expired_sticky_dm",
            authorizedSessionId: dm.sessionId, activeTasks: catalog ? EMPTY_TASKS : activeTasks,
            ...(catalog ? { activeCards: catalog.listActiveBySession(dm.sessionId)
              .filter(c => c.sessionId === dm.sessionId) } : {}) };
        }
      }
      return { kind: "needs_llm", mode: "unmatched", reason: "no_match", activeTasks: EMPTY_TASKS, ...cards() };
    }

    const key = decision?.matchedRouteKey;
    const taskId = id ?? decision?.activeTaskId;
    let task = id !== undefined ? this.taskLedger.get(id) : undefined;
    let entry = key ? this.routeTable.getByKey(key) : undefined;
    if (id !== undefined) {
      if (!task) return unavailable(id, "not_found");
      if (catalog) {
        if (!isActiveTask(task)) return unavailable(id, "terminal");
        if (task.taskId !== id || (clientSessionId !== undefined && task.sessionId !== clientSessionId))
          return unavailable(id, "binding_mismatch");
        const error = checkCard(task);
        if (error) return error;
      }
      if (!key) {
        const matches = (row: RouteEntry) => row.targetKind === "worker_task" && row.activeTaskId === id && isRouteEntryLive(row, at);
        const direct = this.routeTable.findByActiveTaskId?.(id, at);
        entry = direct && matches(direct) ? direct : this.routeTable.listBySession(task.sessionId).find(matches);
        if (!entry && catalog) return { kind: "steer_worker", decision: {
          mode: "fast_table", action: "steer_worker", sessionId: task.sessionId, activeTaskId: id,
          targetNodeId: task.nodeId, engine: task.engine, reason: "Explicit managed task",
        } };
        if (!entry && !isActiveTask(task)) return unavailable(id, "terminal");
      }
    }
    const mismatch = (fields: Field[] = ["binding"]): PromptRouteOutcome => {
      this.emitDiagnostic({ type: "route_ledger_mismatch", at, routeKey: key ?? entry?.routeKey ?? null, taskId: taskId ?? null, fields });
      return id !== undefined ? unavailable(id, "binding_mismatch")
        : { kind: "needs_llm", mode: "unmatched", reason: "binding_mismatch", activeTasks: EMPTY_TASKS, ...cards() };
    };
    if (!entry) return mismatch();
    const row = { ...entry };
    const { sessionId, routeKey, nodeId, engine } = row;
    const resume = (reason: ResumeReason, activeTasks = catalog ? EMPTY_TASKS : this.listActiveTasks(sessionId)): NeedsLlmOutcome =>
      ({ kind: "needs_llm", mode: "resume_session", sessionId, matchedRouteKey: routeKey, reason, activeTasks: catalog ? EMPTY_TASKS : activeTasks, ...cards(sessionId),
        ...(id !== undefined ? { explicitTaskId: id } : {}) });
    const valid = isRouteEntryLive(entry, at) && (!key || (routeKey === key && sessionId === decision?.sessionId));
    if (id === undefined && decision?.action === "resume_session") return valid ? resume("session_match") : mismatch();

    const fields: Field[] = [];
    if (!valid || row.targetKind !== "worker_task" || row.activeTaskId !== taskId ||
        (key && (nodeId !== decision?.targetNodeId || engine !== decision.engine || taskId !== decision.activeTaskId)))
      fields.push("binding");
    if (!taskId || (id === undefined && fields.length)) return mismatch();
    if (id === undefined) task = this.taskLedger.get(taskId);
    if (task && task.taskId !== row.activeTaskId) fields.push("taskId");
    for (const field of ["sessionId", "nodeId", "engine"] as const) {
      if (task && task[field] !== row[field]) fields.push(field);
    }
    if (fields.length) return mismatch(fields);
    if (!task || !isActiveTask(task)) {
      if (id !== undefined) return unavailable(id, "terminal");
      const current = this.routeTable.getByKey(routeKey);
      if (!current || SNAPSHOT_KEYS.some(k => current[k] !== row[k])) return mismatch();
      this.save(row, at);
      this.emitDiagnostic({ type: "stale_route_repaired", at, routeKey, sessionId, taskId, cause: task ? "terminal" : "not_found" });
      return resume("stale_route_repaired");
    }
    if (catalog && id === undefined && checkCard(task)) return resume("task_not_running");
    if (!catalog && task.status !== "running") return resume("task_not_running");
    if (id === undefined && row.bindingType === "sticky_dm") {
      const active = this.listActiveTasks(sessionId);
      if (!active.some(t => t.taskId === taskId)) return mismatch();
      if (active.length > 1) {
        this.emitDiagnostic({ type: "sticky_dm_ambiguous_multi_task", at, routeKey, sessionId, taskId, activeTaskCount: active.length });
        return resume("sticky_dm_ambiguous_multi_task", active);
      }
    }
    return { kind: "steer_worker", decision: Object.freeze({ mode: "fast_table", action: "steer_worker",
      sessionId, targetNodeId: nodeId, engine, activeTaskId: taskId, matchedRouteKey: routeKey,
      reason: decision?.reason ?? `Matched explicit task ${taskId}` }) };
  }

  private save(binding: SessionBinding | RouteEntry, updatedAt: number, activeTaskId?: TaskId): RouteEntry {
    const { routeKey, channel, bindingType, sessionId, nodeId, engine, stickyUntil } = binding;
    const row: RouteEntry = { routeKey, channel, bindingType, sessionId, nodeId, engine, updatedAt,
      ...(stickyUntil === undefined ? {} : { stickyUntil }),
      ...(activeTaskId === undefined ? { targetKind: "router_session" } : { targetKind: "worker_task", activeTaskId }) };
    if (!validateRouteEntry(row).ok) invalid("Invalid route binding");
    this.routeTable.upsert(row);
    return row;
  }

  bindSession(binding: SessionBinding): RouteEntry {
    const at = this.captureNow();
    const raw = readOwnRecord(binding, BINDING_KEYS, "Invalid session binding") as unknown as SessionBinding;
    if (raw.bindingType === "sticky_dm") {
      if (!Number.isFinite(raw.stickyUntil) || raw.stickyUntil <= at) invalid("Invalid sticky deadline");
    } else if (raw.stickyUntil !== undefined) {
      invalid("Unexpected sticky deadline");
    }
    const old = typeof raw.routeKey === "string" ? this.routeTable.getByKey(raw.routeKey) : undefined;
    if (old?.bindingType === "sticky_dm" && old.sessionId !== raw.sessionId && this.listActiveTasks(old.sessionId).length) {
      invalid("Cannot overwrite protected DM session with active tasks");
    }
    return this.save(raw, at);
  }

  bindWorkerTask(routeKey: string, taskId: TaskId): RouteEntry {
    const at = this.captureNow();
    if (!isNonEmptyText(routeKey) || !isValidSegmentId(taskId)) invalid("Invalid worker binding arguments");
    const row = this.routeTable.getByKey(routeKey);
    if (!row || row.routeKey !== routeKey || !isRouteEntryLive(row, at)) invalid("Missing live route");
    const task = this.taskLedger.get(taskId);
    if (!task || !isActiveTask(task) || task.taskId !== taskId || task.sessionId !== row.sessionId ||
        task.nodeId !== row.nodeId || task.engine !== row.engine) invalid("Incompatible worker task");
    if (row.bindingType === "sticky_dm") {
      const active = this.listActiveTasks(row.sessionId);
      if (!active.some(t => t.taskId === taskId)) invalid("Incompatible worker task");
      if (active.length > 1) {
        const session = this.save(row, at);
        this.emitDiagnostic({ type: "sticky_dm_ambiguous_multi_task", at, routeKey, sessionId: row.sessionId, taskId, activeTaskCount: active.length });
        return session;
      }
    }
    return this.save(row, at, taskId);
  }

  clearTaskBinding(sessionId: SessionId, taskId: TaskId): number {
    const at = this.captureNow();
    let count = 0;
    for (const row of this.routeTable.listBySession(sessionId)) {
      if (row.sessionId === sessionId && row.targetKind === "worker_task" && row.activeTaskId === taskId) {
        this.save(row, at);
        count++;
      }
    }
    return count;
  }

  unbindRoute(routeKey: string): boolean {
    this.captureNow();
    return isNonEmptyText(routeKey) && this.routeTable.deleteByKey(routeKey);
  }

  pruneExpired(): number {
    const at = this.captureNow();
    const sessions = new Set(STATUSES.flatMap(s => this.taskLedger.listByStatus(s).map(t => t.sessionId)));
    let cutoff = at;
    for (const session of sessions) {
      for (const row of this.routeTable.listBySession(session)) {
        if (row.bindingType === "sticky_dm" && row.stickyUntil !== undefined && row.stickyUntil < at)
          cutoff = Math.min(cutoff, row.stickyUntil);
      }
    }
    return cutoff <= 0 && cutoff < at ? 0 : this.routeTable.pruneExpired(cutoff);
  }
}
