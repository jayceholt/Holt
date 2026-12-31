import type { IngressGuardRegistry } from "./guard-registry.js";
import type { RouterHandlerRegistry } from "./handler-registry.js";
import type { IngressGuardFn } from "./types.js";

export interface NormalizedGuardOrigin {
  readonly rawGuard: unknown;
  readonly checkFn: unknown;
}

export const GENUINE_GUARD_REGISTRIES = new WeakSet<IngressGuardRegistry>();
export const GENUINE_HANDLER_REGISTRIES = new WeakSet<RouterHandlerRegistry<unknown>>();
export const NORMALIZED_GUARD_ORIGIN = new WeakMap<IngressGuardFn, NormalizedGuardOrigin>();
