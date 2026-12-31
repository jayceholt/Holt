import type { SteerMsg, TaskCoordinatorPort } from "@holt/contracts";
import type { WorkerSteerPort, WorkerSteerReceipt } from "./ports.js";

const rejections = new Set(["card_not_found", "card_terminal", "attempt_mismatch", "invalid_command"]);

export class CardSteerAdapter implements WorkerSteerPort {
  constructor(private readonly coordinator: TaskCoordinatorPort, private readonly sourceEventId: string) {
    if (!sourceEventId.trim() || sourceEventId.includes("\0")) throw new RangeError("Invalid sourceEventId");
  }

  async steer(message: Readonly<SteerMsg>): Promise<WorkerSteerReceipt> {
    const { steerId, taskId, nodeId, guidance, interruptCurrentTool } = message;
    try {
      await this.coordinator.submit({ kind: "steer", taskId, sourceEventId: this.sourceEventId,
        guidance, interruptCurrentTool });
      return { steerId, taskId, nodeId, accepted: true };
    } catch (error) {
      if (error && typeof error === "object" && "message" in error && typeof error.message === "string" &&
          (("isBusinessRejection" in error && error.isBusinessRejection === true) ||
           ("code" in error && typeof error.code === "string" && rejections.has(error.code)))) {
        return { steerId, taskId, nodeId, accepted: false, reason: error.message };
      }
      throw error;
    }
  }
}
