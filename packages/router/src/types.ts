import type {
  DownstreamIngressPort,
  IngressCategory,
  UnifiedCommandMessage,
  UnifiedIngressMessage,
  UnifiedPromptMessage,
  UnifiedWakeMessage,
} from "@holt/ingress-adapter";

export interface IngressMessageByCategory {
  readonly prompt: UnifiedPromptMessage;
  readonly command: UnifiedCommandMessage;
  readonly scheduled_wake: UnifiedWakeMessage;
}

export type GuardVerdict =
  | { readonly allow: true }
  | { readonly allow: false; readonly code: string; readonly reason: string };

export type IngressGuardFn = (
  message: UnifiedIngressMessage,
) => GuardVerdict | Promise<GuardVerdict>;

export type IngressGuard =
  | IngressGuardFn
  | { readonly check: IngressGuardFn };

export interface RouterCategoryHandler<
  TCategory extends IngressCategory,
  TResult = unknown,
> {
  readonly category: TCategory;
  readonly handle: (
    message: IngressMessageByCategory[TCategory],
    context?: import("./ingress-completion.js").IngressClaimContext,
  ) => Promise<TResult>;
}

export type AnyRouterCategoryHandler<TResult = unknown> = {
  [C in IngressCategory]: RouterCategoryHandler<C, TResult>;
}[IngressCategory];

export type RouterPort<TResult = unknown> = DownstreamIngressPort<TResult>;
