import { types } from "node:util";

export const PROMISE_CTOR = Promise;
export const PROMISE_THEN = Promise.prototype.then;
export const REFLECT_APPLY = Reflect.apply;

const PROMISE_PROTO = Promise.prototype;
const PROMISE_SPECIES_DESC = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
const OBJECT_PROTO = Object.prototype;
const OBJECT_HAS_OWN = Object.hasOwn;
const OBJECT_GET_OWN_NAMES = Object.getOwnPropertyNames;
const OBJECT_GET_OWN_DESC = Object.getOwnPropertyDescriptor;
const OBJECT_DEFINE_PROP = Object.defineProperty;
const OBJECT_GET_PROTO = Object.getPrototypeOf;

function noop(): void {}

/**
 * Checks only the intrinsics required by `REFLECT_APPLY(PROMISE_THEN, value, [noop, noop])`:
 * `Promise.prototype.constructor` and `Promise[Symbol.species]`. Even if a caller replaces
 * `Promise.prototype.then`, the module-load-captured `PROMISE_THEN` remains safe to invoke.
 */
function hasSafeConstructorSpeciesIntrinsics(): boolean {
  const ctorDesc = OBJECT_GET_OWN_DESC(PROMISE_PROTO, "constructor");
  if (!ctorDesc || !OBJECT_HAS_OWN(ctorDesc, "value") || ctorDesc.value !== PROMISE_CTOR) {
    return false;
  }
  const speciesDesc = OBJECT_GET_OWN_DESC(PROMISE_CTOR, Symbol.species);
  if (!speciesDesc || !PROMISE_SPECIES_DESC) return false;
  if (OBJECT_HAS_OWN(speciesDesc, "value")) {
    return speciesDesc.value === PROMISE_CTOR;
  }
  return speciesDesc.get === PROMISE_SPECIES_DESC.get && speciesDesc.get !== undefined;
}

export function hasSafeSpeciesIntrinsics(): boolean {
  if (!hasSafeConstructorSpeciesIntrinsics()) return false;
  const thenDesc = OBJECT_GET_OWN_DESC(PROMISE_PROTO, "then");
  return Boolean(thenDesc && OBJECT_HAS_OWN(thenDesc, "value") && thenDesc.value === PROMISE_THEN);
}

export function hasUnmodifiedPromiseIntrinsics(): boolean {
  return !OBJECT_HAS_OWN(OBJECT_PROTO, "then") && hasSafeSpeciesIntrinsics();
}

export function isSafePlainNativePromise(value: unknown): value is Promise<unknown> {
  if (!types.isPromise(value) || types.isProxy(value)) return false;
  if (OBJECT_GET_PROTO(value) !== PROMISE_PROTO) return false;
  if (OBJECT_GET_OWN_NAMES(value).length !== 0) return false;
  if (OBJECT_GET_OWN_DESC(value, "then") !== undefined) return false;
  if (OBJECT_GET_OWN_DESC(value, "constructor") !== undefined) return false;
  if (OBJECT_GET_OWN_DESC(value, Symbol.species) !== undefined) return false;
  return true;
}

function isSafeConstructorDesc(desc: PropertyDescriptor): boolean {
  return OBJECT_HAS_OWN(desc, "value") && (desc.value === PROMISE_CTOR || desc.value === undefined);
}

function applyNativeThen(value: unknown): void {
  REFLECT_APPLY(PROMISE_THEN, value, [noop, noop]);
}

function withTemporaryConstructor(target: object, desc: PropertyDescriptor, fn: () => void): boolean {
  if (isSafeConstructorDesc(desc)) {
    fn();
    return true;
  }
  // Reconfigure in-place (never delete!) so restoration succeeds even on non-extensible objects.
  if (desc.configurable) {
    OBJECT_DEFINE_PROP(target, "constructor", {
      value: PROMISE_CTOR,
      writable: true,
      configurable: true,
    });
    try {
      fn();
    } finally {
      OBJECT_DEFINE_PROP(target, "constructor", desc);
    }
    return true;
  }
  if (OBJECT_HAS_OWN(desc, "value") && desc.writable) {
    const origValue = desc.value;
    OBJECT_DEFINE_PROP(target, "constructor", { value: PROMISE_CTOR });
    try {
      fn();
    } finally {
      OBJECT_DEFINE_PROP(target, "constructor", { value: origValue });
    }
    return true;
  }
  return false;
}

/**
 * Marks a rejected hostile native Promise as handled via the captured native
 * `Promise.prototype.then` (invoked through captured `Reflect.apply`, never dynamic `.call`),
 * without invoking user-defined `then` methods or `constructor` getters/subclasses and
 * without re-prototyping caller-owned instances.
 *
 * Works even when `Promise.prototype.then` has been replaced by caller code (since
 * `PROMISE_THEN` is captured at module load and only `Promise.prototype.constructor` +
 * `Promise[Symbol.species]` are read by `SpeciesConstructor`).
 *
 * Threat-Model Boundaries:
 * 1. ECMA-262 27.2.5.4 (`Promise.prototype.then`) always invokes `SpeciesConstructor`
 *    (`Get(promise, "constructor")`) before `PerformPromiseThen`. An immutable hostile
 *    own `constructor` (non-configurable getter or non-configurable non-writable value)
 *    cannot be bypassed without executing user code, so this helper declines to invoke it.
 * 2. Node `v8.promiseHooks.onInit` callbacks may execute synchronously during native
 *    `Promise.prototype.then`. Because subclass suppression never mutates the instance's
 *    prototype (`Object.setPrototypeOf` is never used), an `onInit` hook freezing or
 *    calling `Object.preventExtensions(parent)` on the Promise instance cannot prevent
 *    restoration of the prototype's `constructor` descriptor.
 */
export function suppressHostilePromiseRejection(value: unknown): void {
  if (!types.isPromise(value) || types.isProxy(value)) return;
  if (!hasSafeConstructorSpeciesIntrinsics()) return;

  try {
    const proto = OBJECT_GET_PROTO(value);
    const ownCtorDesc = OBJECT_GET_OWN_DESC(value, "constructor");

    // Case 1: Own `constructor` exists on the Promise instance.
    if (ownCtorDesc !== undefined) {
      withTemporaryConstructor(value, ownCtorDesc, () => applyNativeThen(value));
      return;
    }

    // Case 2: No own `constructor`; standard Promise.prototype or null prototype.
    if (proto === PROMISE_PROTO || proto === null) {
      applyNativeThen(value);
      return;
    }

    // Case 3: Subclass instance (both extensible and non-extensible/frozen).
    // Never mutate the instance's prototype; instead temporarily neutralize the first
    // inherited `constructor` owner on the prototype chain and restore identically in finally.
    let owner: object | null = proto;
    const seen = new Set<object>([value]);
    while (owner !== null && owner !== PROMISE_PROTO) {
      if (seen.has(owner) || types.isProxy(owner)) return;
      seen.add(owner);
      const ownerDesc = OBJECT_GET_OWN_DESC(owner, "constructor");
      if (ownerDesc !== undefined) {
        withTemporaryConstructor(owner, ownerDesc, () => applyNativeThen(value));
        return;
      }
      owner = OBJECT_GET_PROTO(owner);
    }
    if (owner === PROMISE_PROTO || owner === null) {
      applyNativeThen(value);
    }
  } catch {
    // Never propagate inspection failures from hostile objects.
  }
}
