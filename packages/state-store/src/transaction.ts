import { types } from "node:util";
import type { DatabaseSync } from "node:sqlite";

export function inImmediateTx<T>(db: DatabaseSync, fn: () => T extends PromiseLike<unknown> ? never : T): T {
  if (typeof fn !== "function" || types.isAsyncFunction(fn)) {
    throw new TypeError("inImmediateTx requires a synchronous callback");
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    if (result !== null && (typeof result === "object" || typeof result === "function") &&
        typeof (result as { then?: unknown }).then === "function") {
      if (types.isPromise(result)) void result.catch(() => {});
      throw new TypeError("inImmediateTx requires a synchronous callback");
    }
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
