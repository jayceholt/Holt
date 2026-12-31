import { types } from "node:util";
import type { DatabaseSync } from "node:sqlite";

export function requireTransaction(db: DatabaseSync): void {
  if (!db.isTransaction) throw new Error("Expected an active transaction");
}

export function runSync<T>(fn: () => T, label = "apply"): T {
  if (typeof fn !== "function" || types.isAsyncFunction(fn)) {
    throw new TypeError(`${label} requires a synchronous callback`);
  }
  const result = fn();
  if (result !== null && (typeof result === "object" || typeof result === "function") &&
      typeof (result as { then?: unknown }).then === "function") {
    if (types.isPromise(result)) void result.catch(() => {});
    throw new TypeError(`${label} requires a synchronous callback`);
  }
  return result;
}

export function inImmediateTx<T>(db: DatabaseSync, fn: () => T extends PromiseLike<unknown> ? never : T): T {
  if (typeof fn !== "function" || types.isAsyncFunction(fn)) {
    throw new TypeError("inImmediateTx requires a synchronous callback");
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = runSync(fn, "inImmediateTx");
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      if (db.isTransaction) db.exec("ROLLBACK");
    } catch {
      // Preserve the original error.
    }
    throw error;
  }
}

const dbOwners = new WeakMap<object, DatabaseSync>();
const externalPorts = new WeakSet<object>();

export function registerDbOwner(instance: object, db: DatabaseSync): void {
  dbOwners.set(instance, db);
}

export function getDbOwner(instance: object): DatabaseSync | undefined {
  return dbOwners.get(instance);
}

export function markExternalPort<T extends object>(instance: T): T {
  externalPorts.add(instance);
  return instance;
}

export function isExternalPort(instance: object): boolean {
  return externalPorts.has(instance);
}
