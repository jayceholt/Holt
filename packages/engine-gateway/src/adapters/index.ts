import { PiAdapter, type PiHostPort } from "./pi.js";
import { CodexCliAdapter } from "./codex-cli.js";
import { AgyCliAdapter } from "./agy-cli.js";
import type { CliOptions } from "./cli.js";

export * from "./pi.js";
export * from "./codex-cli.js";
export * from "./agy-cli.js";
export * from "./executable.js";
export * from "./process.js";
export * from "./ndjson.js";
export type { CliOptions };

export interface AdapterOptions extends CliOptions { readonly piHost?: PiHostPort }
export function defaultDrivers(options: AdapterOptions = {}) {
  return [new PiAdapter(options.piHost), new CodexCliAdapter(options), new AgyCliAdapter(options)];
}
