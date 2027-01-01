import type { IngressClaimContext } from "./ingress-completion.js";
import type { IngressCardHandoffPort } from "@holt/contracts";
import { types } from "node:util";
import type { IngressInboxRecord, IngressInboxRecoveryResult, IngressInboxStore } from "@holt/contracts";
import {
  isPlainRecord, readOwnDataProperty,
  type DownstreamIngressPort, type IngressCategory, type UnifiedIngressMessage,
} from "@holt/ingress-adapter";
import { RouterDispatchError } from "./errors.js";
import { canonicalizeGuardName, runGuardPipeline } from "./guard-eval.js";
import { IngressGuardRegistry } from "./guard-registry.js";
import { RouterHandlerRegistry } from "./handler-registry.js";
import {
  IngressInboxDispatcher, type IngressInboxDispatcherOptions, type ProcessedResult, type IngressDispatcherState, type IngressEnqueueReceipt,
} from "./ingress-inbox-dispatcher.js";
import { deriveIngressRoutingMeta, snapshotIngressMessage } from "./ingress-lane.js";
import {
  hasSafeSpeciesIntrinsics, hasUnmodifiedPromiseIntrinsics, isSafePlainNativePromise,
  PROMISE_CTOR, PROMISE_THEN, REFLECT_APPLY, suppressHostilePromiseRejection,
} from "./promise-safety.js";
import {
  GENUINE_GUARD_REGISTRIES, GENUINE_HANDLER_REGISTRIES, NORMALIZED_GUARD_ORIGIN,
} from "./registry-brand.js";
import type { AnyRouterCategoryHandler, IngressGuard, IngressGuardFn } from "./types.js";

export interface BufferedRouterOrchestratorOptions<TResult = unknown> extends
  Pick<IngressInboxDispatcherOptions<TResult>, "completion" | "onCommitted" | "eventSink" | "foregroundSources"> {
  readonly cardHandoff?: IngressCardHandoffPort;
  readonly store: IngressInboxStore;
  readonly guards?: IngressGuardRegistry | readonly (readonly [string, IngressGuard])[];
  readonly handlers?: RouterHandlerRegistry<TResult> | readonly AnyRouterCategoryHandler<TResult>[];
  readonly now?: () => number;
  readonly maxFastConcurrency?: number;
  readonly maxNormalConcurrency?: number;
  readonly maxAttempts?: number;
  readonly recoveryOlderThanMs?: number;
  readonly webOnly?: boolean;
  readonly recoverOnStart?: boolean;
  readonly externalPollIntervalMs?: number;
  readonly onProcessed?: (record: IngressInboxRecord, result: ProcessedResult<TResult>) => void | Promise<void>;
  readonly onError?: (record: IngressInboxRecord, sanitizedError: string, cause?: unknown) => void | Promise<void>;
}

interface CapturedHandler {
  readonly category: IngressCategory;
  readonly receiver: object;
  readonly handle: (message: UnifiedIngressMessage) => unknown;
}

const VALID_CATEGORIES = new Set<string>(["prompt", "command", "scheduled_wake"]);
const MAP_GET = Map.prototype.get;
const MAP_SET = Map.prototype.set;
const MAP_HAS = Map.prototype.has;
const MAP_DELETE = Map.prototype.delete;
const MAP_KEYS = Map.prototype.keys;
const MAP_ENTRIES = Map.prototype.entries;
const GUARD_REGISTRY_PROTO = IngressGuardRegistry.prototype;
const HANDLER_REGISTRY_PROTO = RouterHandlerRegistry.prototype;
const DISPATCHER_GET_STATE = IngressInboxDispatcher.prototype.getState;
const DISPATCHER_START = IngressInboxDispatcher.prototype.start;
const DISPATCHER_ENQUEUE = IngressInboxDispatcher.prototype.enqueue;
const DISPATCHER_DRAIN = IngressInboxDispatcher.prototype.drain;
const DISPATCHER_STOP = IngressInboxDispatcher.prototype.stop;

