import type { DatabaseSync } from "node:sqlite";
import { inImmediateTx, registerDbOwner, requireTransaction } from "./transaction.js";

export class ControlStreamClockError extends Error {
  override name = "ControlStreamClockError";
}

export class SqliteStreamClock {
  constructor(private readonly db: DatabaseSync) {
    registerDbOwner(this, db);
  }

  currentEpoch(): number {
    const epoch = this.db.prepare("SELECT epoch FROM control_stream_clock WHERE singleton = 1").get()?.epoch;
    if (typeof epoch !== "number") throw new ControlStreamClockError("Missing control stream clock singleton");
    return epoch;
  }

  allocateEpoch(): number {
    return inImmediateTx(this.db, () => this.allocateEpochInTx());
  }

  allocateEpochInTx(): number {
    requireTransaction(this.db);
    const epoch = this.db.prepare(`UPDATE control_stream_clock SET epoch = epoch + 1
      WHERE singleton = 1 AND epoch < 9007199254740991 RETURNING epoch`).get()?.epoch;
    if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch <= 0) {
      throw new ControlStreamClockError("Control stream clock missing or exhausted");
    }
    return epoch;
  }
}
