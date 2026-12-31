import { types } from "node:util";
import { validateCardDeliveryPlan, type CardDeliveryPlan, type CardId, type EngineModel,
  type StaticPrefixSpec, type TaskDispatch, type TaskCardSpec } from "@holt/contracts";
import { isPlainRecord, readOwnDataProperty } from "@holt/ingress-adapter";
import type { CardDeliveryPlanOutcome } from "./ports.js";

export function hasCardDeliveryPlanKind(value: unknown): boolean {
  if (value === null || typeof value !== "object" || types.isProxy(value)) return false;
  const kind = readOwnDataProperty(value, "kind");
  return kind.present && !kind.accessor && kind.value === "card_delivery_plan";
}

export function isCardDeliveryPlanOutcome(value: unknown): value is CardDeliveryPlanOutcome {
  if (!hasCardDeliveryPlanKind(value) || !isPlainRecord(value)) return false;
  const plan = readOwnDataProperty(value, "plan");
  return plan.present && !plan.accessor && validateCardDeliveryPlan(plan.value).ok;
}

type Plan<K extends CardDeliveryPlan["kind"]> = Extract<CardDeliveryPlan, { kind: K }>;

function checked<K extends CardDeliveryPlan["kind"]>(input: CardDeliveryPlan & { kind: K }): Plan<K> {
  // The contract validates the entire create spec (including its worker prefix) and freezes a copy.
  const result = validateCardDeliveryPlan(input);
  if (!result.ok) throw new RangeError(result.errors.join(", "));
  return result.value as Plan<K>;
}

export function buildDirectCardDeliveryPlan(cardId: CardId, guidance: string): Plan<"direct"> {
  return checked({ kind: "direct", cardId, guidance });
}

export function buildExplicitBroadcastPlan(cardIds: Plan<"explicit_broadcast">["cardIds"], guidance: string): Plan<"explicit_broadcast"> {
  return checked({ kind: "explicit_broadcast", cardIds, guidance });
}

type CreateInput = Omit<TaskDispatch, "memoryHints" | "constraints"> &
  Pick<TaskCardSpec, "taskKind" | "expectedHorizon" | "acceptanceCriteria"> & {
    model: string;
    prefix: StaticPrefixSpec;
    guidance: string;
    constraints: readonly string[];
    scopeSummary?: string;
    paths?: readonly string[];
    fallbacks?: readonly EngineModel[];
    memoryHints?: readonly string[];
  };

export function buildCreateCardDeliveryPlan(input: CreateInput): Plan<"create"> {
  const { taskId, sessionId, nodeId, engine, model, workspaceRef, taskKind, goal, constraints,
    acceptanceCriteria, expectedHorizon, scopeSummary = Array.from(goal).slice(0, 512).join(""),
    paths = [], fallbacks = [], prefix, guidance, createdAt, memoryHints = [] } = input;
  return checked({ kind: "create", guidance,
    dispatch: { taskId, sessionId, nodeId, engine, workspaceRef, goal, constraints: [...constraints],
      memoryHints: [...memoryHints], createdAt },
    spec: { taskKind, acceptanceCriteria, expectedHorizon, scopeSummary, paths, fallbacks, prefix,
      preferred: { engine, model } },
  });
}