function mapGet<K, V>(map: Map<K, V>, key: K): V | undefined {
  return REFLECT_APPLY(MAP_GET, map, [key]) as V | undefined;
}
function mapSet<K, V>(map: Map<K, V>, key: K, value: V): void {
  REFLECT_APPLY(MAP_SET, map, [key, value]);
}
function mapHas<K, V>(map: Map<K, V>, key: K): boolean {
  return REFLECT_APPLY(MAP_HAS, map, [key]) as boolean;
}
function mapDelete<K, V>(map: Map<K, V>, key: K): boolean {
  return REFLECT_APPLY(MAP_DELETE, map, [key]) as boolean;
}
function mapKeys<K, V>(map: Map<K, V>): IterableIterator<K> {
  return REFLECT_APPLY(MAP_KEYS, map, []) as IterableIterator<K>;
}
function mapEntries<K, V>(map: Map<K, V>): IterableIterator<[K, V]> {
  return REFLECT_APPLY(MAP_ENTRIES, map, []) as IterableIterator<[K, V]>;
}

function nullOptions<T extends object>(value: T): T {
  return Object.assign(Object.create(null), value);
}

type Section = keyof BufferedRouterOrchestratorOptions;

function invalidConfig(section: Section): never {
  throw new RouterDispatchError("INVALID_CONFIG", `Invalid ${section} configuration`, nullOptions({}));
}

function inspectConfig<T>(fn: () => T): T {
  try {
    return fn();
  } catch (cause) {
    if (cause instanceof RouterDispatchError) throw cause;
    throw new RouterDispatchError("INVALID_CONFIG", "Invalid router orchestrator options", nullOptions({ cause }));
  }
}

function readConfig(obj: object, section: Section, index?: number): unknown {
  const field = inspectConfig(() => readOwnDataProperty(obj, index === undefined ? section : String(index)));
  if (!field.present && index === undefined) return undefined;
  if (!field.present || field.accessor) invalidConfig(section);
  return field.value;
}

function plainArray(value: unknown): value is unknown[] {
  return inspectConfig(
    () => Array.isArray(value) && !types.isProxy(value) && Object.getPrototypeOf(value) === Array.prototype,
  );
}

function readSafeProtoDataProperty(target: object, key: string): { found: boolean; value: unknown } {
  let owner: object | null = target;
  const seen = new Set<object>();
  while (owner !== null && owner !== Object.prototype) {
    if (seen.has(owner) || types.isProxy(owner)) invalidConfig("handlers");
    seen.add(owner);
    const field = readOwnDataProperty(owner, key);
    if (field.present) {
      if (field.accessor) invalidConfig("handlers");
      return { found: true, value: field.value };
    }
    owner = Object.getPrototypeOf(owner);
  }
  return { found: false, value: undefined };
}

function validateSafeGuardObject(guard: unknown): IngressGuardFn {
  if (guard === null || typeof guard !== "object" || Array.isArray(guard) || types.isProxy(guard)) {
    invalidConfig("guards");
  }
  let proto: object | null = Object.getPrototypeOf(guard);
  const seen = new Set<object>();
  while (proto !== null && proto !== Object.prototype) {
    if (seen.has(proto) || types.isProxy(proto)) invalidConfig("guards");
    seen.add(proto);
    proto = Object.getPrototypeOf(proto);
  }
  const field = readOwnDataProperty(guard, "check");
  if (!field.present || field.accessor || typeof field.value !== "function" || types.isProxy(field.value)) {
    invalidConfig("guards");
  }
  return field.value as IngressGuardFn;
}

function captureSafeGuard(guard: unknown): IngressGuardFn {
  return inspectConfig(() => {
    if (typeof guard === "function") {
      if (types.isProxy(guard)) invalidConfig("guards");
      const origin = NORMALIZED_GUARD_ORIGIN.get(guard as IngressGuardFn);
      if (origin !== undefined) {
        validateSafeGuardObject(origin.rawGuard);
        if (typeof origin.checkFn !== "function" || types.isProxy(origin.checkFn)) {
          invalidConfig("guards");
        }
        const receiver = origin.rawGuard;
        const fn = origin.checkFn as IngressGuardFn;
        return (msg) => REFLECT_APPLY(fn, receiver, [msg]);
      }
      return guard as IngressGuardFn;
    }
    const fn = validateSafeGuardObject(guard);
    return (msg) => REFLECT_APPLY(fn, guard, [msg]);
  });
}

