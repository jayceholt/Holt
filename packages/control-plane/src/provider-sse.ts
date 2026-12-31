export class ProviderFailure extends Error {
  constructor(readonly code: "PROVIDER_TIMEOUT" | "PROVIDER_UNAVAILABLE" | "PROVIDER_INVALID_OUTPUT" |
    "PROVIDER_STREAM_TRUNCATED" | "PROVIDER_CANCELLED") { super(code); }
}

export function invalidOutput(): never { throw new ProviderFailure("PROVIDER_INVALID_OUTPUT"); }

export function checkedChoice(frame: { error?: unknown; choices?: unknown }, stream: boolean) {
  if (frame.error || "tool_calls" in frame || "function_call" in frame || !Array.isArray(frame.choices) || frame.choices.length !== 1) invalidOutput();
  const choice = frame.choices[0] as Record<string, unknown>;
  if (!choice || typeof choice !== "object" || (stream && "index" in choice && choice.index !== 0)) invalidOutput();
  const item = stream ? choice.delta : choice.message;
  if (!item || typeof item !== "object" || Array.isArray(item) ||
      [choice, item].some(part => "tool_calls" in part || "function_call" in part) ||
      (choice.finish_reason !== "stop" && (!stream || choice.finish_reason != null))) invalidOutput();
  return { item: item as { content?: unknown }, stop: choice.finish_reason === "stop" };
}

function delta(data: string, state: { stopped: boolean }): string {
  try {
    const frame = JSON.parse(data);
    if (!Array.isArray(frame.choices) || frame.error || "tool_calls" in frame || "function_call" in frame || "finish_reason" in frame) invalidOutput();
    if (!frame.choices.length && frame.usage && typeof frame.usage === "object" && !Array.isArray(frame.usage)) {
      if ("tool_calls" in frame.usage || "function_call" in frame.usage || "finish_reason" in frame.usage) invalidOutput();
      return "";
    }
    if (state.stopped) invalidOutput();
    const { item, stop } = checkedChoice(frame, true);
    state.stopped = stop;
    if (item.content == null) return "";
    if (typeof item.content === "string") return item.content;
  } catch { /* No provider content in diagnostics. */ }
  return invalidOutput();
}

export async function* readProviderSse(body: ReadableStream<Uint8Array>,
  { maxFrameBytes = 128 * 1024, maxOutputBytes = 64 * 1024 } = {}) {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const state = { stopped: false };
  let pending = "", total = 0, nonblank = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      try { pending += decoder.decode(value, { stream: !done }); }
      catch { invalidOutput(); }
      for (;;) {
        const boundary = /\r?\n\r?\n/.exec(pending);
        if (!boundary) break;
        const frame = pending.slice(0, boundary.index);
        pending = pending.slice(boundary.index + boundary[0].length);
        if (Buffer.byteLength(frame) > maxFrameBytes) invalidOutput();
        const fields = frame.split(/\r?\n/).filter(s => s.startsWith("data:") || s === "data");
        if (!fields.length) continue;
        const data = fields.map(s => s.slice(5).replace(/^ /, "")).join("\n");
        if (data.trim() === "[DONE]") {
          if (!state.stopped) throw new ProviderFailure("PROVIDER_STREAM_TRUNCATED");
          if (!nonblank) invalidOutput();
          return;
        }
        const text = delta(data, state);
        if (text.trim()) nonblank = true;
        total += Buffer.byteLength(text);
        if (total > maxOutputBytes) invalidOutput();
        if (text) yield text;
      }
      if (Buffer.byteLength(pending.replace(/\r?\n?\r?$/, "")) > maxFrameBytes) invalidOutput();
      if (done) throw new ProviderFailure("PROVIDER_STREAM_TRUNCATED");
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
