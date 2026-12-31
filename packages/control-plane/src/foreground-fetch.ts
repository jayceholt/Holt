import { isValidSegmentId, isValidArtifactUri, type ForegroundLlmPort, type ForegroundLlmPortV1 } from "@holt/contracts";
import { validateForegroundDecision } from "@holt/router";
import { buildForegroundPrompt } from "./foreground-prompts.js";
import { sqliteText } from "@holt/state-store";
import { checkedChoice, invalidOutput, ProviderFailure, readProviderSse } from "./provider-sse.js";

export interface ForegroundFetchConfig {
  timeoutSignal?: (ms: number) => AbortSignal;
  endpoint: string;
  model: string;
  apiKey: string;
  routeTimeoutMs?: number;
  replyTimeoutMs?: number;
  receiptTimeoutMs?: number;
  routeMaxBytes?: number;
  replyMaxBytes?: number;
  receiptMaxBytes?: number;
  maxFrameBytes?: number;
}

async function completion(body: ReadableStream<Uint8Array>, limit: number) {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0, json = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit * 6 + 8192) invalidOutput();
      try { json += decoder.decode(value, { stream: true }); } catch { invalidOutput(); }
    }
    try {
      const result = JSON.parse(json + decoder.decode());
      const text = checkedChoice(result, false).item.content;
      if (!result.error && typeof text === "string" && sqliteText(text).trim() && Buffer.byteLength(text) <= limit) return text;
    } catch { /* sanitize malformed provider responses */ }
    return invalidOutput();
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function createForegroundFetch(config: ForegroundFetchConfig): ForegroundLlmPortV1 {
  const { endpoint, apiKey, model, routeTimeoutMs = 4000, replyTimeoutMs = 30000, receiptTimeoutMs = 5000,
    routeMaxBytes = 8192, replyMaxBytes = 65536, receiptMaxBytes = 4096, maxFrameBytes = 131072 } = config;
  for (const n of [routeTimeoutMs, replyTimeoutMs, receiptTimeoutMs, routeMaxBytes, replyMaxBytes, receiptMaxBytes, maxFrameBytes])
    if (!Number.isSafeInteger(n) || n < 1 || n > 2147483647) throw new RangeError("Invalid provider budget");

  async function* request(input: Parameters<typeof buildForegroundPrompt>[0], caller: AbortSignal,
    timeoutMs: number, maxOutputBytes: number) {
    const timeout = config.timeoutSignal?.(timeoutMs) ?? AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([caller, timeout]);
    const stream = input.operation === "quickReply";
    const body = JSON.stringify({ model, messages: buildForegroundPrompt(input).messages, stream });
    let emitted = false;
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await fetch(endpoint, { method: "POST", redirect: "error", signal, body,
          headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json",
            Accept: stream ? "text/event-stream" : "application/json" } });
        if (!response.ok || !response.body) {
          await response.body?.cancel().catch(() => {});
          if (!attempt && [429,500,502,503,504].includes(response.status)) continue;
          throw new ProviderFailure("PROVIDER_UNAVAILABLE");
        }
        if (stream || response.headers.get("content-type")?.startsWith("text/event-stream")) {
          for await (const text of readProviderSse(response.body, { maxFrameBytes, maxOutputBytes })) {
            emitted = true;
            yield text;
          }
        } else yield await completion(response.body, maxOutputBytes);
        return;
      } catch (error) {
        if (signal.aborted) throw new ProviderFailure(caller.aborted ? "PROVIDER_CANCELLED" : "PROVIDER_TIMEOUT");
        if (error instanceof ProviderFailure) throw error;
        if (attempt || emitted) throw new ProviderFailure(emitted ? "PROVIDER_STREAM_TRUNCATED" : "PROVIDER_UNAVAILABLE");
      }
    }
  }

  return {
    streamQuickReply({ context, signal }) {
      return request({ operation: "quickReply", context }, signal, replyTimeoutMs, replyMaxBytes);
    },
    async routeByCardSummaries({ context, cards, signal }) {
      let text = "";
      for await (const part of request({ operation: "routeByCardSummaries", context, cards }, signal,
        routeTimeoutMs, routeMaxBytes)) text += part;
      let parsed;
      try { parsed = JSON.parse(text); } catch { return invalidOutput(); }
      return validateForegroundDecision(parsed, cards);
    },
    async summarizeReceipt({ receipt, signal }) {
      try {
        let text = "";
        for await (const part of request({ operation: "summarizeReceipt", receipt }, signal,
          receiptTimeoutMs, receiptMaxBytes)) text += part;
        if (sqliteText(text).trim()) return text.trim();
      } catch { /* Keep the sanitized worker summary. */ }
      return receipt.summary;
    },
  };
}

export function createLegacyReceiptSummarizer(port: ForegroundLlmPortV1,
  lookup?: (id: string) => { fence: { nodeId: string }; finishedAt: number }): ForegroundLlmPort {
  return { async summarizeReceipt(input, { signal }) {
    if (!isValidSegmentId(input.taskId) || !input.summary?.trim() ||
        !input.artifactRefs.every(ref => isValidArtifactUri(ref))) invalidOutput();
    // Progress has no terminal WorkerReceipt status. Preserve its original meaning.
    if (input.phase === "progress") return { text: input.summary };
    if (input.outcome !== "settled" || !lookup) return { text: input.summary };
    const { fence: { nodeId }, finishedAt } = lookup(input.receiptId);
    try {
      const text = await port.summarizeReceipt({ signal, receipt: {
        taskId: input.taskId, nodeId, engine: input.engine, status: input.phase,
        summary: input.summary, artifactRefs: [...input.artifactRefs], finishedAt,
      } });
      if (typeof text === "string" && sqliteText(text).trim() && Buffer.byteLength(text) <= 4096)
        return { text };
    } catch { /* Use the original report. */ }
    return { text: input.summary };
  } };
}
