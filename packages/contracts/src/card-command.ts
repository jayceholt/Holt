import type { AttemptId, CardId } from "./task-card.js";
import type { NodeId } from "./primitives.js";
import type { WorkerEngine } from "./node.js";
import type { ValidationResult } from "./validators.js";
import { clean, failure, fields, integer, only, segment, success } from "./card-validation.js";

export interface CardRef {
  readonly cardId: CardId;
  readonly revision: number;
}

interface RevisionCommand {
  readonly cardId: CardId;
  readonly expectedRevision: number;
}

interface MessageCommand extends RevisionCommand {
  readonly originSeq: number;
  readonly expectedMessageRevision: number;
}

export type CardCommand =
  | (RevisionCommand & { readonly op: "stop"; readonly expectedAttemptId: AttemptId })
  | (MessageCommand & { readonly op: "withdraw_msg" })
  | (MessageCommand & { readonly op: "reroute_msg"; readonly target: CardRef })
  | (RevisionCommand & { readonly op: "new_attempt"; readonly reason: string; readonly engine?: WorkerEngine })
  | (RevisionCommand & { readonly op: "reassign"; readonly nodeId: NodeId; readonly engine: WorkerEngine })
  | (RevisionCommand & { readonly op: "archive" })
  | { readonly op: "status"; readonly cardId: CardId }
  | { readonly op: "pick_candidate"; readonly promptSeq: number; readonly cardId: CardId }
  | (RevisionCommand & { readonly op: "merge_cards"; readonly target: CardRef; readonly reopenTarget?: boolean });

export type CardCommandOp = CardCommand["op"];
export const CARD_COMMAND_OPS = Object.freeze([
  "stop", "withdraw_msg", "reroute_msg", "new_attempt", "reassign", "archive", "status",
  "pick_candidate", "merge_cards",
] as const satisfies readonly CardCommandOp[]);

export type LifecycleCommand = Extract<CardCommand, {
  op: "stop" | "new_attempt" | "reassign" | "archive" | "merge_cards";
}>;

export function validateCardRef(input: unknown): ValidationResult<CardRef> {
  const data = fields(input);
  if (!data || !only(data, "cardId", "revision") || !segment(data.cardId) || !integer(data.revision)) {
    return failure("Invalid CardRef");
  }
  return success({ cardId: data.cardId, revision: data.revision });
}

function isEngine(value: unknown): value is WorkerEngine {
  return value === "pi" || value === "codex" || value === "agy";
}

export function validateCardCommand(input: unknown): ValidationResult<CardCommand> {
  const data = fields(input);
  if (!data || !segment(data.cardId)) return failure("Invalid card command or cardId");
  const { op, cardId, expectedRevision, promptSeq, engine, reason, nodeId, expectedAttemptId,
    originSeq, expectedMessageRevision, reopenTarget } = data;
  if (op === "status" && only(data, "op", "cardId")) return success<CardCommand>({ op, cardId });
  if (op === "pick_candidate" && only(data, "op", "cardId", "promptSeq") && integer(promptSeq, 1)) {
    return success<CardCommand>({ op, cardId, promptSeq });
  }
  if (!integer(expectedRevision)) return failure("Invalid expectedRevision");
  const base = { cardId, expectedRevision };
  const allowed = (...keys: string[]) => only(data, "op", "cardId", "expectedRevision", ...keys);
  switch (op) {
    case "archive":
      if (allowed()) return success<CardCommand>({ op, ...base });
      break;
    case "stop":
      if (allowed("expectedAttemptId") && segment(expectedAttemptId)) {
        return success<CardCommand>({ op, ...base, expectedAttemptId });
      }
      break;
    case "new_attempt":
      if (allowed("reason", "engine") && clean(reason) && (engine === undefined || isEngine(engine))) {
        return success<CardCommand>({ op, ...base, reason, ...(engine === undefined ? {} : { engine }) });
      }
      break;
    case "reassign":
      if (allowed("nodeId", "engine") && segment(nodeId) && isEngine(engine)) {
        return success<CardCommand>({ op, ...base, nodeId, engine });
      }
      break;
    case "withdraw_msg":
    case "reroute_msg": {
      if (!integer(originSeq, 1) || !integer(expectedMessageRevision, 1)) break;
      const message = { ...base, originSeq, expectedMessageRevision };
      if (op === "withdraw_msg") {
        if (allowed("originSeq", "expectedMessageRevision")) return success<CardCommand>({ op, ...message });
        break;
      }
      const target = validateCardRef(data.target);
      if (allowed("originSeq", "expectedMessageRevision", "target") && target.ok && target.value.cardId !== cardId) {
        return success<CardCommand>({ op, ...message, target: target.value });
      }
      break;
    }
    case "merge_cards": {
      const target = validateCardRef(data.target);
      if (allowed("target", "reopenTarget") && target.ok && target.value.cardId !== cardId &&
          (reopenTarget === undefined || typeof reopenTarget === "boolean")) {
        return success<CardCommand>({ op, ...base, target: target.value,
          ...(reopenTarget === undefined ? {} : { reopenTarget }) });
      }
      break;
    }
  }
  return failure("Invalid card command fields");
}

export function parseCardCommand(input: unknown): CardCommand {
  const result = validateCardCommand(input);
  if (!result.ok) throw new RangeError(result.errors.join(", "));
  return result.value;
}
