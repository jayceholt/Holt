import { validateReceiptIntake } from "@holt/contracts";
import type { WorkerReceiptSinkPort } from "@holt/engine-gateway";
import type { IntakePorts, RelayPorts } from "./ports.js";
import { verifyArtifacts } from "./receipt-validator.js";

export async function scan(ports: RelayPorts, stage: "received" | "generate" | "deliver",
  visit: (id: string) => Promise<void>, session?: string, signal?: AbortSignal) {
  let cursor: { createdAt: number; eventId: string } | undefined;
  const now = ports.now();
  for (;;) {
    if (signal?.aborted) return;
    const page = ports.store.scanReceipts(stage, now, cursor, 256, session);
    for (const row of page) {
      if (signal?.aborted) return;
      cursor = row;
      try { await visit(row.eventId); }
      catch (error) { ports.alarm(error, row.eventId); }
    }
    if (page.length < 256) return;
  }
}

export class MailboxRelay implements WorkerReceiptSinkPort {
  constructor(private readonly ports: IntakePorts) {}

  async submit(input: unknown) {
    const { store, authorize, now, alarm } = this.ports;
    try {
      const checked = validateReceiptIntake(input);
      if (!checked.ok || authorize(checked.value) !== true) throw new Error("Untrusted receipt");
      const { eventId } = store.persistReceipt(checked.value, now);
      return await this.settle(eventId);
    } catch (error) { alarm(error); throw error; }
  }

  private async settle(eventId: string) {
    const { store, artifacts, attempts, cardInbox, now } = this.ports;
    const { record, envelope } = store.readReceipt(eventId);
    if (record.outcome !== "received" || record.retryAt > now()) return { outcome: record.outcome };
    const proof = await verifyArtifacts(artifacts, envelope);
    const result = store.settleReceipt({ eventId, now, expectedPayloadHash: record.payloadHash,
      attempts, cardInbox, artifactStatus: proof.kind,
      recheck: proof.kind === "verified" ? () => proof.recheck() : undefined });
    if (result.kind === "invalid") this.ports.alarm(new Error("Invalid receipt artifact"), eventId);
    return { outcome: result.kind === "already_settled" ? result.outcome : result.kind };
  }

  alarm(error: unknown, eventId?: string) {
    this.ports.alarm(error, eventId);
  }

  recoverReceived() {
    return scan(this.ports, "received", async id => { await this.settle(id); });
  }
}
