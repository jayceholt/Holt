import { buildCreateCardDeliveryPlan, buildDirectCardDeliveryPlan, buildExplicitBroadcastPlan } from "./card-delivery-plan.js";
import { computeStaticPrefixHash, type TaskCardDigest, type TaskId, type NodeId, type WorkerEngine, type StaticPrefixSpec } from "@holt/contracts";
import { randomUUID } from "node:crypto";
import { types } from "node:util";
import { isValidArtifactUri, type AssembledContext, type ContextAssembler, type SessionId,
  type TaskLedgerStore, type TaskRecord } from "@holt/contracts";
import { isNonEmptyText, isPlainRecord, readOwnDataProperty, type UnifiedPromptMessage } from "@holt/ingress-adapter";
import { RouterDispatchError } from "./errors.js";
import type { ActiveTask, NeedsLlmOutcome, PromptChainResult, PromptRouteResolver,
  RouterCardCatalogPort, RouterClock, RouterIntentLlmPort, WorkerSteerPort } from "./ports.js";
import type { RouterCategoryHandler } from "./types.js";

export interface PromptCategoryHandlerOptions {
  readonly routeResolver: PromptRouteResolver;
  readonly taskLedger: Pick<TaskLedgerStore, "get">;
  readonly contextAssembler: Pick<ContextAssembler, "assemble">;
  readonly intentLlm: RouterIntentLlmPort;
  readonly cardCatalog?: RouterCardCatalogPort;
  readonly createTaskId?: () => TaskId;
  readonly defaultNodeId?: NodeId;
  readonly defaultEngine?: WorkerEngine;
  readonly defaultModel?: string;
  readonly defaultWorkspaceRef?: string;
  readonly workerStaticPrefix?: StaticPrefixSpec;
  readonly workerSteer?: WorkerSteerPort;
  readonly createSessionId?: () => SessionId;
  readonly createSteerId?: () => string;
  readonly now?: RouterClock;
  readonly extractRecallKeywords?: (text: string) => readonly string[];
  readonly interruptCurrentTool?: boolean;
}

type Fields = Record<string, unknown>;
type Target = Pick<TaskRecord, "sessionId" | "taskId" | "nodeId" | "engine">;
function invalid(): never { throw new TypeError("Invalid prompt handler data"); }
const text = (v: unknown) => isNonEmptyText(v) ? v : invalid();
const string = (v: unknown) => typeof v === "string" ? v : invalid();
const time = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : invalid();
function choice<T extends string>(v: unknown, ...values: T[]): T {
  return values.find(value => value === v) ?? invalid();
}
const engine = (v: unknown) => choice(v, "pi", "codex", "agy");

function own(obj: object, key: string) {
  const field = readOwnDataProperty(obj, key);
  return field.present && !field.accessor ? field.value : invalid();
}
function closed(obj: Fields, keys: string) {
  const allowed = keys.split(" ");
  if (Object.keys(obj).some(key => !allowed.includes(key))) invalid();
}
function record(v: unknown, keys?: string): Fields {
  if (types.isProxy(v) || !isPlainRecord(v)) invalid();
  const out: Fields = Object.create(null);
  for (const key of Reflect.ownKeys(v)) {
    if (typeof key !== "string" || ["__proto__", "constructor", "prototype"].includes(key)) invalid();
    out[key] = own(v, key);
  }
  if (keys) closed(out, keys);
  return out;
}
function list<T>(v: unknown, decode: (item: unknown) => T): T[] {
  if (types.isProxy(v) || !Array.isArray(v) || Object.getPrototypeOf(v) !== Array.prototype) invalid();
  const length = v.length;
  if (Reflect.ownKeys(v).length !== length + 1) invalid();
  return Array.from({ length }, (_, i) => decode(own(v, String(i))));
}

function context(v: unknown): AssembledContext {
  const c = record(v, "scope staticPrefixHash systemStatic history latestUserDynamic");
  const d = record(c.latestUserDynamic, "userInput recalledMemory activeTaskSummaries spilledFileRefs");
  return {
    scope: choice(c.scope, "foreground_router"), staticPrefixHash: text(c.staticPrefixHash),
    systemStatic: list(c.systemStatic, string),
    history: list(c.history, item => {
      const m = record(item, "role content timestamp");
      return { role: choice(m.role, "user", "assistant", "toolResult"), content: string(m.content),
        ...("timestamp" in m ? { timestamp: time(m.timestamp) } : {}) };
    }),
    latestUserDynamic: { userInput: string(d.userInput), recalledMemory: list(d.recalledMemory, string),
      activeTaskSummaries: list(d.activeTaskSummaries, string), spilledFileRefs: list(d.spilledFileRefs, string) },
  };
}

