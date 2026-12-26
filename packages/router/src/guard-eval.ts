import { types } from "node:util";
import {
  isNonEmptyText, isPlainRecord, readOwnDataProperty, type UnifiedIngressMessage,
} from "@holt/ingress-adapter";
import { extractMessageMetadata, RouterGuardError } from "./errors.js";
import {
  hasSafeSpeciesIntrinsics, hasUnmodifiedPromiseIntrinsics, isSafePlainNativePromise,
  PROMISE_CTOR, PROMISE_THEN, REFLECT_APPLY, suppressHostilePromiseRejection,
} from "./promise-safety.js";
import type { GuardVerdict, IngressGuardFn } from "./types.js";

function nullOptions<T extends object>(value: T): T {
  return Object.assign(Object.create(null), value);
}

export function canonicalizeGuardName(name: unknown): string | undefined {
  if (typeof name !== "string") return undefined;
  const trimmed = name.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function ownValue(record: object, key: string): unknown {
  const field = readOwnDataProperty(record, key);
  return field.present && !field.accessor ? field.value : undefined;
}

export function validateGuardVerdict(verdict: unknown): GuardVerdict {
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

/**
 * Callback-driven guard pipeline that avoids `async`/`await` and dynamic `.call`
 * between guards and caller continuations, preventing synchronous guards from
 * subverting denial enforcement via `Promise.prototype` or `.call` tampering.
 */
export function runGuardPipeline(
  snapshot: readonly (readonly [string, IngressGuardFn])[],
  message: UnifiedIngressMessage,
  onAllow: () => void,
  onReject: (error: RouterGuardError) => void,
): void {
  const meta = extractMessageMetadata(message);
  let index = 0;

  function failGuard(guardName: string, cause: unknown): void {
    onReject(
      new RouterGuardError(
        "GUARD_ERROR",
        "Ingress guard failed",
        nullOptions({ guardName, ...meta, cause }),
      ),
    );
  }

  function finishStep(guardName: string, verdict: unknown): boolean {
    let decision: GuardVerdict;
    try {
      decision = validateGuardVerdict(verdict);
    } catch (cause) {
      failGuard(guardName, cause);
      return false;
    }
    if (!decision.allow) {
      onReject(
        new RouterGuardError(
          "GUARD_DENIED",
          decision.reason,
          nullOptions({
            guardName,
            guardCode: decision.code,
            reason: decision.reason,
            ...meta,
          }),
        ),
      );
      return false;
    }
    return true;
  }

  function next(): void {
    while (index < snapshot.length) {
      const [guardName, guardFn] = snapshot[index++]!;
      let raw: unknown;
      try {
        raw = guardFn(message);
      } catch (cause) {
        failGuard(guardName, cause);
        return;
      }
      if (!hasSafeSpeciesIntrinsics()) {
        if (types.isPromise(raw)) suppressHostilePromiseRejection(raw);
        failGuard(guardName, new TypeError("Polluted Promise intrinsics"));
        return;
      }
      if (isSafePlainNativePromise(raw)) {
        if (!hasUnmodifiedPromiseIntrinsics()) {
          suppressHostilePromiseRejection(raw);
          failGuard(guardName, new TypeError("Polluted Promise intrinsics"));
          return;
        }
        REFLECT_APPLY(PROMISE_THEN, raw, [
          (verdict: unknown) => {
            if (!hasUnmodifiedPromiseIntrinsics()) {
              failGuard(guardName, new TypeError("Polluted Promise intrinsics"));
              return;
            }
            if (finishStep(guardName, verdict)) next();
          },
          (cause: unknown) => {
            failGuard(guardName, cause);
          },
        ]);
        return;
      }
      if (types.isPromise(raw)) {
        suppressHostilePromiseRejection(raw);
        failGuard(guardName, new TypeError("Hostile Promise verdict"));
        return;
      }
      if (!finishStep(guardName, raw)) return;
    }
    onAllow();
  }

  next();
}

export function evaluateGuardSnapshot(
  snapshot: readonly (readonly [string, IngressGuardFn])[],
  message: UnifiedIngressMessage,
): Promise<void> {
  return new PROMISE_CTOR<void>((resolve, reject) => {
    runGuardPipeline(snapshot, message, resolve, reject);
  });
}
