import type { IngressCategory } from "@holt/ingress-adapter";
import { RouterDispatchError } from "./errors.js";
import { GENUINE_HANDLER_REGISTRIES } from "./registry-brand.js";
import type { AnyRouterCategoryHandler, RouterCategoryHandler } from "./types.js";

const VALID_CATEGORIES = new Set<string>(["prompt", "command", "scheduled_wake"]);

function nullOptions<T extends object>(value: T): T {
  return Object.assign(Object.create(null), value);
}

export class RouterHandlerRegistry<TResult = unknown> {
  private readonly handlers = new Map<IngressCategory, AnyRouterCategoryHandler<TResult>>();

  constructor() {
    GENUINE_HANDLER_REGISTRIES.add(this as RouterHandlerRegistry<unknown>);
  }

  register(handler: AnyRouterCategoryHandler<TResult>): void {
    let category: unknown;
    let handle: unknown;
    try {
      // Check Array.isArray first so revoked callable proxies also throw into catch with cause.
      if (!Array.isArray(handler) && handler !== null && typeof handler === "object") {
        ({ category, handle } = handler);
      }
    } catch (cause) {
      throw new RouterDispatchError(
        "INVALID_CONFIG",
        "Invalid category handler configuration",
        nullOptions({ cause }),
      );
    }

    if (typeof category !== "string" || !VALID_CATEGORIES.has(category) || typeof handle !== "function") {
      throw new RouterDispatchError(
        "INVALID_CONFIG",
        "Handler must declare a valid category and handle function",
        nullOptions({}),
      );
    }
    if (this.handlers.has(category as IngressCategory)) {
      throw new RouterDispatchError(
        "DUPLICATE_HANDLER",
        "Handler already registered for category",
        nullOptions({ category }),
      );
    }
    this.handlers.set(category as IngressCategory, handler);
  }

  get<TCategory extends IngressCategory>(
    category: TCategory,
  ): RouterCategoryHandler<TCategory, TResult> | undefined {
    if (typeof category !== "string" || !VALID_CATEGORIES.has(category)) return undefined;
    return this.handlers.get(category) as RouterCategoryHandler<TCategory, TResult> | undefined;
  }

  has(category: IngressCategory): boolean {
    return typeof category === "string" && this.handlers.has(category as IngressCategory);
  }

  unregister(category: IngressCategory): boolean {
    if (typeof category !== "string") return false;
    return this.handlers.delete(category as IngressCategory);
  }

  listCategories(): readonly IngressCategory[] {
    return Object.freeze([...this.handlers.keys()]);
  }
}