function task(v: unknown): TaskRecord {
  const t = record(v, "taskId sessionId nodeId engine status goal constraints workspaceRef memoryHints summary artifactRefs createdAt updatedAt");
  return {
    taskId: text(t.taskId), sessionId: text(t.sessionId), nodeId: text(t.nodeId), engine: engine(t.engine),
    status: choice(t.status, "queued", "running", "waiting_approval", "done", "failed", "cancelled"),
    goal: text(t.goal), constraints: list(t.constraints, string), workspaceRef: text(t.workspaceRef),
    memoryHints: list(t.memoryHints, string), ...("summary" in t ? { summary: string(t.summary) } : {}),
    artifactRefs: list(t.artifactRefs, uri => typeof uri === "string" && isValidArtifactUri(uri) ? uri : invalid()),
    createdAt: time(t.createdAt), updatedAt: time(t.updatedAt),
  };
}

function snapshot(route: NeedsLlmOutcome) {
  switch (route.mode) {
    case "resume_session":
      choice(route.reason, "session_match", "task_not_running", "stale_route_repaired", "sticky_dm_ambiguous_multi_task");
      break;
    case "unmatched": choice(route.reason, "no_match", "binding_mismatch", "expired_sticky_dm"); break;
    case "new_session": choice(route.reason, "explicit_new"); break;
    default: invalid();
  }
  const candidates = new Map<string, Readonly<Target & Pick<ActiveTask, "status" | "goal">>>();
  const authorized = route.mode === "resume_session" ? text(route.sessionId)
    : route.mode === "unmatched" && route.reason === "expired_sticky_dm" ? text(route.authorizedSessionId) : undefined;
  const activeTasks = list(route.activeTasks, item => {
    const t = task(item);
    const { taskId, sessionId, nodeId, engine, goal } = t;
    const status = choice(t.status, "running", "queued", "waiting_approval");
    if (sessionId !== authorized || candidates.has(taskId)) invalid();
    candidates.set(taskId, { taskId, sessionId, nodeId, engine, status, goal });
    return { ...t, status };
  });
  return { authorized, candidates, detached: { ...route, activeTasks } };
}

function detachEnvelope(envelope: UnifiedPromptMessage["envelope"]): Readonly<UnifiedPromptMessage["envelope"]> {
  return Object.freeze({
    ...envelope,
    anchor: Object.freeze({ ...envelope.anchor }),
    attachments: Object.freeze(
      envelope.attachments.map(a => Object.freeze({ ...a })),
    ) as UnifiedPromptMessage["envelope"]["attachments"],
  });
}

const ports = [
  ["routeResolver", "resolvePrompt"], ["taskLedger", "get"], ["contextAssembler", "assemble"],
  ["intentLlm", "decide"], ["workerSteer", "steer"], ["cardCatalog", "get"], ["cardCatalog", "listActiveBySession"],
] as const;
const workerPrefix = Object.freeze({
  staticPrefixHash: computeStaticPrefixHash(["holt-worker-static-v1"]),
  promptVersion: "v1", toolsetVersion: "v1", staticInputsRef: "builtin://worker-static/v1",
});
const factories = ["createTaskId", "createSessionId", "createSteerId", "now", "extractRecallKeywords"];

export class PromptCategoryHandler implements RouterCategoryHandler<"prompt", PromptChainResult> {
  readonly category = "prompt" as const;
  private readonly options: PromptCategoryHandlerOptions;

  constructor(options: PromptCategoryHandlerOptions) {
    try {
      const o = record(options, [...ports.map(([key]) => key), ...factories, "interruptCurrentTool",
        "defaultNodeId", "defaultEngine", "defaultModel", "defaultWorkspaceRef", "workerStaticPrefix"].join(" "));
      for (const [key, method] of ports) {
        if ((key === "workerSteer" || key === "cardCatalog") && o[key] === undefined) continue;
        if (Array.isArray(o[key])) invalid();
        let port = o[key];
        while (port && typeof port === "object" && !types.isProxy(port) && !Object.hasOwn(port, method)) {
          port = Object.getPrototypeOf(port);
        }
        if (!port || typeof port !== "object" || types.isProxy(port)) invalid();
        const fn = own(port, method);
        if (typeof fn !== "function" || types.isProxy(fn)) invalid();
      }
      for (const key of factories) {
        if (key in o && (typeof o[key] !== "function" || types.isProxy(o[key]))) invalid();
      }
      if ("interruptCurrentTool" in o && typeof o.interruptCurrentTool !== "boolean") invalid();
      this.options = o as unknown as PromptCategoryHandlerOptions;
    } catch (cause) {
      throw new RouterDispatchError("INVALID_CONFIG", "Invalid prompt handler options", Object.assign(Object.create(null), { cause }));
    }
  }

