import { isValidSegmentId, type CardSummary, type ForegroundRouteDecision } from "@holt/contracts";

export class InvalidForegroundDecision extends Error {
  constructor() { super("PROVIDER_INVALID_OUTPUT"); }
}

export function validateForegroundDecision(raw: unknown, cards: readonly CardSummary[]): ForegroundRouteDecision {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const d = raw as Record<string, unknown>;
    const keys = Reflect.ownKeys(d);
    const exact = (...names: string[]) => keys.length === names.length && names.every(k => keys.includes(k));
    const allowed = (id: unknown): id is string => typeof id === "string" && isValidSegmentId(id)
      && cards.some(c => c.cardId === id);
    if (d.kind === "quick" && exact("kind")) return { kind: "quick" };
    if (d.kind === "post" && exact("kind","cardId") && allowed(d.cardId)) return { kind: "post", cardId: d.cardId };
    if (d.kind === "create" && exact("kind","title") && typeof d.title === "string" &&
        d.title.trim() && Array.from(d.title).length <= 120 && !/[\0\p{Surrogate}]/u.test(d.title))
      return { kind: "create", title: d.title.trim() };
    if (d.kind === "choose" && exact("kind","cardIds") && Array.isArray(d.cardIds) &&
        d.cardIds.length >= 1 && d.cardIds.length <= 8 && new Set(d.cardIds).size === d.cardIds.length &&
        [...d.cardIds].every(allowed)) return { kind: "choose", cardIds: [...d.cardIds] };
  }
  throw new InvalidForegroundDecision();
}
