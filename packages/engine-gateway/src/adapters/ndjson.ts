const limit = 1024 * 1024;

export class ProtocolFault extends Error {
  readonly code = "protocol_fault";
  constructor() { super("protocol_fault"); }
}

// Untrusted stderr may contain arbitrary secrets split across chunks. Retain
// only byte counts and line boundaries, never raw fragments.
export class Diagnostics {
  private text = "";
  append(chunk: Uint8Array) {
    this.text = (this.text + "[" + chunk.length + " bytes redacted, " +
      chunk.reduce((n, b) => n + Number(b === 10), 0) + " LF]\n").slice(-65536);
  }
  toString() { return this.text; }
}

export type Frame = Record<string, unknown>;
export function record(value: unknown): Frame {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ProtocolFault();
  return value as Frame;
}

export async function* decodeNdjson(source: AsyncIterable<Uint8Array>, diagnostics = new Diagnostics()) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0, line = "";
  try {
    for await (const chunk of source) {
      const buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      for (let start = 0; start < buf.length;) {
        const end = buf.indexOf(10, start);
        const part = buf.subarray(start, end < 0 ? buf.length : end);
        bytes += part.length;
        if (bytes > limit + 1) throw new ProtocolFault();
        line += decoder.decode(part, { stream: true });
        if (bytes > limit + Number(line.endsWith("\r"))) throw new ProtocolFault();
        if (end < 0) break;
        line += decoder.decode();
        if (line.trim()) yield record(JSON.parse(line));
        line = "";
        bytes = 0;
        start = end + 1;
      }
    }
    if (bytes > limit) throw new ProtocolFault();
    line += decoder.decode();
    if (line.trim()) yield record(JSON.parse(line));
  } catch {
    diagnostics.append(Buffer.from(line));
    throw new ProtocolFault();
  }
}
