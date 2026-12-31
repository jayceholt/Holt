import { setTimeout as delay } from "node:timers/promises";
import type { ForegroundLlmPort, ReceiptReadyEvent, ReceiptSummaryInput } from "@holt/contracts";
import type { Deliver, RelayPorts } from "./ports.js";
import { verifyArtifacts } from "./receipt-validator.js";
import { scan } from "./relay.js";

interface ReportPorts extends RelayPorts {
  llm: ForegroundLlmPort;
  deliver: Deliver;
  // Site-specific secrets and private identifiers are known to the host.
  redact(text: string): string;
}

function safe(text: string, redact: ReportPorts["redact"]) {
  const normalize = (value: string) => value.replace(/[\p{Cc}\p{Cf}]/gu, "");
  const sensitive = /stderr|tool.?args|arguments|token\b|bearer\s|password|secret|api.?key|session.?id|private key|sk-[\w-]+|[{}]/i;
  let value = normalize(text);
  // A host replacement can itself join fragments or introduce controls.
  for (let pass = 0; pass < 3; pass++) {
    if (sensitive.test(value)) return "[已隐藏]";
    const next = normalize(redact(value)).slice(0, 4096);
    if (next === value) return value;
    value = next;
  }
  return "[已隐藏]";
}

export class ReportPump {
  constructor(private readonly ports: ReportPorts) {}

  private async generate(eventId: string, signal?: AbortSignal) {
    if (signal?.aborted) return;
    const { store, now, artifacts, llm, redact, alarm } = this.ports;
    const lease = store.claimReportGeneration({ eventId, now, leaseUntil: now() + 45000 });
    if (!lease.claimed) return;
    let modelFailed = false;
    const owned = { eventId, now, leaseToken: lease.leaseToken };
    try {
      const { record, envelope: e, goal, acceptanceCriteria } = store.readReceipt(eventId);
      const { outcome } = lease;
      let reportText: string;
      if (outcome === "invalid" || outcome === "stale") {
        reportText = outcome === "invalid" ? "产物归属校验失败，回执已隔离。" : "运行代际已失效，回执未应用。";
      } else {
        const proof = await verifyArtifacts(artifacts, e);
        if (proof.kind !== "verified" || proof.recheck() !== "verified") throw new Error("Snapshot unavailable");
        const safeRefs = e.artifactRefs.filter(ref => safe(ref, redact) === ref);
        const input: ReceiptSummaryInput = {
          receiptId: safe(eventId, redact), taskId: safe(e.fence.taskId, redact), attemptId: safe(e.fence.attemptId, redact), engine: e.engine,
          phase: e.phase, outcome, goal: safe(goal, redact), acceptanceCriteria: acceptanceCriteria.map(v => safe(v, redact)),
          summary: safe(e.summary, redact), artifactRefs: safeRefs, tokenUsage: e.tokenUsage,
        };
        const controller = new AbortController();
        signal?.throwIfAborted();
        const cancel = () => controller.abort();
        signal?.addEventListener("abort", cancel, { once: true });
        let timer: NodeJS.Timeout | undefined;
        try {
          const timeout = new Promise<never>((_, reject) => {
            controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
            timer = setTimeout(cancel, 30000);
          });
          const result = await Promise.race([llm.summarizeReceipt(input, { signal: controller.signal }), timeout]);
          reportText = safe(result.text, redact).trim();
          if (!reportText) throw new Error("Empty report");
        } catch (error) {
          signal?.throwIfAborted();
          modelFailed = true;
          if (record.retryCount < 2) throw error;
          alarm(error, eventId);
          reportText = `任务 ${e.fence.taskId} · ${e.engine} · ${e.phase} / ${outcome} · 已验证产物 ${e.artifactRefs.length} 项`;
        } finally { clearTimeout(timer); signal?.removeEventListener("abort", cancel); }
        if (proof.recheck() !== "verified") throw new Error("Snapshot changed");
      }
      store.saveReport({ ...owned, reportText: safe(reportText, redact), expectedPayloadHash: record.payloadHash, fallback: modelFailed });
    } catch (error) {
      store.releaseReportLease({ ...owned, modelFailed, retryAt: now() + 5000 });
      if (!signal?.aborted) throw error;
    }
  }

  async project(eventId: string, session?: string) {
    const { store, artifacts } = this.ports;
    const { envelope: e, record: r, sessionId, free } = store.readReceipt(eventId);
    const { outcome } = r;
    if ((session !== undefined && sessionId !== session) || !r.reportText || r.ackedAt !== null ||
        outcome === "received" || (!free && (outcome === "settled" || outcome === "invalid"))) return;
    const refs = outcome === "invalid" || outcome === "stale" ? [] : e.artifactRefs;
    const proof = await verifyArtifacts(artifacts, { ...e, artifactRefs: refs });
    if (proof.kind !== "verified" || proof.recheck() !== "verified") throw new Error("Cannot publish artifact");
    const latest = store.readReceipt(eventId);
    if (latest.record.ackedAt !== null || latest.sessionId !== sessionId || latest.record.payloadHash !== r.payloadHash) return;
    const event: ReceiptReadyEvent = { type: "receipt.ready", engine: e.engine, eventId, sessionId, taskId: e.fence.taskId,
      attemptId: e.fence.attemptId, outcome, phase: e.phase, report: r.reportText, timestamp: r.createdAt,
      artifactRefs: refs, tokenUsage: e.tokenUsage };
    return { event, proof };
  }

  replay(deliver: Deliver = this.ports.deliver, session?: string, signal?: AbortSignal) {
    return scan(this.ports, "deliver", async id => {
      const projection = await this.project(id, session);
      if (projection && !signal?.aborted) await deliver(projection.event);
    }, session, signal);
  }

  start() {
    const controller = new AbortController();
    const { signal } = controller;
    const done = (async () => {
      while (!signal.aborted) {
        try { await this.run(signal); }
        catch (error) { this.ports.alarm(error); }
        if (!signal.aborted) await delay(5000, undefined, { signal, ref: false }).catch(() => {});
      }
    })();
    return { stop() { controller.abort(); return done; } };
  }

  async run(signal?: AbortSignal) {
    await scan(this.ports, "generate", id => this.generate(id, signal), undefined, signal);
    if (!signal?.aborted) await this.replay(undefined, undefined, signal);
  }
}
