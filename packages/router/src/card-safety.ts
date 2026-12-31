import { types } from "node:util";
import { isValidSegmentId, type CardRouteProjection } from "@holt/contracts";
import { isPlainRecord } from "@holt/ingress-adapter";
import { RouterDispatchError } from "./errors.js";

export function invalid(code: "INVALID_CONFIG" | "INVALID_MESSAGE", field: string): never {
  throw new RouterDispatchError(code, `Invalid card routing ${field}`, Object.create(null));
}

// Snapshot own data only, including non-enumerable properties. Never consult inherited hints.
export function snapshot<T extends object>(input: T, field: string, config = false): T {
  const code = config ? "INVALID_CONFIG" : "INVALID_MESSAGE";
  if (types.isProxy(input) || !isPlainRecord(input)) invalid(code, field);
  const result = Object.create(null);
  for (const key of Reflect.ownKeys(input)) {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!descriptor || !Object.hasOwn(descriptor, "value") || types.isProxy(descriptor.value)) invalid(code, field);
    result[key] = descriptor.value;
  }
  return result;
}

export function checkMethod<A extends unknown[], R>(port: object, name: string): (...args: A) => R {
  if (!port || typeof port !== "object" || types.isProxy(port) || Array.isArray(port)) {
    invalid("INVALID_CONFIG", name);
  }
  for (let obj: object | null = port; obj !== null && obj !== Object.prototype; obj = Object.getPrototypeOf(obj)) {
    if (types.isProxy(obj)) invalid("INVALID_CONFIG", name);
    const descriptor = Object.getOwnPropertyDescriptor(obj, name);
    if (!descriptor) continue;
    if (!Object.hasOwn(descriptor, "value") || typeof descriptor.value !== "function" ||
        types.isProxy(descriptor.value)) invalid("INVALID_CONFIG", name);
    const fn = descriptor.value;
    return (...args) => Reflect.apply(fn, port, args);
  }
  invalid("INVALID_CONFIG", name);
}

export function denseArray<T>(raw: readonly T[], field: string): T[] {
  if (types.isProxy(raw) || !Array.isArray(raw) || Object.getPrototypeOf(raw) !== Array.prototype) {
    invalid("INVALID_MESSAGE", field);
  }
  const shadow = Object.getOwnPropertyDescriptor(raw, "toJSON");
  if (shadow && (shadow.enumerable || !Object.hasOwn(shadow, "value") || shadow.value !== undefined)) {
    invalid("INVALID_MESSAGE", field);
  }
  if (Reflect.ownKeys(raw).length !== raw.length + 1 + Number(!!shadow)) invalid("INVALID_MESSAGE", field);
  const result: T[] = [];
  for (let i = 0; i < raw.length; i++) {
    const d = Object.getOwnPropertyDescriptor(raw, String(i));
    if (!d || !Object.hasOwn(d, "value") || types.isProxy(d.value)) invalid("INVALID_MESSAGE", field);
    result.push(d.value);
  }
  return result;
}

function strings<T extends string>(raw: readonly T[], field: string) {
  const values = denseArray(raw, field);
  if (values.some(value => typeof value !== "string")) invalid("INVALID_MESSAGE", field);
  return Object.freeze(values);
}

export const clean = (v: unknown): v is string => typeof v === "string" && !!v.trim() && !/[\p{Cc}\p{Surrogate}]/u.test(v);
export const timestamp = (v: number) => Number.isFinite(v) && v >= 0;

export function snapshotCard(raw: CardRouteProjection): CardRouteProjection {
  const card = snapshot(raw, "card");
  if (!isValidSegmentId(card.cardId) || !Number.isSafeInteger(card.revision) || card.revision < 0 ||
      ![card.cardNo, card.title, card.brief, card.workspaceId].every(clean) ||
      !["open", "working", "waiting", "archived"].includes(card.state) ||
      (card.kind !== "interactive" && card.kind !== "inspection") ||
      (card.mergedInto !== undefined && !isValidSegmentId(card.mergedInto)) ||
      !timestamp(card.updatedAt) || (card.closedAt !== undefined && !timestamp(card.closedAt))) {
    invalid("INVALID_MESSAGE", "card");
  }
  for (const key of ["mergedInto", "closedAt"]) {
    if (!Object.hasOwn(card, key) && key in raw) invalid("INVALID_MESSAGE", key);
  }
  return Object.freeze({
    __proto__: null, cardId: card.cardId, revision: card.revision, cardNo: card.cardNo, title: card.title,
    brief: card.brief, state: card.state, kind: card.kind, workspaceId: card.workspaceId,
    updatedAt: card.updatedAt, closedAt: card.closedAt, mergedInto: card.mergedInto,
    filePaths: strings(card.filePaths, "filePaths"),
    artifactNames: strings(card.artifactNames, "artifactNames"),
    artifactRefs: strings(card.artifactRefs, "artifactRefs"),
  });
}

export function compareIds(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function freshId(allocate: () => string, used: ReadonlySet<string>) {
  const id = allocate();
  if (typeof id !== "string" || !isValidSegmentId(id) || used.has(id)) invalid("INVALID_CONFIG", "allocated card ID");
  return id;
}
