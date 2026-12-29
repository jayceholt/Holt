import { createHash } from "node:crypto";
import type { JsonValue, ToolArgs } from "./approval.js";

function canonical(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  return "{" + Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, item]) => JSON.stringify(key) + ":" + canonical(item)).join(",") + "}";
}

export function toolCallFingerprint(toolName: string, args: ToolArgs): string {
  return createHash("sha256").update(canonical([toolName, args])).digest("hex");
}
