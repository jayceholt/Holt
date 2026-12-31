import {
  readOwnDataProperty, type UnifiedIngressMessage,
} from "@holt/ingress-adapter";
import { RouterDispatchError } from "./errors.js";
import { canonicalizeGuardName, evaluateGuardSnapshot } from "./guard-eval.js";
import { GENUINE_GUARD_REGISTRIES, NORMALIZED_GUARD_ORIGIN } from "./registry-brand.js";
import type { IngressGuard, IngressGuardFn } from "./types.js";

function nullOptions<T extends object>(value: T): T {
  return Object.assign(Object.create(null), value);
}

function normalizeGuard(guard: IngressGuard): IngressGuardFn {
  if (typeof guard === "function") return guard;
  try {
    if (guard !== null && typeof guard === "object" && !Array.isArray(guard)) {
      const field = readOwnDataProperty(guard, "check");
      if (field.present && !field.accessor && typeof field.value === "function") {
        const fn = field.value as IngressGuardFn;
        const wrapped: IngressGuardFn = (msg) => Reflect.apply(fn, guard, [msg]);
        NORMALIZED_GUARD_ORIGIN.set(wrapped, { rawGuard: guard, checkFn: fn });
        return wrapped;
      }
    }
  } catch (cause) {
    throw new RouterDispatchError(
      "INVALID_CONFIG", "Invalid guard configuration", nullOptions({ cause }),
    );
  }
  throw new RouterDispatchError(
    "INVALID_CONFIG",
    "Guard must be a function or an object with an own check function",
    nullOptions({}),
  );
}

export class IngressGuardRegistry {
  private readonly guards = new Map<string, IngressGuardFn>();

  constructor() {
    GENUINE_GUARD_REGISTRIES.add(this);
  }

  register(name: string, guard: IngressGuard): void {
    const canonical = canonicalizeGuardName(name);
    if (!canonical) {
      throw new RouterDispatchError(
        "INVALID_CONFIG", "Guard name must be a non-empty string", nullOptions({}),
      );
    }
    if (this.guards.has(canonical)) {
      throw new RouterDispatchError(
        "DUPLICATE_GUARD", "Guard already registered", nullOptions({ details: [canonical] }),
      );
    }
    const normalized = normalizeGuard(guard);
    if (this.guards.has(canonical)) {
      throw new RouterDispatchError(
        "DUPLICATE_GUARD", "Guard already registered", nullOptions({ details: [canonical] }),
      );
    }
    this.guards.set(canonical, normalized);
  }

  unregister(name: string): boolean {
    const canonical = canonicalizeGuardName(name);
    return canonical !== undefined && this.guards.delete(canonical);
  }

  has(name: string): boolean {
    const canonical = canonicalizeGuardName(name);
    return canonical !== undefined && this.guards.has(canonical);
  }

  listNames(): readonly string[] {
    return Object.freeze([...this.guards.keys()]);
  }

  evaluate(message: UnifiedIngressMessage): Promise<void> {
    const snapshot = [...this.guards.entries()];
    return evaluateGuardSnapshot(snapshot, message);
  }
}
