import { types } from "node:util";
import { isValidSegmentId } from "./primitives.js";
import type { ValidationResult } from "./validators.js";

export function fields(input: unknown): Record<string, unknown> | undefined {
  if (!input || typeof input !== "object" || types.isProxy(input) || Array.isArray(input)) return;
  const proto = Object.getPrototypeOf(input);
  if (proto !== null && proto !== Object.prototype) return;
  const data = Object.create(null);
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== "string" || key === "__proto__") return;
    const desc = Object.getOwnPropertyDescriptor(input, key);
    if (!desc?.enumerable || !Object.hasOwn(desc, "value") || types.isProxy(desc.value)) return;
    data[key] = desc.value;
  }
  return data;
}

export function only(data: object, ...keys: string[]) {
  return Object.keys(data).every(key => keys.includes(key));
}

export function clean(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !/[\0\p{Surrogate}]/u.test(value);
}

export function segment(value: unknown): value is string {
  return typeof value === "string" && isValidSegmentId(value);
}

export function integer(value: unknown, min = 0): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min;
}

export function success<T extends object>(value: T): ValidationResult<T> {
  return { ok: true, value: freezeRecord(value) };
}

export function failure(message: string): ValidationResult<never> {
  return { ok: false, errors: [message] };
}

// Copy only validated own fields. A null prototype also isolates omitted fields.
export function freezeRecord<T extends object>(value: T): Readonly<T> {
  return Object.freeze(Object.assign(Object.create(null), value));
}