function captureSafeHandler(handler: unknown): CapturedHandler {
  return inspectConfig(() => {
    if (handler === null || typeof handler !== "object" || Array.isArray(handler) || types.isProxy(handler)) {
      invalidConfig("handlers");
    }
    let proto: object | null = Object.getPrototypeOf(handler);
    const seen = new Set<object>([handler]);
    while (proto !== null && proto !== Object.prototype) {
      if (seen.has(proto) || types.isProxy(proto)) invalidConfig("handlers");
      seen.add(proto);
      proto = Object.getPrototypeOf(proto);
    }
    const categoryField = readSafeProtoDataProperty(handler, "category");
    const handleField = readSafeProtoDataProperty(handler, "handle");
    if (
      !categoryField.found ||
      typeof categoryField.value !== "string" ||
      !VALID_CATEGORIES.has(categoryField.value) ||
      !handleField.found ||
      typeof handleField.value !== "function" ||
      types.isProxy(handleField.value)
    ) {
      invalidConfig("handlers");
    }
    return Object.freeze({
      category: categoryField.value as IngressCategory,
      receiver: handler,
      handle: handleField.value as (message: UnifiedIngressMessage) => unknown,
    });
  });
}

function extractGenuineRegistryMap(
  value: unknown,
  expectedProto: object,
  brand: WeakSet<object>,
  fieldName: "guards" | "handlers",
): Map<unknown, unknown> | undefined {
  return inspectConfig(() => {
    if (value === null || typeof value !== "object" || Array.isArray(value) || types.isProxy(value)) {
      return undefined;
    }
    if (Object.getPrototypeOf(value) !== expectedProto || !brand.has(value)) {
      return undefined;
    }
    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.length !== 1 || ownKeys[0] !== fieldName) {
      invalidConfig(fieldName);
    }
    const field = readOwnDataProperty(value, fieldName);
    if (!field.present || field.accessor) invalidConfig(fieldName);
    const map = field.value;
    if (
      map === null ||
      typeof map !== "object" ||
      types.isProxy(map) ||
      !types.isMap(map) ||
      Object.getPrototypeOf(map) !== Map.prototype ||
      Reflect.ownKeys(map).length !== 0
    ) {
      invalidConfig(fieldName);
    }
    return map as Map<unknown, unknown>;
  });
}

function insertGuard(target: Map<string, IngressGuardFn>, name: unknown, guard: unknown): void {
  const canonical = canonicalizeGuardName(name);
  if (!canonical) {
    throw new RouterDispatchError(
      "INVALID_CONFIG", "Guard name must be a non-empty string", nullOptions({}),
    );
  }
  if (mapHas(target, canonical)) {
    throw new RouterDispatchError(
      "DUPLICATE_GUARD", "Guard already registered", nullOptions({ details: [canonical] }),
    );
  }
  const captured = captureSafeGuard(guard);
  if (mapHas(target, canonical)) {
    throw new RouterDispatchError(
      "DUPLICATE_GUARD", "Guard already registered", nullOptions({ details: [canonical] }),
    );
  }
  mapSet(target, canonical, captured);
}

function insertHandler(target: Map<IngressCategory, CapturedHandler>, handler: unknown): void {
  const captured = captureSafeHandler(handler);
  if (mapHas(target, captured.category)) {
    throw new RouterDispatchError(
      "DUPLICATE_HANDLER",
      "Handler already registered for category",
      nullOptions({ category: captured.category }),
    );
  }
  mapSet(target, captured.category, captured);
}

function resolveGuards(value: unknown): Map<string, IngressGuardFn> {
  const target = new Map<string, IngressGuardFn>();
  if (value === undefined) return target;
  const map = extractGenuineRegistryMap(value, GUARD_REGISTRY_PROTO, GENUINE_GUARD_REGISTRIES, "guards");
  if (map !== undefined) {
    for (const [name, guard] of mapEntries(map)) {
      insertGuard(target, name, guard);
    }
    return target;
  }
  if (!plainArray(value)) invalidConfig("guards");
  for (let i = 0; i < value.length; i++) {
    const entry = readConfig(value, "guards", i);
    if (!plainArray(entry) || entry.length !== 2) invalidConfig("guards");
    insertGuard(target, readConfig(entry, "guards", 0), readConfig(entry, "guards", 1));
  }
  return target;
}

