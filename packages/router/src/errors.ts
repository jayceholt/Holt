import { isNonEmptyText, isPlainRecord, readOwnDataProperty } from "@holt/ingress-adapter";

export type RouterGuardErrorCode = "GUARD_DENIED" | "GUARD_ERROR";
export type RouterDispatchErrorCode =
  | "INBOX_ENQUEUE_FAILED"
  | "INBOX_NOT_ACCEPTING"
  | "INVALID_MESSAGE"
  | "UNSUPPORTED_CATEGORY"
  | "DUPLICATE_HANDLER"
  | "DUPLICATE_GUARD"
  | "INVALID_CONFIG"
  | "HANDLER_FAILED";
export type RouterErrorCode = RouterGuardErrorCode | RouterDispatchErrorCode;
export type RouterErrorPhase = "config" | "ingress" | "guard" | "dispatch" | "handler" | "enqueue";

const phases: Record<RouterErrorCode, RouterErrorPhase> = {
  INBOX_ENQUEUE_FAILED: "enqueue",
  INBOX_NOT_ACCEPTING: "enqueue",
  INVALID_CONFIG: "config",
  DUPLICATE_GUARD: "config",
  DUPLICATE_HANDLER: "config",
  INVALID_MESSAGE: "ingress",
  GUARD_DENIED: "guard",
  GUARD_ERROR: "guard",
  UNSUPPORTED_CATEGORY: "dispatch",
  HANDLER_FAILED: "handler",
};

interface ErrorOptions {
  readonly category?: string;
  readonly correlationId?: string;
  readonly details?: readonly string[];
  readonly cause?: unknown;
}

export abstract class RouterError extends Error {
  readonly phase: RouterErrorPhase;
  readonly category?: string;
  readonly correlationId?: string;
  readonly details: readonly string[];

  constructor(readonly code: RouterErrorCode, message: string, options: ErrorOptions = {}) {
    const hasCause = Object.hasOwn(options, "cause");
    super(message, hasCause ? { cause: options.cause } : undefined);
    this.phase = phases[code];
    this.category = options.category;
    this.correlationId = options.correlationId;
    this.details = Object.freeze([...(options.details ?? [])]);
  }
}

interface GuardOptions extends ErrorOptions {
  readonly guardName: string;
}

type GuardOptionsFor<TCode extends RouterGuardErrorCode> = TCode extends "GUARD_DENIED"
  ? GuardOptions & { readonly guardCode: string; readonly reason: string }
  : GuardOptions & { readonly guardCode?: never; readonly reason?: never };

export class RouterGuardError<
  TCode extends RouterGuardErrorCode = RouterGuardErrorCode,
> extends RouterError {
  override readonly code: TCode;
  readonly guardName: string;
  declare readonly guardCode: TCode extends "GUARD_DENIED" ? string : undefined;
  declare readonly reason: TCode extends "GUARD_DENIED" ? string : undefined;

  constructor(code: TCode, message: string, options: GuardOptionsFor<TCode>) {
    super(code, message, options);
    this.name = "RouterGuardError";
    this.code = code;
    this.guardName = options.guardName;
    if (code === "GUARD_DENIED") {
      const denied = options as GuardOptionsFor<"GUARD_DENIED">;
      Object.defineProperties(this, {
        guardCode: Object.assign(Object.create(null), {
          value: denied.guardCode, enumerable: true, writable: false, configurable: false,
        }),
        reason: Object.assign(Object.create(null), {
          value: denied.reason, enumerable: true, writable: false, configurable: false,
        }),
      });
    }
  }
}

export type AnyRouterGuardError =
  | RouterGuardError<"GUARD_DENIED">
  | RouterGuardError<"GUARD_ERROR">;

export class RouterDispatchError extends RouterError {
  override readonly code: RouterDispatchErrorCode;

  constructor(code: RouterDispatchErrorCode, message: string, options?: ErrorOptions) {
    super(code, message, options);
    this.name = "RouterDispatchError";
    this.code = code;
  }
}

export function isRouterError(value: unknown): value is RouterError {
  try {
    return value instanceof RouterError;
  } catch {
    return false;
  }
}

export function isRouterGuardError(value: unknown): value is AnyRouterGuardError {
  try {
    return value instanceof RouterGuardError;
  } catch {
    return false;
  }
}

export function extractMessageMetadata(message: unknown): { category?: string; correlationId?: string } {
  const empty = (): { category?: string; correlationId?: string } => Object.create(null);
  try {
    if (!isPlainRecord(message)) return empty();
    const metadata = empty();
    for (const key of ["category", "correlationId"] as const) {
      const field = readOwnDataProperty(message, key);
      if (field.present && !field.accessor && isNonEmptyText(field.value)) {
        const descriptor = Object.assign(Object.create(null), {
          value: field.value, enumerable: true, writable: true, configurable: true,
        });
        Object.defineProperty(metadata, key, descriptor);
      }
    }
    return metadata;
  } catch {
    return empty();
  }
}
