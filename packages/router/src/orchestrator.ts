import { types } from "node:util";
import {
  isNonEmptyText, isPlainRecord, readOwnDataProperty,
  type DownstreamIngressPort, type IngressCategory, type UnifiedIngressMessage,
} from "@holt/ingress-adapter";
import { RouterDispatchError } from "./errors.js";
import { IngressGuardRegistry } from "./guard-registry.js";
import { RouterHandlerRegistry } from "./handler-registry.js";
import type { AnyRouterCategoryHandler, IngressGuard } from "./types.js";

export interface RouterOrchestratorOptions<TResult = unknown> {
  readonly guards?: IngressGuardRegistry | readonly (readonly [string, IngressGuard])[];
  readonly handlers?: RouterHandlerRegistry<TResult> | readonly AnyRouterCategoryHandler<TResult>[];
}

function nullOptions<T extends object>(value: T): T {
  return Object.assign(Object.create(null), value);
}

type Section = "guards" | "handlers";

function invalidConfig(section: Section): never {
  throw new RouterDispatchError("INVALID_CONFIG", `Invalid ${section} configuration`, nullOptions({}));
}

function inspectConfig<T>(fn: () => T): T {
  try {
    return fn();
  } catch (cause) {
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

const GUARD_METHODS = ["register", "unregister", "has", "listNames", "evaluate"] as const;
const HANDLER_METHODS = ["register", "get", "has", "unregister", "listCategories"] as const;

function hasValidMethods(value: object, methods: readonly string[]): boolean {
  for (const key of methods) {
    const own = readOwnDataProperty(value, key);
    if (own.present && (own.accessor || typeof own.value !== "function")) return false;
    if (typeof (value as Record<string, unknown>)[key] !== "function") return false;
  }
  return true;
}

function isGuardRegistry(value: unknown): value is IngressGuardRegistry {
  return inspectConfig(() => {
    if (Array.isArray(value) || types.isProxy(value) || !(value instanceof IngressGuardRegistry)) return false;
    const field = readOwnDataProperty(value, "guards");
    return field.present && !field.accessor && types.isMap(field.value) && hasValidMethods(value, GUARD_METHODS);
  });
}

function isHandlerRegistry<TResult>(value: unknown): value is RouterHandlerRegistry<TResult> {
  return inspectConfig(() => {
    if (Array.isArray(value) || types.isProxy(value) || !(value instanceof RouterHandlerRegistry)) return false;
    const field = readOwnDataProperty(value, "handlers");
    return field.present && !field.accessor && types.isMap(field.value) && hasValidMethods(value, HANDLER_METHODS);
  });
}

function resolveGuards(value: unknown): IngressGuardRegistry {
  if (isGuardRegistry(value)) return value;
  const registry = new IngressGuardRegistry();
  if (value === undefined) return registry;
  if (!plainArray(value)) invalidConfig("guards");
  for (let i = 0; i < value.length; i++) {
    const entry = readConfig(value, "guards", i);
    if (!plainArray(entry) || entry.length !== 2) invalidConfig("guards");
    registry.register(
      readConfig(entry, "guards", 0) as string,
      readConfig(entry, "guards", 1) as IngressGuard,
    );
  }
  return registry;
}

function resolveHandlers<TResult>(value: unknown): RouterHandlerRegistry<TResult> {
  if (isHandlerRegistry<TResult>(value)) return value;
  const registry = new RouterHandlerRegistry<TResult>();
  if (value === undefined) return registry;
  if (!plainArray(value)) invalidConfig("handlers");
  for (let i = 0; i < value.length; i++) {
    registry.register(readConfig(value, "handlers", i) as AnyRouterCategoryHandler<TResult>);
  }
  return registry;
}

function ownValue(message: object, key: string): unknown {
  const field = readOwnDataProperty(message, key);
  return field.present && !field.accessor ? field.value : undefined;
}

function validateEntryMessage(message: unknown): { category: IngressCategory; correlationId: string } {
  const reason = "Invalid unified ingress message";
  let plain = false;
  let raw: unknown;
  let source: unknown;
  let id: unknown;
  try {
    plain = isPlainRecord(message);
    if (plain) {
      raw = ownValue(message as object, "category");
      source = ownValue(message as object, "source");
      id = ownValue(message as object, "correlationId");
    }
  } catch (cause) {
    throw new RouterDispatchError("INVALID_MESSAGE", reason, nullOptions({ cause }));
  }

  if (!plain) {
    throw new RouterDispatchError("INVALID_MESSAGE", reason, nullOptions({}));
  }
  const category = raw === "prompt" || raw === "command" || raw === "scheduled_wake" ? raw : undefined;
  const correlationId = isNonEmptyText(id) ? id : undefined;
  const matches = category === "prompt"
    ? source === "web_prompt" || source === "feishu_prompt"
    : source === category;
  if (!category || !correlationId || !matches) {
    throw new RouterDispatchError("INVALID_MESSAGE", reason, nullOptions({ category, correlationId }));
  }
  return { category, correlationId };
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

export class RouterOrchestrator<TResult = unknown> implements DownstreamIngressPort<TResult> {
  private readonly guards: IngressGuardRegistry;
  private readonly handlers: RouterHandlerRegistry<TResult>;

  constructor(options?: RouterOrchestratorOptions<TResult>) {
    if (options === undefined) {
      this.guards = new IngressGuardRegistry();
      this.handlers = new RouterHandlerRegistry<TResult>();
      return;
    }
    const plain = inspectConfig(() => isPlainRecord(options));
    if (!plain) {
      throw new RouterDispatchError("INVALID_CONFIG", "Invalid router orchestrator options", nullOptions({}));
    }
    this.guards = resolveGuards(readConfig(options, "guards"));
    this.handlers = resolveHandlers<TResult>(readConfig(options, "handlers"));
  }

  registerGuard(name: string, guard: IngressGuard): void { this.guards.register(name, guard); }
  unregisterGuard(name: string): boolean { return this.guards.unregister(name); }
  listGuards(): readonly string[] { return this.guards.listNames(); }
  registerHandler(handler: AnyRouterCategoryHandler<TResult>): void { this.handlers.register(handler); }
  unregisterHandler(category: IngressCategory): boolean { return this.handlers.unregister(category); }
  listCategories(): readonly IngressCategory[] { return this.handlers.listCategories(); }

  async deliver(message: UnifiedIngressMessage): Promise<TResult> {
    const { category, correlationId } = validateEntryMessage(message);
    await this.guards.evaluate(message);
    const handler = this.handlers.get(category);
    if (!handler) {
      throw new RouterDispatchError(
        "UNSUPPORTED_CATEGORY", "No handler registered for category", nullOptions({ category, correlationId }),
      );
    }
    try {
      const result = await (handler as { handle: (msg: UnifiedIngressMessage) => Promise<TResult> }).handle(message);
      assertSafeResult(result);
      return result;
    } catch {
      throw new RouterDispatchError(
        "HANDLER_FAILED", "Category handler execution failed", nullOptions({ category, correlationId }),
      );
    }
  }
}
