import type { AssembledContext } from "./context.js";
import type { WorkerReceipt } from "./ledger.js";
import type { TimestampMs } from "./primitives.js";
import type { CardId } from "./task-card.js";

export interface CardSummary {
  readonly cardId: CardId;
  readonly title: string;
  readonly goal: string;
  readonly progress: string;
  readonly updatedAt: TimestampMs;
}

export type ForegroundRouteDecision =
  | { readonly kind: "quick" }
  | { readonly kind: "post"; readonly cardId: CardId }
  | { readonly kind: "create"; readonly title: string }
  | { readonly kind: "choose"; readonly cardIds: readonly CardId[] };

export interface ForegroundLlmPort {
  streamQuickReply(input: {
    readonly context: AssembledContext;
    readonly signal: AbortSignal;
  }): AsyncIterable<string>;

  routeByCardSummaries(input: {
    readonly context: AssembledContext;
    readonly cards: readonly CardSummary[];
    readonly signal: AbortSignal;
  }): Promise<ForegroundRouteDecision>;

  summarizeReceipt(input: {
    readonly receipt: Readonly<WorkerReceipt>;
    readonly signal: AbortSignal;
  }): Promise<string>;
}
