import type { ErrorCode } from "@holt/contracts";

const statuses = {
  INVALID_REQUEST: 400, UNAUTHORIZED: 401, FORBIDDEN: 403, NOT_FOUND: 404,
  VERSION_CONFLICT: 409, IDEMPOTENCY_CONFLICT: 409, MESSAGE_NOT_PENDING: 409,
  ATTEMPT_CHANGED: 409, CARD_ARCHIVED: 409, CHOICE_EXPIRED: 410, RESYNC_REQUIRED: 409,
  PAYLOAD_TOO_LARGE: 413, RATE_LIMITED: 429, UNAVAILABLE: 503, INTERNAL_ERROR: 500,
} satisfies Record<ErrorCode, number>;

export class ControlPlaneFault extends Error {
  constructor(readonly code: ErrorCode, readonly currentRevision?: number,
    readonly status: number = statuses[code]) { super(code); }
}

export function fail(code: ErrorCode, revision?: number): never {
  throw new ControlPlaneFault(code, revision);
}

export function check(valid: unknown): asserts valid {
  if (!valid) fail("INVALID_REQUEST");
}