  async handle({ envelope }: UnifiedPromptMessage): Promise<PromptChainResult> {
    const o = this.options;
    const rawRoute = record(o.routeResolver.resolvePrompt(envelope));
    const route = rawRoute as unknown as ReturnType<PromptRouteResolver["resolvePrompt"]>;
    switch (route.kind) {
      case "explicit_task_unavailable":
        closed(rawRoute, "kind taskId reason");
        return {
          kind: "explicit_task_unavailable",
          taskId: text(rawRoute.taskId),
          reason: choice(rawRoute.reason, "not_found", "terminal", "binding_mismatch", "unmanaged"),
        };
      case "explicit_broadcast":
        return { kind: "card_delivery_plan", routeMode: "fast_table", sessionId: text(route.sessionId),
          plan: buildExplicitBroadcastPlan(route.cardIds, envelope.text) };
      case "steer_worker": {
        const d = record(route.decision);
        text(d.targetNodeId);
        engine(d.engine);
        return { kind: "card_delivery_plan", routeMode: "fast_table", sessionId: text(d.sessionId),
          plan: buildDirectCardDeliveryPlan(text(d.activeTaskId), envelope.text) };
      }
      case "needs_llm": break;
      default: return invalid();
    }

    const { authorized, candidates, detached } = snapshot(route);
    const sessionId = detached.mode === "resume_session" ? detached.sessionId : text((o.createSessionId ?? randomUUID)());
    const latestInput = envelope.text;
    const terms = o.extractRecallKeywords ? list(o.extractRecallKeywords(latestInput), text)
      : latestInput.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    const source = route.activeCards ?? (o.cardCatalog
      ? (authorized ? o.cardCatalog.listActiveBySession(authorized) : []) : undefined);
    const cardIds = new Set<TaskId>();
    const activeCards = source === undefined ? undefined : list(source, (item): TaskCardDigest => {
      const c = record(item, "cardId sessionId status scopeSummary paths");
      const cardId = text(c.cardId);
      if (cardIds.has(cardId) || c.sessionId !== authorized) invalid();
      cardIds.add(cardId);
      return { cardId, sessionId: text(c.sessionId), status: choice(c.status, "queued", "running", "waiting_approval"),
        scopeSummary: text(c.scopeSummary), paths: list(c.paths, string) };
    });
    const catalogInput = activeCards ? { activeCards } : {};
    const activeTaskSummaries = activeCards?.map(c => `[${c.cardId}] (${c.status}): ${c.scopeSummary}`) ?? Array.from(candidates.values(), t =>
      `[${t.taskId}] (${t.status}, ${t.engine}): ${t.goal}`);
    const decoded = context(await o.contextAssembler.assemble({ scope: "foreground_router", sessionId,
      latestInput, recallKeywords: [...new Set(terms)].slice(0, 8), activeTaskSummaries }));
    const contextPrefixHash = decoded.staticPrefixHash;
    const d = record(await o.intentLlm.decide({
      envelope: detachEnvelope(envelope), context: decoded, ...catalogInput,
      route: activeCards ? { ...detached, activeTasks: [], activeCards } : detached,
    }));
    const base = { sessionId, contextPrefixHash };
    if ("reason" in d) text(d.reason);
    switch (d.kind) {
      case "quick_chat":
        closed(d, "kind reply");
        return { kind: d.kind, ...base, reply: text(d.reply) };
      case "dispatch_task":
        closed(d, "kind taskKind goal constraints acceptanceCriteria expectedHorizon preferredEngine reason");
        return { kind: "card_delivery_plan", routeMode: "llm_slow", ...base,
          plan: buildCreateCardDeliveryPlan({
            taskId: text((o.createTaskId ?? randomUUID)()), sessionId, nodeId: o.defaultNodeId ?? "local",
            engine: "preferredEngine" in d ? engine(d.preferredEngine) : o.defaultEngine ?? "pi",
            model: o.defaultModel ?? "gpt-6.3-astra", workspaceRef: o.defaultWorkspaceRef ?? "workspace:default",
            prefix: o.workerStaticPrefix ?? workerPrefix, guidance: latestInput, createdAt: time((o.now ?? Date.now)()),
            taskKind: text(d.taskKind), goal: text(d.goal), constraints: list(d.constraints, text),
            acceptanceCriteria: list(d.acceptanceCriteria, text), expectedHorizon: choice(d.expectedHorizon, "short", "long"),
          }) };
      case "steer_task": {
        // TODO(router-llm-disambiguation): Revisit provisional LLM task/session disambiguation and require explicit user clarification for ambiguous follow-ups before steering.
        closed(d, "kind taskId guidance reason");
        const taskId = text(d.taskId), guidance = text(d.guidance);
        const candidate = candidates.get(taskId);
        const rejected = { kind: "steer_rejected", routeMode: "llm_slow", ...base, reason: "target_unavailable" } as const;
        if (!authorized || (activeCards ? !cardIds.has(taskId) : candidate?.status !== "running")) return rejected;
        const raw = o.taskLedger.get(taskId);
        if (raw === undefined) return rejected;
        const live = task(raw);
        if (live.taskId !== taskId || live.sessionId !== authorized ||
            (candidate && (live.nodeId !== candidate.nodeId || live.engine !== candidate.engine))) return rejected;
        const active = (status: string) => ["queued", "running", "waiting_approval"].includes(status);
        if (activeCards ? !active(live.status) : live.status !== "running") return rejected;
        if (o.cardCatalog) {
          const card = o.cardCatalog.get(taskId);
          if (!card || card.cardId !== taskId || card.sessionId !== authorized ||
              !active(card.status)) return rejected;
        }
        return { kind: "card_delivery_plan", routeMode: "llm_slow", sessionId: authorized, contextPrefixHash,
          plan: buildDirectCardDeliveryPlan(taskId, guidance) };
      }
      default: return invalid();
    }
  }
}