function resolveHandlers(value: unknown): Map<IngressCategory, CapturedHandler> {
  const target = new Map<IngressCategory, CapturedHandler>();
  if (value === undefined) return target;
  const map = extractGenuineRegistryMap(value, HANDLER_REGISTRY_PROTO, GENUINE_HANDLER_REGISTRIES, "handlers");
  if (map !== undefined) {
    for (const [key, handler] of mapEntries(map)) {
      const captured = captureSafeHandler(handler);
      if (typeof key !== "string" || key !== captured.category) invalidConfig("handlers");
      if (mapHas(target, captured.category)) {
        throw new RouterDispatchError(
          "DUPLICATE_HANDLER",
          "Handler already registered for category",
          nullOptions({ category: captured.category }),
        );
      }
      mapSet(target, captured.category, captured);
    }
    return target;
  }
  if (!plainArray(value)) invalidConfig("handlers");
  for (let i = 0; i < value.length; i++) {
    insertHandler(target, readConfig(value, "handlers", i));
  }
  return target;
}

function assertSafeResult(result: unknown): void {
  if (result === null || (typeof result !== "object" && typeof result !== "function")) return;
  let proto: object | null = result;
  const seen = new Set<object>();
  while (proto !== null) {
    if (seen.has(proto) || types.isProxy(proto)) throw new TypeError("Unsafe result prototype");
    seen.add(proto);
    const desc = Object.getOwnPropertyDescriptor(proto, "then");
    if (desc !== undefined) {
      if (!Object.hasOwn(desc, "value") || typeof desc.value === "function") {
        throw new TypeError("Hostile thenable result");
      }
      return;
    }
    proto = Object.getPrototypeOf(proto);
  }
}

export class BufferedRouterOrchestrator<TResult = unknown> implements DownstreamIngressPort<IngressEnqueueReceipt> {
  readonly #guards: Map<string, IngressGuardFn>;
  readonly #handlers: Map<IngressCategory, CapturedHandler>;
  readonly #dispatcher: IngressInboxDispatcher<TResult>;

