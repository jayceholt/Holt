import { types } from "node:util";
import {
  isNonEmptyText, isPlainRecord, readOwnDataProperty, type UnifiedIngressMessage,
} from "@holt/ingress-adapter";
import { extractMessageMetadata, RouterDispatchError, RouterGuardError } from "./errors.js";
import type { GuardVerdict, IngressGuard, IngressGuardFn } from "./types.js";

function nullOptions<T extends object>(value: T): T {
  return Object.assign(Object.create(null), value);
}

function canonicalizeName(name: unknown): string | undefined {
  if (typeof name !== "string") return undefined;
  const trimmed = name.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeGuard(guard: IngressGuard): IngressGuardFn {
  if (typeof guard === "function") return guard;
  try {
    if (guard !== null && typeof guard === "object" && !Array.isArray(guard)) {
      const field = readOwnDataProperty(guard, "check");
      if (field.present && !field.accessor && typeof field.value === "function") {
        const fn = field.value as IngressGuardFn;
        return (msg) => Reflect.apply(fn, guard, [msg]);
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

function ownValue(record: object, key: string): unknown {
  const field = readOwnDataProperty(record, key);
  return field.present && !field.accessor ? field.value : undefined;
}

function validateVerdict(verdict: unknown): GuardVerdict {
  if (isPlainRecord(verdict)) {
    const allow = ownValue(verdict, "allow");
    if (allow === true) return { allow: true };
    if (allow === false) {
      const code = ownValue(verdict, "code");
      const reason = ownValue(verdict, "reason");
      if (isNonEmptyText(code) && isNonEmptyText(reason)) return { allow: false, code, reason };
    }
  }
  throw new TypeError("Invalid guard verdict");
}

export class IngressGuardRegistry {
  private readonly guards = new Map<string, IngressGuardFn>();

  register(name: string, guard: IngressGuard): void {
    const canonical = canonicalizeName(name);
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
    const canonical = canonicalizeName(name);
    return canonical !== undefined && this.guards.delete(canonical);
  }

  has(name: string): boolean {
    const canonical = canonicalizeName(name);
    return canonical !== undefined && this.guards.has(canonical);
  }

  listNames(): readonly string[] {
    return Object.freeze([...this.guards.keys()]);
  }

  async evaluate(message: UnifiedIngressMessage): Promise<void> {
    const snapshot = [...this.guards.entries()];
    const meta = extractMessageMetadata(message);
    for (const [guardName, guardFn] of snapshot) {
      let decision: GuardVerdict;
      try {
        const raw = guardFn(message);
        let verdict: unknown;
        if (types.isPromise(raw)) {
          if (Object.hasOwn(Object.prototype, "then")) {
            Promise.prototype.catch.call(raw, () => {});
            throw new TypeError("Polluted Object.prototype.then");
          }
          verdict = await raw;
          if (Object.hasOwn(Object.prototype, "then")) {
            throw new TypeError("Polluted Object.prototype.then");
          }
        } else {
          verdict = raw;
        }
        decision = validateVerdict(verdict);
      } catch (cause) {
        throw new RouterGuardError(
          "GUARD_ERROR",
          "Ingress guard failed",
          nullOptions({ guardName, ...meta, cause }),
        );
      }
      if (!decision.allow) {
        throw new RouterGuardError(
          "GUARD_DENIED",
          decision.reason,
          nullOptions({
            guardName,
            guardCode: decision.code,
            reason: decision.reason,
            ...meta,
          }),
        );
      }
    }
  }
}
