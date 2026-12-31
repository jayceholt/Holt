import { sqliteText } from "./sqlite.js";

export function integer(value: unknown, min = 0): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    throw new RangeError(`Expected a safe integer >= ${min}`);
  }
}

export function nonblank(value: unknown): asserts value is string {
  if (typeof value !== "string" || !sqliteText(value).trim()) throw new TypeError("Expected nonblank text");
}

export function object(value: unknown): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
    throw new TypeError("Expected a plain JSON object");
  }
}

// Reject values JSON.stringify would silently coerce or discard. Sort object
// keys recursively so equivalent requests hash identically.
export function canonicalJson(value: unknown, ancestors = new Set<object>()): string {
  if (typeof value === "string") return JSON.stringify(sqliteText(value));
  if (value === null || typeof value === "boolean" || Number.isFinite(value)) return JSON.stringify(value);
  if (typeof value !== "object" || ancestors.has(value)) throw new TypeError("Invalid JSON value");
  ancestors.add(value);
  const array = Array.isArray(value);
  if (!array) object(value);
  const keys = Object.keys(value);
  if (Reflect.ownKeys(value).length !== keys.length + Number(array) || (array && keys.length !== value.length)) {
    throw new TypeError("Invalid JSON properties");
  }
  if (!array) keys.sort();
  const parts = keys.map((key, i) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor) || (array && key !== String(i))) {
      throw new TypeError("Invalid JSON property");
    }
    const json = canonicalJson(descriptor.value, ancestors);
    return array ? json : JSON.stringify(sqliteText(key)) + ":" + json;
  });
  ancestors.delete(value);
  return array ? "[" + parts.join(",") + "]" : "{" + parts.join(",") + "}";
}