  constructor(options: BufferedRouterOrchestratorOptions<TResult>) {
    if (!inspectConfig(() => !types.isProxy(options) && isPlainRecord(options))) {
      throw new RouterDispatchError("INVALID_CONFIG", "Invalid buffered router orchestrator options", nullOptions({}));
    }
    const store = readConfig(options, "store") as IngressInboxStore;
    const guards = readConfig(options, "guards");
    const handlers = readConfig(options, "handlers");
    const optional: Omit<BufferedRouterOrchestratorOptions<TResult>, "store" | "guards" | "handlers"> =
      Object.create(null);
    for (const key of [
      "completion", "onCommitted", "eventSink", "cardHandoff", "now", "maxFastConcurrency", "maxNormalConcurrency", "maxAttempts", "recoveryOlderThanMs",
      "webOnly", "foregroundSources", "recoverOnStart", "externalPollIntervalMs", "onProcessed", "onError",
    ] as const) {
      const value = readConfig(options, key);
      if (value !== undefined) {
        (optional as Record<string, unknown>)[key] = value;
      }
    }
    this.#guards = resolveGuards(guards);
    this.#handlers = resolveHandlers(handlers);
    this.#dispatcher = new IngressInboxDispatcher<TResult>({
      store, dispatch: (msg, _record, context) => this.#dispatchPersisted(msg, context), ...optional,
    });
  }

  #getDispatcherState(): IngressDispatcherState {
    return REFLECT_APPLY(DISPATCHER_GET_STATE, this.#dispatcher, []);
  }

  #assertIdle(): void {
    if (this.#getDispatcherState() !== "idle") {
      throw new RouterDispatchError("INBOX_NOT_ACCEPTING", "Cannot modify guards or handlers after start");
    }
  }

  registerGuard(name: string, guard: IngressGuard): void {
    this.#assertIdle();
    insertGuard(this.#guards, name, guard);
  }

  unregisterGuard(name: string): boolean {
    this.#assertIdle();
    const canonical = canonicalizeGuardName(name);
    return canonical !== undefined && mapDelete(this.#guards, canonical);
  }

  registerHandler(handler: AnyRouterCategoryHandler<TResult>): void {
    this.#assertIdle();
    insertHandler(this.#handlers, handler);
  }

  unregisterHandler(category: IngressCategory): boolean {
    this.#assertIdle();
    return typeof category === "string" && mapDelete(this.#handlers, category);
  }

  listGuards(): readonly string[] {
    return Object.freeze([...mapKeys(this.#guards)]);
  }

  listCategories(): readonly IngressCategory[] {
    return Object.freeze([...mapKeys(this.#handlers)]);
  }

  getState(): IngressDispatcherState { return this.#getDispatcherState(); }
  start(): Promise<IngressInboxRecoveryResult> { return REFLECT_APPLY(DISPATCHER_START, this.#dispatcher, []); }
  drain(): Promise<void> { return REFLECT_APPLY(DISPATCHER_DRAIN, this.#dispatcher, []); }
  stop(): Promise<void> { return REFLECT_APPLY(DISPATCHER_STOP, this.#dispatcher, []); }

  #assertAccepting({ category, correlationId }: UnifiedIngressMessage): void {
    const state = this.#getDispatcherState();
    if (state !== "idle" && state !== "starting" && state !== "running") {
      throw new RouterDispatchError(
        "INBOX_NOT_ACCEPTING", "Buffered router orchestrator is not accepting new messages",
        nullOptions({ category, correlationId }),
      );
    }
  }

  #requireHandler({ category, correlationId }: UnifiedIngressMessage): CapturedHandler {
    const handler = mapGet(this.#handlers, category);
    if (!handler) {
      throw new RouterDispatchError(
        "UNSUPPORTED_CATEGORY", "No handler registered for category", nullOptions({ category, correlationId }),
      );
    }
    return handler;
  }

  deliver(message: UnifiedIngressMessage): Promise<IngressEnqueueReceipt> {
    return new PROMISE_CTOR<IngressEnqueueReceipt>((resolve, reject) => {
      let snapshot: UnifiedIngressMessage;
      try {
        snapshot = snapshotIngressMessage(message);
        deriveIngressRoutingMeta(snapshot);
        this.#assertAccepting(snapshot);
      } catch (err) {
        reject(err);
        return;
      }
      runGuardPipeline(
        [...mapEntries(this.#guards)],
        snapshot,
        () => {
          try {
            if (!hasSafeSpeciesIntrinsics()) {
              throw new RouterDispatchError(
                "INBOX_ENQUEUE_FAILED", "Polluted Promise intrinsics",
                nullOptions({ category: snapshot.category, correlationId: snapshot.correlationId }),
              );
            }
            this.#assertAccepting(snapshot);
            this.#requireHandler(snapshot);
            resolve(REFLECT_APPLY(DISPATCHER_ENQUEUE, this.#dispatcher, [snapshot]));
          } catch (err) {
            reject(err);
          }
        },
        reject,
      );
    });
  }

  #dispatchPersisted(message: UnifiedIngressMessage, context: IngressClaimContext): Promise<TResult> {
    return new PROMISE_CTOR<TResult>((resolve, reject) => {
      const fail = () => reject(new RouterDispatchError(
        "HANDLER_FAILED", "Category handler execution failed",
        nullOptions({ category: message.category, correlationId: message.correlationId }),
      ));

      let captured: CapturedHandler;
      try {
        captured = this.#requireHandler(message);
      } catch {
        fail();
        return;
      }

      let raw: unknown;
      try {
        raw = REFLECT_APPLY(captured.handle, captured.receiver, [message, context]);
      } catch {
        fail();
        return;
      }

      const finish = (result: unknown) => {
        try {
          if (!hasSafeSpeciesIntrinsics()) throw new TypeError("Polluted Promise intrinsics");
          assertSafeResult(result);
          resolve(result as TResult);
        } catch {
          fail();
        }
      };

      if (isSafePlainNativePromise(raw)) {
        if (!hasUnmodifiedPromiseIntrinsics()) {
          suppressHostilePromiseRejection(raw);
          fail();
          return;
        }
        REFLECT_APPLY(PROMISE_THEN, raw, [
          (result: unknown) => {
            if (!hasUnmodifiedPromiseIntrinsics()) {
              fail();
              return;
            }
            finish(result);
          },
          () => fail(),
        ]);
        return;
      }
      if (types.isPromise(raw)) {
        suppressHostilePromiseRejection(raw);
        fail();
        return;
      }
      finish(raw);
    });
  }
}
